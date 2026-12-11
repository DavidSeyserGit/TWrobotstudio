"""Shared high-level RWS read/query operations used by routes and the MCP server.

All robot HTTP traffic goes through backend.rws_client and all response parsing
through backend.parsers.
"""

import difflib
import logging
import urllib.parse

from backend.parsers import (
    DirectoryListingParser,
    extract_state,
    parse_elog,
    parse_jointtarget,
    parse_json_listing,
    parse_robtarget,
    parse_rws_status,
    parse_symbol_value,
)
from backend.rws_client import RWSClientError, request as rws_request

logger = logging.getLogger(__name__)


class RobotServiceError(Exception):
    """Structured error from a controller query (HTTP >= 400 or missing item)."""

    def __init__(self, message, status=502, code=None, preview=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.preview = preview


def _raise_http(resp, default_message):
    summary = parse_rws_status(resp)
    msg = summary.get("message") or default_message
    raise RobotServiceError(
        msg,
        status=resp.status_code,
        code=summary.get("code"),
        preview=(resp.text or "")[:500],
    )


def get_system_info(session_id="default"):
    """Return parsed controller system info from /rw/system?json=1."""
    resp = rws_request("GET", "/rw/system?json=1", session_id)
    if resp.status_code >= 400:
        _raise_http(resp, f"failed to read system info (HTTP {resp.status_code})")
    info = {}
    try:
        body = resp.json()
        info["title"] = body.get("_title", "")
        states = extract_state(body)
        if states:
            info.update(states[0])
    except Exception:
        info["status_text"] = (resp.text or "")[:200]
    return info


def _load_task_modules(task_name, session_id):
    """Load modules scoped strictly to `task_name` (never falling back to taskless /modules)."""
    encoded = urllib.parse.quote(task_name, safe="")

    try:
        detail_resp = rws_request("GET", f"/rw/rapid/tasks/{encoded}?json=1", session_id)
        if detail_resp.status_code < 400:
            body = detail_resp.json()
            modules_link = body.get("_links", {}).get("modules", {}).get("href")
            if modules_link:
                sep = "&" if "?" in modules_link else "?"
                href = modules_link if "json=1" in modules_link else f"{modules_link}{sep}json=1"
                mod_resp = rws_request("GET", href, session_id)
                if mod_resp.status_code < 400:
                    return extract_state(mod_resp.json())
            if "modules" in body.get("_embedded", {}):
                return body["_embedded"]["modules"].get("_state", [])
    except Exception as exc:
        logger.debug("[RAPID] task detail failed for %s: %s", task_name, exc)

    paths = [
        f"/rw/rapid/tasks/{encoded}/modules?json=1",
        f"/rw/rapid/modules?task={encoded}&json=1",
        f"/rw/rapid/modules?json=1&task={encoded}",
        f"/rw/rapid/tasks/{encoded}/module?json=1",
    ]
    for path in paths:
        try:
            resp = rws_request("GET", path, session_id)
            if resp.status_code < 400:
                return extract_state(resp.json())
        except Exception as exc:
            logger.debug("[RAPID] modules %s failed: %s", path, exc)

    return []


def list_tasks(session_id="default"):
    """Return all RAPID tasks with their loaded modules."""
    tasks_resp = rws_request("GET", "/rw/rapid/tasks?json=1", session_id)
    if tasks_resp.status_code >= 400:
        _raise_http(tasks_resp, "failed to read tasks")

    try:
        tasks = extract_state(tasks_resp.json())
    except Exception:
        tasks = []

    result = []
    for task in tasks:
        task_name = task.get("name") or task.get("_title")
        if not task_name:
            continue
        entry = {
            "name": task_name,
            "type": task.get("type", "normal"),
            "state": task.get("taskstate"),
            "modules": [],
        }
        for mod in _load_task_modules(task_name, session_id):
            mod_name = mod.get("name") or mod.get("_title")
            if mod_name:
                entry["modules"].append({
                    "name": mod_name,
                    "type": mod.get("type", "ProgMod"),
                })
        result.append(entry)
    return result


def module_candidates(task, module):
    """Return likely fileservice paths for a RAPID module."""
    return [
        f"/fileservice/$HOME/{module}.mod",
        f"/fileservice/$HOME/{module}.MOD",
        f"/fileservice/$HOME/{task}/{module}.mod",
        f"/fileservice/$HOME/{task}/{module}.MOD",
        f"/fileservice/$HOME/{module}.sys",
    ]


def read_module_source(task, module, session_id="default"):
    """Read RAPID module source bytes from the controller filesystem."""
    for path in module_candidates(task, module):
        try:
            resp = rws_request("GET", path, session_id)
            logger.debug("[RAPID] module %s -> %s len=%d", path, resp.status_code, len(resp.content))
            if resp.status_code < 400:
                return {"content": resp.content, "path": path}
        except RWSClientError:
            raise
        except Exception as exc:
            logger.debug("[RAPID] module %s failed: %s", path, exc)
    raise FileNotFoundError(module)


def diff_module_source(task, module, new_content, session_id="default", to_label="draft"):
    """Return a unified diff between the controller module and `new_content`."""
    source = read_module_source(task, module, session_id)["content"].decode("utf-8", errors="replace")
    return "".join(difflib.unified_diff(
        source.splitlines(keepends=True),
        (new_content or "").splitlines(keepends=True),
        fromfile=f"controller/{task}/{module}.mod",
        tofile=f"{to_label}/{task}/{module}.mod",
    ))


def read_robot_position(session_id="default", mechunit="ROB_1", tool=None, wobj=None, coordinate=None):
    """Read live joint angles (deg) and Cartesian TCP pose (mm, quat) from the controller."""
    unit = urllib.parse.quote(mechunit or "ROB_1", safe="")
    joints_resp = rws_request("GET", f"/rw/motionsystem/mechunits/{unit}/jointtarget?json=1", session_id)
    if joints_resp.status_code >= 400:
        _raise_http(joints_resp, f"failed to read jointtarget for {mechunit}")
    joints_data = parse_jointtarget(joints_resp.json())

    params = {"json": "1"}
    if tool:
        params["tool"] = tool
    if wobj:
        params["wobj"] = wobj
    if coordinate:
        params["coordinate"] = coordinate
    qs = urllib.parse.urlencode(params)
    cart_resp = rws_request("GET", f"/rw/motionsystem/mechunits/{unit}/robtarget?{qs}", session_id)
    cartesian_data = None
    if cart_resp.status_code < 400:
        try:
            cartesian_data = parse_robtarget(cart_resp.json())
        except Exception:
            cartesian_data = None

    return {
        "mechunit": mechunit or "ROB_1",
        "joints": joints_data["joints"] if joints_data else None,
        "jointtarget": joints_data,
        "cartesian": cartesian_data,
    }


def read_rapid_symbol(session_id="default", task="T_ROB1", module="", symbol=""):
    """Read a live RAPID variable / PERS / CONST value from controller memory."""
    if not task or not symbol:
        raise ValueError("task and symbol are required")
    enc_task = urllib.parse.quote(task, safe="")
    enc_sym = urllib.parse.quote(symbol, safe="")
    if module:
        enc_mod = urllib.parse.quote(module, safe="")
        url = f"/rw/rapid/symbol/data/RAPID/{enc_task}/{enc_mod}/{enc_sym}?json=1"
    else:
        url = f"/rw/rapid/symbol/data/RAPID/{enc_task}/{enc_sym}?json=1"

    resp = rws_request("GET", url, session_id)
    if resp.status_code >= 400:
        _raise_http(resp, f"failed to read symbol {task}/{module}/{symbol}")
    parsed = parse_symbol_value(resp.json())
    if parsed is None:
        raise RobotServiceError(f"symbol {symbol} returned no value", status=404)
    return {
        "task": task,
        "module": module or None,
        "symbol": symbol,
        **parsed,
    }


def read_event_log(session_id="default", domain=0, limit=20):
    """Read recent controller event log entries (domain 0 = all domains)."""
    dom = int(domain)
    resp = rws_request("GET", f"/rw/elog/{dom}?json=1", session_id)
    if resp.status_code >= 400:
        _raise_http(resp, f"failed to read event log domain {dom}")
    return {
        "domain": dom,
        "entries": parse_elog(resp.json(), limit=limit),
    }


def list_files(session_id="default", path="$HOME"):
    """List files/directories on the controller under `path`."""
    clean = (path or "$HOME").strip("/") or "$HOME"
    url_path = f"/fileservice/{clean}/"
    resp = rws_request("GET", url_path, session_id)

    try:
        json_resp = rws_request("GET", f"{url_path}?json=1", session_id)
        if json_resp.status_code < 400:
            entries = parse_json_listing(json_resp.json(), url_path)
            if entries:
                return {"path": clean, "entries": entries, "format": "json"}
    except Exception as exc:
        logger.debug("[RWS] JSON listing failed for %s: %s", url_path, exc)

    parser = DirectoryListingParser()
    parser.feed(resp.text or "")
    entries = [
        {
            "name": e["name"],
            "path": urllib.parse.urljoin(url_path, e["href"]),
            "is_dir": e["href"].endswith("/"),
        }
        for e in parser.entries
    ]
    if not entries and resp.status_code >= 400:
        _raise_http(resp, "directory listing failed")
    return {"path": clean, "entries": entries, "format": "html"}


def read_file(session_id="default", path=""):
    """Read raw bytes and content-type of a file on the controller."""
    if not path:
        raise ValueError("path is required")
    url_path = path if path.startswith("/fileservice/") else f"/fileservice/{path.lstrip('/')}"
    resp = rws_request("GET", url_path, session_id)
    if resp.status_code >= 400:
        _raise_http(resp, f"failed to read file {path}")
    return {
        "path": url_path,
        "content": resp.content,
        "content_type": resp.headers.get("Content-Type", "application/octet-stream"),
    }
