"""Parsers for RWS responses."""

import urllib.parse
from html.parser import HTMLParser


class DirectoryListingParser(HTMLParser):
    """Parse <a href=\"...\">Name</a> entries from a fileservice listing."""

    def __init__(self):
        super().__init__()
        self.entries = []
        self._href = None
        self._text = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() == "a":
            self._href = dict(attrs).get("href")
            self._text = []

    def handle_endtag(self, tag):
        if tag.lower() == "a" and self._href is not None:
            text = "".join(self._text).strip()
            href = self._href.strip()
            if text and href not in ("../", "") and not href.startswith("?"):
                self.entries.append({"name": text, "href": href})
            self._href = None
            self._text = []

    def handle_data(self, data):
        if self._href is not None:
            self._text.append(data)


def parse_json_listing(body, base_path):
    """Try to extract directory entries from a RWS JSON response."""
    entries = []
    for item in body.get("_embedded", {}).get("_state", body.get("_state", [])):
        name = item.get("_title") or item.get("name")
        href = item.get("href", "")
        if name:
            full_path = urllib.parse.urljoin(base_path, href)
            entries.append({
                "name": name,
                "path": full_path,
                "is_dir": href.endswith("/"),
            })
    return entries


class _StatusSpanParser(HTMLParser):
    """Collect <span class="code"> and <span class="msg"> from RWS XHTML errors."""

    def __init__(self):
        super().__init__()
        self._current = None
        self.code = None
        self.message = None

    def handle_starttag(self, tag, attrs):
        if tag == "span":
            css = dict(attrs).get("class")
            self._current = css if css in {"code", "msg"} else None

    def handle_endtag(self, tag):
        if tag == "span":
            self._current = None

    def handle_data(self, data):
        text = data.strip()
        if text and self._current == "code":
            self.code = text
        elif text and self._current == "msg":
            self.message = text


def parse_rws_status(resp):
    """Return {status, code, message} for an RWS response (JSON or XHTML)."""
    code = message = None
    try:
        body = resp.json()
        status = body.get("status", {}) if isinstance(body, dict) else {}
        code = status.get("code")
        message = status.get("msg") or status.get("message")
    except Exception:
        parser = _StatusSpanParser()
        try:
            parser.feed(resp.text or "")
        except Exception:
            pass
        code, message = parser.code, parser.message
    return {"status": resp.status_code, "code": code, "message": message}


def parse_program_pointer(body):
    """Return {module, routine, line} from a /rw/rapid/tasks/<task>/pcp JSON body, or None."""
    states = body.get("_embedded", {}).get("_state", body.get("_state", [])) if isinstance(body, dict) else []
    for state in states:
        if state.get("_title") != "progpointer":
            continue
        # The controller spells this key "modulemame" on some RobotWare versions.
        module = state.get("modulename") or state.get("modulemame")
        if not module:
            return None
        line = None
        begin = str(state.get("beginposition") or "")
        if begin.split(",")[0].strip().isdigit():
            line = int(begin.split(",")[0])
        return {"module": module, "routine": state.get("routinename"), "line": line}
    return None


def extract_state(body):
    """Return the _state resource list from a RWS JSON body."""
    if not isinstance(body, dict):
        return []
    return body.get("_embedded", {}).get("_state", body.get("_state", [])) or []


def _to_float(val):
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _to_int(val):
    if val is None or val == "":
        return None
    try:
        return int(float(val))
    except (TypeError, ValueError):
        return None


def parse_jointtarget(body):
    """Parse /rw/motionsystem/mechunits/<unit>/jointtarget?json=1 into joint angles (deg)."""
    for state in extract_state(body):
        joints = []
        for idx in range(1, 7):
            raw = state.get(f"j{idx}")
            if raw is None:
                raw = state.get(f"rax_{idx}")
            val = _to_float(raw)
            if val is not None:
                joints.append(round(val, 4))
        if len(joints) == 6:
            return {
                "joints": joints,
                **{f"j{i + 1}": joints[i] for i in range(6)},
            }
    return None


def parse_robtarget(body):
    """Parse /rw/motionsystem/mechunits/<unit>/robtarget?json=1 into TCP pose (mm, quat)."""
    for state in extract_state(body):
        x = _to_float(state.get("x"))
        y = _to_float(state.get("y"))
        z = _to_float(state.get("z"))
        q1 = _to_float(state.get("q1"))
        q2 = _to_float(state.get("q2"))
        q3 = _to_float(state.get("q3"))
        q4 = _to_float(state.get("q4"))
        if None not in (x, y, z, q1, q2, q3, q4):
            result = {
                "x": round(x, 3),
                "y": round(y, 3),
                "z": round(z, 3),
                "q1": round(q1, 6),
                "q2": round(q2, 6),
                "q3": round(q3, 6),
                "q4": round(q4, 6),
            }
            conf = [_to_int(state.get(k)) for k in ("cf1", "cf4", "cf6", "cfx")]
            if all(v is not None for v in conf):
                result["conf"] = conf
            return result
    return None


def parse_symbol_value(body):
    """Parse /rw/rapid/symbol/data/RAPID/<task>/<module>/<sym>?json=1."""
    for state in extract_state(body):
        if "value" in state:
            return {
                "value": state.get("value"),
                "title": state.get("_title"),
                "type": state.get("type"),
            }
    return None


def parse_elog(body, limit=20):
    """Parse /rw/elog/<domain>?json=1 into recent controller event log entries."""
    entries = []
    for state in extract_state(body):
        code = state.get("code")
        title = state.get("title") or state.get("_title")
        if code is None and not title:
            continue
        seq = _to_int(state.get("seqnum"))
        entries.append({
            "seqnum": seq,
            "code": str(code) if code is not None else None,
            "msgtype": state.get("msgtype"),
            "title": title,
            "tstamp": state.get("tstamp"),
            "desc": state.get("desc"),
        })
    entries.sort(key=lambda e: e["seqnum"] if e["seqnum"] is not None else -1, reverse=True)
    return entries[:max(1, int(limit))]
