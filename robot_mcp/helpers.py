"""Shared helpers for the ABB Robot RWS & Offline Simulator MCP server."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from backend.auth_service import login as rws_login, set_robot_ip
from backend.parsers import declared_module_name
from backend.robot_service import list_tasks, read_module_source
from backend.rws_client import RWSActionError, RWSClientError
from backend.sim_service import SimError, simulate_rapid
from backend.state import get_session

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PROGRAMS_DIR = PROJECT_ROOT / "programs"

INSTRUCTIONS = """\
ABB Robot RWS & Offline IRB 2400-16 Simulator MCP server.

1. Offline checks work with zero robot connection: call `robot_simulate` with
   inline `sources` and/or local `program_files` (include `CalibData.mod`).
2. Live robot tools require a connected RWS session (`robot_connect` or `ROBOT_IP`).
3. Prefer `robot_write_draft` for review in the browser UI, or `robot_push_module`
   with `dry_run=True` first.
4. `robot_push_module` refuses while RAPID is running, backs up the existing module
   under `.drafts/_backups/`, runs pre-flight simulation, and blocks accidental
   overwrites of `CalibData` / calibrated `PERS tooldata` or `PERS wobjdata` unless
   `allow_calib_overwrite=True`.
"""


def sid() -> str:
    return os.environ.get("RWS_SESSION_ID", "mcp")


def is_read_only() -> bool:
    return os.environ.get("ROBOT_MCP_READ_ONLY", "").strip().lower() in {"1", "true", "yes"}


def to_json(data: Any) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False)


def ensure_connected() -> str:
    """Ensure the MCP session is authenticated, auto-connecting via ROBOT_IP if set."""
    session_id = sid()
    sess = get_session(session_id)
    if sess.get("ip") and sess.get("auth") is not None:
        return sess["ip"]
    env_ip = os.environ.get("ROBOT_IP", "").strip()
    if not env_ip:
        raise RuntimeError("Not connected to a robot controller. Call robot_connect(ip=...) or set ROBOT_IP.")
    set_robot_ip(env_ip, session_id)
    ok, resp = rws_login(
        os.environ.get("ROBOT_USER", "Default User"),
        os.environ.get("ROBOT_PASSWORD", "robotics"),
        session_id,
    )
    if not ok:
        raise RuntimeError(f"Auto-login to {env_ip} failed (HTTP {resp.status_code}).")
    return env_ip


def run_live(fn, *args, **kwargs):
    """Ensure live connection and translate RWS/value errors to RuntimeError."""
    ensure_connected()
    try:
        return fn(sid(), *args, **kwargs)
    except (ValueError, RWSClientError, RWSActionError) as exc:
        raise RuntimeError(str(exc)) from exc


def resolve_program_file(filename: str) -> Path:
    if not filename or "/" in filename or "\\" in filename or filename in {".", ".."}:
        raise ValueError(f"Invalid program filename: {filename!r}")
    root = PROGRAMS_DIR.resolve()
    target = (root / filename).resolve()
    if root not in target.parents:
        raise ValueError(f"Program path escapes programs/: {filename!r}")
    if not target.is_file():
        raise FileNotFoundError(f"Program file not found in programs/: {filename}")
    return target


def collect_companions(task: str, exclude_module: str, session_id: str) -> list[dict[str, str]]:
    """Gather companion program modules in `task` (e.g. CalibData) for pre-flight simulation."""
    companions: list[dict[str, str]] = []
    seen = {exclude_module.lower()}
    try:
        entry = next((t for t in list_tasks(session_id) if t["name"].lower() == task.lower()), None)
        for mod in (entry or {}).get("modules", []):
            name = mod.get("name", "")
            if not name or name.lower() in seen or (mod.get("type") or "").lower() == "sysmod":
                continue
            try:
                raw = read_module_source(task, name, session_id)["content"].decode("utf-8", errors="replace")
                companions.append({"module": declared_module_name(raw, name), "content": raw})
                seen.add(name.lower())
            except Exception:
                continue
    except Exception:
        pass
    if "calibdata" not in seen and (PROGRAMS_DIR / "CalibData.mod").is_file():
        raw = (PROGRAMS_DIR / "CalibData.mod").read_text(encoding="utf-8", errors="replace")
        companions.append({"module": declared_module_name(raw, "CalibData"), "content": raw})
    return companions


def list_local_programs() -> list[dict[str, Any]]:
    exts = {".mod", ".modx", ".sys", ".sysx", ".prg"}
    return [
        {"name": p.name, "size": p.stat().st_size}
        for p in (sorted(PROGRAMS_DIR.iterdir()) if PROGRAMS_DIR.is_dir() else [])
        if p.is_file() and p.suffix.lower() in exts
    ]


def run_preflight_sim(
    task: str,
    module: str,
    declared: str,
    source_text: str,
    session_id: str,
    *,
    force: bool,
    dry_run: bool,
) -> dict[str, Any] | None:
    """Run offline 6-axis + stock pre-flight check before pushing a module."""
    sim_sources = [{"module": declared, "content": source_text}, *collect_companions(task, module, session_id)]
    try:
        sim = simulate_rapid(sim_sources, check_stock=True)
    except SimError as exc:
        if not force and not dry_run:
            raise RuntimeError(f"Pre-flight simulation could not run: {exc}") from exc
        return None
    stock = sim.get("stock") or {}
    summary = {
        **{k: sim[k] for k in ("ok", "moves", "durationFormatted", "errorCount", "warningCount", "minAbsJ5Deg", "issues")},
        "collisionCells": stock.get("collisionCells", 0),
        "firstCollision": stock.get("firstCollision"),
        "rapidCells": stock.get("rapidCells", 0),
        "firstRapidHit": stock.get("firstRapidHit"),
    }
    if not sim["ok"] and not force and not dry_run:
        raise RuntimeError("Pre-flight simulation failed; push aborted. Pass force=True to override.\n" + to_json(summary))
    return summary
