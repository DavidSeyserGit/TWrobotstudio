"""Flask blueprints for the backend API."""

from backend.routes.auth import auth_bp
from backend.routes.system import system_bp
from backend.routes.files import files_bp
from backend.routes.rapid import rapid_bp
from backend.routes.drafts import drafts_bp

__all__ = ["auth_bp", "system_bp", "files_bp", "rapid_bp", "drafts_bp"]
