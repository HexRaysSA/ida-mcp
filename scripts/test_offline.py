#!/usr/bin/env python3
"""Install the server from an offline archive without a package index and query it.

Uses only the standard library, so that it also runs in a container without network.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import venv
import zipfile
from pathlib import Path
from typing import Any

SYSTEMS = {"Windows": "windows", "Darwin": "macos", "Linux": "linux"}
MACHINES = {
    "amd64": "x86_64",
    "x86_64": "x86_64",
    "arm64": "aarch64",
    "aarch64": "aarch64",
}
MESSAGES = (
    {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "offline-test", "version": "1"},
        },
    },
    {"jsonrpc": "2.0", "method": "notifications/initialized"},
    {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
)


def find_wheelhouse(bundle: Path) -> Path:
    system = SYSTEMS[platform.system()]
    ida_platform = f"{system}-{MACHINES[platform.machine().lower()]}"
    python_version = f"{sys.version_info.major}.{sys.version_info.minor}"
    manifest = json.loads((bundle / "plugin-bundle.json").read_text(encoding="utf-8"))
    for target in manifest["targetPlatformTags"]:
        if (target["idaPlatform"], target["pythonVersion"]) == (
            ida_platform,
            python_version,
        ):
            return bundle / target["wheelhouse"]
    raise SystemExit(f"no target for {ida_platform}, Python {python_version}")


def read_plugin(bundle: Path) -> dict[str, Any]:
    (archive,) = (bundle / "plugins").glob("*.zip")
    with zipfile.ZipFile(archive) as file:
        (name,) = [n for n in file.namelist() if n.endswith("ida-plugin.json")]
        return json.loads(file.read(name))["plugin"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory).resolve()
        shutil.unpack_archive(args.archive, work / "archive")
        (bundle,) = (work / "archive").iterdir()
        if not (bundle / "OFFLINE.md").is_file():
            raise SystemExit("OFFLINE.md is missing")
        plugin = read_plugin(bundle)

        venv.create(work / "venv", symlinks=os.name != "nt", with_pip=True)
        scripts = work / "venv" / ("Scripts" if os.name == "nt" else "bin")
        pip = [str(scripts / "python"), "-m", "pip", "install", "--no-index"]
        pip += ["--find-links", str(find_wheelhouse(bundle)), "--"]
        subprocess.run([*pip, *plugin["pythonDependencies"]], check=True)

        state = str(work / "state")
        environment = {
            **os.environ,
            "IDAUSR": str(work / "idausr"),
            "IDA_MCP_STATE_DIR": state,
            "IDA_NEXUS_STATE_DIR": state,
        }
        result = subprocess.run(
            [str(scripts / "ida-mcp"), "stdio", "--agent=offline-test"],
            input="".join(json.dumps(message) + "\n" for message in MESSAGES),
            stdout=subprocess.PIPE,
            env=environment,
            encoding="utf-8",
            timeout=60,
            check=True,
        )

    replies = {
        reply.get("id"): reply for reply in map(json.loads, result.stdout.splitlines())
    }
    version = replies[1]["result"]["serverInfo"]["version"]
    if version != plugin["version"]:
        raise SystemExit(f"server is {version}, plugin is {plugin['version']}")
    tools = {tool["name"] for tool in replies[2]["result"]["tools"]}
    if missing := {"open_database", "execute_python"} - tools:
        raise SystemExit(f"missing tools: {', '.join(sorted(missing))}")
    print(f"ida-mcp {version}: {', '.join(sorted(tools))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
