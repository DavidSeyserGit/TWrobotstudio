"""Local draft endpoints for agent-proposed RAPID edits."""

import difflib

from flask import Blueprint, jsonify, request, Response

from backend.draft_service import (
    DraftError,
    delete_draft,
    list_drafts,
    read_draft,
    write_draft,
)
from backend.routes.rapid import read_module_source
from backend.rws_client import RWSClientError

drafts_bp = Blueprint("drafts", __name__, url_prefix="/api")


def _session_id():
    return request.headers.get("X-Session-Id", "default")


@drafts_bp.route("/drafts", methods=["GET"])
def drafts():
    """List all local drafts."""
    return jsonify({"ok": True, "drafts": list_drafts()})


@drafts_bp.route("/draft", methods=["GET"])
def get_draft():
    """Return a local draft as plain text."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    try:
        content = read_draft(task, module)
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400

    if content is None:
        return jsonify({"error": "draft not found", "task": task, "module": module}), 404

    return Response(content, content_type="text/plain; charset=utf-8")


@drafts_bp.route("/draft", methods=["PUT"])
def put_draft():
    """Create or replace a local draft."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    content = request.get_data(as_text=True)
    try:
        path = write_draft(task, module, content)
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400

    return jsonify({"ok": True, "path": str(path)})


@drafts_bp.route("/draft", methods=["DELETE"])
def remove_draft():
    """Delete a local draft."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    try:
        delete_draft(task, module)
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400

    return jsonify({"ok": True})


@drafts_bp.route("/draft/diff", methods=["GET"])
def diff_draft():
    """Return a unified diff between controller source and a local draft."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    try:
        draft = read_draft(task, module)
    except DraftError as exc:
        return jsonify({"error": str(exc)}), 400

    if draft is None:
        return jsonify({"error": "draft not found", "task": task, "module": module}), 404

    try:
        source = read_module_source(task, module, _session_id())["content"].decode("utf-8")
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502
    except FileNotFoundError:
        return jsonify({"error": "module not found", "task": task, "module": module}), 404

    diff = "".join(difflib.unified_diff(
        source.splitlines(keepends=True),
        draft.splitlines(keepends=True),
        fromfile=f"controller/{task}/{module}.mod",
        tofile=f"draft/{task}/{module}.mod",
    ))
    return Response(diff, content_type="text/plain; charset=utf-8")
