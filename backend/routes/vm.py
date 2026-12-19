"""Local-only VMware setup and lifecycle endpoints."""

from functools import wraps

from flask import Blueprint, jsonify, request

from backend.discovery_service import discover_vmware
from backend.routes import api_guard
from backend.vm_diagnostics import run_preflight
from backend.vm_service import get_status, start_vm, stop_vm, update_config

vm_bp = Blueprint("vm", __name__, url_prefix="/api/vm")
LOOPBACK = {"127.0.0.1", "::1"}


def local_only(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if request.remote_addr not in LOOPBACK:
            return jsonify({"error": "VM controls are only available from this computer"}), 403
        return fn(*args, **kwargs)
    return wrapper


@vm_bp.route("/status", methods=["GET"])
@local_only
@api_guard(auth=False)
def vm_status(_sid):
    return jsonify(get_status())


@vm_bp.route("/config", methods=["GET", "PUT"])
@local_only
@api_guard(auth=False)
def vm_config(_sid):
    if request.method == "PUT":
        return jsonify(update_config(request.get_json(force=True, silent=True) or {}))
    return jsonify(get_status())


@vm_bp.route("/start", methods=["POST"])
@local_only
@api_guard(auth=False)
def vm_start(_sid):
    return jsonify(start_vm())


@vm_bp.route("/stop", methods=["POST"])
@local_only
@api_guard(auth=False)
def vm_stop(_sid):
    return jsonify(stop_vm())


@vm_bp.route("/diagnose", methods=["POST"])
@local_only
@api_guard(auth=False)
def vm_diagnose(_sid):
    payload = request.get_json(force=True, silent=True) or {}
    if not isinstance(payload, dict):
        payload = {}
    overrides = payload.get("config") if isinstance(payload.get("config"), dict) else None
    username = str(payload.get("username") or "Default User")
    password = str(payload.get("password") or "robotics")
    return jsonify(run_preflight(overrides, username=username, password=password))


@vm_bp.route("/discover", methods=["GET"])
@local_only
@api_guard(auth=False)
def vm_discover(_sid):
    return jsonify(discover_vmware())
