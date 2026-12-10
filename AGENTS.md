# Agent Instructions — Robot RWS Web UI

This project is a browser-based control UI for ABB Robot Web Services (RWS).
It uses a Python Flask backend as a proxy and a vanilla JS frontend.

## Architecture

### Backend (`backend/`)

```
backend/
  app.py              Flask application factory; registers blueprints and serves the frontend
  config.py           Configuration (env vars, defaults)
  state.py            In-memory session storage keyed by X-Session-Id
  rws_client.py       Low-level HTTP client for talking to the robot controller
  auth_service.py     Authentication logic (currently HTTP Digest Auth)
  parsers.py          Response parsers (HTML directory listing, JSON listing)
  routes/
    __init__.py       Blueprint registration
    auth.py           /api/connect, /api/login, /api/logout
    system.py         /api/system
    files.py          /api/files, /api/file
```

Guidelines when adding backend code:

- **Routes** go in `backend/routes/` as Flask blueprints with `url_prefix="/api"`.
- **Business logic** goes in `backend/*_service.py` modules, not in routes.
- **HTTP calls to the robot** always go through `backend/rws_client.py`.
- **Parsing** robot responses belongs in `backend/parsers.py`.
- **Session state** is accessed only through `backend/state.py`.
- Raise `RWSClientError` / `RWSConnectionError` / `RWSTimeoutError` from the client and let routes translate them to JSON error responses.

### Frontend (`frontend/`)

```
frontend/
  index.html
  styles.css
  js/
    api.js      All fetch calls to /api/*
    ui.js       Tiny DOM helpers ($, show, hide, escapeHtml)
    localFiles.js  Open/save RAPID files on this computer (offline work)
    app.js      Main application logic and event handlers
    sim/        Offline 3D simulator (no backend calls)
      math.js         Vector / quaternion / pose helpers (ABB conventions, mm)
      kinematics.js   IRB 2400-16 forward/inverse kinematics + confdata
      rapidParser.js  Tolerant RAPID tokenizer/parser
      rapidInterp.js  RAPID interpreter -> motion instructions
      planner.js      MoveJ/L/C/AbsJ -> timed joint samples + issues
      stock.js        2.5D/6-axis heightfield stock removal + collision check
      viewer.js       three.js scene (loaded on demand from CDN)
      panel.js        Simulation panel: playback, readouts, issue list
```

Guidelines when adding frontend code:

- **API calls** only in `js/api.js`. Never call `fetch` directly from app logic.
- **DOM helpers** only in `js/ui.js`.
- **Application logic** lives in `js/app.js`.
- Use ES modules (`type="module"`) and explicit imports.
- Keep the UI simple and framework-free (vanilla JS + CSS).
- Simulator code lives in `js/sim/`. Only `viewer.js` may import three.js, so the
  other sim modules stay testable in Node: `node --test tests/sim/`.

## Authentication

The backend authenticates to the robot using **HTTP Digest Auth**.
Credentials are not stored; only a `requests` auth object is kept in the in-memory session.

## Adding a new feature

Example: add an endpoint to read controller speed override.

1. Add a service function in `backend/rws_client.py` or a new `backend/motion_service.py`.
2. Add a route in `backend/routes/motion.py` and register the blueprint in `backend/app.py`.
3. Add a frontend API method in `frontend/js/api.js`.
4. Add UI logic in `frontend/js/app.js` and markup in `frontend/index.html`.

## Coding style

- Python: PEP 8, type hints where helpful, docstrings for modules and public functions.
- JS: camelCase for variables/functions, clear async/await for API calls.
- Never expose raw exception tracebacks to the frontend; return structured JSON errors.
- Keep secrets (credentials, tokens) only in server-side session state.
