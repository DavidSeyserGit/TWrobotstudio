# ABB Robot RWS & Simulator MCP Server (`robot_mcp`)

Official-SDK Model Context Protocol (MCP) server for ABB IRC5 controllers (RWS) and the offline IRB 2400-16 6-axis kinematics + EPS stock-removal simulator.

Works **standalone** over `stdio` (default) or `streamable-http` without needing the Flask browser UI running, while sharing the same `backend/` services and `.drafts/` directory with the web app.

## Setup

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Node.js (`node`) is used for `robot_simulate` (offline kinematics & stock simulation).

## Running

### Stdio (Claude Code, Codex, Cursor, Claude Desktop, T3 Code)

```bash
.venv/bin/python -m robot_mcp
```

Example MCP client JSON config (adjust paths to your checkout):

```json
{
  "mcpServers": {
    "abb-robot": {
      "command": "/path/to/TWrobotstudio/.venv/bin/python",
      "args": ["-m", "robot_mcp"],
      "env": {
        "ROBOT_IP": "10.10.10.2",
        "ROBOT_USER": "Default User",
        "ROBOT_PASSWORD": "robotics"
      }
    }
  }
}
```

### Streamable HTTP (optional)

```bash
.venv/bin/python -m robot_mcp --transport streamable-http --host 127.0.0.1 --port 8081
```

Endpoint: `http://127.0.0.1:8081/mcp`.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ROBOT_IP` | *(unset)* | Auto-connect IP when a live robot tool is called without `robot_connect` |
| `ROBOT_USER` | `Default User` | RWS username |
| `ROBOT_PASSWORD` | `robotics` | RWS password (kept in server memory only) |
| `RWS_SESSION_ID` | `mcp` | Session key in `backend.state` |
| `ROBOT_MCP_READ_ONLY` | `0` | Set to `1` to disable `robot_push_module` (draft-only mode) |
| `ROBOT_MCP_LOG_LEVEL` | `WARNING` | Logging level written to `stderr` |

## Tools

### Connection & telemetry
- `robot_connect` — Connect & authenticate to an IRC5 controller via HTTP Digest Auth.
- `robot_disconnect` — Log out and close the MCP RWS session.
- `robot_status` — Live operating mode (`AUTO`/`MANR`/`MANF`), execution state (`running`/`stopped`), motors/controller state, program pointer, and system info.
- `robot_get_position` — Live joint angles (`J1..J6`) and Cartesian TCP pose (`x, y, z, q1..q4`).
- `robot_read_elog` — Recent controller event log entries (syntax errors, motion stops, warnings).

### RAPID modules, symbols, I/O & files
- `robot_list_tasks` — List RAPID tasks and their loaded program/system modules.
- `robot_read_module` — Read a RAPID module's source from the controller.
- `robot_read_symbol` — Read a live RAPID variable / `PERS` / `CONST` value (e.g. `tSpindle`, `wEPS`, `nHalfCorr`).
- `robot_list_symbols` — List module-level RAPID `PERS`/`VAR` symbols and their live values in a task/module.
- `robot_list_io` — List controller I/O signals (`DI`, `DO`, `AI`, `AO`, `GI`, `GO`) with live values and simulation state.
- `robot_list_files` — List controller files/directories under `$HOME` (or subdirectory).
- `robot_read_file` — Read a text file from the controller filesystem.

### Offline IRB 2400-16 simulator (no robot required)
- `robot_simulate` — Simulate RAPID source(s) and/or files in `programs/`: syntax/reach/singularity issues with line numbers, joint ranges & peak speeds, `min|J5|`, estimated duration, EPS material removal, and `Fraese_mit_FTS` clamp/FTS/wrist collision checks.

### Local drafts (shared with browser Web UI)
- `robot_list_drafts`, `robot_read_draft`, `robot_write_draft` (with optional `simulate=True`), `robot_diff_draft`, `robot_clear_draft`.

### Guarded controller upload
- `robot_push_module` — Upload, load (replace), and optionally reset PP to `main`:
  - Refuses while RAPID is running or when `ROBOT_MCP_READ_ONLY=1`.
  - Refuses to overwrite `CalibData` or calibrated `PERS tooldata` / `PERS wobjdata` unless `allow_calib_overwrite=True`.
  - Runs offline pre-flight simulation (`simulate_before_push=True`) and blocks on errors or collisions unless `force=True`.
  - Saves a timestamped backup of the previous controller module under `.drafts/_backups/`.
  - Supports `dry_run=True` to preview diff + simulation report without modifying the robot.

## Resources & Prompts

- **Resources:** `robot://state`, `robot://tasks`, `robot://module/{task}/{module}`, `robot://drafts`, `robot://draft/{task}/{module}`, `robot://programs`, `robot://program/{filename}`
- **Prompts:** `review_rapid_module`, `sync_calibration`
