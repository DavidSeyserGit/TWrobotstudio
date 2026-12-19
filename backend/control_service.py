"""Controller execution control, live position, event log, I/O signals, and fileservice."""

import urllib.parse

from backend.parsers import (
    DirectoryListingParser,
    parse_elog,
    parse_io_signals,
    parse_jointtarget,
    parse_json_listing,
    parse_robtarget,
)
from backend.rws_client import RWSActionError, form_post, request as rws_request
from backend.rws_ops import (
    controller_state,
    execution_state,
    fail_rws,
    operating_mode,
    rapid_mastership,
    robot_state,
)


def start_execution(session_id="default", task="T_ROB1"):
    """Start RAPID execution from the current PP (AUTO + motors ON required)."""
    mode = operating_mode(session_id)
    if mode != "AUTO":
        raise RWSActionError(
            f"Cannot start remotely in {mode or 'unknown'} mode.",
            step="check", hint="Switch the controller key to AUTO before starting from this UI.", status=409,
        )
    ctrl = controller_state(session_id)
    if ctrl != "motoron":
        raise RWSActionError(
            f"Motors are not ON ({ctrl or 'unknown'}).",
            step="check", hint="Clear any safety stops and turn Motors ON before starting.", status=409,
        )
    if execution_state(session_id) == "running":
        raise RWSActionError("The program is already running.", step="check", status=409)

    resp, summary = form_post(
        "/rw/rapid/execution?action=start",
        session_id,
        {
            "regain": "continue", "execmode": "continue", "cycle": "once",
            "condition": "none", "stopatbp": "disabled", "alltaskbytsp": "true",
        },
    )
    if resp.status_code >= 400:
        fail_rws(resp, step="start", hint="Check the Event Log (e.g. set PP to Main or regain path).",
                 session_id=session_id, summary=summary)
    return {"ok": True, "action": "start", "state": robot_state(session_id, task)}


def stop_execution(session_id="default", task="T_ROB1"):
    """Stop RAPID execution immediately (no pre-checks that could delay stopping)."""
    resp, summary = form_post(
        "/rw/rapid/execution?action=stop", session_id, {"stopmode": "stop", "usetsp": "normal"}
    )
    if resp.status_code >= 400:
        fail_rws(resp, step="stop", session_id=session_id, summary=summary)
    return {"ok": True, "action": "stop", "state": robot_state(session_id, task)}


def reset_pp(session_id="default", task="T_ROB1"):
    """Move the Program Pointer to Main (refuses while running)."""
    if execution_state(session_id) == "running":
        raise RWSActionError(
            "The program is running.", step="check",
            hint="Stop execution first, then reset PP to Main.", status=409,
        )
    with rapid_mastership(session_id):
        resp, summary = form_post("/rw/rapid/execution?action=resetpp", session_id)
        if resp.status_code >= 400:
            fail_rws(resp, step="resetpp", hint="Check the Event Log (main may have syntax errors).",
                     session_id=session_id, summary=summary)
    return {"ok": True, "action": "resetpp", "state": robot_state(session_id, task)}


def set_speed_ratio(session_id="default", ratio=100, task="T_ROB1"):
    """Set the controller speed override percentage (0..100)."""
    try:
        val = int(ratio)
    except (TypeError, ValueError) as exc:
        raise RWSActionError("Speed ratio must be an integer between 0 and 100.", step="check", status=409) from exc
    if not 0 <= val <= 100:
        raise RWSActionError(f"Speed ratio {val}% is out of range (0-100).", step="check", status=409)

    resp, summary = form_post("/rw/panel/speedratio?action=setspeedratio", session_id, {"speed-ratio": str(val)})
    if resp.status_code >= 400:
        fail_rws(resp, step="speed", hint="Speed override requires remote write access.",
                 session_id=session_id, summary=summary)
    return {"ok": True, "action": "speed", "speedratio": val, "state": robot_state(session_id, task)}


def set_motors(session_id="default", state="", task="T_ROB1"):
    """Turn controller motors ON ('motoron') or OFF ('motoroff')."""
    target = (state or "").strip().lower()
    if target not in ("motoron", "motoroff"):
        raise RWSActionError("state must be 'motoron' or 'motoroff'.", step="check", status=409)
    if target == "motoron":
        mode = operating_mode(session_id)
        if mode != "AUTO":
            raise RWSActionError(
                f"Cannot turn motors ON remotely in {mode or 'unknown'} mode.",
                step="check",
                hint="Switch the controller to AUTO (or hold the FlexPendant enabling switch).",
                status=409,
            )

    resp, summary = form_post("/rw/panel/ctrlstate?action=setctrlstate", session_id, {"ctrl-state": target})
    if resp.status_code >= 400:
        fail_rws(resp, step="motors", hint="Check safety doors, E-stop, and operating mode.",
                 session_id=session_id, summary=summary)
    return {"ok": True, "action": "motors", "ctrlstate": target, "state": robot_state(session_id, task)}


def read_robot_position(session_id="default", mechunit="ROB_1", tool=None, wobj=None, coordinate=None):
    """Read live joint angles (deg) and Cartesian TCP pose (mm, quat)."""
    unit = urllib.parse.quote(mechunit or "ROB_1", safe="")
    j_resp = rws_request("GET", f"/rw/motionsystem/mechunits/{unit}/jointtarget?json=1", session_id)
    if j_resp.status_code >= 400:
        fail_rws(j_resp, f"failed to read jointtarget for {mechunit}")
    joints_data = parse_jointtarget(j_resp.json())

    params = {"json": "1"}
    for key, val in (("tool", tool), ("wobj", wobj), ("coordinate", coordinate)):
        if val:
            params[key] = val
    c_resp = rws_request(
        "GET", f"/rw/motionsystem/mechunits/{unit}/robtarget?{urllib.parse.urlencode(params)}", session_id
    )
    cartesian = None
    if c_resp.status_code < 400:
        try:
            cartesian = parse_robtarget(c_resp.json())
        except Exception:
            pass
    return {
        "mechunit": mechunit or "ROB_1",
        "joints": joints_data["joints"] if joints_data else None,
        "jointtarget": joints_data,
        "cartesian": cartesian,
    }


def read_event_log(session_id="default", domain=0, limit=20):
    """Read recent controller event log entries (domain 0 = all domains)."""
    dom = int(domain)
    resp = rws_request("GET", f"/rw/elog/{dom}?json=1", session_id)
    if resp.status_code >= 400:
        fail_rws(resp, f"failed to read event log domain {dom}")
    return {"domain": dom, "entries": parse_elog(resp.json(), limit=limit)}


def list_io_signals(session_id="default", signal_type=None, search=None):
    """Read controller I/O signals from /rw/iosystem/signals?json=1 with optional filtering."""
    resp = rws_request("GET", "/rw/iosystem/signals?json=1", session_id)
    if resp.status_code >= 400:
        fail_rws(resp, "failed to read I/O signals", session_id=session_id)
    signals = parse_io_signals(resp.json())
    total = len(signals)

    if signal_type:
        want = signal_type.strip().upper()
        groups = {"ANALOG": ("AI", "AO"), "DIGITAL": ("DI", "DO"), "GROUP": ("GI", "GO")}
        if want in groups:
            signals = [s for s in signals if s["type"] in groups[want]]
        elif want != "ALL":
            signals = [s for s in signals if s["type"] == want]

    if search:
        needle = search.strip().lower()
        signals = [
            s for s in signals
            if needle in s["name"].lower()
            or needle in (s.get("device") or "").lower()
            or needle in (s.get("category") or "").lower()
        ]
    return {"signals": signals, "total": total}


def set_io_signal(session_id="default", name="", value=""):
    """Set a controller I/O output signal via /rw/iosystem/signals/<name>?action=set."""
    clean = (name or "").strip()
    val_str = "" if value is None else str(value).strip()
    if not clean or not val_str:
        raise ValueError("signal name and value are required")
    enc = urllib.parse.quote(clean, safe="")
    resp, summary = form_post(f"/rw/iosystem/signals/{enc}?action=set", session_id, {"lvalue": val_str})
    if resp.status_code >= 400:
        fail_rws(resp, f"failed to set I/O signal {clean}",
                 hint="Only writable output signals (DO/AO/GO) can be changed remotely.",
                 session_id=session_id, summary=summary)
    return {"ok": True, "name": clean, "lvalue": val_str}


def list_files(session_id="default", path="$HOME"):
    """List files/directories on the controller under `path`."""
    clean = (path or "$HOME").strip("/") or "$HOME"
    url_path = f"/fileservice/{clean}/"
    resp = rws_request("GET", url_path, session_id)
    try:
        j_resp = rws_request("GET", f"{url_path}?json=1", session_id)
        if j_resp.status_code < 400:
            entries = parse_json_listing(j_resp.json(), url_path)
            if entries:
                return {"path": clean, "entries": entries, "format": "json"}
    except Exception:
        pass

    parser = DirectoryListingParser()
    parser.feed(resp.text or "")
    entries = [
        {"name": e["name"], "path": urllib.parse.urljoin(url_path, e["href"]), "is_dir": e["href"].endswith("/")}
        for e in parser.entries
    ]
    if not entries and resp.status_code >= 400:
        fail_rws(resp, "directory listing failed")
    return {"path": clean, "entries": entries, "format": "html"}


def read_file(session_id="default", path=""):
    """Read raw bytes and content-type of a file on the controller."""
    if not path:
        raise ValueError("path is required")
    url_path = path if path.startswith("/fileservice/") else f"/fileservice/{path.lstrip('/')}"
    resp = rws_request("GET", url_path, session_id)
    if resp.status_code >= 400:
        fail_rws(resp, f"failed to read file {path}")
    return {
        "path": url_path, "content": resp.content,
        "content_type": resp.headers.get("Content-Type", "application/octet-stream"),
    }
