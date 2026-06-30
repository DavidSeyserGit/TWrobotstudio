# Robot RWS Draft MCP

This MCP server gives coding agents safe access to RAPID modules through the
local Flask UI backend.

It can:

- list tasks/modules
- read controller module source
- write local drafts under `.drafts/`
- read local drafts
- diff a draft against the controller version
- clear local drafts

It cannot:

- push to the robot
- reload RAPID modules
- request mastership
- write directly to controller files

The browser UI remains the only push surface. Load a draft in the UI, review it,
then click `Push to Robot`.

## Run

Start the Flask app first:

```bash
.venv/bin/python backend/app.py
```

Then configure your MCP client to run:

```bash
python3 mcp/robot_mcp.py
```

Optional environment variables:

```bash
ROBOT_UI_URL=http://127.0.0.1:8080
RWS_SESSION_ID=default
```

`RWS_SESSION_ID` must match an authenticated backend session if the MCP client
needs to read from the robot. Draft-only operations do not require robot access.
