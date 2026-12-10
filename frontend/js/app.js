/**
 * Main application logic for the ABB Robot RWS Studio UI.
 */

import { api, clearSessionId } from "./api.js";
import { $ } from "./ui.js";
import { moduleNameFor, pickLocalFiles, readDroppedFiles, readLocalHandle, saveLocalFile } from "./localFiles.js";
import { loadWorkspace, saveWorkspace } from "./localStore.js";

let currentPath = "$HOME";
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
const THEME_KEY = "rws-theme";

function init() {
  applyStoredTheme();
  $("btn-connect").addEventListener("click", onConnect);
  $("btn-refresh").addEventListener("click", onRefresh);
  $("btn-disconnect").addEventListener("click", onDisconnect);
  $("btn-theme").addEventListener("click", toggleTheme);
  $("btn-pull-robot").addEventListener("click", onPullFromRobot);
  $("btn-push-robot").addEventListener("click", onPushToRobot);
  $("btn-load-draft").addEventListener("click", onLoadDraft);
  $("btn-diff-draft").addEventListener("click", onShowDiff);
  $("btn-discard-local").addEventListener("click", onDiscardLocalChanges);
  $("btn-simulate").addEventListener("click", toggleSimulator);
  $("btn-open-local").addEventListener("click", onOpenLocalFiles);
  initFileDrop();
  window.addEventListener("beforeunload", onBeforeUnload);
  document.addEventListener("keydown", onKeyDown);

  renderTaskTree([]);
  renderFileTree([]);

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

function onPushToRobot() {
  if (activeTab) {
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
    alert(`Could not pull module: ${res.data.error || `HTTP ${res.status}`}`);
    return;
  }

  applySyncedContent(activeTab, res.text || "");
  setSyncStatus("Pulled from robot");
}

async function onLoadDraft() {
  const tab = activeTab ? openTabs.get(activeTab) : null;
  if (!tab || tab.local) {
    return;
  }

  const res = await api.draft(tab.task, tab.module);
  if (!res.ok) {
    alert(`Could not load draft: ${res.data.error || `HTTP ${res.status}`}`);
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
    alert(`Could not load diff: ${res.data.error || `HTTP ${res.status}`}`);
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

async function onConnect() {
  const ip = $("robot-ip").value.trim();
  if (!ip) return alert("Enter a robot IP.");

  const res = await api.connect(ip);
  if (!res.ok) {
    alert(res.data.error || `HTTP ${res.status}`);
    setConnectionUI(false);
    return;
  }

  const loginRes = await api.login($("username").value, $("password").value);
  if (!loginRes.ok || !loginRes.data.ok) {
    alert(loginRes.data.error || `Login failed (${loginRes.status})`);
    setConnectionUI(false);
    return;
  }

  onAuthenticated(ip);
}

async function onRefresh() {
  await loadData();
  await refreshOpenDraftStates();
}

async function onDisconnect() {
  await api.logout();
  clearSessionId();
  stopSyncLoop();
  setConnectionUI(false);
  $("robot-name").textContent = "IRC5 (disconnected)";
  $("status-robot").textContent = "No robot";
  setSyncStatus("Sync idle");
  renderTaskTree([]);
  renderFileTree([]);
  closeRobotTabs();
}

function onAuthenticated(ip) {
  setConnectionUI(true);
  $("robot-name").textContent = `IRC5 (${ip})`;
  $("status-robot").textContent = `IRC5 (${ip})`;
  startSyncLoop();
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
  $("connection-bar").classList.toggle("connected", connected);
}

async function loadData() {
  await loadTasks();
  await loadFiles(currentPath);
}

async function loadTasks() {
  const res = await api.tasks();
  if (!res.ok) {
    renderTaskTree([]);
    return;
  }
  renderTaskTree(res.data.tasks || []);
}

function renderTaskTree(tasks) {
  const container = $("task-tree");
  container.innerHTML = "";

  if (tasks.length === 0) {
    container.appendChild(createEmptyTreeNode("No tasks loaded"));
    return;
  }

  tasks.forEach((task) => {
    const taskNode = createTreeNode(task.name, "⚙", true);
    const state = document.createElement("span");
    state.className = "state-label";
    state.textContent = task.state || "";
    taskNode.appendChild(state);
    container.appendChild(taskNode);

    const children = document.createElement("div");
    children.className = "tree-children";
    (task.modules || []).forEach((mod) => {
      const node = createTreeNode(mod.name, "📄");
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = mod.type || "ProgMod";
      node.appendChild(tag);
      node.addEventListener("click", () => openModule(task.name, mod.name));
      children.appendChild(node);
    });
    container.appendChild(children);
  });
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
    alert(`Could not load module: ${res.data.error || `HTTP ${res.status}`}`);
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
    alert("Diff view requires Monaco to finish loading.");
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
  $("btn-diff-draft").textContent = "Close Diff";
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
  $("btn-diff-draft").textContent = "Diff";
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
    setSyncStatus(`Save failed: ${res.data.error || `HTTP ${res.status}`}`);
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
    setSyncStatus(active.saving ? "Saving file..." : active.dirty ? `${active.fileName}: unsaved changes` : `${active.fileName}: saved`);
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
    setSyncStatus("Ready to push");
  } else if (tabs.length > 0) {
    setSyncStatus("Synced");
  } else {
    setSyncStatus("Sync idle");
  }
  updateActionButtons();
}

function setSyncStatus(message) {
  $("status-sync").textContent = message;
}

function updateActionButtons() {
  const pushButton = $("btn-push-robot");
  const draftButton = $("btn-load-draft");
  const pullButton = $("btn-pull-robot");
  const diffButton = $("btn-diff-draft");
  const discardButton = $("btn-discard-local");
  const tab = activeTab ? openTabs.get(activeTab) : null;
  pushButton.disabled = !tab || tab.saving;
  pushButton.textContent = tab?.local
    ? (tab.saving ? "Saving..." : "Save File")
    : (tab?.saving ? "Pushing..." : "Push to Robot");
  pushButton.title = tab?.local ? "Save to the local file (Cmd/Ctrl+S)" : "Write the module to the controller (Cmd/Ctrl+S)";
  pullButton.disabled = !tab || tab.saving;
  pullButton.textContent = tab?.local ? "Reload" : "Pull";
  pullButton.title = tab?.local
    ? (tab.handle ? "Reload this file from disk" : "Re-open this file from disk")
    : "Pull the latest version from the controller";
  draftButton.disabled = !tab || tab.local || !tab.hasDraft || tab.saving;
  diffButton.disabled = !tab || tab.saving;
  diffButton.textContent = diffMode ? "Close Diff" : "Diff";
  discardButton.disabled = !tab || !tab.dirty || tab.saving;
  $("sim-reload-file")?.classList.toggle("hidden", !tab?.local);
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

async function loadFiles(path) {
  currentPath = path;
  const res = await api.listFiles(path);
  if (!res.ok) {
    renderFileTree([]);
    return;
  }
  renderFileTree(res.data.entries || []);
}

function renderFileTree(entries) {
  const container = $("file-tree");
  container.innerHTML = "";

  if (entries.length === 0) {
    container.appendChild(createEmptyTreeNode("Empty"));
    return;
  }

  entries.forEach((entry) => {
    const node = createTreeNode(entry.name, entry.is_dir ? "📁" : "📄");
    container.appendChild(node);
  });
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
      alert("Could not load the 3D simulator. three.js is loaded from cdn.jsdelivr.net, so internet access is required.");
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
    alert(`Could not open file: ${err?.message || err}`);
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
      setSyncStatus(`Save failed: ${res.error || "unknown error"}`);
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
    setSyncStatus(`${tab.fileName} downloaded (this browser can't save in place)`);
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
      alert(`Could not open dropped file: ${err?.message || err}`);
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
