"""Low-level RWS HTTP client, form POST helper, and structured RWS errors."""

import urllib.parse

import requests
import urllib3

from backend.config import Config
from backend.parsers import parse_rws_status
from backend.state import get_session
from backend.vc_service import dispatch_rws, is_virtual_ip

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

FORM_HEADERS = {"Content-Type": "application/x-www-form-urlencoded"}


class RWSClientError(Exception):
    """Transport-level error talking to the controller."""


class RWSConnectionError(RWSClientError):
    pass


class RWSTimeoutError(RWSClientError):
    pass


class RWSActionError(Exception):
    """Controller rejected or failed an operation (`hint` tells the user how to fix it)."""

    def __init__(self, message, *, step=None, hint=None, status=502, code=None, preview=None):
        super().__init__(message)
        self.message = message
        self.step = step
        self.hint = hint
        self.status = status
        self.code = code
        self.preview = preview

    def to_dict(self):
        out = {"error": self.message, "status": self.status}
        if self.step:
            out["step"] = self.step
        if self.hint:
            out["hint"] = self.hint
        if self.code is not None:
            out["code"] = self.code
        if self.preview:
            out["preview"] = self.preview
        return out


def base_url(session_id="default"):
    sess = get_session(session_id)
    if not sess.get("ip"):
        return None
    return f"{sess.get('scheme', Config.RWS_DEFAULT_SCHEME)}://{sess['ip']}"


def request(method, path, session_id="default", **kwargs):
    """Send an RWS request (dispatches in-process to Rust irc5_vc for `virtual` IPs)."""
    sess = get_session(session_id)
    ip = sess.get("ip")
    if not ip:
        raise RWSClientError("no robot IP configured")
    if is_virtual_ip(ip):
        try:
            return dispatch_rws(method, path, ip=ip, data=kwargs.get("data"), headers=kwargs.get("headers"))
        except Exception as exc:
            raise RWSClientError(str(exc)) from exc

    url = base_url(session_id)
    full_url = f"{url}{path}"
    client = sess.get("session") or requests.Session()
    timeout = kwargs.pop("timeout", Config.RWS_DEFAULT_TIMEOUT)
    verify = sess.get("scheme") != "https"

    def _send(auth):
        try:
            return client.request(method, full_url, auth=auth, timeout=timeout, verify=verify, **kwargs)
        except requests.exceptions.Timeout as exc:
            raise RWSTimeoutError(f"connection timed out: {exc}") from exc
        except requests.exceptions.ConnectionError as exc:
            raise RWSConnectionError(f"connection error: {exc}") from exc
        except requests.exceptions.RequestException as exc:
            raise RWSClientError(f"request failed: {exc}") from exc

    resp = _send(sess.get("auth"))
    if resp.status_code == 401 and sess.get("auth") is not None:
        from requests.auth import HTTPDigestAuth
        if isinstance(sess["auth"], HTTPDigestAuth):
            sess["auth"] = HTTPDigestAuth(sess["auth"].username, sess["auth"].password)
            resp = _send(sess["auth"])
    return resp


def form_post(path, session_id="default", data=None):
    """Form-encoded POST required by IRC5 RWS 1.0 (empty/untyped POSTs return HTTP 415)."""
    resp = request("POST", path, session_id, data=urllib.parse.urlencode(data or {}), headers=FORM_HEADERS)
    return resp, parse_rws_status(resp)
