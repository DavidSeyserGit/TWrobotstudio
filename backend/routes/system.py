"""System information endpoints."""

from flask import Blueprint, request, Response, jsonify

from backend.rws_client import request as rws_request, RWSClientError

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
