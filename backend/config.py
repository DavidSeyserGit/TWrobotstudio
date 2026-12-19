"""Application configuration."""

import os
from pathlib import Path

from backend.paths import resource_root, writable_root


PROJECT_ROOT = resource_root()
DATA_ROOT = writable_root()


class Config:
    """Flask / app configuration."""

    PORT = int(os.environ.get("PORT", 8080))
    HOST = os.environ.get("HOST", "127.0.0.1")
    DEBUG = os.environ.get("DEBUG", "false").lower() in ("1", "true", "yes")

    # RWS request defaults
    RWS_DEFAULT_TIMEOUT = int(os.environ.get("RWS_TIMEOUT", 10))
    RWS_DEFAULT_SCHEME = os.environ.get("RWS_SCHEME", "http")
    DRAFTS_DIR = Path(os.environ.get("ROBOT_DRAFTS_DIR", DATA_ROOT / ".drafts"))
