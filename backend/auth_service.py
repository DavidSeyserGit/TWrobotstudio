"""RWS authentication logic."""

from requests.auth import HTTPDigestAuth

from backend.rws_client import request
from backend.state import get_session, clear_session


def set_robot_ip(ip, session_id="default"):
    """Store the controller IP and reset any previous auth state."""
    sess = get_session(session_id)
    sess["ip"] = ip
    sess["auth"] = None
    # Clearing the session also clears cookies and connection state.
    sess["session"] = type(sess["session"])()


def login(username, password, session_id="default"):
    """Authenticate using HTTP Digest Auth.

    Returns True on success. Raises on transport errors.
    """
    sess = get_session(session_id)
    sess["auth"] = HTTPDigestAuth(username, password)

    resp = request("GET", "/rw/system?json=1", session_id=session_id)
    if resp.status_code >= 400:
        sess["auth"] = None
        return False, resp
    return True, resp


def logout(session_id="default"):
    clear_session(session_id)
