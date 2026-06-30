# Linear Roadmap — Robot RWS Web UI

This file contains milestones and issues intended for import into [Linear](https://linear.app).
Each milestone groups related work; each issue includes a clear goal and acceptance criteria.

---

## Milestone 1: Live State Dashboard

**Goal:** Show what the robot is doing right now — active program, execution cursor, and current position.

### Issue 1.1 — Read active RAPID task and program name
- **Labels:** `backend`, `rws`, `state`
- **Description:** Query the robot controller for the currently active RAPID task and loaded module/program name via `/rw/rapid/tasks` or equivalent RWS endpoint.
- **Acceptance:**
  - Backend endpoint `GET /api/rapid/active` returns task name, program name, and execution state (`running`, `stopped`, etc.).
  - Frontend displays the active program name in the dashboard.

### Issue 1.2 — Display current execution cursor / line pointer
- **Labels:** `backend`, `frontend`, `rws`, `sync`
- **Description:** Poll the controller for the current execution pointer (module + row/line) and highlight that line in the program editor/view.
- **Acceptance:**
  - Backend endpoint `GET /api/rapid/cursor` returns `{ module, row }`.
  - Frontend highlights the active line and scrolls it into view.
  - Auto-refresh at a configurable interval (default 1 s) while the program runs.

### Issue 1.3 — Show current robot position data
- **Labels:** `backend`, `frontend`, `rws`, `position`
- **Description:** Read and display the current robot position in both joint coordinates and Cartesian (TCP) coordinates.
- **Acceptance:**
  - Backend endpoint `GET /api/robot/position` returns `{ joints: [...], cartesian: { x, y, z, q1, q2, q3, q4 } }`.
  - Frontend shows a clean position panel with both coordinate frames.
  - Values update live alongside the execution cursor.

---

## Milestone 2: Program Load & Edit Sync

**Goal:** Load the robot’s active program into the browser, edit it, and write changes back safely.

### Issue 2.1 — Load active program from controller into editor
- **Labels:** `backend`, `frontend`, `files`, `sync`
- **Description:** Download the currently running RAPID module(s) from the controller filesystem and open them in a browser-based code editor.
- **Acceptance:**
  - Backend endpoint `GET /api/rapid/program` reads the active program file(s) via `/fileservice`.
  - Frontend loads the content into a code editor (e.g. Monaco or CodeMirror).
  - Supports multiple modules/tasks where applicable.

### Issue 2.2 — Code editor with RAPID syntax highlighting
- **Labels:** `frontend`, `editor`, `ux`
- **Description:** Integrate a web code editor and add (or reuse) a RAPID language mode for syntax highlighting.
- **Acceptance:**
  - Editor supports line numbers, selection, and search.
  - RAPID keywords (`PROC`, `ENDPROC`, `MoveL`, `VAR`, etc.) are highlighted.
  - Editor is responsive and usable on lab laptops / tablets.

### Issue 2.3 — Save edited program back to robot
- **Labels:** `backend`, `frontend`, `files`, `sync`, `safety`
- **Description:** Upload the edited module back to the controller filesystem and trigger a program reset/pointer reset if required by RWS.
- **Acceptance:**
  - Backend endpoint `POST /api/rapid/program` writes the file to `/fileservice/<path>`.
  - Frontend shows a "Save to Robot" button with a dirty-state indicator.
  - After save, the active execution cursor is refreshed.

### Issue 2.4 — Detect and resolve out-of-sync state
- **Labels:** `frontend`, `sync`, `state`
- **Description:** Warn the user if the program on the controller has changed since it was loaded into the editor.
- **Acceptance:**
  - Track a hash or timestamp of the loaded file.
  - Show a warning banner if the controller version differs from the editor version.
  - Provide "Reload from Robot" and "Overwrite Robot" actions.

---

## Milestone 3: UI/UX for Operators and Students

**Goal:** Make the interface clear, safe, and approachable for both experienced operators and students.

### Issue 3.1 — Dashboard layout and navigation
- **Labels:** `frontend`, `ux`, `design`
- **Description:** Design a main dashboard with clear sections: connection status, program editor, position data, file browser, and robot state.
- **Acceptance:**
  - Wireframe or Figma link attached to the issue.
  - Implemented layout uses a sidebar or tabbed navigation.
  - Key information (connection, active program, run state) is always visible.

### Issue 3.2 — Role-based UI modes
- **Labels:** `frontend`, `ux`, `auth`
- **Description:** Support at least two modes: a simplified "Student" view (read-only position + cursor + program view) and an "Operator" view (full editing and write access).
- **Acceptance:**
  - Mode can be toggled in the UI or inferred from the logged-in RWS user role.
  - Student view hides save/upload buttons and filesystem actions.
  - Operator view shows all controls.

### Issue 3.3 — Help tooltips and instructional overlays
- **Labels:** `frontend`, `ux`, `docs`
- **Description:** Add contextual help for RWS connection, program editing, and position readouts so students can learn without external docs.
- **Acceptance:**
  - Tooltips on all primary actions.
  - A short "Getting Started" overlay shown on first visit.
  - Help text stored in a simple JSON file for easy editing.

### Issue 3.4 — Responsive and accessible design
- **Labels:** `frontend`, `css`, `a11y`
- **Description:** Ensure the UI works on common lab devices (laptops, iPads) and meets basic accessibility standards.
- **Acceptance:**
  - Layout adapts down to 768 px width.
  - Buttons and form elements have accessible labels.
  - Color contrast meets WCAG AA for text.

---

## Milestone 4: Safety & Validation

**Goal:** Prevent accidental or dangerous changes to the running robot.

### Issue 4.1 — Syntax-check RAPID before upload
- **Labels:** `backend`, `frontend`, `safety`, `rapid`
- **Description:** Validate the edited program for basic RAPID syntax errors before writing it to the controller. A full parse is ideal; a lightweight check is acceptable as a first step.
- **Acceptance:**
  - Frontend shows syntax errors with line numbers.
  - Save to Robot is disabled while errors exist.
  - Backend can optionally call RWS syntax check endpoint if available.

### Issue 4.2 — Confirm destructive write operations
- **Labels:** `frontend`, `ux`, `safety`
- **Description:** Show a confirmation dialog before overwriting a module on the controller.
- **Acceptance:**
  - Dialog displays module name and a warning that the robot program will change.
  - User must explicitly confirm.
  - Dialog includes a "Create backup first" option.

### Issue 4.3 — Automatic backup before overwrite
- **Labels:** `backend`, `files`, `safety`
- **Description:** Before writing an edited module back to the robot, save a timestamped copy locally or on the controller.
- **Acceptance:**
  - Backup is created automatically on every save.
  - Backup path/name is shown in the UI.
  - Backups can be listed/downloaded from a "Backups" panel.

---

## Milestone 5: Polish & Hardening

**Goal:** Make the tool reliable enough for regular lab use.

### Issue 5.1 — End-to-end test with real robot
- **Labels:** `qa`, `testing`, `robot`
- **Description:** Test all Milestone 1–4 features against a real ABB controller in a safe environment.
- **Acceptance:**
  - Documented test cases for connect, login, load, edit, save, cursor sync, and position readout.
  - Known issues recorded and triaged.

### Issue 5.2 — Student-facing documentation
- **Labels:** `docs`, `student`
- **Description:** Write a short user guide explaining how to connect, view the program, understand position data, and (for operators) save changes.
- **Acceptance:**
  - `docs/student-guide.md` exists.
  - Screenshots or diagrams included.

### Issue 5.3 — Error handling and user feedback
- **Labels:** `frontend`, `backend`, `ux`
- **Description:** Improve error messages for common failures: robot unreachable, wrong password, write protected, controller in auto mode, etc.
- **Acceptance:**
  - Each API error returns a user-friendly message.
  - Frontend shows retry / reconnect options where appropriate.
  - Connection status indicator is always accurate.
