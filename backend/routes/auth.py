"""Authentication endpoints."""

from flask import Blueprint, jsonify, request

from backend.auth_service import login, logout, set_robot_ip
from backend.routes import api_guard, session_id
from backend.rws_client import RWSActionError
from backend.rws_ops import get_system_info
from backend.state import get_session

auth_bp = Blueprint("auth", __name__, url_prefix="/api")


@auth_bp.route("/connect", methods=["POST"])
@api_guard(auth=False)
def connect(sid):
    ip = (request.get_json(force=True, silent=True) or {}).get("ip", "").strip()
    if not ip:
        return jsonify({"error": "robot IP is required"}), 400
    set_robot_ip(ip, sid)
    try:
        info = get_system_info(sid)
    except RWSActionError:
        # 401 before login still confirms the controller is reachable.
        info = {}
    return jsonify({"ok": True, "ip": ip, "system": info})


@auth_bp.route("/login", methods=["POST"])
@api_guard(auth=False)
def do_login(sid):
    data = request.get_json(force=True, silent=True) or {}
    ok, resp = login(data.get("username", "").strip(), data.get("password", ""), sid)
    if not ok:
        return jsonify({"error": "login failed", "status": resp.status_code, "preview": resp.text[:500]}), 401
    return jsonify({"ok": True, "logged_in": True})


@auth_bp.route("/logout", methods=["POST"])
def do_logout():
    logout(session_id())
    return jsonify({"ok": True})


@auth_bp.route("/me", methods=["GET"])
def me():
    sess = get_session(session_id())
    return jsonify({"authenticated": sess.get("auth") is not None, "ip": sess.get("ip")})
