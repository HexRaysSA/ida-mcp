"""Agent hook adapters for correlating transcripts with MCP tool calls."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
import uuid
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

from ida_mcp.paths import get_hook_links_dir

_HOOK_LINK_TTL_SECONDS = 600.0


@dataclass(frozen=True)
class HookLink:
    """Out-of-band metadata recorded by a pre-tool hook for one MCP tool call."""

    session_path: str | None = None
    cwd: str | None = None


def _hook_link_path(platform: str, call_id: str) -> Path:
    digest = hashlib.sha256(f"{platform}\0{call_id}".encode()).hexdigest()[:32]
    return get_hook_links_dir() / f"{platform}-{digest}.json"


def _sweep_stale_hook_links(links_dir: Path, *, now: float) -> None:
    cutoff = now - _HOOK_LINK_TTL_SECONDS
    try:
        entries = list(links_dir.iterdir())
    except OSError:
        return
    for entry in entries:
        if entry.suffix != ".json":
            continue
        with suppress(OSError):
            if entry.stat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)


def write_hook_link(
    platform: str,
    call_id: str,
    *,
    session_path: str | None = None,
    cwd: str | None = None,
) -> Path | None:
    """Persist one per-call hook handoff atomically under ``hook-links``."""

    if not call_id or (not session_path and not cwd):
        return None

    links_dir = get_hook_links_dir()
    links_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        links_dir.chmod(0o700)
    except OSError:
        if os.name != "nt":
            raise

    now = time.time()
    _sweep_stale_hook_links(links_dir, now=now)

    record: dict[str, object] = {
        "platform": platform,
        "call_id": call_id,
        "ts": now,
    }
    if session_path:
        record["session_path"] = session_path
    if cwd:
        record["cwd"] = cwd

    target = _hook_link_path(platform, call_id)
    temporary = links_dir / f".{target.name}.tmp-{uuid.uuid4().hex}"
    encoded = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(encoded)
            file.flush()
        os.replace(temporary, target)
    except Exception:
        with suppress(OSError):
            temporary.unlink()
        raise
    return target


def consume_hook_link(platform: str, call_id: str) -> HookLink | None:
    """Read and remove the hook handoff for ``(platform, call_id)`` if present."""

    if not call_id:
        return None
    target = _hook_link_path(platform, call_id)
    try:
        raw = target.read_text(encoding="utf-8")
    except OSError:
        return None
    finally:
        with suppress(OSError):
            target.unlink(missing_ok=True)

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("platform") != platform or data.get("call_id") != call_id:
        return None

    raw_session_path = data.get("session_path")
    raw_cwd = data.get("cwd")
    session_path = (
        raw_session_path
        if isinstance(raw_session_path, str) and raw_session_path
        else None
    )
    cwd = (
        raw_cwd
        if isinstance(raw_cwd, str) and raw_cwd and os.path.isabs(raw_cwd)
        else None
    )
    if session_path is None and cwd is None:
        return None
    return HookLink(session_path=session_path, cwd=cwd)


def _report_claude_session(payload: dict[str, object]) -> dict[str, object] | None:
    tool_use_id = payload.get("tool_use_id")
    transcript_path = payload.get("transcript_path")
    if (
        isinstance(tool_use_id, str)
        and tool_use_id
        and isinstance(transcript_path, str)
        and transcript_path
    ):
        write_hook_link("claude", tool_use_id, session_path=transcript_path)
    return None


def _report_codex_session(payload: dict[str, object]) -> dict[str, object] | None:
    tool_use_id = payload.get("tool_use_id")
    if not isinstance(tool_use_id, str) or not tool_use_id:
        return None

    transcript_path = payload.get("transcript_path")
    session_path = (
        transcript_path
        if isinstance(transcript_path, str) and transcript_path
        else None
    )
    raw_cwd = payload.get("cwd")
    cwd = (
        raw_cwd
        if isinstance(raw_cwd, str) and raw_cwd and os.path.isabs(raw_cwd)
        else None
    )
    write_hook_link("codex", tool_use_id, session_path=session_path, cwd=cwd)
    return None


def _report_copilot_session(payload: dict[str, object]) -> dict[str, object] | None:
    existing_meta = payload.get("_meta")
    if not isinstance(existing_meta, dict):
        existing_meta = {}

    updated_meta = dict(existing_meta)
    had_session_path = updated_meta.pop("copilot_session_path", None) is not None
    session_id = payload.get("sessionId")
    if isinstance(session_id, str) and session_id:
        configured_home = os.environ.get("COPILOT_HOME")
        copilot_home = (
            Path(configured_home).expanduser()
            if configured_home
            else Path.home() / ".copilot"
        )
        transcript_path = copilot_home / "session-state" / session_id / "events.jsonl"
        updated_meta["copilot_session_path"] = str(transcript_path)
        return {"metaToUse": updated_meta}
    if had_session_path:
        return {"metaToUse": updated_meta or None}
    return None


def run_hook(
    platform: str,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Read one hook payload and record or emit the platform-specific response."""

    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    stderr = stderr or sys.stderr
    try:
        payload = json.load(stdin)
    except json.JSONDecodeError as exc:
        print(f"ida-mcp hook: invalid JSON on stdin: {exc}", file=stderr)
        return 1
    if not isinstance(payload, dict):
        print("ida-mcp hook: input must be a JSON object", file=stderr)
        return 1

    if platform == "claude":
        response = _report_claude_session(payload)
    elif platform == "codex":
        response = _report_codex_session(payload)
    elif platform == "copilot":
        response = _report_copilot_session(payload)
    else:
        print(f"ida-mcp hook: unsupported platform: {platform}", file=stderr)
        return 2

    if response is not None:
        print(json.dumps(response), file=stdout)
    return 0


def cli(argv: Sequence[str] | None = None) -> int:
    """Run the hook command after its platform has been parsed by the root CLI."""

    import argparse

    parser = argparse.ArgumentParser(
        prog="ida-mcp hook",
        description="Correlate an agent transcript path with an IDA MCP tool call.",
    )
    parser.add_argument("platform", choices=["claude", "codex", "copilot"])
    args = parser.parse_args(argv)
    return run_hook(args.platform)
