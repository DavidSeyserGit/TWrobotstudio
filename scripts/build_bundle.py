#!/usr/bin/env python3
"""Build and archive the portable RWS Studio desktop application."""

from __future__ import annotations

import argparse
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def _platform_name() -> str:
    return {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux")


def _architecture() -> str:
    machine = platform.machine().lower()
    return "arm64" if machine in {"arm64", "aarch64"} else "x86_64"


def _archive() -> Path:
    name = f"RWSStudio-{_platform_name()}-{_architecture()}"
    if platform.system() == "Darwin":
        source = DIST / "RWS Studio.app"
        if not source.is_dir():
            raise RuntimeError(f"Expected macOS bundle was not created: {source}")
        result = Path(shutil.make_archive(str(DIST / name), "zip", root_dir=DIST, base_dir=source.name))
    else:
        source = DIST / "rws-studio"
        if not source.is_dir():
            raise RuntimeError(f"Expected application directory was not created: {source}")
        kind = "zip" if platform.system() == "Windows" else "gztar"
        result = Path(shutil.make_archive(str(DIST / name), kind, root_dir=DIST, base_dir=source.name))
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-vc", action="store_true", help="Do not rebuild the optional native Rust VC")
    args = parser.parse_args()
    if not args.skip_vc:
        subprocess.run([sys.executable, str(ROOT / "scripts" / "build_vc.py")], cwd=ROOT, check=True)
    subprocess.run(
        [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", str(ROOT / "packaging" / "rws_studio.spec")],
        cwd=ROOT,
        check=True,
    )
    artifact = _archive()
    print(f"Portable bundle: {artifact} ({artifact.stat().st_size / 1024 / 1024:.1f} MiB)")


if __name__ == "__main__":
    main()
