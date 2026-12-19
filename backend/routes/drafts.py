"""Local draft endpoints for agent-proposed RAPID edits."""

from flask import Blueprint, Response, jsonify, request

from backend.draft_service import DraftError, delete_draft, list_drafts, read_draft, write_draft
from backend.robot_service import diff_module_source
from backend.routes import api_guard

drafts_bp = Blueprint("drafts", __name__, url_prefix="/api")


@drafts_bp.route("/drafts", methods=["GET"])
def drafts():
    return jsonify({"ok": True, "drafts": list_drafts()})


@drafts_bp.route("/draft", methods=["GET", "PUT", "DELETE"])
def draft_item():
    task, module = request.args.get("task", ""), request.args.get("module", "")
    try:
        if request.method == "GET":
            content = read_draft(task, module)
            if content is None:
                return jsonify({"error": "draft not found", "task": task, "module": module}), 404
            return Response(content, content_type="text/plain; charset=utf-8")
        if request.method == "PUT":
            path = write_draft(task, module, request.get_data(as_text=True))
            return jsonify({"ok": True, "path": str(path)})
        delete_draft(task, module)
        return jsonify({"ok": True})
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400


@drafts_bp.route("/draft/diff", methods=["GET"])
@api_guard(auth=False)
def diff_draft(sid):
    task, module = request.args.get("task", ""), request.args.get("module", "")
    try:
        draft = read_draft(task, module)
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400
    if draft is None:
        return jsonify({"error": "draft not found", "task": task, "module": module}), 404
    diff = diff_module_source(task, module, draft, sid, to_label="draft")
    return Response(diff, content_type="text/plain; charset=utf-8")
