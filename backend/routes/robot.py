"""Robot telemetry, execution control, I/O signals, calibration, and fileservice endpoints."""

from flask import Blueprint, Response, jsonify, request

from backend.control_service import (
    list_files,
    list_io_signals,
    read_event_log,
    read_file,
    read_robot_position,
    reset_pp,
    set_io_signal,
    set_motors,
    set_speed_ratio,
    start_execution,
    stop_execution,
)
from backend.discovery_service import discover_controllers
from backend.robot_service import read_calibration_data
from backend.routes import api_guard
from backend.rws_ops import get_system_info, robot_state

robot_bp = Blueprint("robot", __name__, url_prefix="/api")


def _task_arg():
    payload = request.get_json(silent=True) or {}
    return payload.get("task") or request.args.get("task") or "T_ROB1"


@robot_bp.route("/system", methods=["GET"])
@api_guard(auth=False)
def system_info(sid):
    return jsonify({"ok": True, **get_system_info(sid)})


@robot_bp.route("/robot/discover", methods=["GET"])
@api_guard(auth=False)
def robot_discover_route(_sid):
    raw_port = str(request.environ.get("SERVER_PORT") or "").strip()
    own_port = int(raw_port) if raw_port.isdigit() else None
    return jsonify(discover_controllers(exclude_port=own_port))


@robot_bp.route("/robot/state", methods=["GET"])
@api_guard()
def robot_state_route(sid):
    return jsonify(robot_state(sid, request.args.get("task", "T_ROB1")))


@robot_bp.route("/robot/position", methods=["GET"])
@api_guard()
def robot_position_route(sid):
    data = read_robot_position(
        sid,
        mechunit=request.args.get("mechunit", "ROB_1"),
        tool=request.args.get("tool") or None,
        wobj=request.args.get("wobj") or None,
        coordinate=request.args.get("coordinate") or None,
    )
    return jsonify({"ok": True, **data})


@robot_bp.route("/robot/elog", methods=["GET"])
@api_guard()
def robot_elog_route(sid):
    domain = int(request.args.get("domain", "0"))
    limit = int(request.args.get("limit", "20"))
    return jsonify({"ok": True, **read_event_log(sid, domain=domain, limit=limit)})


@robot_bp.route("/robot/calibration", methods=["GET"])
@api_guard()
def robot_calibration_route(sid):
    data = read_calibration_data(
        sid,
        task=request.args.get("task", "T_ROB1"),
        module=request.args.get("module", "CalibData"),
    )
    return jsonify({"ok": True, **data})


@robot_bp.route("/robot/start", methods=["POST"])
@api_guard(conflict_on_error=True)
def robot_start_route(sid):
    return jsonify(start_execution(sid, task=_task_arg()))


@robot_bp.route("/robot/stop", methods=["POST"])
@api_guard(conflict_on_error=True)
def robot_stop_route(sid):
    return jsonify(stop_execution(sid, task=_task_arg()))


@robot_bp.route("/robot/resetpp", methods=["POST"])
@api_guard(conflict_on_error=True)
def robot_resetpp_route(sid):
    return jsonify(reset_pp(sid, task=_task_arg()))


@robot_bp.route("/robot/speed", methods=["POST"])
@api_guard(conflict_on_error=True)
def robot_speed_route(sid):
    payload = request.get_json(silent=True) or {}
    if "speed" not in payload:
        return jsonify({"error": "speed (0-100) is required"}), 400
    return jsonify(set_speed_ratio(sid, payload["speed"], task=_task_arg()))


@robot_bp.route("/robot/motors", methods=["POST"])
@api_guard(conflict_on_error=True)
def robot_motors_route(sid):
    payload = request.get_json(silent=True) or {}
    if not payload.get("state"):
        return jsonify({"error": "state ('motoron' or 'motoroff') is required"}), 400
    return jsonify(set_motors(sid, payload["state"], task=_task_arg()))


@robot_bp.route("/io/signals", methods=["GET"])
@api_guard()
def io_signals_route(sid):
    data = list_io_signals(sid, signal_type=request.args.get("type") or None, search=request.args.get("q") or None)
    return jsonify({"ok": True, **data})


@robot_bp.route("/io/signal", methods=["POST"])
@api_guard(conflict_on_error=True)
def io_set_signal_route(sid):
    payload = request.get_json(silent=True) or {}
    return jsonify(set_io_signal(sid, name=payload.get("name", ""), value=payload.get("value", "")))


@robot_bp.route("/files", methods=["GET"])
@api_guard()
def files_route(sid):
    return jsonify(list_files(sid, path=request.args.get("path", "$HOME")))


@robot_bp.route("/file", methods=["GET"])
@api_guard()
def file_route(sid):
    data = read_file(sid, path=request.args.get("path", ""))
    return Response(data["content"], status=200, content_type=data["content_type"])
