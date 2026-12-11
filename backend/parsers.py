"""Parsers for ABB RWS responses and lightweight RAPID declaration scanners."""

import re
import urllib.parse
from html.parser import HTMLParser


class DirectoryListingParser(HTMLParser):
    """Parse <a href="...">Name</a> entries from a fileservice HTML listing."""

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
            text, href = "".join(self._text).strip(), self._href.strip()
            if text and href not in ("../", "") and not href.startswith("?"):
                self.entries.append({"name": text, "href": href})
            self._href, self._text = None, []

    def handle_data(self, data):
        if self._href is not None:
            self._text.append(data)


class _StatusSpanParser(HTMLParser):
    """Collect <span class="code"> and <span class="msg"> from RWS XHTML errors."""

    def __init__(self):
        super().__init__()
        self._current = None
        self.code = self.message = None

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


def extract_state(body):
    """Return the `_state` resource list from an RWS JSON body."""
    if not isinstance(body, dict):
        return []
    return body.get("_embedded", {}).get("_state", body.get("_state", [])) or []


def _num(val, cast=float):
    if val is None or val == "":
        return None
    try:
        return cast(float(val)) if cast is int else cast(val)
    except (TypeError, ValueError):
        return None


def parse_json_listing(body, base_path):
    """Extract directory entries from an RWS JSON fileservice listing."""
    entries = []
    for item in extract_state(body):
        name = item.get("_title") or item.get("name")
        href = item.get("href", "")
        if name:
            entries.append({
                "name": name,
                "path": urllib.parse.urljoin(base_path, href),
                "is_dir": href.endswith("/"),
            })
    return entries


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
    """Return {module, routine, line} from /rw/rapid/tasks/<task>/pcp?json=1, or None."""
    for state in extract_state(body):
        if state.get("_title") != "progpointer":
            continue
        module = state.get("modulename") or state.get("modulemame")
        if not module:
            return None
        first = str(state.get("beginposition") or "").split(",")[0].strip()
        return {
            "module": module,
            "routine": state.get("routinename"),
            "line": int(first) if first.isdigit() else None,
        }
    return None


def parse_jointtarget(body):
    """Parse /rw/motionsystem/mechunits/<unit>/jointtarget?json=1 into joint angles (deg)."""
    for state in extract_state(body):
        joints = []
        for idx in range(1, 7):
            raw = state.get(f"j{idx}")
            if raw is None:
                raw = state.get(f"rax_{idx}")
            val = _num(raw, float)
            if val is not None:
                joints.append(round(val, 4))
        if len(joints) == 6:
            return {"joints": joints, **{f"j{i + 1}": joints[i] for i in range(6)}}
    return None


def parse_robtarget(body):
    """Parse /rw/motionsystem/mechunits/<unit>/robtarget?json=1 into TCP pose (mm, quat)."""
    for state in extract_state(body):
        vals = [_num(state.get(k), float) for k in ("x", "y", "z", "q1", "q2", "q3", "q4")]
        if None in vals:
            continue
        x, y, z, q1, q2, q3, q4 = vals
        result = {
            "x": round(x, 3), "y": round(y, 3), "z": round(z, 3),
            "q1": round(q1, 6), "q2": round(q2, 6), "q3": round(q3, 6), "q4": round(q4, 6),
        }
        conf = [_num(state.get(k), int) for k in ("cf1", "cf4", "cf6", "cfx")]
        if all(v is not None for v in conf):
            result["conf"] = conf
        return result
    return None


def parse_symbol_value(body):
    """Parse /rw/rapid/symbol/data/RAPID/<task>/<module>/<sym>?json=1."""
    for state in extract_state(body):
        if "value" in state:
            return {"value": state.get("value"), "title": state.get("_title"), "type": state.get("type")}
    return None


def parse_elog(body, limit=20):
    """Parse /rw/elog/<domain>?json=1 into recent controller event log entries."""
    entries = []
    for state in extract_state(body):
        code, title = state.get("code"), state.get("title") or state.get("_title")
        if code is None and not title:
            continue
        entries.append({
            "seqnum": _num(state.get("seqnum"), int),
            "code": str(code) if code is not None else None,
            "msgtype": state.get("msgtype"),
            "title": title,
            "tstamp": state.get("tstamp"),
            "desc": state.get("desc"),
        })
    entries.sort(key=lambda e: e["seqnum"] if e["seqnum"] is not None else -1, reverse=True)
    return entries[:max(1, int(limit))]


def parse_speed_ratio(body):
    """Parse /rw/panel/speedratio?json=1 into an int 0..100, or None."""
    for state in extract_state(body):
        raw = state.get("speedratio")
        if raw is None:
            raw = state.get("speed-ratio")
        val = _num(raw, int)
        if val is not None:
            return max(0, min(100, val))
    return None


def parse_symbol_list(body):
    """Parse /rw/rapid/symbol/search JSON into [{url, task, module, name, symtyp, dattyp}]."""
    out = []
    for state in extract_state(body):
        url = state.get("symurl") or state.get("url") or ""
        name = state.get("name") or state.get("_title") or (url.rstrip("/").rsplit("/", 1)[-1] if url else "")
        if not name:
            continue
        parts = [p for p in url.split("/") if p]
        task = parts[1] if len(parts) >= 3 and parts[0].upper() == "RAPID" else None
        module = parts[2] if len(parts) >= 4 and parts[0].upper() == "RAPID" else None
        out.append({
            "name": name, "task": task, "module": module,
            "symtyp": state.get("symtyp") or state.get("type") or "",
            "dattyp": state.get("dattyp") or "", "url": url,
        })
    return out


def parse_io_signals(body):
    """Parse /rw/iosystem/signals?json=1 into sorted signal dicts."""
    signals = [
        {
            "name": name,
            "type": (state.get("type") or "").upper(),
            "lvalue": state.get("lvalue"),
            "lstate": state.get("lstate") or "not simulated",
            "category": state.get("category") or "",
            "device": state.get("device") or "",
        }
        for state in extract_state(body)
        if (name := state.get("name") or state.get("_title"))
    ]
    signals.sort(key=lambda s: s["name"].lower())
    return signals


# ---- Shared RAPID source helpers (used by robot_service and robot_mcp) ------

MODULE_NAME_RE = re.compile(r"^\s*MODULE\s+([A-Za-z_][A-Za-z0-9_]*)", re.IGNORECASE | re.MULTILINE)
MOD_DECL_RE = re.compile(
    r"^[ \t]*(?:LOCAL[ \t]+)?(?:TASK[ \t]+)?(PERS|VAR|CONST)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]+([A-Za-z_][A-Za-z0-9_]*)",
    re.IGNORECASE,
)
ROUTINE_START_RE = re.compile(r"^[ \t]*(?:LOCAL[ \t]+)?(?:PROC|FUNC|TRAP)\b", re.IGNORECASE)
ROUTINE_END_RE = re.compile(r"^[ \t]*(?:ENDPROC|ENDFUNC|ENDTRAP)\b", re.IGNORECASE)
CALIB_DECL_RE = re.compile(
    r"^([ \t]*(?:LOCAL[ \t]+)?(?:TASK[ \t]+)?PERS[ \t]+(tooldata|wobjdata)[ \t]+([A-Za-z_][A-Za-z0-9_]*))(?:[ \t]*:=[ \t]*(.*?))?(;[ \t]*(?:!.*)?)$",
    re.IGNORECASE,
)
IDENTITY_WOBJ_RE = re.compile(
    r"\[\s*(?:FALSE|TRUE)\s*,\s*(?:TRUE|FALSE)\s*,\s*\"\"\s*,\s*\[\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*,\s*\[\s*1(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*\]\s*,\s*\[\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*,\s*\[\s*1(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*\]\s*\]",
    re.IGNORECASE,
)


def declared_module_name(source, fallback="Module"):
    """Extract `MODULE <Name>` from RAPID source, or return `fallback`."""
    match = MODULE_NAME_RE.search(source or "")
    return match.group(1) if match else fallback


def scan_module_declarations(source, task, module, include_const=False):
    """Extract module-scope PERS/VAR (and optionally CONST) declarations from RAPID source."""
    found, in_routine = [], False
    allowed = {"PERS", "VAR", "CONST"} if include_const else {"PERS", "VAR"}
    for line in (source or "").splitlines():
        code = line.split("!", 1)[0]
        if ROUTINE_START_RE.match(code):
            in_routine = True
            continue
        if ROUTINE_END_RE.match(code):
            in_routine = False
            continue
        if in_routine:
            continue
        m = MOD_DECL_RE.match(code)
        if m and m.group(1).upper() in allowed:
            symtyp, dattyp, name = m.group(1).upper(), m.group(2), m.group(3)
            found.append({
                "name": name, "task": task, "module": module,
                "symtyp": "per" if symtyp == "PERS" else symtyp.lower(),
                "dattyp": dattyp, "url": f"RAPID/{task}/{module}/{name}",
            })
    return found


def find_calib_declarations(source):
    """Return non-placeholder PERS tooldata/wobjdata declarations in RAPID source."""
    found = []
    for line in (source or "").splitlines():
        code = line.split("!", 1)[0]
        m = CALIB_DECL_RE.match(code)
        if not m:
            continue
        dattyp, name, init = m.group(2).lower(), m.group(3), m.group(4) or ""
        if dattyp == "wobjdata" and IDENTITY_WOBJ_RE.search(init):
            continue
        found.append({"type": dattyp, "name": name})
    return found
