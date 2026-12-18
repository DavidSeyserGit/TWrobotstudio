"""Resource and per-user paths for source and frozen application launches."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def resource_root() -> Path:
    """Return the directory containing bundled frontend and program resources."""
    frozen_root = getattr(sys, "_MEIPASS", None)
    if frozen_root:
        return Path(frozen_root).resolve()
    return Path(__file__).resolve().parent.parent


def _platform_data_dir() -> Path:
    if os.name == "nt":
        base = Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming")))
        return base / "RWSStudio"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "RWSStudio"
    base = Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))
    return base / "rws-studio"


def user_data_dir() -> Path:
    """Return a writable per-user directory, creating it when necessary."""
    override = os.environ.get("RWS_STUDIO_DATA_DIR", "").strip()
    path = Path(override).expanduser() if override else _platform_data_dir()
    path.mkdir(parents=True, exist_ok=True)
    return path


def user_config_dir() -> Path:
    """Return the per-user configuration directory without exposing secrets."""
    override = os.environ.get("RWS_STUDIO_CONFIG_DIR", "").strip()
    if override:
        path = Path(override).expanduser()
    elif os.name == "nt" or sys.platform == "darwin":
        path = user_data_dir()
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config")))
        path = base / "rws-studio"
    path.mkdir(parents=True, exist_ok=True)
    return path


def writable_root() -> Path:
    """Keep source checkouts unchanged while making frozen bundles writable."""
    return user_data_dir() if is_frozen() else resource_root()


def programs_dir() -> Path:
    bundled = resource_root() / "programs"
    return bundled if bundled.is_dir() else user_data_dir() / "programs"
