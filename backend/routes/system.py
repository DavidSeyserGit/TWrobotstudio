"""System information endpoints."""

from flask import Blueprint, request, Response, jsonify

from backend.rws_client import request as rws_request, RWSClientError
from backend.program_service import robot_state
from backend.robot_service import RobotServiceError, read_event_log, read_robot_position
from backend.state import get_session

system_bp = Blueprint("system", __name__, url_prefix="/api")


def _session_id():
    return request.headers.get("X-Session-Id", "default")


@system_bp.route("/system", methods=["GET"])
def system_info():
    try:
        resp = rws_request("GET", "/rw/system?json=1", _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    content_type = resp.headers.get("Content-Type", "application/json")
    return Response(resp.content, status=resp.status_code, content_type=content_type)


@system_bp.route("/robot/state", methods=["GET"])
def robot_state_route():
    """Operating mode, execution state, motors and program pointer for the header."""
    sid = _session_id()
    if not get_session(sid).get("auth"):
        return jsonify({"error": "not connected"}), 401
    task = request.args.get("task", "T_ROB1")
    try:
        return jsonify(robot_state(sid, task))
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502


@system_bp.route("/robot/position", methods=["GET"])
def robot_position_route():
    """Live joint angles (deg) and Cartesian TCP pose (mm, quat)."""
    sid = _session_id()
    if not get_session(sid).get("auth"):
        return jsonify({"error": "not connected"}), 401
    try:
        data = read_robot_position(
            sid,
            mechunit=request.args.get("mechunit", "ROB_1"),
            tool=request.args.get("tool") or None,
            wobj=request.args.get("wobj") or None,
            coordinate=request.args.get("coordinate") or None,
        )
        return jsonify({"ok": True, **data})
    except RobotServiceError as exc:
        return jsonify({"error": exc.message, "status": exc.status}), exc.status
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502


@system_bp.route("/robot/elog", methods=["GET"])
def robot_elog_route():
    """Recent controller event log entries."""
    sid = _session_id()
    if not get_session(sid).get("auth"):
        return jsonify({"error": "not connected"}), 401
    try:
        domain = int(request.args.get("domain", "0"))
        limit = int(request.args.get("limit", "20"))
    except ValueError:
        return jsonify({"error": "domain and limit must be integers"}), 400
    try:
        data = read_event_log(sid, domain=domain, limit=limit)
        return jsonify({"ok": True, **data})
    except RobotServiceError as exc:
        return jsonify({"error": exc.message, "status": exc.status}), exc.status
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502
