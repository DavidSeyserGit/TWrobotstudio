"""Application configuration."""

import os


class Config:
    """Flask / app configuration."""

    PORT = int(os.environ.get("PORT", 8080))
    HOST = os.environ.get("HOST", "0.0.0.0")
    DEBUG = os.environ.get("DEBUG", "true").lower() in ("1", "true", "yes")

    # RWS request defaults
    RWS_DEFAULT_TIMEOUT = int(os.environ.get("RWS_TIMEOUT", 10))
    RWS_DEFAULT_SCHEME = os.environ.get("RWS_SCHEME", "http")
