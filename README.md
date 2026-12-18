# RWS Studio — ABB Robot Web UI, 3D Simulator & MCP Server

Browser-based control UI, offline 3D IRB 2400-16 kinematics & EPS stock-removal simulator, and official-SDK MCP server for ABB IRC5 controllers (Robot Web Services).

## Features

- **RAPID Editor & Sync** — Monaco editor with RAPID syntax highlighting, side-by-side diff, local `.mod`/`.sys` editing with File System Access save, and guarded `Send to Robot` (upload + `loadmod` + PP to Main).
- **Execution Bar & Live Line Tracking** — Start (with safety confirmation), immediate Stop, Reset PP to Main, Motors ON/OFF, 0–100% Speed Override slider, and live Program Pointer highlighting in the editor.
- **Controller Console** — Collapsible bottom drawer with live **Event Log**, **Program Data** (`PERS`/`VAR` live inspector, inline edit, and 1-click **Sync CalibData**), and **I/O Signals** (with confirmed `DO` toggling).
- **Offline 3D IRB 2400-16 Simulator** — Kinematics, wrist singularity/limit checks, live 6-axis EPS stock removal, and `Fraese_mit_FTS` head collision detection (works completely offline in browser or headless Node).
- **MCP Server (`robot_mcp/`)** — 19 tools, 7 resources, and 2 prompts over `stdio` or `streamable-http`. See [robot_mcp/README.md](robot_mcp/README.md).

## Setup & Run

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python backend/app.py
```

Open `http://localhost:8080` (override with `PORT=9000`). The server now binds to localhost by default; set `HOST=0.0.0.0` only on a trusted network.

For the portable desktop launcher (no separate browser tab setup):

```bash
.venv/bin/python rws_studio.py
```

## Portable bundle & VMware ABB VC

Build portable artifacts for macOS, Linux, and Windows with:

```bash
.venv/bin/pip install -r requirements-build.txt
.venv/bin/python scripts/build_bundle.py
```

The app bundle does not include ABB's proprietary Windows VC or VM image. Each user needs a legally licensed VMware Windows image with ABB VC and license-server enrollment already configured. See [docs/BUNDLE.md](docs/BUNDLE.md) for build artifacts, VM setup, Apple Silicon caveats, and security notes.

## Tests

```bash
node --test tests/sim/
.venv/bin/python -m unittest -v tests/test_mcp.py tests/test_vm.py
```

See [AGENTS.md](AGENTS.md) for architecture and contribution guidelines.
