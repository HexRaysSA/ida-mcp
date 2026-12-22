from __future__ import annotations

import ast
import importlib
import json
import re
import shlex
import tomllib
from pathlib import Path

from ida_nexus import get_state_dir

from ida_mcp import dashboard, logs, mcp
from ida_mcp.paths import get_mcp_state_dir

ROOT = Path(__file__).parents[1]
with (ROOT / "pyproject.toml").open("rb") as file:
    AGENT_ENV = f".venvs/{tomllib.load(file)['project']['version']}"


def test_console_script_uses_ida_mcp_package() -> None:
    root = Path(__file__).parents[1]
    with (root / "pyproject.toml").open("rb") as file:
        project = tomllib.load(file)

    assert project["project"]["scripts"] == {"ida-mcp": "ida_mcp.cli:main"}
    assert project["tool"]["hatch"]["build"]["targets"]["wheel"]["only-include"] == [
        "ida_mcp"
    ]


def test_plugin_ida_nexus_dependency_matches_pyproject() -> None:
    with (ROOT / "pyproject.toml").open("rb") as file:
        project = tomllib.load(file)
    pyproject_deps = project["project"]["dependencies"]
    pyproject_ida_nexus = [dep for dep in pyproject_deps if dep.startswith("ida-nexus")]
    assert len(pyproject_ida_nexus) == 1, (
        f"expected exactly one ida-nexus entry in pyproject.toml dependencies, "
        f"found {pyproject_ida_nexus!r}"
    )

    plugin = json.loads((ROOT / "ida-plugin.json").read_text(encoding="utf-8"))
    plugin_deps = plugin["plugin"]["pythonDependencies"]
    plugin_ida_nexus = [dep for dep in plugin_deps if dep.startswith("ida-nexus")]
    assert len(plugin_ida_nexus) == 1, (
        f"expected exactly one ida-nexus entry in ida-plugin.json pythonDependencies, "
        f"found {plugin_ida_nexus!r}"
    )

    assert plugin_ida_nexus[0] == pyproject_ida_nexus[0], (
        "ida-plugin.json pythonDependencies is out of sync with pyproject.toml "
        f"dependencies: {plugin_ida_nexus[0]!r} != {pyproject_ida_nexus[0]!r}"
    )


def test_moved_modules_are_importable() -> None:
    for name in ("cli", "dashboard", "hooks", "logs", "mcp"):
        assert importlib.import_module(f"ida_mcp.{name}") is not None


def test_semantic_sessions_use_the_mcp_state_location() -> None:
    expected = get_mcp_state_dir() / "sessions"
    assert mcp.SESSIONS_DIR == expected
    assert dashboard.DEFAULT_SESSIONS_DIR == expected
    assert logs.DEFAULT_SESSIONS_DIR == expected


def test_dashboard_and_logs_also_know_the_legacy_nexus_location() -> None:
    expected = get_state_dir() / "sessions"
    assert dashboard.LEGACY_SESSIONS_DIR == expected
    assert logs.LEGACY_SESSIONS_DIR == expected
    assert dashboard.LEGACY_SESSIONS_DIR in dashboard.SESSIONS_DIRS


def test_environment_whitelists_match() -> None:
    expected = set(mcp.MCP_ENVIRONMENT_VARIABLES)
    extension = (ROOT / "extension" / "core.ts").read_text(encoding="utf-8")
    matches = re.findall(
        r"^const\s+MCP_ENVIRONMENT_VARIABLES\s*=\s*(\[[^\]]*\])\s*as\s+const\s*;",
        extension,
        re.MULTILINE,
    )
    assert len(matches) == 1, (
        "extension/core.ts: expected one literal MCP_ENVIRONMENT_VARIABLES list"
    )
    names = ast.literal_eval(matches[0])
    assert isinstance(names, list) and all(isinstance(name, str) for name in names), (
        "extension/core.ts: MCP_ENVIRONMENT_VARIABLES must be a list of strings"
    )

    declarations: dict[str, list[str] | dict[str, str]] = {"extension/core.ts": names}
    for path, pointer in (
        (".claude-plugin/plugin.json", ("mcpServers", "ida", "env")),
        (".github/plugin/mcp.json", ("mcpServers", "ida", "env")),
        (".codex-plugin/mcp.json", ("ida", "env_vars")),
    ):
        value = json.loads((ROOT / path).read_text(encoding="utf-8"))
        for key in pointer:
            value = value[key]
        if isinstance(value, dict):
            # This is fixed by the plugin, not forwarded from the host.
            assert value.pop("UV_PROJECT_ENVIRONMENT") == AGENT_ENV, path
        declarations[path] = value

    errors = []
    for path, forwarded in declarations.items():
        actual = set(forwarded)
        if missing := expected - actual:
            errors.append(f"{path}: missing {', '.join(sorted(missing))}")
        if extra := actual - expected:
            errors.append(f"{path}: unexpected {', '.join(sorted(extra))}")
        if isinstance(forwarded, dict):
            for name, value in forwarded.items():
                interpolation = f"${{{name}:-}}"
                if value != interpolation:
                    errors.append(f"{path}: {name} must forward {interpolation!r}")
    assert not errors, "\n".join(errors)


def test_agent_servers_and_hooks_reuse_the_release_environment() -> None:
    def manifest(path: str) -> dict:
        return json.loads((ROOT / path).read_text(encoding="utf-8"))

    env = (ROOT / "agent.env").read_text(encoding="utf-8").strip()
    assert env == f"UV_PROJECT_ENVIRONMENT={AGENT_ENV}"
    assert "agent.env" in manifest("package.json")["files"]
    claude = manifest(".claude-plugin/plugin.json")
    codex = manifest(".codex-plugin/mcp.json")["ida"]
    copilot = manifest(".github/plugin/mcp.json")["mcpServers"]["ida"]
    antigravity = manifest("mcp_config.json")["mcpServers"]["ida"]
    for server in (claude["mcpServers"]["ida"], codex, copilot, antigravity):
        assert "--no-editable" in server["args"]
        assert "--isolated" not in server["args"]

    assert codex["cwd"] == "."
    assert codex["args"][codex["args"].index("--env-file") + 1] == "agent.env"
    extension = (ROOT / "extension/core.ts").read_text(encoding="utf-8")
    assert re.search(r'"--no-editable",\s*"--env-file",\s*"agent.env"', extension)

    copilot_hook = manifest(".github/plugin/hooks.json")["hooks"]["preMcpToolCall"][0]
    hooks = [copilot_hook["args"]]
    for config in (claude, manifest(".codex-plugin/hooks.json")):
        command = config["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        hooks.append(shlex.split(command))
    for args in hooks:
        assert "--no-editable" in args and "--directory" in args
        assert "--isolated" not in args
        assert args[args.index("--env-file") + 1] == "agent.env"


def test_antigravity_plugin_configuration_matches_tools() -> None:
    manifest = json.loads(
        (ROOT / ".antigravity-plugin/plugin.json").read_text(encoding="utf-8")
    )
    assert manifest["name"] == "ida-mcp"

    mcp_config = json.loads((ROOT / "mcp_config.json").read_text(encoding="utf-8"))
    ida_server = mcp_config["mcpServers"]["ida"]
    assert ida_server["command"] == "uv"
    assert "--project" in ida_server["args"]
    assert "${PLUGIN_ROOT}" in ida_server["args"]
    assert "--agent=antigravity" in ida_server["args"]
    assert ida_server["env"] == {
        "UV_PROJECT_ENVIRONMENT": "${PLUGIN_DATA}/" + AGENT_ENV
    }

    metadata = json.loads(
        (ROOT / "ida_mcp/mcp_metadata.json").read_text(encoding="utf-8")
    )
    advertised_tools = {tool["name"] for tool in metadata["tools/list"]["tools"]}
    configured_tools = set(ida_server["tools"])
    assert configured_tools == advertised_tools
    assert all(entry == {"eager": True} for entry in ida_server["tools"].values())
