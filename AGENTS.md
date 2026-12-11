# Agent Instructions — Robot RWS Web UI

Browser-based control UI, offline 3D IRB 2400-16 simulator, and official-SDK MCP server for ABB IRC5 Robot Web Services (RWS).

## Architecture

### Backend (`backend/`)

```
backend/
  app.py            Flask application factory; registers blueprints and serves frontend/
  config.py         Configuration (env vars, defaults)
  state.py          In-memory session storage keyed by X-Session-Id
  rws_client.py     Low-level HTTP + Digest Auth client, form_post(), RWSActionError
  rws_ops.py        Shared RWS state queries, remote-access grant, mastership guard
  auth_service.py   Authentication logic (HTTP Digest Auth)
  parsers.py        RWS response parsers + shared RAPID declaration scanners
  control_service.py Execution control (start/stop/PP/speed/motors), position, elog, I/O, files
  robot_service.py  RAPID tasks, module read/diff/push, symbols, and CalibData sync
  draft_service.py  Local draft storage & pre-push module backups (.drafts/)
  sim_service.py    Python bridge to robot_mcp/sim_runner.mjs
  routes/
    __init__.py     Shared session_id(), api_guard(), and blueprint exports
    auth.py         /api/connect, /api/login, /api/logout, /api/me
    robot.py        /api/system, /api/robot/{state,position,elog,calibration,start,stop,resetpp,speed,motors},
                    /api/io/{signals,signal}, /api/files, /api/file
    rapid.py        /api/rapid/{tasks,module,push,symbols,symbol}
    drafts.py       /api/drafts, /api/draft, /api/draft/diff
```

### MCP Server (`robot_mcp/`)

```
robot_mcp/
  server.py         Official MCP SDK (FastMCP) server (stdio & streamable-http)
  helpers.py        Session, companion collection, pre-flight simulation, and program helpers
  __main__.py       Entrypoint for `python -m robot_mcp`
  sim_runner.mjs    Headless Node CLI wrapper around frontend/js/sim/
  README.md         Setup, tools, resources, prompts, and safety guardrails
```

### Frontend (`frontend/`)

```
frontend/
  index.html
  styles.css
  js/
    api.js          All fetch calls to /api/*
    ui.js           Tiny DOM helpers ($, escapeHtml, toast, bindMenu)
    localFiles.js   Open/save local RAPID files on disk (File System Access API + fallback)
    localStore.js   IndexedDB cache for local tabs across reloads
    editor.js       Monaco RAPID editor, diff view, fallback textarea, PP/sim decorations
    robotControl.js Connection dialog, adaptive state polling, status pill, execution bar
    robotSync.js    Controller save/push, pull, diff, drafts, background sync, CalibData sync
    sidebar.js      Left sidebar trees (local files + connected robot tasks/modules)
    workspace.js    Local file open/reload/save, drag-and-drop, IndexedDB workspace restore
    simBridge.js    Lazy-loaded bridge between the editor and the 3D simulator panel
    consolePanel.js Collapsible bottom drawer (Event Log, Program Data + Sync CalibData, I/O)
    app.js          Main coordinator wiring tabs, live PP tracking, theme, and controllers
    sim/            Offline 3D IRB 2400-16 simulator (pure ES modules except *Mesh/viewer)
      math.js         Vector / quaternion / pose helpers (ABB conventions, mm)
      kinematics.js   IRB 2400-16 forward/inverse kinematics + confdata
      rapidExpr.js    RAPID tokenizer and Pratt expression parser
      rapidParser.js  Tolerant RAPID module/routine/statement parser
      rapidBuiltins.js Built-in RAPID types, constants, functions, and motion dispatch
      rapidInterp.js  RAPID interpreter -> motion instructions
      planner.js      MoveJ/L/C/AbsJ -> timed joint samples + issues
      stockConfig.js  Stock auto-detection, axis/frame helpers, side-mount head probes
      stock.js        2.5D/6-axis heightfield stock removal + collision check
      robotMesh.js    three.js IRB 2400-16 arm & tool/spindle/Fraese_mit_FTS meshes
      stockMesh.js    three.js heightfield stock block shader, cutaway, and x-ray renderer
      viewer.js       three.js scene orchestrator (loaded on demand from CDN)
      panel.js        Simulation panel: playback, readouts, issue list
```

## Guidelines

- **File size limit**: keep every source file <= 400 LOC; split cohesive responsibilities into focused modules rather than growing monoliths.
- **Backend**: routes in `backend/routes/` using `api_guard()`; business logic in `backend/*_service.py` and `backend/rws_ops.py`; all robot HTTP traffic through `backend/rws_client.py` (all RWS POSTs use `form_post()` to satisfy IRC5 HTTP 415); parsing in `backend/parsers.py`; session state only in `backend/state.py`.
- **Frontend**: API calls only in `js/api.js`; DOM helpers in `js/ui.js`; vanilla ES modules + CSS (no frameworks). Only `js/sim/viewer.js`, `js/sim/robotMesh.js`, and `js/sim/stockMesh.js` may import `three.js` so `node --test tests/sim/` runs offline in Node.
- **Safety & secrets**: never expose raw tracebacks to the frontend; keep Digest auth credentials only in server-side memory; keep physical Start/Motors actions guarded and human-operated in the UI (not exposed to MCP).
