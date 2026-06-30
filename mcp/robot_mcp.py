#!/usr/bin/env python3
"""Read-only/draft-only MCP server for ABB RWS modules.

The server never writes to the robot controller. It can read through the local
Flask proxy and create local drafts that the browser UI can load and push.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request


API_BASE = os.environ.get("ROBOT_UI_URL", "http://127.0.0.1:8080").rstrip("/")
SESSION_ID = os.environ.get("RWS_SESSION_ID", "default")


TOOLS = [
    {
        "name": "robot_list_tasks",
        "description": "List RAPID tasks and modules from the connected robot via the local UI backend.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "robot_read_module",
        "description": "Read a RAPID module from the connected robot. This is read-only.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "module": {"type": "string"},
            },
            "required": ["task", "module"],
            "additionalProperties": False,
        },
    },
    {
        "name": "robot_write_draft",
        "description": "Create or replace a local draft for a RAPID module. Does not write to the robot.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "module": {"type": "string"},
                "content": {"type": "string"},
            },
            "required": ["task", "module", "content"],
            "additionalProperties": False,
        },
    },
    {
        "name": "robot_read_draft",
        "description": "Read a local RAPID module draft.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "module": {"type": "string"},
            },
            "required": ["task", "module"],
            "additionalProperties": False,
        },
    },
    {
        "name": "robot_diff_draft",
        "description": "Show a unified diff between the robot module and its local draft.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "module": {"type": "string"},
            },
            "required": ["task", "module"],
            "additionalProperties": False,
        },
    },
    {
        "name": "robot_clear_draft",
        "description": "Delete a local RAPID module draft. Does not touch the robot.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "module": {"type": "string"},
            },
            "required": ["task", "module"],
            "additionalProperties": False,
        },
    },
]


def _query(params):
    return urllib.parse.urlencode(params)


def _request(method, path, body=None, content_type="application/json"):
    url = f"{API_BASE}{path}"
    data = None
    headers = {"X-Session-Id": SESSION_ID}
    if body is not None:
        if content_type == "application/json":
            data = json.dumps(body).encode("utf-8")
        else:
            data = str(body).encode("utf-8")
        headers["Content-Type"] = content_type

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            text = resp.read().decode("utf-8")
            return resp.status, text
    except urllib.error.HTTPError as exc:
        text = exc.read().decode("utf-8", errors="replace")
        return exc.code, text


def _json_request(method, path, body=None):
    status, text = _request(method, path, body=body)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        data = {"raw": text}
    if status >= 400:
        raise RuntimeError(data.get("error") or data.get("raw") or f"HTTP {status}")
    return data


def _text_request(method, path, body=None):
    status, text = _request(
        method,
        path,
        body=body,
        content_type="text/plain; charset=utf-8" if body is not None else "application/json",
    )
    if status >= 400:
        try:
            error = json.loads(text).get("error")
        except json.JSONDecodeError:
            error = text
        raise RuntimeError(error or f"HTTP {status}")
    return text


def _tool_result(text):
    return {"content": [{"type": "text", "text": text}]}


def call_tool(name, args):
    args = args or {}
    if name == "robot_list_tasks":
        data = _json_request("GET", "/api/rapid/tasks")
        return _tool_result(json.dumps(data.get("tasks", []), indent=2))

    if name == "robot_read_module":
        query = _query({"task": args["task"], "module": args["module"]})
        return _tool_result(_text_request("GET", f"/api/rapid/module?{query}"))

    if name == "robot_write_draft":
        query = _query({"task": args["task"], "module": args["module"]})
        status, text = _request(
            "PUT",
            f"/api/draft?{query}",
            body=args["content"],
            content_type="text/plain; charset=utf-8",
        )
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            data = {"raw": text}
        if status >= 400:
            raise RuntimeError(data.get("error") or data.get("raw") or f"HTTP {status}")
        return _tool_result(json.dumps(data, indent=2))

    if name == "robot_read_draft":
        query = _query({"task": args["task"], "module": args["module"]})
        return _tool_result(_text_request("GET", f"/api/draft?{query}"))

    if name == "robot_diff_draft":
        query = _query({"task": args["task"], "module": args["module"]})
        return _tool_result(_text_request("GET", f"/api/draft/diff?{query}"))

    if name == "robot_clear_draft":
        query = _query({"task": args["task"], "module": args["module"]})
        data = _json_request("DELETE", f"/api/draft?{query}")
        return _tool_result(json.dumps(data, indent=2))

    raise RuntimeError(f"unknown tool: {name}")


def handle(request):
    method = request.get("method")
    req_id = request.get("id")

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "robot-rws-drafts", "version": "0.1.0"},
            },
        }

    if method == "notifications/initialized":
        return None

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        params = request.get("params", {})
        try:
            result = call_tool(params.get("name"), params.get("arguments"))
            return {"jsonrpc": "2.0", "id": req_id, "result": result}
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32000, "message": str(exc)},
            }

    if req_id is None:
        return None

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"method not found: {method}"},
    }


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        response = handle(json.loads(line))
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
