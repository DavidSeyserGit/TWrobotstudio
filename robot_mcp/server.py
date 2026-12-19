#!/usr/bin/env python3
"""Official-SDK MCP server for ABB Robot Web Services (IRC5 / RWS) and the
offline IRB 2400-16 6-axis simulator.
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

logging.basicConfig(
    stream=sys.stderr,
    level=os.environ.get("ROBOT_MCP_LOG_LEVEL", "WARNING").upper(),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

from backend.auth_service import login as rws_login, logout as rws_logout, set_robot_ip
from backend.control_service import list_files, list_io_signals, read_event_log, read_file, read_robot_position
from backend.draft_service import DraftError, backup_module, delete_draft, list_drafts, read_draft, write_draft
from backend.parsers import declared_module_name, find_calib_declarations
from backend.robot_service import (
    diff_module_source,
    list_rapid_symbols,
    list_tasks,
    push_module,
    read_module_source,
    read_rapid_symbol,
)
from backend.rws_client import RWSActionError, RWSClientError
from backend.rws_ops import get_system_info, robot_state
from backend.sim_service import SimError, simulate_rapid
from robot_mcp.helpers import (
    INSTRUCTIONS,
    PROGRAMS_DIR,
    ensure_connected,
    is_read_only,
    list_local_programs,
    resolve_program_file,
    run_live,
    run_preflight_sim,
    sid,
    to_json,
)


def create_mcp_server(host: str = "127.0.0.1", port: int = 8081) -> FastMCP:
    mcp = FastMCP(name="abb-robot-rws", instructions=INSTRUCTIONS, host=host, port=port)

    RO = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True)
    RO_LOCAL = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    LOCAL_WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False)

    # ---- Connection & live telemetry ---------------------------------------

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=True))
    def robot_connect(ip: str | None = None, username: str | None = None, password: str | None = None) -> str:
        """Connect and authenticate to an ABB IRC5 controller via RWS (HTTP Digest Auth)."""
        target_ip = (ip or os.environ.get("ROBOT_IP", "")).strip()
        if not target_ip:
            raise ValueError("Robot IP is required (pass `ip` or set ROBOT_IP).")
        user = username if username is not None else os.environ.get("ROBOT_USER", "Default User")
        pwd = password if password is not None else os.environ.get("ROBOT_PASSWORD", "robotics")
        session_id = sid()
        set_robot_ip(target_ip, session_id)
        try:
            ok, resp = rws_login(user, pwd, session_id)
        except RWSClientError as exc:
            raise RuntimeError(f"Could not reach robot at {target_ip}: {exc}") from exc
        if not ok:
            raise RuntimeError(f"Login failed at {target_ip} (HTTP {resp.status_code}).")
        try:
            sys_info = get_system_info(session_id)
        except Exception:
            sys_info = {}
        return to_json({"ok": True, "ip": target_ip, "user": user, "state": robot_state(session_id), "system": sys_info})

    @mcp.tool(annotations=LOCAL_WRITE)
    def robot_disconnect() -> str:
        """Log out and close the MCP server's RWS session."""
        rws_logout(sid())
        return to_json({"ok": True, "disconnected": True})

    @mcp.tool(annotations=RO)
    def robot_status(task: str = "T_ROB1") -> str:
        """Read live robot status (mode, execution, motors, speed override, PP, system info)."""
        ip, session_id = ensure_connected(), sid()
        try:
            state = robot_state(session_id, task=task)
            sys_info = get_system_info(session_id) if state.get("reachable") else {}
        except (RWSClientError, RWSActionError) as exc:
            raise RuntimeError(str(exc)) from exc
        return to_json({"ip": ip, "read_only_mcp": is_read_only(), "state": state, "system": sys_info})

    @mcp.tool(annotations=RO)
    def robot_get_position(
        mechunit: str = "ROB_1", tool: str | None = None, wobj: str | None = None, coordinate: str | None = None
    ) -> str:
        """Read live joint angles (J1..J6 deg) and Cartesian TCP pose (mm, quaternion)."""
        return to_json(run_live(read_robot_position, mechunit=mechunit, tool=tool, wobj=wobj, coordinate=coordinate))

    @mcp.tool(annotations=RO)
    def robot_read_elog(domain: int = 0, limit: int = 20) -> str:
        """Read recent ABB controller event log entries (domain 0 = all domains)."""
        return to_json(run_live(read_event_log, domain=domain, limit=limit))

    # ---- RAPID modules, symbols, I/O & files -------------------------------

    @mcp.tool(annotations=RO)
    def robot_list_tasks() -> str:
        """List all RAPID tasks on the connected robot and their loaded modules."""
        return to_json({"tasks": run_live(list_tasks)})

    @mcp.tool(annotations=RO)
    def robot_read_module(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Read a RAPID module's source code from the connected robot controller."""
        ensure_connected()
        try:
            return read_module_source(task, module, sid())["content"].decode("utf-8", errors="replace")
        except FileNotFoundError as exc:
            raise RuntimeError(f"Module {task}/{module} was not found on the controller filesystem.") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc

    @mcp.tool(annotations=RO)
    def robot_read_symbol(symbol: str, task: str = "T_ROB1", module: str = "") -> str:
        """Read a live RAPID variable / PERS / CONST value from controller memory."""
        return to_json(run_live(read_rapid_symbol, task=task, module=module, symbol=symbol))

    @mcp.tool(annotations=RO)
    def robot_list_symbols(task: str = "T_ROB1", module: str = "", include_const: bool = False) -> str:
        """List module-level RAPID PERS/VAR symbols and their live values from controller memory."""
        return to_json(run_live(list_rapid_symbols, task=task, module=module, include_values=True, include_const=include_const))

    @mcp.tool(annotations=RO)
    def robot_list_io(signal_type: str = "", search: str = "") -> str:
        """List controller I/O signals (DI, DO, AI, AO, GI, GO) with live values."""
        return to_json(run_live(list_io_signals, signal_type=signal_type or None, search=search or None))

    @mcp.tool(annotations=RO)
    def robot_list_files(path: str = "$HOME") -> str:
        """List files and directories on the controller filesystem under `path`."""
        return to_json(run_live(list_files, path=path))

    @mcp.tool(annotations=RO)
    def robot_read_file(path: str) -> str:
        """Read a text file from the controller filesystem (e.g. `$HOME/MainModule.mod`)."""
        return run_live(read_file, path=path)["content"].decode("utf-8", errors="replace")

    # ---- Offline IRB 2400-16 simulator -------------------------------------

    @mcp.tool(annotations=RO_LOCAL)
    def robot_simulate(
        sources: list[dict[str, str]] | None = None,
        program_files: list[str] | None = None,
        entry: str | None = None,
        start_joints: list[float] | None = None,
        check_stock: bool = True,
        stock_overrides: dict[str, Any] | None = None,
    ) -> str:
        """Run the offline IRB 2400-16 6-axis kinematics, singularity, and 3D stock/collision simulator."""
        combined = [
            {"module": item.get("module") or declared_module_name(item.get("content", ""), "Module"), "content": item.get("content", "")}
            for item in (sources or [])
        ]
        for fname in program_files or []:
            fpath = resolve_program_file(fname)
            content = fpath.read_text(encoding="utf-8", errors="replace")
            combined.append({"module": declared_module_name(content, fpath.stem), "content": content})
        if not combined:
            raise ValueError("Provide at least one entry in `sources` or `program_files`.")
        try:
            return to_json(simulate_rapid(
                sources=combined, entry=entry, start_joints=start_joints,
                check_stock=check_stock, stock_overrides=stock_overrides,
            ))
        except SimError as exc:
            raise RuntimeError(str(exc)) from exc

    # ---- Local drafts ------------------------------------------------------

    @mcp.tool(annotations=RO_LOCAL)
    def robot_list_drafts() -> str:
        """List all local RAPID drafts stored in `.drafts/`."""
        return to_json({"drafts": list_drafts()})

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
    def robot_write_draft(task: str, module: str, content: str, simulate: bool = False) -> str:
        """Create or replace a local draft under `.drafts/` without touching the robot."""
        try:
            path = write_draft(task, module, content)
        except DraftError as exc:
            raise ValueError(str(exc)) from exc
        result: dict[str, Any] = {"ok": True, "task": task, "module": module, "path": str(path)}
        if simulate:
            sim_sources = [{"module": declared_module_name(content, module), "content": content}]
            if module.lower() != "calibdata" and (PROGRAMS_DIR / "CalibData.mod").is_file():
                calib = (PROGRAMS_DIR / "CalibData.mod").read_text(encoding="utf-8", errors="replace")
                sim_sources.append({"module": declared_module_name(calib, "CalibData"), "content": calib})
            try:
                sim = simulate_rapid(sim_sources, check_stock=True)
                result["simulation"] = {k: sim[k] for k in (
                    "ok", "moves", "durationFormatted", "errorCount", "warningCount", "issues", "minAbsJ5Deg", "stock"
                )}
            except SimError as exc:
                result["simulation_error"] = str(exc)
        return to_json(result)

    @mcp.tool(annotations=RO)
    def robot_diff_draft(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Show a unified diff between the live controller module and its local draft."""
        ensure_connected()
        draft = robot_read_draft(task=task, module=module)
        try:
            return diff_module_source(task, module, draft, sid(), to_label="draft") or "(no differences)"
        except FileNotFoundError as exc:
            raise RuntimeError(f"Module {task}/{module} was not found on the controller.") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc

    @mcp.tool(annotations=LOCAL_WRITE)
    def robot_clear_draft(task: str, module: str) -> str:
        """Delete a local RAPID module draft from `.drafts/`."""
        try:
            return to_json({"ok": True, "deleted": str(delete_draft(task, module))})
        except DraftError as exc:
            raise ValueError(str(exc)) from exc

    # ---- Guarded controller upload -----------------------------------------

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, idempotentHint=False, openWorldHint=True))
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
        """Upload, load (replace), and optionally reset PP to `main` with backup, simulation & calibration guards."""
        if is_read_only() and not dry_run:
            raise RuntimeError("MCP server is in read-only mode (ROBOT_MCP_READ_ONLY=1). Use robot_write_draft instead.")
        ensure_connected()
        session_id = sid()

        source_text = robot_read_draft(task=task, module=module) if from_draft else content
        if not source_text or not source_text.strip():
            raise ValueError("Provide non-empty `content` or set `from_draft=True`.")

        declared = declared_module_name(source_text, module)
        if declared.lower() != module.lower():
            raise ValueError(f"Source declares `MODULE {declared}`, which does not match target `{module}`.")

        calib_decls = find_calib_declarations(source_text)
        if (module.lower() == "calibdata" or calib_decls) and not allow_calib_overwrite:
            names = ", ".join(f"{d['type']} {d['name']}" for d in calib_decls) or module
            raise RuntimeError(
                f"Blocked: pushing `{module}` would overwrite calibrated PERS data ({names}). "
                "Confirm with the operator and pass allow_calib_overwrite=True if intended."
            )

        existing_text, diff_text = None, "(new module on controller)"
        try:
            existing_text = read_module_source(task, module, session_id)["content"].decode("utf-8", errors="replace")
            diff_text = diff_module_source(task, module, source_text, session_id, to_label="proposed")
        except FileNotFoundError:
            pass
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc

        sim_summary = (
            run_preflight_sim(task, module, declared, source_text, session_id, force=force, dry_run=dry_run)
            if simulate_before_push
            else None
        )

        if dry_run:
            return to_json({
                "ok": True, "dry_run": True, "task": task, "module": module,
                "calibration_declarations": calib_decls, "simulation": sim_summary,
                "diff": diff_text or "(no differences)",
            })

        backup_path = None
        if existing_text is not None:
            try:
                backup_path = str(backup_module(task, module, existing_text))
            except DraftError:
                pass

        try:
            pushed = push_module(task, module, source_text.encode("utf-8"), session_id, set_pp_main=set_pp_main)
        except RWSActionError as exc:
            d = exc.to_dict()
            hint = f" Hint: {d['hint']}" if d.get("hint") else ""
            raise RuntimeError(f"Push failed at step '{d.get('step', 'push')}': {d['error']}.{hint}") from exc
        except RWSClientError as exc:
            raise RuntimeError(str(exc)) from exc
        return to_json({**pushed, "backup_path": backup_path, "simulation": sim_summary})

    # ---- Resources & Prompts -----------------------------------------------

    @mcp.resource("robot://state", mime_type="application/json")
    def resource_state() -> str: return robot_status()

    @mcp.resource("robot://tasks", mime_type="application/json")
    def resource_tasks() -> str: return robot_list_tasks()

    @mcp.resource("robot://module/{task}/{module}", mime_type="text/plain")
    def resource_module(task: str, module: str) -> str: return robot_read_module(task=task, module=module)

    @mcp.resource("robot://drafts", mime_type="application/json")
    def resource_drafts() -> str: return robot_list_drafts()

    @mcp.resource("robot://draft/{task}/{module}", mime_type="text/plain")
    def resource_draft(task: str, module: str) -> str: return robot_read_draft(task=task, module=module)

    @mcp.resource("robot://programs", mime_type="application/json")
    def resource_programs() -> str: return to_json({"programs": list_local_programs()})

    @mcp.resource("robot://program/{filename}", mime_type="text/plain")
    def resource_program(filename: str) -> str:
        return resolve_program_file(filename).read_text(encoding="utf-8", errors="replace")

    @mcp.prompt()
    def review_rapid_module(task: str = "T_ROB1", module: str = "MainModule") -> str:
        """Guide an agent to inspect and simulate a RAPID module for safety issues."""
        return (
            f"Inspect RAPID module `{task}/{module}`:\n"
            f"1. Read `{module}` (and `CalibData` if present) using `robot_read_module` or local `programs/`.\n"
            f"2. Run `robot_simulate` with `check_stock=True` on the combined modules.\n"
            f"3. Report syntax/reach errors, `minAbsJ5Deg`, peak wrist speeds, stock/head collisions, "
            f"and any calibrated `PERS tooldata`/`wobjdata` declarations."
        )

    @mcp.prompt()
    def sync_calibration(task: str = "T_ROB1", module: str = "CalibData") -> str:
        """Guide an agent to pull live calibrated `tSpindle` and `wEPS` values from the robot."""
        return (
            f"Read live calibrated tool and work object values from `{task}/{module}`:\n"
            f"1. Call `robot_status` to confirm connection.\n"
            f"2. Call `robot_read_symbol` for `tSpindle` and `wEPS` in `{task}/{module}`.\n"
            f"3. Compare with `programs/CalibData.mod` and ask before overwriting anything."
        )

    return mcp


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="ABB Robot RWS & Offline Simulator MCP server")
    parser.add_argument("--transport", choices=("stdio", "streamable-http", "sse"), default=os.environ.get("ROBOT_MCP_TRANSPORT", "stdio"))
    parser.add_argument("--host", default=os.environ.get("ROBOT_MCP_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("ROBOT_MCP_PORT", "8081")))
    args = parser.parse_args(argv)
    create_mcp_server(host=args.host, port=args.port).run(transport=args.transport)


if __name__ == "__main__":
    main()
