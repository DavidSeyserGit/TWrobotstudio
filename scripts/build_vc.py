#!/usr/bin/env python3
"""Build the compact native Rust PyO3 IRC5 virtual controller extension."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CRATE = ROOT / "irc5_vc"
OUT_DIR = ROOT / "backend"


def main() -> None:
    py = Path(sys.executable).resolve()
    env = {**os.environ, "PYO3_PYTHON": str(py)}
    subprocess.run(["cargo", "build", "--release"], cwd=CRATE, env=env, check=True)

    sys_name = platform.system()
    if sys_name == "Darwin":
        src, dst = CRATE / "target/release/libirc5_vc.dylib", OUT_DIR / "irc5_vc.so"
    elif sys_name == "Windows":
        src, dst = CRATE / "target/release/irc5_vc.dll", OUT_DIR / "irc5_vc.pyd"
    else:
        src, dst = CRATE / "target/release/libirc5_vc.so", OUT_DIR / "irc5_vc.so"

    tmp = dst.with_suffix(dst.suffix + ".tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)
    size_kb = dst.stat().st_size / 1024.0
    print(f"Built {dst.relative_to(ROOT)} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
