#!/usr/bin/env python3
"""Build the archive that installs IDA MCP on a machine without network access.

The archive holds an unpacked hcli plugin bundle and docs/OFFLINE.md. Build the
ida-mcp wheel first (`uv build`). Needs uv.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HCLI = "ida-hcli==0.30.0"
PYTHON_VERSIONS = ("3.11", "3.12", "3.13", "3.14")
PLUGIN_FILES = ("ida-plugin.json", "ida_mcp_plugin.py", "README.md")
SHARED_WHEELHOUSE = "dependencies/python/any"


def create_bundle(wheel: Path, work: Path) -> Path:
    """Run hcli to bundle the IDA plugin, and return the unpacked bundle."""
    plugin = work / "plugin"
    plugin.mkdir()
    for name in PLUGIN_FILES:
        shutil.copy2(ROOT / name, plugin / name)

    constraints = work / "constraints.txt"
    export = ["uv", "export", "--locked", "--no-dev", "--no-emit-project"]
    subprocess.run(
        [*export, "--no-hashes", "--quiet", "--output-file", str(constraints)],
        cwd=ROOT,
        check=True,
    )
    # PyPI may have a newer server than this one.
    server_version = wheel.name.split("-")[1]
    with constraints.open("a", encoding="utf-8") as file:
        file.write(f"ida-mcp=={server_version}\n")

    archive = work / "bundle.zip"
    command = ["uvx", "--from", HCLI, "hcli", "plugin"]
    command += ["--pip-find-links", str(wheel.parent), "bundle", "create"]
    command += [str(plugin), "--path", str(archive), "--platform", "all"]
    for version in PYTHON_VERSIONS:
        command += ["--python", version]
    environment = {**os.environ, "PIP_CONSTRAINT": str(constraints)}
    subprocess.run(command, env=environment, check=True)

    bundle = work / "bundle"
    with zipfile.ZipFile(archive) as file:
        file.extractall(bundle)
    return bundle


def share_wheelhouse(bundle: Path, wheel: Path) -> None:
    """Point every target at one copy of the wheels, which are all pure Python."""
    manifest_path = bundle / "plugin-bundle.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    targets = manifest["targetPlatformTags"]
    directories = [bundle / target["wheelhouse"] for target in targets]

    names = {path.name for path in directories[0].iterdir()}
    for directory in directories:
        found = {path.name for path in directory.iterdir()}
        if found != names:
            raise SystemExit(f"{directory.name}: wheels differ: {found ^ names}")
    if native := [name for name in names if not name.endswith("-none-any.whl")]:
        raise SystemExit(f"not pure Python: {', '.join(sorted(native))}")
    if wheel.name not in names:
        raise SystemExit(f"{wheel.name} is not in the bundle: {sorted(names)}")

    shared = bundle / SHARED_WHEELHOUSE
    directories[0].rename(shared)
    for directory in directories[1:]:
        shutil.rmtree(directory)
    # PyPI may already serve another build of this version.
    shutil.copy2(wheel, shared / wheel.name)

    for target in targets:
        target["wheelhouse"] = SHARED_WHEELHOUSE
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheels", type=Path, default=ROOT / "dist")
    # Not dist/: `uv publish` uploads every archive in it.
    parser.add_argument("--output", type=Path, default=ROOT / "release-assets")
    args = parser.parse_args()

    plugin = json.loads((ROOT / "ida-plugin.json").read_text(encoding="utf-8"))
    version = plugin["plugin"]["version"]
    wheel = (args.wheels / f"ida_mcp-{version}-py3-none-any.whl").resolve()
    if not wheel.is_file():
        raise SystemExit(f"{wheel} not found; run `uv build` first")

    name = f"ida-mcp-offline-{version}"
    args.output.mkdir(parents=True, exist_ok=True)
    output = args.output / f"{name}.tar.gz"
    with tempfile.TemporaryDirectory() as directory:
        bundle = create_bundle(wheel, Path(directory))
        share_wheelhouse(bundle, wheel)
        shutil.copy2(ROOT / "docs" / "OFFLINE.md", bundle)
        with tarfile.open(output, "w:gz") as archive:
            archive.add(bundle, arcname=name)
    print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
