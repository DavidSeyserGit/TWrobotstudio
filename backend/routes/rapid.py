"""RAPID task / module endpoints."""

import difflib
import urllib.parse
from html.parser import HTMLParser

from flask import Blueprint, current_app, request, jsonify, Response

from backend.rws_client import request as rws_request, RWSClientError
from backend.program_service import PushError, push_module
from backend.robot_service import (
    RobotServiceError,
    list_tasks as service_list_tasks,
    module_candidates as _module_candidates,
    read_module_source,
    read_rapid_symbol,
)

rapid_bp = Blueprint("rapid", __name__, url_prefix="/api")


def _session_id():
    return request.headers.get("X-Session-Id", "default")


def _log(msg):
    current_app.logger.debug("[RAPID] %s", msg)


def _extract_state(body):
    """Return the _state resources from a RWS JSON body."""
    return body.get("_embedded", {}).get("_state", body.get("_state", []))


class _StatusParser(HTMLParser):
    """Extract compact status information from RWS XHTML error responses."""

    def __init__(self):
        super().__init__()
        self._current_class = None
        self.code = None
        self.message = None

    def handle_starttag(self, tag, attrs):
        if tag != "span":
            return
        attrs_by_name = dict(attrs)
        css_class = attrs_by_name.get("class")
        if css_class in {"code", "msg"}:
            self._current_class = css_class

    def handle_endtag(self, tag):
        if tag == "span":
            self._current_class = None

    def handle_data(self, data):
        text = data.strip()
        if not text:
            return
        if self._current_class == "code":
            self.code = text
        elif self._current_class == "msg":
            self.message = text


def _response_summary(resp, limit=300):
    """Return a compact, useful summary for RWS responses."""
    parser = _StatusParser()
    parser.feed(resp.text)
    return {
        "status": resp.status_code,
        "code": parser.code,
        "message": parser.message,
        "preview": resp.text[:limit],
    }


@rapid_bp.route("/rapid/tasks", methods=["GET"])
def tasks():
    """Return all RAPID tasks with their loaded modules."""
    try:
        result = service_list_tasks(_session_id())
    except RobotServiceError as exc:
        return jsonify({
            "error": exc.message,
            "status": exc.status,
            "preview": exc.preview,
        }), exc.status
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502

    return jsonify({"ok": True, "tasks": result})


@rapid_bp.route("/rapid/symbol", methods=["GET"])
def rapid_symbol():
    """Return a live RAPID symbol/variable value from controller memory."""
    task = request.args.get("task", "T_ROB1")
    module = request.args.get("module", "")
    symbol = request.args.get("symbol", "")
    if not task or not symbol:
        return jsonify({"error": "task and symbol are required"}), 400
    try:
        data = read_rapid_symbol(_session_id(), task=task, module=module, symbol=symbol)
        return jsonify({"ok": True, **data})
    except RobotServiceError as exc:
        return jsonify({"error": exc.message, "status": exc.status}), exc.status
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502


def _controller_file_path(file_service_path):
    """Convert a fileservice URL path to the controller file path form."""
    prefix = "/fileservice/"
    if file_service_path.startswith(prefix):
        return file_service_path[len(prefix):]
    return file_service_path


def _request_mastership(session_id):
    """Best-effort RAPID mastership request before changing loaded program state."""
    try:
        resp = rws_request(
            "POST",
            "/rw/mastership?action=request",
            session_id,
            data={"resource": "rapid"},
        )
        summary = _response_summary(resp)
        _log(
            "mastership request -> "
            f"{summary['status']} code={summary['code']} msg={summary['message']!r}"
        )
        return resp.status_code < 400
    except Exception as exc:
        _log(f"mastership request failed: {exc}")
        return False


def _release_mastership(session_id):
    """Best-effort RAPID mastership release."""
    try:
        resp = rws_request(
            "POST",
            "/rw/mastership?action=release",
            session_id,
            data={"resource": "rapid"},
        )
        summary = _response_summary(resp)
        _log(
            "mastership release -> "
            f"{summary['status']} code={summary['code']} msg={summary['message']!r}"
        )
    except Exception as exc:
        _log(f"mastership release failed: {exc}")


def _reload_module_from_file(task, module, file_service_path, session_id):
    """Try known RWS action shapes for loading a saved module into RAPID memory."""
    encoded_task = urllib.parse.quote(task, safe="")
    controller_path = _controller_file_path(file_service_path)
    module_file = controller_path.rsplit("/", 1)[-1]
    path_forms = [
        controller_path,
        f"/{controller_path}",
        controller_path.replace("$HOME/", "HOME:"),
        controller_path.replace("$HOME", "HOME:"),
        controller_path.replace("$HOME", "/HOME"),
        f"HOME:{module_file}",
    ]
    unique_path_forms = list(dict.fromkeys(path_forms))

    endpoint = f"/rw/rapid/tasks/{encoded_task}?action=loadmod"
    field_sets = [
        {"modulepath": file_path, "replace": "true"}
        for file_path in unique_path_forms
    ]

    attempts = []
    _request_mastership(session_id)
    try:
        for fields in field_sets:
            try:
                resp = rws_request("POST", endpoint, session_id, data=fields)
                summary = _response_summary(resp)
                attempt = {
                    "endpoint": endpoint,
                    "fields": fields,
                    **summary,
                }
                attempts.append(attempt)
                _log(
                    "module reload "
                    f"{endpoint} fields={fields} -> "
                    f"{summary['status']} "
                    f"code={summary['code']} msg={summary['message']!r}"
                )
                if resp.status_code < 400:
                    return {"ok": True, "attempt": attempt, "attempts": attempts}
            except Exception as exc:
                attempt = {"endpoint": endpoint, "fields": fields, "error": str(exc)}
                attempts.append(attempt)
                _log(f"module reload {endpoint} fields={fields} failed: {exc}")
    finally:
        _release_mastership(session_id)

    return {
        "ok": False,
        "error": attempts[-1] if attempts else None,
        "attempts": attempts,
    }


@rapid_bp.route("/rapid/module", methods=["GET"])
def module_content():
    """Return the source code of a RAPID module."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400

    try:
        source = read_module_source(task, module, _session_id())
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502
    except FileNotFoundError:
        return jsonify({"error": "module not found", "task": task, "module": module}), 404

    response = Response(
        source["content"],
        status=200,
        content_type="text/plain; charset=utf-8",
    )
    response.headers["X-Module-Path"] = source["path"]
    return response


@rapid_bp.route("/rapid/module/diff", methods=["POST"])
def module_diff():
    """Return a diff between controller source and provided editor content."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400

    edited = request.get_data(as_text=True)
    try:
        source = read_module_source(task, module, _session_id())["content"].decode("utf-8")
    except RWSClientError as exc:
        return jsonify({"error": str(exc)}), 502
    except FileNotFoundError:
        return jsonify({"error": "module not found", "task": task, "module": module}), 404

    diff = "".join(difflib.unified_diff(
        source.splitlines(keepends=True),
        edited.splitlines(keepends=True),
        fromfile=f"controller/{task}/{module}.mod",
        tofile=f"editor/{task}/{module}.mod",
    ))
    return Response(diff, content_type="text/plain; charset=utf-8")


@rapid_bp.route("/rapid/module", methods=["PUT"])
def save_module_content():
    """Write RAPID module source back to the controller filesystem."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400

    content = request.get_data()
    if content is None:
        return jsonify({"error": "module content is required"}), 400

    last_error = None
    for path in _module_candidates(task, module):
        try:
            exists_resp = rws_request("GET", path, _session_id())
            _log(f"module save probe {path} -> {exists_resp.status_code}")
            if exists_resp.status_code >= 400:
                continue

            save_resp = rws_request(
                "PUT",
                path,
                _session_id(),
                data=content,
                headers={"Content-Type": "text/plain; charset=utf-8"},
            )
            save_summary = _response_summary(save_resp)
            _log(
                "module save "
                f"{path} -> {save_summary['status']} "
                f"code={save_summary['code']} msg={save_summary['message']!r}"
            )
            if save_resp.status_code < 400:
                reload_result = _reload_module_from_file(task, module, path, _session_id())
                return jsonify({
                    "ok": True,
                    "path": path,
                    "loaded": reload_result["ok"],
                    "reload": reload_result,
                })

            last_error = {
                **save_summary,
                "path": path,
            }
        except RWSClientError as exc:
            return jsonify({"error": str(exc)}), 502
        except Exception as exc:
            last_error = {"error": str(exc), "path": path}
            _log(f"module save {path} failed: {exc}")

    return jsonify({
        "error": "failed to save module",
        "task": task,
        "module": module,
        "detail": last_error,
    }), 502


@rapid_bp.route("/rapid/push", methods=["POST"])
def push_module_route():
    """Upload editor content as a module, load it into a task, set PP to main."""
    task = request.args.get("task", "")
    module = request.args.get("module", "")
    pp_main = request.args.get("pp", "main") == "main"
    if not task or not module:
        return jsonify({"error": "task and module are required"}), 400
    content = request.get_data()
    if not content:
        return jsonify({"error": "module content is required"}), 400

    try:
        return jsonify(push_module(task, module, content, _session_id(), set_pp_main=pp_main))
    except PushError as exc:
        _log(f"push {task}/{module} failed at {exc.step}: {exc.message}")
        return jsonify(exc.to_dict()), 409
    except RWSClientError as exc:
        return jsonify({"step": "connect", "error": str(exc)}), 502
