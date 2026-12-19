"""Flask blueprints and shared route helpers for the backend API."""

from functools import wraps

from flask import jsonify, request

from backend.rws_client import RWSActionError, RWSClientError
from backend.state import get_session


def session_id():
    return request.headers.get("X-Session-Id", "default")


def api_guard(*, auth=True, conflict_on_error=False):
    """Wrap a Flask view with optional session auth check and uniform JSON error mapping."""
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            sid = session_id()
            if auth and not get_session(sid).get("auth"):
                return jsonify({"error": "not connected"}), 401
            try:
                return fn(sid, *args, **kwargs)
            except (ValueError, RuntimeError) as exc:
                return jsonify({"error": str(exc)}), 400
            except FileNotFoundError as exc:
                return jsonify({"error": f"{exc} not found"}), 404
            except RWSActionError as exc:
                code = 409 if conflict_on_error or exc.status in (400, 401, 403, 409) else (exc.status or 502)
                return jsonify(exc.to_dict()), code
            except RWSClientError as exc:
                return jsonify({"step": "connect", "error": str(exc)}), 502
        return wrapper
    return decorator


from backend.routes.auth import auth_bp  # noqa: E402
from backend.routes.drafts import drafts_bp  # noqa: E402
from backend.routes.rapid import rapid_bp  # noqa: E402
from backend.routes.robot import robot_bp  # noqa: E402
from backend.routes.vc import vc_bp  # noqa: E402
from backend.routes.vm import vm_bp  # noqa: E402

__all__ = ["auth_bp", "robot_bp", "rapid_bp", "drafts_bp", "vc_bp", "vm_bp", "session_id", "api_guard"]
