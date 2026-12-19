# Agent Instructions — Robot RWS Web UI

Browser-based control UI, offline 3D IRB 2400-16 simulator, and official-SDK MCP server for ABB IRC5 Robot Web Services (RWS).

## Architecture

### Backend (`backend/`)

```
backend/
  app.py            Flask application factory; registers blueprints and serves frontend/
  launcher.py       Localhost desktop launcher with native window & opt-in VM hooks
  desktop_window.py Native OS WebView window (pywebview) & file dialog JS bridge
  paths.py          Frozen-resource and per-user writable path resolution
  config.py         Configuration (env vars, defaults)
  state.py          In-memory session storage keyed by X-Session-Id
  rws_client.py     Low-level HTTP + Digest Auth client, form_post(), RWSActionError
  rws_ops.py        Shared RWS state queries, remote-access grant, mastership guard
  auth_service.py   Authentication logic (HTTP Digest Auth)
  parsers.py        RWS response parsers + shared RAPID declaration scanners
  control_service.py Execution control (start/stop/PP/speed/motors), position, elog, I/O, files
  robot_service.py  RAPID tasks, module read/diff/push, symbols, and CalibData sync
  vc_service.py     PyO3 Rust IRC5 virtual controller manager & in-process RWS adapter
  ws_bridge.py      RFC 6455 WebSocket & SSE push bridge for RWS /subscription
  draft_service.py  Local draft storage & pre-push module backups (.drafts/)
  sim_service.py    Python bridge to robot_mcp/sim_runner.mjs
  vm_config.py      Per-user VMware/RWS settings and validation
  vmware.py         Injectable vmrun discovery, guest IP, .vmx arch & headless lifecycle
  vm_service.py     VM status, HTTP RWS readiness, guest IP fallback, and launcher hooks
  vm_diagnostics.py End-to-end preflight checks (VMware, .vmx arch, license DNS/port, RWS)
  discovery_service.py Auto-discovery for ABB RWS controllers (Service Port/LAN/VM) & .vmx files
  routes/
    __init__.py     Shared session_id(), api_guard(), and blueprint exports
    auth.py         /api/connect, /api/login, /api/logout, /api/me
    robot.py        /api/system, /api/robot/{discover,state,position,elog,calibration,start,stop,resetpp,speed,motors},
                    /api/io/{signals,signal}, /api/files, /api/file
    rapid.py        /api/rapid/{tasks,module,push,symbols,symbol}
    drafts.py       /api/drafts, /api/draft, /api/draft/diff
    vc.py           /api/vc/{info,telemetry,opmode,safety,input,jog,model,timescale,reset,snapshot},
                    /api/robot/{subscription,ws,stream}
    vm.py           loopback-only /api/vm/{status,config,start,stop,diagnose,discover}
```

### Portable bundle (`packaging/`, `scripts/build_bundle.py`)

`rws_studio.py` is the frozen entry point. `packaging/rws_studio.spec` includes the frontend, default programs, and platform-specific PyO3 binary. `scripts/build_bundle.py` builds and archives one OS/architecture per host; `.github/workflows/bundle.yml` uploads unsigned macOS/Linux/Windows artifacts. See `docs/BUNDLE.md` for licensed ABB VM prerequisites and distribution limits.

### Native Rust Virtual Controller (`irc5_vc/`)

```
irc5_vc/            Compact (~600 KB stripped) PyO3 Rust ABB IRC5 Virtual Controller
  Cargo.toml        opt-level="z", LTO, strip=true; only pyo3 + flate2 (DEFLATE .irc5vc)
  src/
    lib.rs          PyO3 VirtualController class + 40 Hz real-time tick thread
    math.rs         Vector / ABB quaternion / SE(3) pose math
    kinematics.rs   6 ABB robot models (IRB 2400-16..6700) + analytical 6-axis FK/IK
    rapid_ast.rs    RAPID AST types
    rapid_val.rs    RAPID runtime values, record schemas, literal parser/formatter
    rapid_lexer.rs  Tolerant RAPID tokenizer
    rapid_parser.rs Full RAPID module/routine/statement/expression parser
    rapid_builtins.rs Standard RAPID constants, operators, and functions
    motion.rs       Real-time MoveJ/L/C/AbsJ/WaitTime interpolator + Manual Jog
    runtime.rs      Step-by-step live RAPID VM call stack & PP tracker
    runtime_eval.rs Expression & synchronous FUNC evaluator + lvalue assignment
    runtime_call.rs Procedure dispatch, I/O, TPWrite, WaitDI/Until, motion commands
    state.rs        Controller state, 40 Hz tick, Event Log, I/O, virtual $HOME FS
    snapshot.rs     DEFLATE-compressed .irc5vc snapshot export/import & telemetry JSON
    subs.rs         IRC5 RWS /subscription event hub with Condvar push wakeups
    rws.rs          IRC5 RWS 1.0 HTTP router (panel, execution, I/O, elog, subscriptions)
    rws_rapid.rs    RWS task, module, symbol, motionsystem, and fileservice handlers
    json_util.rs    Zero-dependency JSON encoder/parser + RWS HAL helpers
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
  live3d.css        Live 3D view & Virtual IRC5 operator panel styles
  vm.css            VMware setup and lifecycle dialog styles
  js/
    api.js          All fetch/WebSocket calls to /api/*
    ui.js           Tiny DOM helpers ($, escapeHtml, toast, bindMenu)
    localFiles.js   Open/save local RAPID files on disk (File System Access API + fallback)
    localStore.js   IndexedDB cache for local tabs across reloads
    editor.js       Monaco RAPID editor, diff view, fallback textarea, PP/sim decorations
    robotControl.js Connection dialog (+ Virtual IRC5), polling/push state, execution bar
    vmControl.js    VMware ABB VC setup, headless start/stop, RWS handoff
    robotStream.js  RFC 6455 WebSocket + SSE client for live RWS /subscription push
    live3d.js       Live 3D robot & real-time stock carving + Virtual IRC5 panel/jogging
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
- **Safety & secrets**: never expose raw tracebacks to the frontend; keep Digest auth credentials only in server-side memory; keep physical Start/Motors actions guarded and human-operated in the UI (not exposed to MCP). VM configuration/lifecycle routes are loopback-only and must not be exposed through MCP. Frozen apps write drafts and VM settings to per-user directories, never into the application bundle.
