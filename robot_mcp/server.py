#!/usr/bin/env python3
"""Official-SDK MCP server for ABB Robot Web Services (IRC5 / RWS) and the
offline IRB 2400-16 6-axis simulator.

Runs standalone over stdio (default) or Streamable HTTP without requiring the
Flask browser UI to be running, while sharing the same backend services and
`.drafts/` directory as the web app.

Environment variables:
  ROBOT_IP             Optional default robot IP for auto-connect.
  ROBOT_USER           Optional default RWS user (default: "Default User").
  ROBOT_PASSWORD       Optional default RWS password (default: "robotics").
  RWS_SESSION_ID       Session key in backend.state (default: "mcp").
  ROBOT_MCP_READ_ONLY  Set to "1" / "true" to disable robot_push_module.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
from pathlib import Path
from typing import Any

# Allow running `python robot_mcp/server.py` directly from any cwd.
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

# Route all logging to stderr so stdio JSON-RPC frames on stdout stay clean.
logging.basicConfig(
    stream=sys.stderr,
    level=os.environ.get("ROBOT_MCP_LOG_LEVEL", "WARNING").upper(),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

from backend.auth_service import login as rws_login, logout as rws_logout, set_robot_ip
from backend.draft_service import (
    DraftError,
    backup_module,
    delete_draft,
    list_drafts,
    read_draft,
    write_draft,
)
from backend.program_service import PushError, push_module, robot_state
from backend.robot_service import (
    RobotServiceError,
    diff_module_source,
    get_system_info,
    list_files,
    list_tasks,
    read_event_log,
    read_file,
    read_module_source,
    read_rapid_symbol,
    read_robot_position,
)
from backend.rws_client import RWSClientError
from backend.sim_service import SimError, simulate_rapid
from backend.state import get_session

PROGRAMS_DIR = PROJECT_ROOT / "programs"
RAPID_MODULE_RE = re.compile(r"^\s*MODULE\s+([A-Za-z_][A-Za-z0-9_]*)", re.IGNORECASE | re.MULTILINE)
CALIB_PERS_RE = re.compile(
    r"^\s*(?:TASK\s+)?PERS\s+(tooldata|wobjdata)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*([^;]+);",
    re.IGNORECASE | re.MULTILINE,
)
IDENTITY_WOBJ_RE = re.compile(
    r"\[\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*,\s*"
    r"\[\s*1(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*\]\s*,\s*"
    r"\[\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*,\s*"
    r"\[\s*1(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]\s*\]"
)

INSTRUCTIONS = """\
ABB Robot RWS & Offline IRB 2400-16 Simulator MCP server.

Recommended workflow:
1. Offline checks work with zero robot connection: call `robot_simulate` with
   inline RAPID `sources` and/or local `program_files` (e.g.
   `["BowlMill6Axis.mod", "CalibData.mod"]`). Always include companion modules
   such as `CalibData` so tools (`tSpindle`) and work objects (`wEPS`) resolve.
2. Live robot operations require a connected RWS session. Call `robot_connect`
   (or set `ROBOT_IP` in the server environment) before reading live status,
   position, symbols, event logs, or modules.
3. For safe edits, prefer `robot_write_draft` so the operator can review and
   diff in the browser UI, or use `robot_push_module` with `dry_run=True` first.
4. `robot_push_module` refuses while RAPID is running, backs up the existing
   module under `.drafts/_backups/`, runs pre-flight offline simulation, and
   blocks accidental overwrites of `CalibData` / calibrated `PERS tooldata` or
   `PERS wobjdata` unless `allow_calib_overwrite=True`.
"""


def _session_id() -> str:
    return os.environ.get("RWS_SESSION_ID", "mcp")


def _is_read_only() -> bool:
    return os.environ.get("ROBOT_MCP_READ_ONLY", "").strip().lower() in {"1", "true", "yes"}


def _ensure_connected() -> str:
    """Ensure the MCP session is authenticated, auto-connecting via ROBOT_IP if set."""
    sid = _session_id()
    sess = get_session(sid)
    if sess.get("ip") and sess.get("auth") is not None:
        return sess["ip"]

    env_ip = os.environ.get("ROBOT_IP", "").strip()
    if not env_ip:
        raise RuntimeError(
            "Not connected to a robot controller. Call robot_connect(ip=...) first "
            "or set ROBOT_IP in the MCP server environment."
        )

    username = os.environ.get("ROBOT_USER", "Default User")
    password = os.environ.get("ROBOT_PASSWORD", "robotics")
    set_robot_ip(env_ip, sid)
    ok, resp = rws_login(username, password, sid)
    if not ok:
        raise RuntimeError(f"Auto-login to {env_ip} failed (HTTP {resp.status_code}).")
    return env_ip


def _json(data: Any) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False)


def _declared_module_name(content: str, fallback: str) -> str:
    m = RAPID_MODULE_RE.search(content or "")
    return m.group(1) if m else fallback


def _find_calib_declarations(content: str) -> list[dict[str, str]]:
    """Find non-placeholder PERS tooldata/wobjdata declarations that hold taught calibration."""
    found: list[dict[str, str]] = []
    for m in CALIB_PERS_RE.finditer(content or ""):
        dtype = m.group(1).lower()
        name = m.group(2)
        value = m.group(3)
        # Runtime-computed zero/identity wobjdata placeholders (like wBowl) are safe.
        if dtype == "wobjdata" and IDENTITY_WOBJ_RE.search(value):
            continue
        found.append({"type": dtype, "name": name})
    return found


def _resolve_program_file(filename: str) -> Path:
    """Resolve a filename safely inside the repository's `programs/` directory."""
    if not filename or "/" in filename or "\\" in filename or filename in {".", ".."}:
        raise ValueError(f"Invalid program filename: {filename!r}")
    root = PROGRAMS_DIR.resolve()
    target = (root / filename).resolve()
    if root not in target.parents:
        raise ValueError(f"Program path escapes programs/: {filename!r}")
    if not target.is_file():
        raise FileNotFoundError(f"Program file not found in programs/: {filename}")
    return target


def _collect_companion_sources(task: str, exclude_module: str, sid: str) -> list[dict[str, str]]:
    """Gather other program modules in `task` (e.g. CalibData) for pre-flight simulation."""
    companions: list[dict[str, str]] = []
    seen = {exclude_module.lower()}

    try:
        tasks = list_tasks(sid)
        task_entry = next((t for t in tasks if t["name"].lower() == task.lower()), None)
        if task_entry:
            for mod in task_entry.get("modules", []):
                mname = mod.get("name", "")
                mtype = (mod.get("type") or "").lower()
                if not mname or mname.lower() in seen or mtype == "sysmod":
                    continue
                try:
                    raw = read_module_source(task, mname, sid)["content"].decode("utf-8", errors="replace")
                    companions.append({"module": _declared_module_name(raw, mname), "content": raw})
                    seen.add(mname.lower())
                except Exception:
                    continue
    except Exception:
        pass

    # If no CalibData came from the controller, check local programs/CalibData.mod as fallback.
    if "calibdata" not in seen:
        local_calib = PROGRAMS_DIR / "CalibData.mod"
        if local_calib.is_file():
            raw = local_calib.read_text(encoding="utf-8", errors="replace")
            companions.append({"module": _declared_module_name(raw, "CalibData"), "content": raw})

    return companions


def create_mcp_server(host: str = "127.0.0.1", port: int = 8081) -> FastMCP:
    """Construct and configure the FastMCP server with all tools, resources, and prompts."""
    mcp = FastMCP(
        name="abb-robot-rws",
        instructions=INSTRUCTIONS,
        host=host,
        port=port,
    )

    RO = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True)
    RO_LOCAL = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    LOCAL_WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False)

    # ------------------------------------------------------------------
    # Connection & live robot telemetry
    # ------------------------------------------------------------------

    @mcp.tool(
        annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=True),
    )
    def robot_connect(
        ip: str | None = None,
        username: str | None = None,
        password: str | None = None,
    ) -> str:
        """Connect and authenticate to an ABB IRC5 controller via RWS (HTTP Digest Auth).

        Defaults to ROBOT_IP, ROBOT_USER ("Default User"), and ROBOT_PASSWORD ("robotics")
        from environment variables when omitted. Credentials stay in server memory only.
        """
        target_ip = (ip or os.environ.get("ROBOT_IP", "")).strip()
        if not target_ip:
            raise ValueError("Robot IP is required (pass `ip` or set ROBOT_IP).")

        user = username if username is not None else os.environ.get("ROBOT_USER", "Default User")
        pwd = password if password is not None else os.environ.get("ROBOT_PASSWORD", "robotics")
        sid = _session_id()
        set_robot_ip(target_ip, sid)
        try:
            ok, resp = rws_login(user, pwd, sid)
        except RWSClientError as exc:
            raise RuntimeError(f"Could not reach robot at {target_ip}: {exc}") from exc

        if not ok:
            raise RuntimeError(f"Login failed at {target_ip} (HTTP {resp.status_code}).")

        state = robot_state(sid)
        try:
            sys_info = get_system_info(sid)
        except Exception:
            sys_info = {}
        return _json({"ok": True, "ip": target_ip, "user": user, "state": state, "system": sys_info})

    @mcp.tool(
        annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False),
    )
    def robot_disconnect() -> str:
        """Log out and close the MCP server's RWS session."""
        rws_logout(_session_id())
        return _json({"ok": True, "disconnected": True})

    @mcp.tool(annotations=RO)
    def robot_status(task: str = "T_ROB1") -> str:
        """Read live robot status: operating mode (AUTO/MANR/MANF), execution state
        (running/stopped), controller/motor state, active program pointer, and system info.
        """
        ip = _ensure_connected()
        sid = _session_id()
        try:
            state = robot_state(sid, task=task)
            sys_info = get_system_info(sid) if state.get("reachable") else {}
        except (RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json({"ip": ip, "read_only_mcp": _is_read_only(), "state": state, "system": sys_info})

    @mcp.tool(annotations=RO)
    def robot_get_position(
        mechunit: str = "ROB_1",
        tool: str | None = None,
        wobj: str | None = None,
        coordinate: str | None = None,
    ) -> str:
        """Read live robot joint angles (J1..J6 in degrees) and Cartesian TCP pose (mm, quaternion)."""
        _ensure_connected()
        try:
            data = read_robot_position(
                _session_id(),
                mechunit=mechunit,
                tool=tool,
                wobj=wobj,
                coordinate=coordinate,
            )
        except (RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json(data)

    @mcp.tool(annotations=RO)
    def robot_read_elog(domain: int = 0, limit: int = 20) -> str:
        """Read recent ABB controller event log entries (syntax errors, motion errors, warnings).

        `domain`: 0 = all domains, 1 = common, 2 = operational, 3 = system, 4 = hardware, 5 = program, 6 = motion.
        """
        _ensure_connected()
        try:
            data = read_event_log(_session_id(), domain=domain, limit=limit)
        except (RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json(data)

    # ------------------------------------------------------------------
    # Controller RAPID modules, symbols, and files
    # ------------------------------------------------------------------

    @mcp.tool(annotations=RO)
    def robot_list_tasks() -> str:
        """List all RAPID tasks on the connected robot and their loaded program/system modules."""
        _ensure_connected()
        try:
            tasks = list_tasks(_session_id())
        except (RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json({"tasks": tasks})

    @mcp.tool(annotations=RO)
    def robot_read_module(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Read a RAPID module's source code from the connected robot controller."""
        _ensure_connected()
        try:
            source = read_module_source(task, module, _session_id())
        except FileNotFoundError as exc:
            raise RuntimeError(f"Module {task}/{module} was not found on the controller filesystem.") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc
        return source["content"].decode("utf-8", errors="replace")

    @mcp.tool(annotations=RO)
    def robot_read_symbol(symbol: str, task: str = "T_ROB1", module: str = "") -> str:
        """Read a live RAPID variable / PERS / CONST value from controller memory
        (for example `tSpindle`, `wEPS`, `jHover`, `nHalfCorr`, or `nAirCut`).
        """
        _ensure_connected()
        try:
            data = read_rapid_symbol(_session_id(), task=task, module=module, symbol=symbol)
        except (ValueError, RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json(data)

    @mcp.tool(annotations=RO)
    def robot_list_files(path: str = "$HOME") -> str:
        """List files and directories on the controller filesystem under `path` (default `$HOME`)."""
        _ensure_connected()
        try:
            data = list_files(_session_id(), path=path)
        except (RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return _json(data)

    @mcp.tool(annotations=RO)
    def robot_read_file(path: str) -> str:
        """Read a text file from the controller filesystem (e.g. `$HOME/MainModule.mod`)."""
        _ensure_connected()
        try:
            data = read_file(_session_id(), path=path)
        except (ValueError, RWSClientError, RobotServiceError) as exc:
            raise RuntimeError(str(exc)) from exc
        return data["content"].decode("utf-8", errors="replace")

    # ------------------------------------------------------------------
    # Offline IRB 2400-16 6-axis kinematics & stock-removal simulator
    # ------------------------------------------------------------------

    @mcp.tool(annotations=RO_LOCAL)
    def robot_simulate(
        sources: list[dict[str, str]] | None = None,
        program_files: list[str] | None = None,
        entry: str | None = None,
        start_joints: list[float] | None = None,
        check_stock: bool = True,
        stock_overrides: dict[str, Any] | None = None,
    ) -> str:
        """Run the offline IRB 2400-16 6-axis kinematics, singularity, joint-speed,
        and 3D EPS stock + Fraese_mit_FTS head-collision simulator (works offline,
        no robot connection required).

        Provide `sources` (`[{"module": "MainModule", "content": "..."}]`) and/or
        `program_files` (filenames inside `programs/`, e.g. `["BowlMill6Axis.mod", "CalibData.mod"]`).
        """
        combined: list[dict[str, str]] = []
        for item in sources or []:
            content = item.get("content", "")
            mod_name = item.get("module") or _declared_module_name(content, "Module")
            combined.append({"module": mod_name, "content": content})

        for fname in program_files or []:
            fpath = _resolve_program_file(fname)
            content = fpath.read_text(encoding="utf-8", errors="replace")
            combined.append({"module": _declared_module_name(content, fpath.stem), "content": content})

        if not combined:
            raise ValueError("Provide at least one entry in `sources` or `program_files`.")

        try:
            report = simulate_rapid(
                sources=combined,
                entry=entry,
                start_joints=start_joints,
                check_stock=check_stock,
                stock_overrides=stock_overrides,
            )
        except SimError as exc:
            raise RuntimeError(str(exc)) from exc
        return _json(report)

    # ------------------------------------------------------------------
    # Local drafts (shared with browser Web UI)
    # ------------------------------------------------------------------

    @mcp.tool(annotations=RO_LOCAL)
    def robot_list_drafts() -> str:
        """List all local RAPID drafts stored in `.drafts/` for review in the Web UI."""
        return _json({"drafts": list_drafts()})

    @mcp.tool(annotations=RO_LOCAL)
    def robot_read_draft(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Read a local RAPID module draft from `.drafts/`."""
        try:
            content = read_draft(task, module)
        except DraftError as exc:
            raise ValueError(str(exc)) from exc
        if content is None:
            raise RuntimeError(f"No draft found for {task}/{module}.")
        return content

    @mcp.tool(annotations=LOCAL_WRITE)
    def robot_write_draft(
        task: str,
        module: str,
        content: str,
        simulate: bool = False,
    ) -> str:
        """Create or replace a local draft under `.drafts/` without touching the robot.

        The draft becomes immediately available in the Web UI (`⋯ → Load draft` / `Diff`).
        Set `simulate=True` to also run the offline IRB 2400-16 simulator (pairing local
        `programs/CalibData.mod` if present) and include the summary in the result.
        """
        try:
            path = write_draft(task, module, content)
        except DraftError as exc:
            raise ValueError(str(exc)) from exc

        result: dict[str, Any] = {"ok": True, "task": task, "module": module, "path": str(path)}
        if simulate:
            sim_sources = [{"module": _declared_module_name(content, module), "content": content}]
            if module.lower() != "calibdata" and (PROGRAMS_DIR / "CalibData.mod").is_file():
                calib_raw = (PROGRAMS_DIR / "CalibData.mod").read_text(encoding="utf-8", errors="replace")
                sim_sources.append({"module": _declared_module_name(calib_raw, "CalibData"), "content": calib_raw})
            try:
                sim = simulate_rapid(sim_sources, check_stock=True)
                result["simulation"] = {
                    "ok": sim["ok"],
                    "moves": sim["moves"],
                    "durationFormatted": sim["durationFormatted"],
                    "errorCount": sim["errorCount"],
                    "warningCount": sim["warningCount"],
                    "issues": sim["issues"],
                    "minAbsJ5Deg": sim["minAbsJ5Deg"],
                    "stock": sim["stock"],
                }
            except SimError as exc:
                result["simulation_error"] = str(exc)
        return _json(result)

    @mcp.tool(annotations=RO)
    def robot_diff_draft(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Show a unified diff between the live controller module and its local draft."""
        _ensure_connected()
        try:
            draft = read_draft(task, module)
        except DraftError as exc:
            raise ValueError(str(exc)) from exc
        if draft is None:
            raise RuntimeError(f"No draft found for {task}/{module}.")
        try:
            diff = diff_module_source(task, module, draft, _session_id(), to_label="draft")
        except FileNotFoundError as exc:
            raise RuntimeError(f"Module {task}/{module} was not found on the controller.") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc
        return diff or "(no differences)"

    @mcp.tool(annotations=LOCAL_WRITE)
    def robot_clear_draft(task: str, module: str) -> str:
        """Delete a local RAPID module draft from `.drafts/`. Does not touch the robot."""
        try:
            path = delete_draft(task, module)
        except DraftError as exc:
            raise ValueError(str(exc)) from exc
        return _json({"ok": True, "deleted": str(path)})

    # ------------------------------------------------------------------
    # Guarded controller push (with backup, simulation & calibration lock)
    # ------------------------------------------------------------------

    @mcp.tool(
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=True,
        ),
    )
    def robot_push_module(
        task: str = "T_ROB1",
        module: str = "MainModule",
        content: str | None = None,
        from_draft: bool = False,
        set_pp_main: bool = True,
        simulate_before_push: bool = True,
        allow_calib_overwrite: bool = False,
        dry_run: bool = False,
        force: bool = False,
    ) -> str:
        """Upload a RAPID module to the controller, load (replace) it into `task`,
        and optionally reset the program pointer to `main`.

        Safety guardrails:
        - Blocked when ROBOT_MCP_READ_ONLY=1.
        - Refuses to overwrite `CalibData` or any module declaring `PERS tooldata` /
          `PERS wobjdata` unless `allow_calib_overwrite=True`.
        - Runs offline IRB 2400-16 simulation first (`simulate_before_push=True`) and
          refuses on syntax/reach errors or head/stock collisions unless `force=True`.
        - Automatically saves a timestamped backup of the previous controller module
          under `.drafts/_backups/` before overwriting.
        - Use `dry_run=True` to preview diff, calibration checks, and simulation without
          writing anything to the controller.
        """
        if _is_read_only() and not dry_run:
            raise RuntimeError(
                "MCP server is running in read-only mode (ROBOT_MCP_READ_ONLY=1). "
                "Use robot_write_draft to propose changes for review in the Web UI."
            )

        _ensure_connected()
        sid = _session_id()

        if from_draft:
            try:
                source_text = read_draft(task, module)
            except DraftError as exc:
                raise ValueError(str(exc)) from exc
            if source_text is None:
                raise RuntimeError(f"No local draft found for {task}/{module}.")
        else:
            source_text = content

        if not source_text or not source_text.strip():
            raise ValueError("Provide non-empty `content` or set `from_draft=True`.")

        declared = _declared_module_name(source_text, module)
        if declared.lower() != module.lower():
            raise ValueError(
                f"Source declares `MODULE {declared}`, which does not match target module `{module}`."
            )

        calib_decls = _find_calib_declarations(source_text)
        is_calib_target = module.lower() == "calibdata" or bool(calib_decls)
        if is_calib_target and not allow_calib_overwrite:
            names = ", ".join(f"{d['type']} {d['name']}" for d in calib_decls) or module
            raise RuntimeError(
                f"Blocked: pushing `{module}` would overwrite calibrated PERS data ({names}) "
                "on the robot. Confirm with the operator and pass allow_calib_overwrite=True "
                "only if you intentionally want to replace those values."
            )

        # Compute diff against existing controller module (if present).
        existing_text = None
        diff_text = ""
        try:
            existing_text = read_module_source(task, module, sid)["content"].decode("utf-8", errors="replace")
            diff_text = diff_module_source(task, module, source_text, sid, to_label="proposed")
        except FileNotFoundError:
            diff_text = "(new module on controller)"
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc

        # Pre-flight simulation check.
        sim_summary = None
        if simulate_before_push:
            sim_sources = [{"module": declared, "content": source_text}]
            sim_sources.extend(_collect_companion_sources(task, module, sid))
            try:
                sim = simulate_rapid(sim_sources, check_stock=True)
            except SimError as exc:
                if not force and not dry_run:
                    raise RuntimeError(f"Pre-flight simulation could not run: {exc}") from exc
                sim = None

            if sim is not None:
                stock = sim.get("stock") or {}
                sim_summary = {
                    "ok": sim["ok"],
                    "moves": sim["moves"],
                    "durationFormatted": sim["durationFormatted"],
                    "errorCount": sim["errorCount"],
                    "warningCount": sim["warningCount"],
                    "minAbsJ5Deg": sim["minAbsJ5Deg"],
                    "issues": sim["issues"],
                    "collisionCells": stock.get("collisionCells", 0),
                    "firstCollision": stock.get("firstCollision"),
                    "rapidCells": stock.get("rapidCells", 0),
                    "firstRapidHit": stock.get("firstRapidHit"),
                }
                if not sim["ok"] and not force and not dry_run:
                    raise RuntimeError(
                        "Pre-flight simulation failed; push aborted. Pass force=True to override.\n"
                        + _json(sim_summary)
                    )

        if dry_run:
            return _json({
                "ok": True,
                "dry_run": True,
                "task": task,
                "module": module,
                "calibration_declarations": calib_decls,
                "simulation": sim_summary,
                "diff": diff_text or "(no differences)",
            })

        backup_path = None
        if existing_text is not None:
            try:
                backup_path = str(backup_module(task, module, existing_text))
            except DraftError:
                backup_path = None

        try:
            pushed = push_module(task, module, source_text.encode("utf-8"), sid, set_pp_main=set_pp_main)
        except PushError as exc:
            detail = exc.to_dict()
            hint = f" Hint: {detail['hint']}" if detail.get("hint") else ""
            raise RuntimeError(f"Push failed at step '{detail['step']}': {detail['error']}.{hint}") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc

        return _json({
            **pushed,
            "backup_path": backup_path,
            "simulation": sim_summary,
        })

    # ------------------------------------------------------------------
    # MCP Resources & Resource Templates
    # ------------------------------------------------------------------

    @mcp.resource("robot://state", mime_type="application/json")
    def resource_state() -> str:
        """Current live ABB robot controller status (mode, execution, motors, PP)."""
        return robot_status()

    @mcp.resource("robot://tasks", mime_type="application/json")
    def resource_tasks() -> str:
        """Loaded RAPID tasks and modules on the connected robot."""
        return robot_list_tasks()

    @mcp.resource("robot://module/{task}/{module}", mime_type="text/plain")
    def resource_module(task: str, module: str) -> str:
        """RAPID source code of a loaded module on the connected robot."""
        return robot_read_module(task=task, module=module)

    @mcp.resource("robot://drafts", mime_type="application/json")
    def resource_drafts() -> str:
        """Local RAPID module drafts stored under `.drafts/`."""
        return robot_list_drafts()

    @mcp.resource("robot://draft/{task}/{module}", mime_type="text/plain")
    def resource_draft(task: str, module: str) -> str:
        """Source code of a specific local draft in `.drafts/`."""
        return robot_read_draft(task=task, module=module)

    @mcp.resource("robot://programs", mime_type="application/json")
    def resource_programs() -> str:
        """Local RAPID program files in the repository's `programs/` folder."""
        files = []
        if PROGRAMS_DIR.is_dir():
            for p in sorted(PROGRAMS_DIR.iterdir()):
                if p.is_file() and p.suffix.lower() in {".mod", ".modx", ".sys", ".sysx", ".prg"}:
                    files.append({"name": p.name, "size": p.stat().st_size})
        return _json({"programs": files})

    @mcp.resource("robot://program/{filename}", mime_type="text/plain")
    def resource_program(filename: str) -> str:
        """Source code of a local RAPID file in `programs/`."""
        return _resolve_program_file(filename).read_text(encoding="utf-8", errors="replace")

    # ------------------------------------------------------------------
    # MCP Prompts
    # ------------------------------------------------------------------

    @mcp.prompt()
    def review_rapid_module(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Guide an agent to inspect and simulate a RAPID module for safety issues."""
        return (
            f"Inspect RAPID module `{task}/{module}`:\n"
            f"1. Read `{module}` (and companion modules like `CalibData` if present) using `robot_read_module` "
            f"or local `programs/` files.\n"
            f"2. Run `robot_simulate` with `check_stock=True` on the combined modules.\n"
            f"3. Report any syntax/reach errors, wrist singularity margins (`minAbsJ5Deg`), "
            f"peak wrist speeds (`J4`/`J6`), stock/head collisions (`Fraese_mit_FTS`), and whether any "
            f"calibrated `PERS tooldata`/`wobjdata` declarations risk being overwritten on push."
        )

    @mcp.prompt()
    def sync_calibration(task: str = "T_ROB1", module: str = "CalibData") -> str:
        """Guide an agent to pull live calibrated `tSpindle` and `wEPS` values from the robot."""
        return (
            f"Read live calibrated tool and work object values from `{task}/{module}` on the connected robot:\n"
            f"1. Call `robot_status` to confirm connection.\n"
            f"2. Call `robot_read_symbol` for `tSpindle` and `wEPS` in `{task}/{module}`.\n"
            f"3. Show the live values alongside `programs/CalibData.mod` and ask before overwriting anything."
        )

    return mcp


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="ABB Robot RWS & Offline Simulator MCP server")
    parser.add_argument(
        "--transport",
        choices=("stdio", "streamable-http", "sse"),
        default=os.environ.get("ROBOT_MCP_TRANSPORT", "stdio"),
        help="MCP transport protocol (default: stdio)",
    )
    parser.add_argument("--host", default=os.environ.get("ROBOT_MCP_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("ROBOT_MCP_PORT", "8081")))
    args = parser.parse_args(argv)

    server = create_mcp_server(host=args.host, port=args.port)
    server.run(transport=args.transport)


if __name__ == "__main__":
    main()
