"""RAPID tasks, module read/diff/push, live symbols, and calibration sync."""

import difflib
import logging
from pathlib import Path
import urllib.parse

from backend.parsers import (
    CALIB_DECL_RE,
    extract_state,
    parse_symbol_list,
    parse_symbol_value,
    scan_module_declarations,
)
from backend.rws_client import RWSActionError, RWSClientError, form_post, request as rws_request
from backend.rws_ops import execution_state, fail_rws, rapid_mastership

logger = logging.getLogger(__name__)
PROJECT_ROOT = Path(__file__).resolve().parent.parent
_SCALAR_TYPES = {"num", "dnum", "bool", "string"}


def _load_task_modules(task_name, session_id):
    """Load modules scoped strictly to `task_name` (never taskless /modules)."""
    enc = urllib.parse.quote(task_name, safe="")
    try:
        detail = rws_request("GET", f"/rw/rapid/tasks/{enc}?json=1", session_id)
        if detail.status_code < 400:
            body = detail.json()
            href = body.get("_links", {}).get("modules", {}).get("href")
            if href:
                if "json=1" not in href:
                    href += ("&" if "?" in href else "?") + "json=1"
                mod_resp = rws_request("GET", href, session_id)
                if mod_resp.status_code < 400:
                    return extract_state(mod_resp.json())
            if "modules" in body.get("_embedded", {}):
                return body["_embedded"]["modules"].get("_state", [])
    except Exception as exc:
        logger.debug("[RAPID] task detail failed for %s: %s", task_name, exc)

    for path in (
        f"/rw/rapid/tasks/{enc}/modules?json=1",
        f"/rw/rapid/modules?task={enc}&json=1",
        f"/rw/rapid/tasks/{enc}/module?json=1",
    ):
        try:
            resp = rws_request("GET", path, session_id)
            if resp.status_code < 400:
                return extract_state(resp.json())
        except Exception as exc:
            logger.debug("[RAPID] modules %s failed: %s", path, exc)
    return []


def list_tasks(session_id="default"):
    """Return all RAPID tasks with their loaded modules."""
    resp = rws_request("GET", "/rw/rapid/tasks?json=1", session_id)
    if resp.status_code >= 400:
        fail_rws(resp, "failed to read tasks")
    try:
        tasks = extract_state(resp.json())
    except Exception:
        tasks = []

    result = []
    for task in tasks:
        name = task.get("name") or task.get("_title")
        if not name:
            continue
        modules = [
            {"name": m_name, "type": m.get("type", "ProgMod")}
            for m in _load_task_modules(name, session_id)
            if (m_name := m.get("name") or m.get("_title"))
        ]
        result.append({
            "name": name, "type": task.get("type", "normal"),
            "state": task.get("taskstate"), "modules": modules,
        })
    return result


def module_candidates(task, module):
    return [
        f"/fileservice/$HOME/{module}.mod",
        f"/fileservice/$HOME/{module}.MOD",
        f"/fileservice/$HOME/{task}/{module}.mod",
        f"/fileservice/$HOME/{task}/{module}.MOD",
        f"/fileservice/$HOME/{module}.sys",
    ]


def read_module_source(task, module, session_id="default"):
    """Read RAPID module source bytes from the controller filesystem."""
    for path in module_candidates(task, module):
        try:
            resp = rws_request("GET", path, session_id)
            if resp.status_code < 400:
                return {"content": resp.content, "path": path}
        except RWSClientError:
            raise
        except Exception as exc:
            logger.debug("[RAPID] module %s failed: %s", path, exc)
    raise FileNotFoundError(module)


def diff_module_source(task, module, new_content, session_id="default", to_label="draft"):
    """Return a unified diff between the controller module and `new_content`."""
    source = read_module_source(task, module, session_id)["content"].decode("utf-8", errors="replace")
    return "".join(difflib.unified_diff(
        source.splitlines(keepends=True),
        (new_content or "").splitlines(keepends=True),
        fromfile=f"controller/{task}/{module}.mod",
        tofile=f"{to_label}/{task}/{module}.mod",
    ))


def push_module(task, module, content, session_id="default", set_pp_main=True):
    """Upload to $HOME/<module>.mod, loadmod (replace), and optionally reset PP to main."""
    if execution_state(session_id) == "running":
        raise RWSActionError(
            "The program is running.", step="check",
            hint="Stop the program before sending a module.", status=409,
        )

    file_name = f"{module}.mod"
    file_path = f"$HOME/{file_name}"
    resp = rws_request(
        "PUT", f"/fileservice/{file_path}", session_id,
        data=content, headers={"Content-Type": "text/plain; charset=utf-8"},
    )
    if resp.status_code >= 400:
        fail_rws(resp, step="upload", session_id=session_id)

    with rapid_mastership(session_id):
        load_path = f"/rw/rapid/tasks/{urllib.parse.quote(task, safe='')}?action=loadmod"
        last = None
        for mod_path in (file_path, f"HOME:/{file_name}", f"HOME:{file_name}"):
            resp, summary = form_post(load_path, session_id, {"modulepath": mod_path, "replace": "true"})
            if resp.status_code < 400:
                last = None
                break
            last = (resp, summary)
        if last:
            fail_rws(last[0], step="load", hint="Check the Event Log for syntax errors.",
                     session_id=session_id, summary=last[1])

        pp_set = False
        if set_pp_main:
            resp, summary = form_post("/rw/rapid/execution?action=resetpp", session_id)
            if resp.status_code >= 400:
                fail_rws(resp, step="pp", hint="Module loaded; reset PP to Main manually.",
                         session_id=session_id, summary=summary)
            pp_set = True

    return {"ok": True, "task": task, "module": module, "path": file_path, "ppMain": pp_set}


def _symbol_url(task, module, symbol):
    enc_t = urllib.parse.quote(task, safe="")
    enc_s = urllib.parse.quote(symbol, safe="")
    if module:
        return f"/rw/rapid/symbol/data/RAPID/{enc_t}/{urllib.parse.quote(module, safe='')}/{enc_s}"
    return f"/rw/rapid/symbol/data/RAPID/{enc_t}/{enc_s}"


def read_rapid_symbol(session_id="default", task="T_ROB1", module="", symbol=""):
    """Read a live RAPID variable / PERS / CONST value from controller memory."""
    if not task or not symbol:
        raise ValueError("task and symbol are required")
    resp = rws_request("GET", f"{_symbol_url(task, module, symbol)}?json=1", session_id)
    if resp.status_code >= 400:
        fail_rws(resp, f"failed to read symbol {task}/{module}/{symbol}")
    parsed = parse_symbol_value(resp.json())
    if parsed is None:
        raise RWSActionError(f"symbol {symbol} returned no value", status=404)
    return {"task": task, "module": module or None, "symbol": symbol, **parsed}


def list_rapid_symbols(
    session_id="default", task="T_ROB1", module="", include_values=True, include_const=False, max_values=60
):
    """List module-level RAPID PERS/VAR symbols (with live values) in `task`."""
    blockurl = f"RAPID/{task}/{module}" if module else f"RAPID/{task}"
    entries = []

    def _search(symtyp):
        try:
            resp, _ = form_post(
                "/rw/rapid/symbol/search?json=1",
                session_id,
                {"view": "block", "blockurl": blockurl, "symtyp": symtyp, "recursive": "true"},
            )
            if resp.status_code < 400:
                entries.extend(parse_symbol_list(resp.json()))
        except RWSClientError:
            raise
        except Exception as exc:
            logger.debug("[RAPID] symbol search (%s) failed: %s", symtyp, exc)

    _search("per|var|con" if include_const else "per|var")
    if not entries:
        for q in (("per", "var", "con") if include_const else ("per", "var")):
            _search(q)

    if not entries:
        mods = [module] if module else [
            m["name"]
            for t in list_tasks(session_id) if t["name"].lower() == task.lower()
            for m in t.get("modules", []) if (m.get("type") or "").lower() != "sysmod"
        ]
        for mod_name in mods:
            try:
                src = read_module_source(task, mod_name, session_id)["content"].decode("utf-8", errors="replace")
                entries.extend(scan_module_declarations(src, task, mod_name, include_const=include_const))
            except FileNotFoundError:
                continue

    sym_map = {"per": "PERS", "pers": "PERS", "var": "VAR", "con": "CONST", "const": "CONST"}
    seen, symbols = set(), []
    for item in entries:
        item_mod = item.get("module") or module or ""
        if module and item_mod.lower() != module.lower():
            continue
        if len([p for p in (item.get("url") or "").split("/") if p]) > 4:
            continue
        sym_norm = sym_map.get((item.get("symtyp") or "").strip().lower(), "VAR")
        if not include_const and sym_norm == "CONST":
            continue
        key = (item_mod.lower(), item["name"].lower())
        if key in seen:
            continue
        seen.add(key)
        dattyp = item.get("dattyp") or ""
        symbols.append({
            "task": item.get("task") or task, "module": item_mod, "name": item["name"],
            "symtyp": sym_norm, "dattyp": dattyp, "value": None,
            "editable": sym_norm in ("PERS", "VAR"), "scalar": dattyp.lower() in _SCALAR_TYPES,
        })

    symbols.sort(key=lambda s: (
        0 if (s["module"].lower() == "calibdata" or s["dattyp"].lower() in ("tooldata", "wobjdata")) else 1,
        0 if s["symtyp"] == "PERS" else 1, s["module"].lower(), s["name"].lower(),
    ))

    if include_values:
        for sym in symbols[:max_values]:
            try:
                data = read_rapid_symbol(session_id, task=sym["task"], module=sym["module"], symbol=sym["name"])
                sym["value"] = data.get("value")
                if not sym["dattyp"] and data.get("type"):
                    sym["dattyp"] = data["type"]
                    sym["scalar"] = sym["dattyp"].lower() in _SCALAR_TYPES
            except RWSClientError:
                raise
            except Exception:
                pass
    return {"task": task, "module": module or None, "symbols": symbols}


def write_rapid_symbol(session_id="default", task="T_ROB1", module="", symbol="", value=""):
    """Write a live RAPID PERS/VAR value in controller memory."""
    if not task or not symbol:
        raise ValueError("task and symbol are required")
    val_str = "" if value is None else str(value).strip()
    if not val_str:
        raise ValueError("value is required")

    with rapid_mastership(session_id):
        resp, summary = form_post(f"{_symbol_url(task, module, symbol)}?action=set", session_id, {"value": val_str})
        if resp.status_code >= 400:
            fail_rws(
                resp, f"failed to write symbol {task}/{module}/{symbol}",
                hint="Check RAPID syntax for this data type (strings need quotes, bools are TRUE/FALSE).",
                session_id=session_id, summary=summary,
            )

    try:
        reread = read_rapid_symbol(session_id, task=task, module=module, symbol=symbol)
        if reread.get("value") is not None:
            val_str = reread["value"]
    except Exception:
        pass
    return {"ok": True, "task": task, "module": module or None, "symbol": symbol, "value": val_str}


def _read_calib_symbol(session_id, task, primary_module, name):
    for mod in dict.fromkeys((primary_module, "MainModule", "")):
        try:
            res = read_rapid_symbol(session_id, task=task, module=mod, symbol=name)
            if res.get("value"):
                return res["value"], (mod or task)
        except RWSClientError:
            raise
        except Exception:
            continue
    return None, None


def read_calibration_data(session_id="default", task="T_ROB1", module="CalibData"):
    """Pull live controller calibration (tooldata/wobjdata) into an updated CalibData.mod."""
    try:
        template = read_module_source(task, module, session_id)["content"].decode("utf-8", errors="replace")
        origin = "controller"
    except FileNotFoundError:
        local = PROJECT_ROOT / "programs" / "CalibData.mod"
        template = local.read_text(encoding="utf-8") if local.is_file() else (
            "MODULE CalibData\n"
            "  PERS tooldata tSpindle := [TRUE,[[0,0,0],[1,0,0,0]],[1,[0,0,0],[1,0,0,0],0,0,0]];\n"
            "  TASK PERS wobjdata wEPS := [FALSE,TRUE,\"\",[[0,0,0],[1,0,0,0]],[[0,0,0],[1,0,0,0]]];\n"
            "ENDMODULE\n"
        )
        origin = "local"

    synced, missing, updated = [], [], []
    for line in template.splitlines():
        m = CALIB_DECL_RE.match(line)
        if not m:
            updated.append(line)
            continue
        prefix, dattyp, name, old_val, suffix = m.groups()
        live_val, src_mod = _read_calib_symbol(session_id, task, module, name)
        if live_val is not None:
            synced.append({
                "name": name, "dattyp": dattyp.lower(), "sourceModule": src_mod,
                "value": live_val, "changed": (old_val or "").strip() != live_val.strip(),
            })
            updated.append(f"{prefix} := {live_val}{suffix}")
        else:
            missing.append(name)
            updated.append(line)

    if not synced:
        raise RWSActionError(
            "No live calibration symbols (tSpindle, wEPS) were found on the controller.",
            status=404, hint="Load CalibData.mod or verify tool/wobj names in T_ROB1.",
        )
    return {
        "task": task, "module": module, "origin": origin,
        "symbols": synced, "missing": missing, "content": "\n".join(updated) + "\n",
    }
