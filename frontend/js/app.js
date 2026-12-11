/**
 * Main application logic for the ABB Robot RWS Studio UI.
 */

import { api, clearSessionId } from "./api.js";
import { $, bindMenu, escapeHtml, toast } from "./ui.js";
import { moduleNameFor, pickLocalFiles, readDroppedFiles, readLocalHandle, saveLocalFile } from "./localFiles.js";
import { loadWorkspace, saveWorkspace } from "./localStore.js";

let monacoEditor = null;
let monacoDiffEditor = null;
let monacoReady = false;
let monacoFailed = false;
const openTabs = new Map();
let activeTab = null;
let fallbackEditor = null;
let monacoLoadTimer = null;
let suppressEditorChange = false;
let syncTimer = null;
let syncPollTimer = null;
let diffMode = false;
let simPanel = null;
let simOpen = false;
let simDecorations = [];
const SYNC_POLL_MS = 10000;
const LOCAL_TASK = "Local";
let restoringWorkspace = false;
let persistTimer = 0;
let workspaceCacheOk = false;
let robotConnected = false;
let robotTasks = [];
let sendingToRobot = false;
let robotIp = "";
let robotState = null;
let statePollTimer = null;
const STATE_POLL_MS = 5000;
const collapsedGroups = new Set();
const THEME_KEY = "rws-theme";

function init() {
  applyStoredTheme();
  $("connect-form").addEventListener("submit", onConnect);
  $("btn-connect-cancel").addEventListener("click", () => $("connect-dialog").close());
  bindMenu($("robot-pill"), $("robot-menu"), {
    onOpen: () => {
      if (robotConnected) return true;
      openConnectDialog();
      return false;
    },
  });
  bindMenu($("btn-more"), $("more-menu"));
  $("btn-refresh").addEventListener("click", onRefresh);
  $("btn-disconnect").addEventListener("click", onDisconnect);
  $("btn-theme").addEventListener("click", toggleTheme);
  $("btn-pull-robot").addEventListener("click", onPullFromRobot);
  $("btn-push-robot").addEventListener("click", onPushToRobot);
  $("btn-save").addEventListener("click", () => activeTab && saveTab(activeTab, { force: true }));
  $("btn-load-draft").addEventListener("click", onLoadDraft);
  $("btn-diff-draft").addEventListener("click", onShowDiff);
  $("btn-discard-local").addEventListener("click", onDiscardLocalChanges);
  $("btn-simulate").addEventListener("click", toggleSimulator);
  $("btn-open-local").addEventListener("click", onOpenLocalFiles);
  initFileDrop();
  window.addEventListener("beforeunload", onBeforeUnload);
  document.addEventListener("keydown", onKeyDown);

  renderTaskTree([]);
  renderLocalList();
  renderRobotPill();

  initMonaco();
  restoreWorkspace();
  restoreSession();
}

function applyStoredTheme() {
  const theme = localStorage.getItem(THEME_KEY) || "light";
  document.documentElement.dataset.theme = theme;
  updateThemeButton(theme);
}

function toggleTheme() {
  const current = document.documentElement.dataset.theme || "light";
  const next = current === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_KEY, next);
  document.documentElement.dataset.theme = next;
  updateThemeButton(next);
  applyMonacoTheme();
  simPanel?.setTheme(next === "dark");
}

function updateThemeButton(theme) {
  const button = $("btn-theme");
  if (!button) {
    return;
  }
  button.textContent = theme === "dark" ? "☀" : "◐";
  button.title = theme === "dark" ? "Use light mode" : "Use dark mode";
}

function getMonacoTheme() {
  return document.documentElement.dataset.theme === "dark" ? "vs-dark" : "vs";
}

function applyMonacoTheme() {
  if (monacoReady) {
    monaco.editor.setTheme(getMonacoTheme());
  }
}

function onKeyDown(event) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (activeTab) {
      saveTab(activeTab, { force: true });
    }
  }
}

/** Primary action: local file -> load into the robot program; robot module -> write back. */
function onPushToRobot() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab) return;
  if (tab.local) {
    onSendToRobot();
  } else {
    saveTab(activeTab, { force: true });
  }
}

async function onPullFromRobot() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab) {
    return;
  }
  if (tab.local) {
    await reloadLocalTab(activeTab, { interactive: true });
    return;
  }
  if (tab.dirty && !confirm("Discard local editor changes and pull from robot?")) {
    return;
  }

  const res = await api.module(tab.task, tab.module);
  if (!res.ok) {
    toast(`Could not reload ${tab.module} from the robot`, { type: "error", hint: res.data.error || `HTTP ${res.status}` });
    return;
  }

  applySyncedContent(activeTab, res.text || "");
  toast(`Reloaded ${tab.module} from the robot`, { type: "ok" });
}

async function onLoadDraft() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab || tab.local) {
    return;
  }

  const res = await api.draft(tab.task, tab.module);
  if (!res.ok) {
    toast("Could not load the draft", { type: "error", hint: res.data.error || `HTTP ${res.status}` });
    tab.hasDraft = false;
    updateActionButtons();
    return;
  }

  tab.content = res.text || "";
  tab.dirty = tab.content !== tab.lastSyncedContent;
  tab.saveError = false;
  tab.loadWarning = false;
  tab.loadMessage = null;
  setEditorValue(tab.content);
  renderTabs();
  updateSyncStatus();
}

async function onShowDiff() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab) {
    return;
  }

  if (diffMode) {
    closeDiffView();
    return;
  }

  if (tab.local) {
    showDiffView(tab.lastSyncedContent, tab.content, "Diff: saved file left, editor right");
    return;
  }

  const res = await api.module(tab.task, tab.module);
  if (!res.ok) {
    toast("Could not load the robot version to compare", { type: "error", hint: res.data.error || `HTTP ${res.status}` });
    return;
  }

  showDiffView(res.text || "", tab.content);
}

function onDiscardLocalChanges() {
  if (!activeTab) {
    return;
  }
  const tab = openTabs.get(activeTab);
  if (!tab?.dirty) {
    return;
  }
  if (!confirm("Discard local editor changes?")) {
    return;
  }

  tab.content = tab.lastSyncedContent;
  tab.dirty = false;
  tab.conflict = false;
  tab.saveError = false;
  tab.loadWarning = false;
  tab.loadMessage = null;
  setEditorValue(tab.content);
  renderTabs();
  updateSyncStatus();
}

function initMonaco() {
  if (!monacoLoadTimer) {
    monacoLoadTimer = setTimeout(() => {
      monacoFailed = true;
      ensureEditor();
    }, 3000);
  }

  if (typeof require === "undefined") {
    setTimeout(initMonaco, 100);
    return;
  }

  require.config({ paths: { vs: "https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs" } });
  require(["vs/editor/editor.main"], () => {
    if (monacoLoadTimer) {
      clearTimeout(monacoLoadTimer);
      monacoLoadTimer = null;
    }
    registerRapidLanguage();
    monacoReady = true;
    applyMonacoTheme();
    ensureEditor();
  }, () => {
    monacoFailed = true;
    ensureEditor();
  });
}

function registerRapidLanguage() {
  monaco.languages.register({ id: "rapid" });
  monaco.languages.setMonarchTokensProvider("rapid", {
    defaultToken: "",
    tokenPostfix: "",
    keywords: [
      "MODULE", "ENDMODULE", "PROC", "ENDPROC", "FUNC", "ENDFUNC", "TRAP", "ENDTRAP",
      "VAR", "PERS", "CONST", "LOCAL", "TASK", "GLOBAL", "TOOLDATA", "WOBJDATA",
      "SPEEDDATA", "ZONEDATA", "IF", "THEN", "ELSE", "ENDIF", "FOR", "FROM", "TO",
      "STEP", "ENDFOR", "WHILE", "ENDWHILE", "TEST", "CASE", "DEFAULT", "ENDTEST",
      "WAITTIME", "MoveL", "MoveJ", "MoveC", "Set", "Reset", "PulseDO", "WaitUntil",
      "TPWrite", "ErrWrite", "Stop", "EXIT", "RETURN", "CALL",
    ],
    operators: [":=", "=", "+", "-", "*", "/", "<", ">", "<=", ">=", "<>", "\\", "%"],
    symbols: /[:=><~&|+\-*\/\^%]+/,
    tokenizer: {
      root: [
        [/[a-zA-Z_][\w_]*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        [/[0-9]+(\.[0-9]+)?/, "number"],
        [/"/, "string", "@string"],
        [/[\[\]\(\)\{\},;!]/, "delimiter"],
        [/@symbols/, { cases: { "@operators": "operator", "@default": "" } }],
        [/%.*$/, "comment"],
      ],
      string: [
        [/[^"]+/, "string"],
        [/"/, "string", "@pop"],
      ],
    },
  });
}

const LAST_IP_KEY = "rws-last-ip";

function openConnectDialog() {
  try {
    const last = localStorage.getItem(LAST_IP_KEY);
    if (last && !robotIp) $("robot-ip").value = last;
  } catch { /* storage blocked */ }
  $("connect-error").classList.add("hidden");
  $("connect-dialog").showModal();
  $("robot-ip").select();
}

async function onConnect(event) {
  event.preventDefault();
  const ip = $("robot-ip").value.trim();
  const showError = (msg) => {
    $("connect-error").textContent = msg;
    $("connect-error").classList.remove("hidden");
  };
  if (!ip) return showError("Enter the robot's IP address.");

  const button = $("btn-connect");
  button.disabled = true;
  button.textContent = "Connecting…";
  try {
    const res = await api.connect(ip);
    if (!res.ok) {
      showError(res.data.error || `Could not reach ${ip} (HTTP ${res.status})`);
      return;
    }
    const loginRes = await api.login($("username").value, $("password").value);
    if (!loginRes.ok || !loginRes.data.ok) {
      showError(loginRes.data.error || `Login failed (HTTP ${loginRes.status})`);
      return;
    }
    $("connect-dialog").close();
    try { localStorage.setItem(LAST_IP_KEY, ip); } catch { /* storage blocked */ }
    onAuthenticated(ip);
    toast(`Connected to ${ip}`, { type: "ok" });
  } finally {
    button.disabled = false;
    button.textContent = "Connect";
  }
}

async function onRefresh() {
  await loadData();
  await refreshOpenDraftStates();
  pollRobotState();
}

async function onDisconnect() {
  await api.logout();
  clearSessionId();
  stopSyncLoop();
  stopStatePolling();
  setConnectionUI(false);
  setSyncStatus("");
  renderTaskTree([]);
  closeRobotTabs();
  toast("Disconnected from the robot", { type: "info" });
}

function onAuthenticated(ip) {
  robotIp = ip;
  setConnectionUI(true);
  startSyncLoop();
  startStatePolling();
  loadData();
}

async function restoreSession() {
  const res = await api.me();
  if (!res.ok) return;

  const { authenticated, ip } = res.data;
  if (ip) {
    $("robot-ip").value = ip;
  }

  if (authenticated && ip) {
    onAuthenticated(ip);
  }
}

function setConnectionUI(connected) {
  robotConnected = connected;
  if (!connected) {
    robotTasks = [];
    robotState = null;
  }
  renderRobotPill();
  updateActionButtons();
}

// ---- Robot status (header pill) ---------------------------------------------

function startStatePolling() {
  stopStatePolling();
  pollRobotState();
  statePollTimer = setInterval(pollRobotState, STATE_POLL_MS);
}

function stopStatePolling() {
  clearInterval(statePollTimer);
  statePollTimer = null;
}

async function pollRobotState() {
  if (!robotConnected) return;
  const res = await api.robotState(targetTaskFor("MainModule"));
  if (res.status === 401) {
    // Backend restarted or session expired.
    stopStatePolling();
    stopSyncLoop();
    setConnectionUI(false);
    toast("The robot session ended", { type: "info", hint: "Click Connect to log in again." });
    return;
  }
  robotState = res.ok ? res.data : { reachable: false };
  renderRobotPill();
}

const OPMODE_NAMES = { AUTO: "AUTO", MANR: "Manual", MANF: "Manual 100%" };

function renderRobotPill() {
  const pill = $("robot-pill");
  const dot = $("robot-dot");
  const text = $("robot-pill-text");
  pill.classList.toggle("disconnected", !robotConnected);
  if (!robotConnected) {
    text.textContent = "Connect to robot";
    pill.title = "Connect to a robot controller";
    $("robot-menu-info").innerHTML = "";
    return;
  }

  const st = robotState;
  const parts = [`<span>${escapeHtml(robotIp)}</span>`];
  let dotClass = "ok";
  if (st && st.reachable === false) {
    parts.push('<span class="warn">unreachable</span>');
    dotClass = "offline";
  } else if (st) {
    const manual = st.opmode && st.opmode.startsWith("MAN");
    parts.push(escapeHtml(OPMODE_NAMES[st.opmode] || st.opmode || "?"));
    if (st.execution === "running") {
      parts.push("<b>running</b>");
      dotClass = "running";
    } else {
      parts.push(escapeHtml(st.execution || "?"));
      if (manual) dotClass = "manual";
    }
    if (st.controller && st.controller !== "motoron" && st.controller !== "motoroff") {
      parts.push(`<span class="warn">${escapeHtml(st.controller)}</span>`);
      dotClass = "offline";
    }
  }
  text.innerHTML = parts.join('<span class="sep"> · </span>');
  dot.className = `status-dot ${dotClass}`;
  pill.title = "Robot status — click for details";

  const pp = st?.pp;
  $("robot-menu-info").innerHTML = st?.reachable === false
    ? `<b>${escapeHtml(robotIp)}</b> is not answering.<br>Check the network cable or controller.`
    : `<b>${escapeHtml(robotIp)}</b><br>`
      + `Mode: <b>${escapeHtml(OPMODE_NAMES[st?.opmode] || st?.opmode || "—")}</b> · `
      + `Program: <b>${escapeHtml(st?.execution || "—")}</b><br>`
      + `Motors: <b>${escapeHtml(st?.controller || "—")}</b><br>`
      + `PP: <b>${pp ? `${escapeHtml(pp.module)} › ${escapeHtml(pp.routine || "?")}${pp.line ? ` (line ${pp.line})` : ""}` : "—"}</b>`;
}

async function loadData() {
  await loadTasks();
}

async function loadTasks() {
  const res = await api.tasks();
  if (!res.ok) {
    robotTasks = [];
    renderTaskTree([]);
    return;
  }
  robotTasks = res.data.tasks || [];
  renderTaskTree(robotTasks);
}

function renderTaskTree(tasks) {
  const container = $("task-tree");
  container.innerHTML = "";

  if (!robotConnected) {
    const hint = document.createElement("div");
    hint.className = "tree-hint";
    hint.innerHTML = 'Not connected.<br><button type="button" class="tool-btn">Connect…</button>';
    hint.querySelector("button").addEventListener("click", openConnectDialog);
    container.appendChild(hint);
    return;
  }
  if (tasks.length === 0) {
    container.appendChild(createEmptyTreeNode("No tasks loaded"));
    return;
  }

  tasks.forEach((task, index) => {
    const taskKey = `task:${task.name}`;
    // The first motion task is open by default; others (background tasks) start collapsed.
    if (index > 0 && !collapsedGroups.has(`seen:${taskKey}`)) {
      collapsedGroups.add(`seen:${taskKey}`);
      collapsedGroups.add(taskKey);
    }
    const collapsed = collapsedGroups.has(taskKey);
    const taskNode = createGroupNode(task.name, collapsed, true);
    if (task.state) {
      const state = document.createElement("span");
      state.className = "state-label";
      state.textContent = task.state;
      taskNode.appendChild(state);
    }
    taskNode.addEventListener("click", () => toggleGroup(taskKey));
    container.appendChild(taskNode);
    if (collapsed) return;

    const children = document.createElement("div");
    children.className = "tree-children";
    const modules = task.modules || [];
    const program = modules.filter((m) => (m.type || "ProgMod") !== "SysMod");
    const system = modules.filter((m) => (m.type || "ProgMod") === "SysMod");
    program.forEach((mod) => children.appendChild(createModuleNode(task.name, mod.name)));
    if (!program.length) {
      children.appendChild(createEmptyTreeNode("No program modules"));
    }
    if (system.length) {
      const sysKey = `sys:${task.name}`;
      const sysOpen = collapsedGroups.has(`open:${sysKey}`);
      const sysNode = createGroupNode(`System modules (${system.length})`, !sysOpen);
      sysNode.classList.add("group");
      sysNode.addEventListener("click", () => toggleGroup(`open:${sysKey}`));
      children.appendChild(sysNode);
      if (sysOpen) {
        const sysChildren = document.createElement("div");
        sysChildren.className = "tree-children";
        system.forEach((mod) => sysChildren.appendChild(createModuleNode(task.name, mod.name)));
        children.appendChild(sysChildren);
      }
    }
    container.appendChild(children);
  });
}

function toggleGroup(key) {
  if (collapsedGroups.has(key)) collapsedGroups.delete(key);
  else collapsedGroups.add(key);
  renderTaskTree(robotTasks);
}

function createGroupNode(label, collapsed, bold = false) {
  const node = createTreeNode(label, collapsed ? "▸" : "▾", bold);
  node.querySelector(".icon").classList.add("chev");
  return node;
}

function createModuleNode(task, module) {
  const node = createTreeNode(module, "📄");
  if (activeTab === `${task}/${module}`) node.classList.add("active");
  node.addEventListener("click", () => openModule(task, module));
  return node;
}

/** Local files (open as tabs) listed under "This computer". */
function renderLocalList() {
  const container = $("local-list");
  container.innerHTML = "";
  const locals = Array.from(openTabs).filter(([, tab]) => tab.local);
  if (!locals.length) {
    const hint = document.createElement("div");
    hint.className = "tree-hint";
    hint.textContent = "Open or drop .mod files to edit and simulate them without a robot.";
    container.appendChild(hint);
    return;
  }
  for (const [id, tab] of locals) {
    const node = createTreeNode(tab.fileName, "📄");
    if (id === activeTab) node.classList.add("active");
    if (tab.dirty) {
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.title = "Unsaved changes";
      node.appendChild(dot);
    }
    const close = document.createElement("span");
    close.className = "close";
    close.textContent = "×";
    close.title = "Close";
    close.addEventListener("click", (e) => closeTab(e, id));
    node.appendChild(close);
    node.title = `${tab.fileName} · MODULE ${tab.module}`;
    node.addEventListener("click", () => activateTab(id));
    container.appendChild(node);
  }
}

function createTreeNode(label, icon, bold = false) {
  const div = document.createElement("div");
  div.className = "tree-node";

  const iconEl = document.createElement("span");
  iconEl.className = "icon";
  iconEl.textContent = icon;
  div.appendChild(iconEl);

  const labelEl = document.createElement("span");
  labelEl.className = bold ? "label strong" : "label";
  labelEl.textContent = label;
  div.appendChild(labelEl);

  return div;
}

function createEmptyTreeNode(label) {
  const node = createTreeNode(label, "");
  node.classList.add("empty");
  return node;
}

async function openModule(task, module) {
  const id = `${task}/${module}`;
  if (openTabs.has(id)) {
    activateTab(id);
    return;
  }

  const res = await api.module(task, module);
  if (!res.ok) {
    toast(`Could not open ${module}`, { type: "error", hint: res.data.error || `HTTP ${res.status}` });
    return;
  }

  const content = res.text || "";
  addTab(id, `${module}.mod`, content, task, module);
}

function addTab(id, label, content, task, module, extra = {}) {
  $("editor-placeholder").style.display = "none";
  openTabs.set(id, {
    label,
    content,
    task,
    module,
    dirty: false,
    saving: false,
    conflict: false,
    saveError: false,
    loadWarning: false,
    loadMessage: null,
    hasDraft: false,
    lastSyncedContent: content,
    path: null,
    local: false,
    ...extra,
  });
  renderTabs();
  activateTab(id);
  ensureEditor();
  if (!openTabs.get(id).local) {
    refreshDraftState(id);
  }
}

function activateTab(id) {
  activeTab = id;
  closeDiffView();
  setEditorValue(getActiveContent());
  updateSyncStatus();
  renderTabs();
  notifySimulator(true);
  persistWorkspace();
}

function closeTab(event, id) {
  event.stopPropagation();
  openTabs.delete(id);
  if (activeTab === id) {
    activeTab = openTabs.size > 0 ? Array.from(openTabs.keys())[0] : null;
    setEditorValue(getActiveContent());
  }
  if (openTabs.size === 0) {
    $("editor-placeholder").style.display = "flex";
    setEditorValue("");
  }
  renderTabs();
  updateSyncStatus();
  notifySimulator(true);
  persistWorkspace();
}

function closeAllTabs() {
  openTabs.clear();
  activeTab = null;
  closeDiffView();
  $("editor-placeholder").style.display = "flex";
  setEditorValue("");
  renderTabs();
  updateSyncStatus();
  notifySimulator(true);
  persistWorkspace();
}

/** Close tabs that belong to the controller, keeping local files open. */
function closeRobotTabs() {
  for (const [id, tab] of Array.from(openTabs)) {
    if (!tab.local) {
      openTabs.delete(id);
    }
  }
  if (openTabs.size === 0) {
    closeAllTabs();
    return;
  }
  if (!openTabs.has(activeTab)) {
    activateTab(Array.from(openTabs.keys())[0]);
  } else {
    renderTabs();
    updateSyncStatus();
  }
}

function getActiveContent() {
  if (!activeTab || !openTabs.has(activeTab)) {
    return "";
  }
  return openTabs.get(activeTab).content;
}

function applySyncedContent(id, content, { immediateSim = false } = {}) {
  const tab = openTabs.get(id);
  if (!tab) {
    return;
  }

  tab.content = content;
  tab.lastSyncedContent = content;
  tab.dirty = false;
  tab.conflict = false;
  tab.saveError = false;
  tab.loadWarning = false;
  tab.loadMessage = null;

  if (id === activeTab) {
    setEditorValue(content);
    notifySimulator(immediateSim);
  }

  renderTabs();
  updateSyncStatus();
  if (tab.local) {
    persistWorkspace();
  }
}

function setEditorValue(content) {
  if (diffMode) {
    closeDiffView();
  }
  suppressEditorChange = true;
  if (monacoEditor) {
    monacoEditor.setValue(content);
  }
  if (fallbackEditor) {
    fallbackEditor.value = content;
  }
  suppressEditorChange = false;
}

function ensureEditor() {
  if (openTabs.size === 0) {
    return;
  }

  $("editor-placeholder").style.display = "none";

  if (monacoEditor || monacoDiffEditor) {
    setEditorValue(getActiveContent());
    monacoEditor?.layout();
    monacoDiffEditor?.layout();
    return;
  }

  if (monacoReady) {
    if (fallbackEditor) {
      fallbackEditor.remove();
      fallbackEditor = null;
    }

    monacoEditor = monaco.editor.create($("editor-container"), {
      value: getActiveContent(),
      language: "rapid",
      theme: getMonacoTheme(),
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
    });
    monacoEditor.onDidChangeModelContent(() => {
      if (!suppressEditorChange) {
        onEditorChanged(monacoEditor.getValue());
      }
    });
    return;
  }

  if (monacoFailed && !fallbackEditor) {
    fallbackEditor = document.createElement("textarea");
    fallbackEditor.className = "editor-fallback";
    fallbackEditor.setAttribute("spellcheck", "false");
    fallbackEditor.addEventListener("input", () => {
      if (!suppressEditorChange) {
        onEditorChanged(fallbackEditor.value);
      }
    });
    $("editor-container").appendChild(fallbackEditor);
  }

  setEditorValue(getActiveContent());
}

function showDiffView(originalContent, modifiedContent, statusText = "Diff: robot left, editor right") {
  if (!monacoReady) {
    toast("The editor is still loading — try Compare again in a moment.", { type: "info" });
    return;
  }

  diffMode = true;
  if (fallbackEditor) {
    fallbackEditor.remove();
    fallbackEditor = null;
  }
  if (monacoEditor) {
    monacoEditor.dispose();
    monacoEditor = null;
  }
  if (!monacoDiffEditor) {
    monacoDiffEditor = monaco.editor.createDiffEditor($("editor-container"), {
      theme: getMonacoTheme(),
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      renderSideBySide: true,
      originalEditable: false,
    });
  }

  const originalModel = monaco.editor.createModel(originalContent, "rapid");
  const modifiedModel = monaco.editor.createModel(modifiedContent, "rapid");
  const oldModel = monacoDiffEditor.getModel();
  monacoDiffEditor.setModel({ original: originalModel, modified: modifiedModel });
  oldModel?.original?.dispose();
  oldModel?.modified?.dispose();
  $("btn-diff-draft").textContent = "Close compare";
  setSyncStatus(statusText);
}

function closeDiffView() {
  if (!diffMode && !monacoDiffEditor) {
    return;
  }

  diffMode = false;
  if (monacoDiffEditor) {
    const model = monacoDiffEditor.getModel();
    model?.original?.dispose();
    model?.modified?.dispose();
    monacoDiffEditor.dispose();
    monacoDiffEditor = null;
  }
  $("btn-diff-draft").textContent = "Compare";
  ensureEditor();
}

function renderTabs() {
  const container = $("editor-tabs");
  container.innerHTML = "";
  openTabs.forEach((tab, id) => {
    const el = document.createElement("div");
    const states = [
      id === activeTab ? "active" : "",
      tab.dirty ? "dirty" : "",
      tab.conflict ? "conflict" : "",
      tab.saveError ? "save-error" : "",
      tab.loadWarning ? "load-warning" : "",
      tab.saving ? "saving" : "",
      tab.local ? "local" : "",
    ].filter(Boolean).join(" ");
    el.className = `editor-tab ${states}`.trim();
    const marker = tab.conflict ? "!" : tab.saveError ? "x" : tab.loadWarning ? "^" : tab.saving ? "..." : tab.dirty ? "*" : "";

    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = tab.label;

    const markerEl = document.createElement("span");
    markerEl.className = "sync-marker";
    markerEl.textContent = marker;

    const close = document.createElement("span");
    close.className = "close";
    close.textContent = "×";

    el.title = tab.local ? `Local file: ${tab.fileName} (MODULE ${tab.module})` : `${tab.task}/${tab.module}`;
    el.append(label, markerEl, close);
    el.addEventListener("click", () => activateTab(id));
    close.addEventListener("click", (e) => closeTab(e, id));
    container.appendChild(el);
  });
  renderLocalList();
  if (robotConnected) renderTaskTree(robotTasks);
  updateActionButtons();
}

function onEditorChanged(content) {
  if (!activeTab || !openTabs.has(activeTab)) {
    return;
  }

  const tab = openTabs.get(activeTab);
  tab.content = content;
  tab.dirty = content !== tab.lastSyncedContent;
  tab.saveError = false;
  tab.loadWarning = false;
  tab.loadMessage = null;

  renderTabs();
  updateSyncStatus();
  notifySimulator();
  if (tab.local) {
    persistWorkspace();
  }
}

async function saveTab(id, options = {}) {
  if (openTabs.get(id)?.local) {
    await saveLocalTab(id);
    return;
  }
  const tab = openTabs.get(id);
  if (!tab || !tab.dirty || (tab.conflict && !options.force)) {
    return;
  }

  tab.saving = true;
  renderTabs();
  updateSyncStatus();

  const contentAtSave = tab.content;
  const res = await api.saveModule(tab.task, tab.module, contentAtSave);
  tab.saving = false;

  if (!res.ok) {
    tab.saveError = true;
    renderTabs();
    setSyncStatus("Send failed");
    toast(`Could not write ${tab.module} to the robot`, { type: "error", hint: res.data.error || `HTTP ${res.status}` });
    return;
  }

  tab.lastSyncedContent = contentAtSave;
  tab.dirty = tab.content !== tab.lastSyncedContent;
  tab.conflict = false;
  tab.saveError = false;
  tab.loadWarning = res.data.loaded === false;
  tab.loadMessage = res.data.reload?.error?.message || null;
  tab.path = res.data.path || tab.path;

  renderTabs();
  updateSyncStatus();
  if (tab.loadWarning) {
    toast(`${tab.module} saved on the robot, but loading it failed`, { type: "error", hint: tab.loadMessage || "Check the FlexPendant event log." });
  } else {
    toast(`${tab.module} written to the robot`, { type: "ok" });
  }
}

function startSyncLoop() {
  stopSyncLoop();
  syncPollTimer = setInterval(syncOpenTabsFromController, SYNC_POLL_MS);
}

function stopSyncLoop() {
  if (syncPollTimer) {
    clearInterval(syncPollTimer);
    syncPollTimer = null;
  }
}

async function syncOpenTabsFromController() {
  if (syncTimer || openTabs.size === 0) {
    return;
  }

  syncTimer = Promise.all(Array.from(openTabs.keys()).map(syncTabFromController))
    .finally(() => {
      syncTimer = null;
      updateSyncStatus();
    });
}

async function syncTabFromController(id) {
  const tab = openTabs.get(id);
  if (!tab || tab.local || tab.saving || diffMode) {
    return;
  }

  const res = await api.module(tab.task, tab.module);
  if (!res.ok) {
    tab.conflict = true;
    tab.saveError = false;
    renderTabs();
    setSyncStatus(`Pull failed: ${res.data.error || `HTTP ${res.status}`}`);
    return;
  }

  const remoteContent = res.text || "";
  if (remoteContent === tab.lastSyncedContent) {
    return;
  }

  if (tab.dirty && remoteContent !== tab.content) {
    tab.conflict = true;
    tab.saveError = false;
    renderTabs();
    setSyncStatus(`Conflict: ${tab.label}; Cmd/Ctrl+S overwrites`);
    return;
  }

  applySyncedContent(id, remoteContent);
}

function updateSyncStatus() {
  const active = activeTab ? openTabs.get(activeTab) : null;
  if (active?.local && !diffMode) {
    setSyncStatus(active.saving ? "Saving…" : active.dirty ? `${active.fileName} · unsaved changes` : `${active.fileName} · saved`);
    updateActionButtons();
    return;
  }
  const tabs = Array.from(openTabs.values()).filter((tab) => !tab.local);
  if (tabs.some((tab) => tab.conflict)) {
    setSyncStatus("Sync conflict");
  } else if (tabs.some((tab) => tab.saveError)) {
    setSyncStatus("Save failed");
  } else if (tabs.some((tab) => tab.loadWarning)) {
    const tab = tabs.find((candidate) => candidate.loadWarning);
    setSyncStatus(tab.loadMessage || "File saved; module reload failed");
  } else if (tabs.some((tab) => tab.saving)) {
    setSyncStatus("Saving...");
  } else if (tabs.some((tab) => tab.dirty)) {
    setSyncStatus("Changes not sent to the robot yet");
  } else if (tabs.length > 0) {
    setSyncStatus("In sync with the robot");
  } else {
    setSyncStatus("");
  }
  updateActionButtons();
}

function setSyncStatus(message) {
  $("status-sync").textContent = message;
}

function updateActionButtons() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  const busy = Boolean(tab?.saving || sendingToRobot);

  const primary = $("btn-push-robot");
  primary.textContent = sendingToRobot || (!tab?.local && tab?.saving) ? "Sending…" : "Send to Robot";
  if (!tab) {
    primary.disabled = true;
    primary.title = "Open a file first";
  } else if (!robotConnected) {
    primary.disabled = true;
    primary.title = "Connect to the robot first";
  } else if (tab.local) {
    primary.disabled = busy;
    primary.title = "Load this file into the robot program (replaces the module with the same name) and set PP to main";
  } else {
    primary.disabled = busy || !tab.dirty;
    primary.title = tab.dirty ? "Write your changes to this module on the robot (Cmd/Ctrl+S)" : "No changes to send";
  }

  const save = $("btn-save");
  save.classList.toggle("hidden", !tab?.local);
  save.disabled = !tab?.local || busy || !tab.dirty;
  save.textContent = tab?.local && tab.saving ? "Saving…" : "Save";

  $("btn-simulate").disabled = !tab;
  $("btn-more").disabled = !tab;

  const reload = $("btn-pull-robot");
  reload.disabled = !tab || busy;
  reload.textContent = tab?.local ? "Reload from disk" : "Reload from robot";
  const diff = $("btn-diff-draft");
  diff.disabled = !tab || busy;
  diff.textContent = diffMode ? "Close compare" : tab?.local ? "Compare with saved file" : "Compare with robot";
  const draft = $("btn-load-draft");
  draft.classList.toggle("hidden", !tab || tab.local || !tab.hasDraft);
  draft.disabled = busy;
  $("btn-discard-local").disabled = !tab || !tab.dirty || busy;

  $("sim-reload-file")?.classList.toggle("hidden", !tab?.local);
}

/** The task a module should go to: the one that already has it, else the first motion task. */
function targetTaskFor(module) {
  const lower = module.toLowerCase();
  const owner = robotTasks.find((t) => (t.modules || []).some((m) => m.name.toLowerCase() === lower));
  if (owner) return owner.name;
  const normal = robotTasks.find((t) => (t.type || "normal").toLowerCase() === "normal");
  return (normal || robotTasks[0])?.name || "T_ROB1";
}

async function onSendToRobot() {
  const id = activeTab;
  const tab = id ? openTabs.get(id) : null;
  if (!tab?.local || !robotConnected || sendingToRobot) return;

  const content = tab.content;
  const module = moduleNameFor(tab.fileName, content);
  const task = targetTaskFor(module);
  const replaces = robotTasks.some((t) => t.name === task && (t.modules || []).some((m) => m.name.toLowerCase() === module.toLowerCase()));
  const hasMain = /^\s*PROC\s+main\s*\(/im.test(content);
  const lines = [
    `Load "${module}" into ${task} on the robot?`,
    "",
    replaces ? `This replaces the module "${module}" that is loaded there now.` : `"${module}" is new in ${task}.`,
    hasMain ? "The program pointer moves to main." : "The program pointer is not changed.",
    "The program must be stopped.",
  ];
  if (!confirm(lines.join("\n"))) {
    return;
  }

  sendingToRobot = true;
  updateActionButtons();
  setSyncStatus(`Sending ${module} to ${task}…`);
  try {
    const res = await api.sendModule(task, module, content, hasMain);
    if (res.ok) {
      toast(`Loaded ${module} into ${task}${res.data.ppMain ? " · program pointer at main" : ""}`, { type: "ok" });
      loadTasks();
      pollRobotState();
    } else {
      const d = res.data || {};
      toast(`Could not send ${module} to the robot${d.step ? ` (${d.step})` : ""}: ${d.error || `HTTP ${res.status}`}`,
        { type: "error", hint: d.hint || "" });
    }
    updateSyncStatus();
  } finally {
    sendingToRobot = false;
    updateActionButtons();
  }
}

async function refreshDraftState(id) {
  const tab = openTabs.get(id);
  if (!tab || tab.local) {
    return;
  }

  const res = await api.draft(tab.task, tab.module);
  tab.hasDraft = res.ok;
  if (id === activeTab) {
    updateActionButtons();
  }
}

async function refreshOpenDraftStates() {
  await Promise.all(Array.from(openTabs.keys()).map(refreshDraftState));
}

init();

// ---- Offline simulator ------------------------------------------------------

async function toggleSimulator() {
  setSimulatorOpen(!simOpen);
  if (!simOpen) {
    return;
  }
  if (!simPanel) {
    try {
      const { createSimPanel } = await import("./sim/panel.js");
      simPanel = createSimPanel({
        getProgram: getSimProgram,
        onLine: highlightSimLine,
        onReveal: revealSimLocation,
        onIssues: showSimIssues,
        onClose: () => setSimulatorOpen(false),
        onReloadFile: async ({ interactive = true } = {}) => (activeTab ? reloadLocalTab(activeTab, { interactive }) : false),
      });
    } catch (err) {
      console.error("Simulator failed to load", err);
      setSimulatorOpen(false);
      toast("Could not load the 3D simulator", { type: "error", hint: "three.js is loaded from cdn.jsdelivr.net, so internet access is required." });
      return;
    }
  }
  updateActionButtons();
  simPanel.run();
}

/** The simulation is a full-workspace view; the editor comes back when it closes. */
function setSimulatorOpen(open) {
  simOpen = open;
  persistWorkspace();
  $("sim-panel").classList.toggle("hidden", !open);
  document.querySelector(".app").classList.toggle("sim-view", open);
  if (!open) {
    simPanel?.pause();
    if (document.fullscreenElement) {
      document.exitFullscreen();
    }
    // Keep the problem markers visible in the editor; drop the line highlight.
    if (monacoEditor) {
      simDecorations = monacoEditor.deltaDecorations(simDecorations, []);
    }
    ensureEditor();
    monacoEditor?.layout();
  }
}

function notifySimulator(immediate = false) {
  if (simOpen && simPanel) {
    simPanel.programChanged({ immediate });
  } else if (monacoEditor && monacoReady) {
    // Markers from the last run no longer match the code.
    monaco.editor.setModelMarkers(monacoEditor.getModel(), "rapid-sim", []);
  }
}

/** Active module plus the other open modules of the same task. */
function getSimProgram() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab) {
    return null;
  }
  const others = Array.from(openTabs.values()).filter((t) => t !== tab && t.task === tab.task);
  return {
    sources: [tab, ...others].map((t) => ({ module: t.module, content: t.content })),
    activeModule: tab.module,
    activeContent: tab.content,
  };
}

function activeSimModule() {
  return activeTab ? openTabs.get(activeTab)?.module : null;
}

function highlightSimLine(loc) {
  if (!monacoEditor || diffMode) {
    return;
  }
  const model = monacoEditor.getModel();
  const show = loc && loc.line && loc.module === activeSimModule() && loc.line <= model.getLineCount();
  simDecorations = monacoEditor.deltaDecorations(simDecorations, show
    ? [{
      range: new monaco.Range(loc.line, 1, loc.line, 1),
      options: { isWholeLine: true, className: "sim-current-line", linesDecorationsClassName: "sim-current-glyph" },
    }]
    : []);
  if (show) {
    monacoEditor.revealLineInCenterIfOutsideViewport(loc.line);
  }
}

function revealSimLocation(loc) {
  if (!loc?.line) {
    return;
  }
  if (simOpen) {
    setSimulatorOpen(false);
  }
  const current = activeTab ? openTabs.get(activeTab) : null;
  if (loc.module && loc.module !== current?.module) {
    const id = Array.from(openTabs.keys()).find((key) => {
      const t = openTabs.get(key);
      return t.module === loc.module && (!current || t.task === current.task);
    });
    if (!id) {
      return;
    }
    activateTab(id);
  }
  if (monacoEditor) {
    monacoEditor.revealLineInCenter(loc.line);
    monacoEditor.setPosition({ lineNumber: loc.line, column: 1 });
    monacoEditor.focus();
  }
}

function showSimIssues(issues) {
  if (!monacoEditor || !monacoReady) {
    return;
  }
  const model = monacoEditor.getModel();
  const module = activeSimModule();
  const severity = {
    error: monaco.MarkerSeverity.Error,
    warning: monaco.MarkerSeverity.Warning,
    info: monaco.MarkerSeverity.Info,
  };
  const markers = issues
    .filter((i) => i.line && i.module === module && i.line <= model.getLineCount())
    .map((i) => ({
      severity: severity[i.severity] ?? monaco.MarkerSeverity.Info,
      message: `Simulation: ${i.message}`,
      startLineNumber: i.line,
      startColumn: model.getLineFirstNonWhitespaceColumn(i.line) || 1,
      endLineNumber: i.line,
      endColumn: model.getLineMaxColumn(i.line),
    }));
  monaco.editor.setModelMarkers(model, "rapid-sim", markers);
}

// ---- Local files ------------------------------------------------------------

async function onOpenLocalFiles() {
  try {
    openLocalFiles(await pickLocalFiles());
  } catch (err) {
    toast("Could not open the file", { type: "error", hint: String(err?.message || err) });
  }
}

function openLocalFiles(files) {
  for (const file of files) {
    const id = `local/${file.name}`;
    const module = moduleNameFor(file.name, file.content);
    const existing = openTabs.get(id);
    if (existing) {
      if (existing.dirty && existing.content !== file.content
        && !confirm(`${file.name} has unsaved changes. Replace them with the file from disk?`)) {
        activateTab(id);
        continue;
      }
      existing.handle = file.handle || existing.handle;
      existing.module = module;
      applySyncedContent(id, file.content, { immediateSim: true });
      activateTab(id);
      continue;
    }
    addTab(id, file.name, file.content, LOCAL_TASK, module, {
      local: true,
      fileName: file.name,
      handle: file.handle,
    });
  }
}

async function reloadLocalTab(id, { interactive = true } = {}) {
  const tab = openTabs.get(id);
  if (!tab?.local) {
    return false;
  }
  if (tab.handle) {
    const res = await readLocalHandle(tab.handle, { request: interactive });
    if (res.ok) {
      if (res.content === tab.content && !tab.dirty) {
        if (interactive) {
          setSyncStatus(`${tab.fileName}: already up to date`);
        }
        return false;
      }
      if (tab.dirty && tab.content !== res.content) {
        if (!interactive || !confirm(`${tab.fileName} has unsaved changes. Replace them with the file from disk?`)) {
          return false;
        }
      }
      tab.module = moduleNameFor(tab.fileName, res.content);
      applySyncedContent(id, res.content, { immediateSim: true });
      setSyncStatus(`Reloaded ${tab.fileName} from disk`);
      return true;
    }
    if (!interactive) {
      return false;
    }
    if (res.reason === "permission") {
      setSyncStatus(`Permission needed to read ${tab.fileName} from disk`);
      return false;
    }
    if (!confirm(`Could not read ${tab.fileName} directly (${res.error || "file unavailable"}). Pick the file from disk?`)) {
      return false;
    }
    const picked = await pickLocalFiles();
    if (picked.length) {
      openLocalFiles(picked);
      return true;
    }
    return false;
  }
  if (!interactive) {
    return false;
  }
  const picked = await pickLocalFiles();
  if (picked.length) {
    openLocalFiles(picked);
    return true;
  }
  return false;
}

async function saveLocalTab(id) {
  const tab = openTabs.get(id);
  if (!tab || tab.saving) {
    return;
  }
  tab.saving = true;
  renderTabs();
  updateSyncStatus();

  const contentAtSave = tab.content;
  const res = await saveLocalFile({ name: tab.fileName, content: contentAtSave, handle: tab.handle });
  tab.saving = false;

  if (!res.ok) {
    renderTabs();
    updateSyncStatus();
    if (!res.cancelled) {
      tab.saveError = true;
      toast(`Could not save ${tab.fileName}`, { type: "error", hint: res.error || "" });
    }
    return;
  }

  tab.handle = res.handle;
  tab.lastSyncedContent = contentAtSave;
  tab.dirty = tab.content !== contentAtSave;
  tab.saveError = false;
  tab.module = moduleNameFor(tab.fileName, tab.content);
  persistWorkspace();
  renderTabs();
  updateSyncStatus();
  if (res.method === "downloaded") {
    toast(`${tab.fileName} downloaded`, { type: "info", hint: "This browser can't save in place." });
  } else {
    toast(`Saved ${tab.fileName}`, { type: "ok", timeout: 2000 });
  }
}

function initFileDrop() {
  const target = document.querySelector(".main-content");
  let depth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  target.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    target.classList.add("drop-active");
  });
  target.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  target.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) target.classList.remove("drop-active");
  });
  target.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    target.classList.remove("drop-active");
    try {
      openLocalFiles(await readDroppedFiles(e.dataTransfer));
    } catch (err) {
      toast("Could not open the dropped file", { type: "error", hint: String(err?.message || err) });
    }
  });
}

function onBeforeUnload(event) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    writeWorkspace();
  }
  // Unsaved local edits are restored from the browser cache; only warn when
  // that cache is not working.
  if (!workspaceCacheOk && Array.from(openTabs.values()).some((tab) => tab.local && tab.dirty)) {
    event.preventDefault();
    event.returnValue = "";
  }
}

// ---- Workspace cache (local files survive a reload) -------------------------

function persistWorkspace() {
  if (restoringWorkspace) {
    return;
  }
  clearTimeout(persistTimer);
  persistTimer = setTimeout(writeWorkspace, 300);
}

async function writeWorkspace() {
  persistTimer = 0;
  const tabs = Array.from(openTabs)
    .filter(([, tab]) => tab.local)
    .map(([id, tab]) => ({
      id,
      fileName: tab.fileName,
      module: tab.module,
      content: tab.content,
      savedContent: tab.lastSyncedContent,
      handle: tab.handle || null,
    }));
  const active = openTabs.get(activeTab)?.local ? activeTab : tabs[0]?.id ?? null;
  workspaceCacheOk = await saveWorkspace({ tabs, activeId: active, simOpen });
}

async function restoreWorkspace() {
  const snapshot = await loadWorkspace();
  if (!snapshot?.tabs?.length) {
    return;
  }
  let reloadedCount = 0;
  let needsPermission = false;
  restoringWorkspace = true;
  try {
    for (const saved of snapshot.tabs) {
      if (openTabs.has(saved.id)) {
        continue;
      }
      addTab(saved.id, saved.fileName, saved.savedContent ?? saved.content, LOCAL_TASK, saved.module, {
        local: true,
        fileName: saved.fileName,
        handle: saved.handle || null,
      });
      const tab = openTabs.get(saved.id);
      tab.content = saved.content ?? tab.content;
      tab.dirty = tab.content !== tab.lastSyncedContent;
    }
    activateTab(openTabs.has(snapshot.activeId) ? snapshot.activeId : snapshot.tabs[0].id);

    for (const saved of snapshot.tabs) {
      const tab = openTabs.get(saved.id);
      if (!tab?.local || !tab.handle || tab.dirty) {
        continue;
      }
      const fresh = await readLocalHandle(tab.handle, { request: false });
      if (fresh.ok) {
        if (fresh.content !== tab.content) {
          tab.content = fresh.content;
          tab.lastSyncedContent = fresh.content;
          tab.dirty = false;
          tab.module = moduleNameFor(tab.fileName, fresh.content);
          reloadedCount++;
        }
      } else if (fresh.reason === "permission") {
        needsPermission = true;
      }
    }
    if (reloadedCount > 0) {
      setEditorValue(getActiveContent());
      renderTabs();
      await writeWorkspace();
    }
  } finally {
    restoringWorkspace = false;
  }
  workspaceCacheOk = true;
  const count = snapshot.tabs.length;
  const plural = count === 1 ? "" : "s";
  if (reloadedCount > 0) {
    setSyncStatus(`Restored ${count} local file${plural} (${reloadedCount} updated from disk)`);
  } else if (needsPermission) {
    setSyncStatus(`Restored ${count} cached local file${plural} — click Reload to refresh from disk`);
  } else {
    setSyncStatus(`Restored ${count} local file${plural}`);
  }
  if (snapshot.simOpen && !simOpen) {
    toggleSimulator();
  }
}
