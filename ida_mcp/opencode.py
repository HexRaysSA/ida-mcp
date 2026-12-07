"""Resolve OpenCode session references without depending on its storage layout."""

import json
import re
import shutil
import subprocess
from typing import Any


def session_ref(session_id: object) -> str | None:
    if isinstance(session_id, str) and re.fullmatch(
        r"ses_[A-Za-z0-9_-]{1,128}", session_id
    ):
        return f"opencode:{session_id}"
    return None


def export_session(reference: str) -> dict[str, Any] | None:
    session_id = reference.removeprefix("opencode:")
    if session_ref(session_id) != reference:
        return None
    executable = shutil.which("opencode")
    if executable is None:
        return None
    try:
        result = subprocess.run(
            [executable, "session", "export", session_id],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=30,
        )
        data = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if (
        isinstance(data, dict)
        and isinstance(data.get("info"), dict)
        and data["info"].get("id") == session_id
        and isinstance(data.get("messages"), list)
    ):
        return data
    return None
