"""Send a RAPID module to the controller and load it into a task.

Steps (IRC5 / RWS 1.0):
  1. refuse while RAPID is running (the controller can't replace modules then)
  2. write the file to $HOME/<module>.mod via the file service
  3. take RAPID mastership (in manual mode this needs "remote access"
     granted on the FlexPendant, see request_remote_access)
  4. load the module into the task, replacing a module with the same name
  5. optionally set the program pointer to main
  6. release mastership
"""

import urllib.parse

from backend.rws_client import request as rws_request
from backend.parsers import parse_program_pointer, parse_rws_status


class PushError(Exception):
    """A step failed. `step` names it, `hint` says what the user can do."""

    def __init__(self, step, message, hint=None, status=None):
        super().__init__(message)
        self.step = step
        self.message = message
        self.hint = hint
        self.status = status

    def to_dict(self):
        return {"step": self.step, "error": self.message, "hint": self.hint, "status": self.status}


STATUS_TIMEOUT = 3  # seconds; the header polls, so an offline robot must fail fast


def _state_value(session_id, path, key, timeout=None):
    """Read one value from a RWS JSON state resource, or None."""
    try:
        extra = {"timeout": timeout} if timeout else {}
        resp = rws_request("GET", f"{path}?json=1", session_id, **extra)
        if resp.status_code >= 400:
            return None
        body = resp.json()
        states = body.get("_embedded", {}).get("_state", body.get("_state", []))
        for state in states:
            if key in state:
                return state[key]
    except Exception:
        return None
    return None


def operating_mode(session_id, timeout=None):
    """'AUTO', 'MANR', 'MANF' or None."""
    return _state_value(session_id, "/rw/panel/opmode", "opmode", timeout)


def execution_state(session_id, timeout=None):
    """'running', 'stopped' or None."""
    return _state_value(session_id, "/rw/rapid/execution", "ctrlexecstate", timeout)


def controller_state(session_id):
    """'motoron', 'motoroff', 'guardstop', 'emergencystop', ... or None."""
    return _state_value(session_id, "/rw/panel/ctrlstate", "ctrlstate", STATUS_TIMEOUT)


def program_pointer(session_id, task):
    """{module, routine, line} of the program pointer in `task`, or None."""
    try:
        encoded = urllib.parse.quote(task, safe="")
        resp = rws_request("GET", f"/rw/rapid/tasks/{encoded}/pcp?json=1", session_id,
                           timeout=STATUS_TIMEOUT)
        if resp.status_code >= 400:
            return None
        return parse_program_pointer(resp.json())
    except Exception:
        return None


def robot_state(session_id, task="T_ROB1"):
    """Compact status for the UI header. Missing values are None."""
    opmode = operating_mode(session_id, STATUS_TIMEOUT)
    if opmode is None:
        return {"reachable": False, "task": task}
    return {
        "reachable": True,
        "opmode": opmode,
        "execution": execution_state(session_id, STATUS_TIMEOUT),
        "controller": controller_state(session_id),
        "task": task,
        "pp": program_pointer(session_id, task),
    }


def request_remote_access(session_id):
    """Ask the FlexPendant user to grant write access (manual mode only)."""
    try:
        resp, _ = _post(session_id, "/users/rmmp", {"privilege": "modify"})
        return resp.status_code < 400
    except Exception:
        return False


FORM_HEADERS = {"Content-Type": "application/x-www-form-urlencoded"}


def _post(session_id, path, data=None):
    # RWS rejects POSTs without a form content type (HTTP 415), even empty ones.
    body = urllib.parse.urlencode(data or {})
    resp = rws_request("POST", path, session_id, data=body, headers=FORM_HEADERS)
    return resp, parse_rws_status(resp)


def _fail(step, resp, summary, hint=None, session_id=None, refused=False):
    """Raise PushError; in manual mode a refusal asks the FlexPendant for access."""
    if (refused or resp.status_code in (401, 403)) and session_id:
        mode = operating_mode(session_id)
        if mode and mode.startswith("MAN"):
            asked = request_remote_access(session_id)
            raise PushError(
                step,
                "The robot is in manual mode and this computer has no write access yet.",
                ("Tap 'Allow' on the FlexPendant, then send again."
                 if asked else
                 "Grant remote write access on the FlexPendant (or switch to AUTO), then send again."),
                resp.status_code,
            )
    msg = summary.get("message") or f"HTTP {resp.status_code}"
    raise PushError(step, msg, hint, resp.status_code)


def push_module(task, module, content, session_id, set_pp_main=True):
    """Upload, load (replace) and optionally reset PP. Returns a result dict.

    Raises PushError when a step fails.
    """
    if execution_state(session_id) == "running":
        raise PushError("check", "The program is running.",
                        "Stop the program on the FlexPendant, then send again.")

    file_name = f"{module}.mod"
    file_path = f"$HOME/{file_name}"
    resp = rws_request(
        "PUT", f"/fileservice/{file_path}", session_id,
        data=content, headers={"Content-Type": "text/plain; charset=utf-8"},
    )
    if resp.status_code >= 400:
        _fail("upload", resp, parse_rws_status(resp), session_id=session_id)

    resp, summary = _post(session_id, "/rw/mastership?action=request")
    if resp.status_code >= 400:
        _fail("mastership", resp, summary,
              "Someone else (FlexPendant or RobotStudio) holds write access. Release it and send again.",
              session_id, refused=True)

    try:
        encoded_task = urllib.parse.quote(task, safe="")
        load_path = f"/rw/rapid/tasks/{encoded_task}?action=loadmod"
        last = None
        for module_path in (file_path, f"HOME:/{file_name}", f"HOME:{file_name}"):
            resp, summary = _post(session_id, load_path, {"modulepath": module_path, "replace": "true"})
            if resp.status_code < 400:
                last = None
                break
            last = (resp, summary)
        if last:
            _fail("load", *last,
                  hint="Check the module for syntax errors (FlexPendant event log shows the line).",
                  session_id=session_id)

        pp_set = False
        if set_pp_main:
            resp, summary = _post(session_id, "/rw/rapid/execution?action=resetpp")
            if resp.status_code >= 400:
                _fail("pp", resp, summary, "The module is loaded; set PP to Main on the FlexPendant.",
                      session_id)
            pp_set = True
    finally:
        try:
            _post(session_id, "/rw/mastership?action=release")
        except Exception:
            pass

    return {"ok": True, "task": task, "module": module, "path": file_path, "ppMain": pp_set}
