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


def _looks_like_rws(resp) -> bool:
    www_auth = (resp.headers.get("WWW-Authenticate") or "").lower()
    if resp.status_code == 401 and any(tok in www_auth for tok in ("digest", "robapi", "rws")):
        return True
    if resp.status_code == 200:
        sample = (resp.text or "")[:1200].lower()
        return any(tok in sample for tok in ("_embedded", "rw-system", "rwversion", "robapi"))
    return False


def probe_rws_endpoint(host, port=80, *, scheme="http", username="", password="", timeout=2.0) -> dict:
    """Probe a candidate RWS HTTP endpoint without mutating active UI sessions."""
    clean_host = (host or "127.0.0.1").strip()
    if clean_host in {"0.0.0.0", "::", ""}:
        clean_host = "127.0.0.1"
    bracketed = f"[{clean_host}]" if ":" in clean_host and not clean_host.startswith("[") else clean_host
    endpoint = f"{bracketed}:{int(port)}"
    base = f"{scheme}://{endpoint}"
    verify = scheme != "https"
    client = requests.Session()
    try:
        resp = client.get(f"{base}/rw/system?json=1", timeout=timeout, verify=verify, allow_redirects=False)
    except requests.exceptions.RequestException as exc:
        return {"reachable": False, "is_rws": False, "endpoint": endpoint, "error": str(exc)}

    is_rws = _looks_like_rws(resp)
    result = {
        "reachable": True,
        "is_rws": is_rws,
        "endpoint": endpoint,
        "status_code": resp.status_code,
        "server": resp.headers.get("Server", ""),
        "auth_tested": False,
        "authenticated": False,
    }
    if not is_rws or not username:
        return result

    from backend.parsers import extract_state
    from requests.auth import HTTPDigestAuth

    result["auth_tested"] = True
    auth = HTTPDigestAuth(username, password or "")
    try:
        sys_resp = client.get(f"{base}/rw/system?json=1", auth=auth, timeout=timeout, verify=verify)
        result["auth_status_code"] = sys_resp.status_code
        if sys_resp.status_code >= 400:
            return result
        result["authenticated"] = True
        states = extract_state(sys_resp.json())
        if states:
            result["rw_version"] = states[0].get("rwversionname") or states[0].get("rwversion") or ""
            result["system_name"] = states[0].get("name") or ""
        for key, path in (("opmode", "/rw/panel/opmode?json=1"), ("ctrlstate", "/rw/panel/ctrlstate?json=1")):
            sub = client.get(f"{base}{path}", auth=auth, timeout=timeout, verify=verify)
            if sub.status_code < 400:
                sub_states = extract_state(sub.json())
                if sub_states and key in sub_states[0]:
                    result[key] = sub_states[0][key]
    except Exception as exc:
        result["auth_error"] = str(exc)
    return result
