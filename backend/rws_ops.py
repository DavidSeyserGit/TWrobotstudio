"""Core RWS controller state queries, manual-mode RMMP error handling, and RAPID mastership."""

from contextlib import contextmanager
import urllib.parse

from backend.parsers import (
    extract_state,
    parse_program_pointer,
    parse_rws_status,
    parse_speed_ratio,
)
from backend.rws_client import RWSActionError, form_post, request as rws_request

STATUS_TIMEOUT = 3  # seconds; header polling fails fast if robot is offline


def _state_value(session_id, path, key, timeout=None):
    try:
        extra = {"timeout": timeout} if timeout else {}
        resp = rws_request("GET", f"{path}?json=1", session_id, **extra)
        if resp.status_code >= 400:
            return None
        for state in extract_state(resp.json()):
            if key in state:
                return state[key]
    except Exception:
        return None
    return None


def operating_mode(session_id="default", timeout=None):
    return _state_value(session_id, "/rw/panel/opmode", "opmode", timeout)


def execution_state(session_id="default", timeout=None):
    return _state_value(session_id, "/rw/rapid/execution", "ctrlexecstate", timeout)


def controller_state(session_id="default"):
    return _state_value(session_id, "/rw/panel/ctrlstate", "ctrlstate", STATUS_TIMEOUT)


def speed_ratio(session_id="default"):
    try:
        resp = rws_request("GET", "/rw/panel/speedratio?json=1", session_id, timeout=STATUS_TIMEOUT)
        return parse_speed_ratio(resp.json()) if resp.status_code < 400 else None
    except Exception:
        return None


def program_pointer(session_id="default", task="T_ROB1"):
    try:
        enc = urllib.parse.quote(task, safe="")
        resp = rws_request("GET", f"/rw/rapid/tasks/{enc}/pcp?json=1", session_id, timeout=STATUS_TIMEOUT)
        return parse_program_pointer(resp.json()) if resp.status_code < 400 else None
    except Exception:
        return None


def robot_state(session_id="default", task="T_ROB1"):
    """Compact status for the UI header & MCP `robot_status`."""
    opmode = operating_mode(session_id, STATUS_TIMEOUT)
    if opmode is None:
        return {"reachable": False, "task": task}
    return {
        "reachable": True,
        "opmode": opmode,
        "execution": execution_state(session_id, STATUS_TIMEOUT),
        "controller": controller_state(session_id),
        "speedratio": speed_ratio(session_id),
        "task": task,
        "pp": program_pointer(session_id, task),
    }


def get_system_info(session_id="default"):
    """Return parsed controller system info from /rw/system?json=1."""
    resp = rws_request("GET", "/rw/system?json=1", session_id)
    if resp.status_code >= 400:
        fail_rws(resp, f"failed to read system info (HTTP {resp.status_code})")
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


def request_remote_access(session_id):
    """Ask the FlexPendant user to grant write access (manual mode only)."""
    try:
        resp, _ = form_post("/users/rmmp", session_id, {"privilege": "modify"})
        return resp.status_code < 400
    except Exception:
        return False


def fail_rws(resp, default_message=None, *, step=None, hint=None, session_id=None, refused=False, summary=None):
    """Raise RWSActionError; on manual-mode 401/403 requests FlexPendant RMMP."""
    info = summary or parse_rws_status(resp)
    if (refused or resp.status_code in (401, 403)) and session_id:
        mode = operating_mode(session_id)
        if mode and mode.startswith("MAN"):
            asked = request_remote_access(session_id)
            raise RWSActionError(
                "The robot is in manual mode and this computer has no write access yet.",
                step=step,
                hint=(
                    "Tap 'Allow' on the FlexPendant, then try again."
                    if asked
                    else "Grant remote write access on the FlexPendant (or switch to AUTO), then try again."
                ),
                status=resp.status_code,
                code=info.get("code"),
            )
    msg = info.get("message") or default_message or f"HTTP {resp.status_code}"
    raise RWSActionError(
        msg,
        step=step,
        hint=hint,
        status=resp.status_code,
        code=info.get("code"),
        preview=(resp.text or "")[:500] if default_message else None,
    )


@contextmanager
def rapid_mastership(session_id):
    """Acquire RAPID mastership for the duration of a write, always releasing it."""
    resp, summary = form_post("/rw/mastership?action=request", session_id)
    if resp.status_code >= 400:
        fail_rws(
            resp,
            step="mastership",
            hint="Someone else (FlexPendant or RobotStudio) holds write access. Release it and try again.",
            session_id=session_id,
            refused=True,
            summary=summary,
        )
    try:
        yield
    finally:
        try:
            form_post("/rw/mastership?action=release", session_id)
        except Exception:
            pass
