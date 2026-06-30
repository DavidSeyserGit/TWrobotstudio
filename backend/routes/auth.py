"""Authentication endpoints."""

from flask import Blueprint, request, jsonify

from backend.auth_service import set_robot_ip, login, logout
from backend.rws_client import request as rws_request, RWSClientError
from backend.state import get_session

auth_bp = Blueprint("auth", __name__, url_prefix="/api")


def _session_id():
    return request.headers.get("X-Session-Id", "default")


@auth_bp.route("/connect", methods=["POST"])
def connect():
    data = request.get_json(force=True, silent=True) or {}
    ip = data.get("ip", "").strip()
    if not ip:
        return jsonify({"error": "robot IP is required"}), 400

    set_robot_ip(ip, _session_id())

    try:
        resp = rws_request("GET", "/rw/system?json=1", _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    info = {}
    try:
        body = resp.json()
        info["title"] = body.get("_title", "")
        resources = body.get("_embedded", {}).get("_state", body.get("_state", []))
        if resources:
            info.update(resources[0])
    except Exception:
        info["status_text"] = resp.text[:200]

    return jsonify({"ok": True, "ip": ip, "system": info})


@auth_bp.route("/login", methods=["POST"])
def do_login():
    data = request.get_json(force=True, silent=True) or {}
    username = data.get("username", "").strip()
    password = data.get("password", "")

    try:
        ok, resp = login(username, password, _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    if not ok:
        return jsonify({
            "error": "login failed",
            "status": resp.status_code,
            "preview": resp.text[:500],
        }), 401

    return jsonify({"ok": True, "logged_in": True})


@auth_bp.route("/logout", methods=["POST"])
def do_logout():
    logout(_session_id())
    return jsonify({"ok": True})


@auth_bp.route("/me", methods=["GET"])
def me():
    """Return the current session state so the UI can survive a reload."""
    sess = get_session(_session_id())
    return jsonify({
        "authenticated": sess.get("auth") is not None,
        "ip": sess.get("ip"),
    })
