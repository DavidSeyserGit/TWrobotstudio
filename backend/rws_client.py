"""Low-level RWS HTTP client."""

import requests
import urllib3

from backend.config import Config
from backend.state import get_session

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)


class RWSClientError(Exception):
    pass


class RWSConnectionError(RWSClientError):
    pass


class RWSTimeoutError(RWSClientError):
    pass


def base_url(session_id="default"):
    sess = get_session(session_id)
    if not sess.get("ip"):
        return None
    scheme = sess.get("scheme", Config.RWS_DEFAULT_SCHEME)
    return f"{scheme}://{sess['ip']}"


def request(method, path, session_id="default", **kwargs):
    """Send an RWS request and return the response object.

    Automatically retries once on 401 by refreshing the digest auth object,
    which fixes stale nonce issues on some controllers.

    Raises RWSClientError subclasses on transport failures.
    """
    url = base_url(session_id)
    if not url:
        raise RWSClientError("no robot IP configured")

    sess = get_session(session_id)
    full_url = f"{url}{path}"
    client = sess.get("session") or requests.Session()

    def _do_request(auth):
        try:
            return client.request(
                method,
                full_url,
                auth=auth,
                timeout=kwargs.pop("timeout", Config.RWS_DEFAULT_TIMEOUT),
                verify=False if sess.get("scheme") == "https" else True,
                **kwargs,
            )
        except requests.exceptions.Timeout as exc:
            raise RWSTimeoutError(f"connection timed out: {exc}") from exc
        except requests.exceptions.ConnectionError as exc:
            raise RWSConnectionError(f"connection error: {exc}") from exc
        except requests.exceptions.RequestException as exc:
            raise RWSClientError(f"request failed: {exc}") from exc

    resp = _do_request(sess.get("auth"))

    # Digest auth nonces can expire or get out of sync. Refresh auth and retry once.
    if resp.status_code == 401 and sess.get("auth") is not None:
        from requests.auth import HTTPDigestAuth
        if isinstance(sess["auth"], HTTPDigestAuth):
            username = sess["auth"].username
            password = sess["auth"].password
            sess["auth"] = HTTPDigestAuth(username, password)
            resp = _do_request(sess["auth"])

    return resp
