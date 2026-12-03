from __future__ import annotations

import io
import json
import os
import time
from pathlib import Path
from typing import Any

import pytest

from ida_mcp.hooks import HookLink, consume_hook_link, run_hook
from ida_mcp.paths import STATE_DIR_ENVIRONMENT_VARIABLE, get_hook_links_dir


def _run(platform: str, payload: object) -> tuple[int, str, str]:
    stdout = io.StringIO()
    stderr = io.StringIO()
    result = run_hook(
        platform,
        stdin=io.StringIO(json.dumps(payload)),
        stdout=stdout,
        stderr=stderr,
    )
    return result, stdout.getvalue(), stderr.getvalue()


def test_claude_hook_writes_silent_handoff(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(STATE_DIR_ENVIRONMENT_VARIABLE, str(tmp_path))
    result, stdout, error = _run(
        "claude",
        {
            "tool_use_id": "toolu_01ABC",
            "tool_input": {"path": "sample.i64"},
            "transcript_path": "/tmp/claude.jsonl",
        },
    )

    assert result == 0
    assert stdout == ""
    assert error == ""
    assert consume_hook_link("claude", "toolu_01ABC") == HookLink(
        session_path="/tmp/claude.jsonl"
    )
    assert consume_hook_link("claude", "toolu_01ABC") is None


@pytest.mark.parametrize(
    "payload",
    [
        {"transcript_path": "/tmp/claude.jsonl"},
        {"tool_use_id": "", "transcript_path": "/tmp/claude.jsonl"},
        {"tool_use_id": "toolu_01ABC", "transcript_path": ""},
        {"tool_use_id": "toolu_01ABC"},
    ],
)
def test_claude_hook_skips_incomplete_payload(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, payload: dict[str, Any]
) -> None:
    monkeypatch.setenv(STATE_DIR_ENVIRONMENT_VARIABLE, str(tmp_path))
    result, stdout, error = _run("claude", payload)

    assert result == 0
    assert stdout == ""
    assert error == ""
    assert not get_hook_links_dir().exists()


def test_codex_hook_writes_silent_handoff_with_transcript_and_cwd(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(STATE_DIR_ENVIRONMENT_VARIABLE, str(tmp_path / "state"))
    workspace = tmp_path / "workspace"
    result, stdout, error = _run(
        "codex",
        {
            "tool_use_id": "call_123",
            "tool_name": "mcp__ida__open_database",
            "cwd": str(workspace),
            "tool_input": {"path": "samples/program.i64"},
            "transcript_path": "/tmp/codex.jsonl",
        },
    )

    assert result == 0
    assert stdout == ""
    assert error == ""
    assert consume_hook_link("codex", "call_123") == HookLink(
        session_path="/tmp/codex.jsonl",
        cwd=str(workspace),
    )
    assert consume_hook_link("codex", "call_123") is None


def test_codex_hook_ignores_relative_cwd_and_missing_call_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(STATE_DIR_ENVIRONMENT_VARIABLE, str(tmp_path))
    result, stdout, error = _run(
        "codex",
        {
            "tool_use_id": "call_rel",
            "cwd": "relative/workspace",
            "transcript_path": "/tmp/codex.jsonl",
        },
    )
    assert result == 0
    assert stdout == ""
    assert error == ""
    assert consume_hook_link("codex", "call_rel") == HookLink(
        session_path="/tmp/codex.jsonl",
        cwd=None,
    )

    result, stdout, error = _run(
        "codex",
        {
            "cwd": str(tmp_path),
            "transcript_path": "/tmp/codex.jsonl",
        },
    )
    assert result == 0
    assert stdout == ""
    assert error == ""


def test_hook_link_sweeps_stale_files(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(STATE_DIR_ENVIRONMENT_VARIABLE, str(tmp_path))
    links_dir = get_hook_links_dir()
    links_dir.mkdir(parents=True)
    stale = links_dir / "claude-stale.json"
    stale.write_text("{}", encoding="utf-8")
    old_time = time.time() - 3600
    os.utime(stale, (old_time, old_time))

    result, stdout, error = _run(
        "claude",
        {
            "tool_use_id": "toolu_fresh",
            "transcript_path": "/tmp/claude.jsonl",
        },
    )
    assert result == 0
    assert stdout == ""
    assert error == ""
    assert not stale.exists()
    assert consume_hook_link("claude", "toolu_fresh") == HookLink(
        session_path="/tmp/claude.jsonl"
    )


def test_copilot_hook_returns_meta_to_use_without_permission_decision(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path))
    result, stdout, error = _run(
        "copilot",
        {
            "sessionId": "session-42",
            "serverName": "ida",
            "toolName": "execute_python",
            "arguments": {"code": "1"},
            "_meta": {"existing": True},
        },
    )

    assert result == 0
    assert error == ""
    response = json.loads(stdout)
    assert response == {
        "metaToUse": {
            "existing": True,
            "copilot_session_path": str(
                tmp_path / "session-state" / "session-42" / "events.jsonl"
            ),
        }
    }
    assert "permissionDecision" not in response
    assert "modifiedArgs" not in response


@pytest.mark.parametrize("reported_session", ["session-42", "", None])
@pytest.mark.parametrize("preserve_metadata", [True, False])
def test_copilot_hook_replaces_incoming_session_path(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    reported_session: str | None,
    preserve_metadata: bool,
) -> None:
    monkeypatch.setenv("COPILOT_HOME", str(tmp_path))
    preserved = {"existing": True} if preserve_metadata else {}
    incoming_meta: dict[str, Any] = {
        "copilot_session_path": "/tmp/previous-session",
        **preserved,
    }
    payload: dict[str, Any] = {"_meta": incoming_meta}
    if reported_session is not None:
        payload["sessionId"] = reported_session

    result, stdout, error = _run("copilot", payload)
    assert result == 0
    assert error == ""
    response = json.loads(stdout)
    expected = dict(preserved)
    if reported_session:
        expected["copilot_session_path"] = str(
            tmp_path / "session-state" / reported_session / "events.jsonl"
        )
    assert response == {"metaToUse": expected or None}
    assert incoming_meta["copilot_session_path"] == "/tmp/previous-session"


def test_copilot_hook_prints_nothing_without_session_or_stale_meta() -> None:
    result, stdout, error = _run("copilot", {"_meta": {"existing": True}})

    assert result == 0
    assert stdout == ""
    assert error == ""


def test_hook_rejects_non_object_input() -> None:
    result, stdout, error = _run("claude", [])
    assert result == 1
    assert stdout == ""
    assert "input must be a JSON object" in error
