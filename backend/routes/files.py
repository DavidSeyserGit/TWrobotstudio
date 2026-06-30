"""Filesystem endpoints."""

import urllib.parse

from flask import Blueprint, current_app, request, jsonify, Response

from backend.parsers import DirectoryListingParser, parse_json_listing
from backend.rws_client import request as rws_request, RWSClientError

files_bp = Blueprint("files", __name__, url_prefix="/api")


def _session_id():
    return request.headers.get("X-Session-Id", "default")


def _log(msg):
    current_app.logger.debug("[RWS] %s", msg)


@files_bp.route("/files", methods=["GET"])
def list_files():
    path = request.args.get("path", "$HOME").strip("/") or "$HOME"
    url_path = f"/fileservice/{path}/"

    try:
        resp = rws_request("GET", url_path, _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    _log(f"LIST {url_path} -> status={resp.status_code} content-type={resp.headers.get('Content-Type')} len={len(resp.text)}")
    _log(f"PREVIEW: {resp.text[:400]!r}")

    # Some RWS versions support JSON listing via ?json=1.
    try:
        json_resp = rws_request("GET", f"{url_path}?json=1", _session_id())
        if json_resp.status_code < 400:
            entries = parse_json_listing(json_resp.json(), url_path)
            if entries:
                return jsonify({"path": path, "entries": entries, "format": "json"})
    except Exception as exc:
        _log(f"JSON listing failed: {exc}")

    # Fall back to HTML parsing.
    parser = DirectoryListingParser()
    parser.feed(resp.text)

    entries = []
    for e in parser.entries:
        full_path = urllib.parse.urljoin(url_path, e["href"])
        entries.append({
            "name": e["name"],
            "path": full_path,
            "is_dir": e["href"].endswith("/"),
        })

    if not entries and resp.status_code >= 400:
        return jsonify({
            "error": "directory listing failed",
            "status": resp.status_code,
            "preview": resp.text[:500],
        }), resp.status_code

    return jsonify({"path": path, "entries": entries, "format": "html"})


@files_bp.route("/file", methods=["GET"])
def get_file():
    path = request.args.get("path", "")
    if not path:
        return jsonify({"error": "path is required"}), 400

    try:
        resp = rws_request("GET", path, _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    content_type = resp.headers.get("Content-Type", "application/octet-stream")
    return Response(resp.content, status=resp.status_code, content_type=content_type)
