"""Virtual IRC5 controller management, compressed snapshots, and RWS WebSocket/SSE stream routes."""

from flask import Blueprint, Response, jsonify, request

from backend.routes import api_guard, session_id
from backend.vc_service import (
    reset_vc,
    vc_export_snapshot,
    vc_import_snapshot,
    vc_info,
    vc_jog,
    vc_set_input,
    vc_set_model,
    vc_set_opmode,
    vc_set_safety,
    vc_set_time_scale,
    vc_telemetry,
)
from backend.ws_bridge import create_rws_subscription, serve_ws_subscription, sse_event_generator

vc_bp = Blueprint("vc", __name__)


@vc_bp.route("/api/vc/info", methods=["GET"])
@api_guard(auth=False)
def api_vc_info(_sid):
    return jsonify(vc_info())


@vc_bp.route("/api/vc/telemetry", methods=["GET"])
@api_guard()
def api_vc_telemetry(_sid):
    return jsonify(vc_telemetry())


@vc_bp.route("/api/vc/opmode", methods=["POST"])
@api_guard()
def api_vc_opmode(_sid):
    data = request.get_json(silent=True) or {}
    return jsonify(vc_set_opmode(data.get("mode", "AUTO")))


@vc_bp.route("/api/vc/safety", methods=["POST"])
@api_guard()
def api_vc_safety(_sid):
    data = request.get_json(silent=True) or {}
    return jsonify(vc_set_safety(data.get("state", "ok")))


@vc_bp.route("/api/vc/input", methods=["POST"])
@api_guard()
def api_vc_input(_sid):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "signal name is required"}), 400
    return jsonify(vc_set_input(name, float(data.get("value", 0))))


@vc_bp.route("/api/vc/jog", methods=["POST"])
@api_guard()
def api_vc_jog(_sid):
    data = request.get_json(silent=True) or {}
    return jsonify(vc_jog(data.get("mode", "joint"), data.get("deltas") or []))


@vc_bp.route("/api/vc/model", methods=["POST"])
@api_guard()
def api_vc_model(_sid):
    data = request.get_json(silent=True) or {}
    return jsonify(vc_set_model(data.get("model", "IRB_2400_16")))


@vc_bp.route("/api/vc/timescale", methods=["POST"])
@api_guard()
def api_vc_timescale(_sid):
    data = request.get_json(silent=True) or {}
    return jsonify(vc_set_time_scale(float(data.get("scale", 1.0))))


@vc_bp.route("/api/vc/reset", methods=["POST"])
@api_guard()
def api_vc_reset(_sid):
    data = request.get_json(silent=True) or {}
    reset_vc(model=data.get("model"))
    return jsonify({"ok": True, "telemetry": vc_telemetry()})


@vc_bp.route("/api/vc/snapshot", methods=["GET"])
@api_guard()
def api_vc_export_snapshot(_sid):
    blob = vc_export_snapshot()
    return Response(
        blob,
        mimetype="application/octet-stream",
        headers={"Content-Disposition": 'attachment; filename="controller.irc5vc"'},
    )


@vc_bp.route("/api/vc/snapshot", methods=["POST"])
@api_guard()
def api_vc_import_snapshot(_sid):
    raw = request.get_data()
    if not raw:
        return jsonify({"error": "empty snapshot body"}), 400
    return jsonify(vc_import_snapshot(raw))


@vc_bp.route("/api/robot/subscription", methods=["POST"])
@api_guard()
def api_robot_subscription(sid):
    data = request.get_json(silent=True) or {}
    return jsonify(create_rws_subscription(sid, data.get("resources")))


@vc_bp.route("/api/robot/ws", methods=["GET"], websocket=True)
def api_robot_ws():
    sid = request.args.get("sid") or session_id()
    if serve_ws_subscription(request.environ, sid):
        return Response("", status=101)
    return jsonify({"error": "WebSocket upgrade required (use /api/robot/stream for SSE)"}), 426


@vc_bp.route("/api/robot/stream", methods=["GET"])
def api_robot_stream():
    sid = request.args.get("sid") or session_id()
    return Response(
        sse_event_generator(sid),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
