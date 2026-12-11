# Robot RWS Web UI

A tiny browser-based UI for ABB Robot Web Services (RWS). Connect from macOS or Linux, authenticate with HTTP Digest Auth, and browse the robot controller filesystem.

## Project layout

```
backend/            Python Flask proxy
  app.py            Application factory
  config.py         Configuration
  state.py          In-memory session store
  rws_client.py     Low-level RWS HTTP client
  auth_service.py   Authentication logic
  parsers.py        Response parsers
  routes/           API blueprints (auth, system, rapid, files, drafts)

frontend/           Browser UI + offline 3D IRB 2400-16 simulator
  index.html
  styles.css
  js/
    api.js          API client
    ui.js           DOM helpers
    app.js          Application logic
    sim/            Offline 3D kinematics & stock-removal simulator

robot_mcp/          Official-SDK MCP server (stdio & streamable-http)
  server.py         FastMCP tools, resources & prompts
  sim_runner.mjs    Headless Node runner for offline simulation
  README.md         MCP client setup and tool reference

AGENTS.md           Architecture and coding guidelines for agents
```

## Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Run

```bash
python backend/app.py
```

Then open `http://localhost:8080`. Use a different port with `PORT=9000 python backend/app.py`.

## Usage

1. Enter the robot controller IP (e.g. `192.168.125.1`).
2. Click **Connect**.
3. Log in with an RWS user (e.g. `Default User` / `robotics`).
4. Browse the filesystem, click files to view/download.

## Notes

- The robot controller must have RWS enabled and reachable from this machine.
- This app acts as a backend proxy so the browser can talk to the robot without CORS issues.
- Authentication uses **HTTP Digest Auth** against the RWS `/rw/system` endpoint.
- No credentials are stored; the digest auth object is kept only in the backend's in-memory session.

See `AGENTS.md` for architecture guidelines when extending the project.
