"""RAPID task, module, symbol, and push endpoints."""

from flask import Blueprint, Response, jsonify, request

from backend.robot_service import (
    list_rapid_symbols,
    list_tasks,
    push_module,
    read_module_source,
    read_rapid_symbol,
    write_rapid_symbol,
)
from backend.routes import api_guard

rapid_bp = Blueprint("rapid", __name__, url_prefix="/api")


@rapid_bp.route("/rapid/tasks", methods=["GET"])
@api_guard(auth=False)
def tasks_route(sid):
    return jsonify({"ok": True, "tasks": list_tasks(sid)})


@rapid_bp.route("/rapid/module", methods=["GET"])
@api_guard(auth=False)
def read_module_route(sid):
    task, module = request.args.get("task", ""), request.args.get("module", "")
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400
    source = read_module_source(task, module, sid)
    resp = Response(source["content"], status=200, content_type="text/plain; charset=utf-8")
    resp.headers["X-Module-Path"] = source["path"]
    return resp


@rapid_bp.route("/rapid/module", methods=["PUT"])
@rapid_bp.route("/rapid/push", methods=["POST"])
@api_guard(auth=False, conflict_on_error=True)
def push_module_route(sid):
    """Upload a RAPID module, load (replace) into `task`, and optionally reset PP to main."""
    task, module = request.args.get("task", ""), request.args.get("module", "")
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400
    content = request.get_data()
    if not content:
        return jsonify({"error": "module content is required"}), 400
    default_pp = "keep" if request.method == "PUT" else "main"
    pp_main = request.args.get("pp", default_pp) == "main"
    return jsonify(push_module(task, module, content, sid, set_pp_main=pp_main))


@rapid_bp.route("/rapid/symbols", methods=["GET"])
@api_guard()
def rapid_symbols_route(sid):
    task = request.args.get("task", "T_ROB1")
    module = request.args.get("module", "")
    include_const = request.args.get("const", "0") in ("1", "true", "yes")
    return jsonify({"ok": True, **list_rapid_symbols(sid, task=task, module=module, include_const=include_const)})


@rapid_bp.route("/rapid/symbol", methods=["GET"])
@api_guard(auth=False)
def rapid_symbol_get_route(sid):
    task = request.args.get("task", "T_ROB1")
    module = request.args.get("module", "")
    symbol = request.args.get("symbol", "")
    return jsonify({"ok": True, **read_rapid_symbol(sid, task=task, module=module, symbol=symbol)})


@rapid_bp.route("/rapid/symbol", methods=["POST"])
@api_guard(conflict_on_error=True)
def rapid_symbol_set_route(sid):
    p = request.get_json(silent=True) or {}
    return jsonify(write_rapid_symbol(
        sid,
        task=p.get("task") or "T_ROB1",
        module=p.get("module") or "",
        symbol=p.get("symbol") or "",
        value=p.get("value"),
    ))
