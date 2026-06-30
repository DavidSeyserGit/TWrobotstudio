"""In-memory session state.

Replace with Redis / database in production. Sessions are keyed by the
X-Session-Id header sent by the browser.
"""

import requests

_SESSIONS = {}


def get_session(session_id="default"):
    """Return (creating if needed) the session dict for the given id."""
    if session_id not in _SESSIONS:
        _SESSIONS[session_id] = {
            "ip": None,
            "scheme": "http",
            "auth": None,  # requests-compatible auth object
            "session": requests.Session(),
        }
    return _SESSIONS[session_id]


def clear_session(session_id="default"):
    """Reset a session."""
    sess = _SESSIONS.pop(session_id, None)
    if sess and "session" in sess:
        sess["session"].close()
