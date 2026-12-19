/**
 * Main application coordinator for RWS Studio:
 * ties together editor, robot control, sidebar, local workspace, controller sync,
 * live PP tracking, bottom console drawer, and offline 3D simulator bridge.
 */

import { api } from "./api.js";
import { $, bindMenu, toast } from "./ui.js";
import { createConsolePanel } from "./consolePanel.js";
import { createEditorController } from "./editor.js";
import { createLive3dController } from "./live3d.js";
import { createRobotControl } from "./robotControl.js";
import { createRobotStream } from "./robotStream.js";
import { createRobotSync } from "./robotSync.js";
import { createSidebar } from "./sidebar.js";
import { createSimBridge } from "./simBridge.js";
import { createWorkspaceManager } from "./workspace.js";
import { createVmControl } from "./vmControl.js";

const LOCAL_TASK = "Local";
const THEME_KEY = "rws-theme";
const SYNC_POLL_MS = 10000;

const openTabs = new Map();
let activeTab = null, lastPpKey = "", robotTasks = [], syncPollTimer = null;
let editor = null, robot = null, robotStream = null, live3d = null, workspace = null, sidebar = null, simBridge = null, robotSync = null, consolePanel = null, vmControl = null;

const activeTabObj = () => (activeTab ? openTabs.get(activeTab) : null);
const activeContent = () => activeTabObj()?.content ?? "";
const isDarkTheme = () => document.documentElement.dataset.theme === "dark";
const setSyncStatus = (msg) => { $("status-sync").textContent = msg; };

function targetTaskFor(module) {
  const lower = module.toLowerCase();
  return robotTasks.find((t) => (t.modules || []).some((m) => m.name.toLowerCase() === lower))?.name
    || robotTasks.find((t) => (t.type || "normal").toLowerCase() === "normal")?.name
    || robotTasks[0]?.name || "T_ROB1";
}

function applyTheme(theme, save) {
  if (save) localStorage.setItem(THEME_KEY, theme);
  document.documentElement.dataset.theme = theme;
  const dark = theme === "dark";
  const btn = $("btn-theme");
  btn.textContent = dark ? "☀" : "◐";
  btn.title = dark ? "Use light mode" : "Use dark mode";
  editor?.setTheme(dark);
  simBridge?.setTheme(dark);
  live3d?.setTheme(dark);
}

// ---- Live PP Line Tracking --------------------------------------------------

function updateLivePpHighlight() {
  const st = robot?.getState();
  const pp = robot?.isConnected() && st?.reachable !== false ? st?.pp : null;
  const statusPp = $("status-pp");
  statusPp.classList.toggle("hidden", !pp?.module);
  statusPp.textContent = pp?.module
    ? `${st?.execution === "running" ? "▶" : "⏸"} PP: ${pp.module} › ${pp.routine || "?"}${pp.line ? ` : ${pp.line}` : ""}`
    : "";

  if (!editor || editor.isDiffMode() || simBridge?.isOpen()) return;
  const tab = activeTabObj();
  const matches = Boolean(pp?.line && pp.module && tab?.module && tab.module.toLowerCase() === pp.module.toLowerCase());
  editor.setLineHighlight("pp", matches ? pp.line : null, "live-pp-line", "live-pp-glyph");
  if (matches && st?.execution === "running") {
    const key = `${pp.module}:${pp.line}`;
    if (key !== lastPpKey) { lastPpKey = key; editor.revealLine(pp.line, { center: false }); }
  }
}

async function jumpToLivePP() {
  const st = robot?.getState(), pp = st?.pp;
  if (!pp?.module) return;
  if (simBridge?.isOpen()) simBridge.setOpen(false);
  if (live3d?.isOpen()) live3d.setOpen(false);
  const lower = pp.module.toLowerCase();
  const tabId = Array.from(openTabs.keys()).find((k) => !openTabs.get(k).local && openTabs.get(k).module.toLowerCase() === lower)
    || Array.from(openTabs.keys()).find((k) => openTabs.get(k).module.toLowerCase() === lower);

  if (tabId) activateTab(tabId);
  else if (robot.isConnected()) await openModule(st?.task || targetTaskFor(pp.module), pp.module);
  else return;

  updateLivePpHighlight();
  if (pp.line) editor.revealLine(pp.line, { center: true, focus: true });
}

// ---- Tasks & Tabs -----------------------------------------------------------

async function loadTasks() {
  const res = await api.tasks();
  robotTasks = res.ok ? (res.data.tasks || []) : [];
  sidebar.renderTaskTree(robotTasks);
  consolePanel?.updateModules();
}

async function openModule(task, module) {
  const id = `${task}/${module}`;
  if (openTabs.has(id)) { activateTab(id); return; }
  const res = await api.module(task, module);
  if (!res.ok) { toast(`Could not open ${module}`, { type: "error", hint: res.data.error || `HTTP ${res.status}` }); return; }
  addTab(id, `${module}.mod`, res.text || "", task, module);
}

function addTab(id, label, content, task, module, extra = {}) {
  $("editor-placeholder").style.display = "none";
  openTabs.set(id, {
    label, content, task, module, lastSyncedContent: content,
    dirty: false, saving: false, conflict: false, saveError: false, hasDraft: false, local: false,
    ...extra,
  });
  renderTabs();
  activateTab(id);
  editor.ensure();
  if (!openTabs.get(id).local) robotSync.refreshDraftState(id);
}

function activateTab(id) {
  activeTab = id;
  editor.closeDiff();
  editor.setValue(activeContent());
  editor.resetCursor();
  updateSyncStatus();
  renderTabs();
  updateLivePpHighlight();
  simBridge.notify(true);
  workspace.persist();
}

function closeTab(event, id) {
  event.stopPropagation();
  openTabs.delete(id);
  if (activeTab === id) {
    activeTab = openTabs.size ? Array.from(openTabs.keys())[0] : null;
    editor.setValue(activeContent());
  }
  if (!openTabs.size) { $("editor-placeholder").style.display = "flex"; editor.setValue(""); }
  renderTabs(); updateSyncStatus(); updateLivePpHighlight(); simBridge.notify(true); workspace.persist();
}

function closeRobotTabs() {
  for (const [id, tab] of Array.from(openTabs)) if (!tab.local) openTabs.delete(id);
  if (!openTabs.size) {
    activeTab = null; editor.closeDiff(); $("editor-placeholder").style.display = "flex"; editor.setValue("");
    renderTabs(); updateSyncStatus(); updateLivePpHighlight(); simBridge.notify(true); workspace.persist();
  } else if (!openTabs.has(activeTab)) activateTab(Array.from(openTabs.keys())[0]);
  else { renderTabs(); updateSyncStatus(); updateLivePpHighlight(); }
}

function applySyncedContent(id, content, { immediateSim = false } = {}) {
  const tab = openTabs.get(id);
  if (!tab) return;
  Object.assign(tab, { content, lastSyncedContent: content, dirty: false, conflict: false, saveError: false });
  if (id === activeTab) { editor.setValue(content); simBridge.notify(immediateSim); }
  renderTabs(); updateSyncStatus();
  if (tab.local) workspace.persist();
}

function renderTabs() {
  const container = $("editor-tabs");
  container.innerHTML = "";
  openTabs.forEach((tab, id) => {
    const el = document.createElement("div");
    el.className = ["editor-tab", id === activeTab && "active", tab.dirty && "dirty", tab.conflict && "conflict", tab.saveError && "save-error", tab.saving && "saving", tab.local && "local"].filter(Boolean).join(" ");
    const marker = tab.conflict ? "!" : tab.saveError ? "x" : tab.saving ? "..." : tab.dirty ? "*" : "";
    const label = document.createElement("span"); label.className = "tab-label"; label.textContent = tab.label;
    const mark = document.createElement("span"); mark.className = "sync-marker"; mark.textContent = marker;
    const close = document.createElement("span"); close.className = "close"; close.textContent = "×";
    el.title = tab.local ? `Local file: ${tab.fileName} (MODULE ${tab.module})` : `${tab.task}/${tab.module}`;
    el.append(label, mark, close);
    el.addEventListener("click", () => activateTab(id));
    close.addEventListener("click", (e) => closeTab(e, id));
    container.appendChild(el);
  });
  sidebar.renderLocalList();
  if (robot?.isConnected()) sidebar.renderTaskTree(robotTasks);
  updateActionButtons();
}

function onEditorChanged(content) {
  const tab = activeTabObj();
  if (!tab) return;
  tab.content = content;
  tab.dirty = content !== tab.lastSyncedContent;
  tab.saveError = false;
  renderTabs(); updateSyncStatus(); simBridge.notify();
  if (tab.local) workspace.persist();
}

function updateSyncStatus() {
  const active = activeTabObj();
  if (active?.local && !editor?.isDiffMode()) {
    setSyncStatus(active.saving ? "Saving…" : active.dirty ? `${active.fileName} · unsaved changes` : `${active.fileName} · saved`);
    updateActionButtons();
    return;
  }
  const robotOpen = Array.from(openTabs.values()).filter((t) => !t.local);
  setSyncStatus(
    robotOpen.some((t) => t.conflict) ? "Sync conflict"
      : robotOpen.some((t) => t.saveError) ? "Save failed"
      : robotOpen.some((t) => t.saving) ? "Saving…"
      : robotOpen.some((t) => t.dirty) ? "Changes not sent to the robot yet"
      : robotOpen.length ? "In sync with the robot" : ""
  );
  updateActionButtons();
}

function updateActionButtons() {
  const tab = activeTabObj(), sending = Boolean(robotSync?.isSending()), busy = Boolean(tab?.saving || sending);
  const connected = Boolean(robot?.isConnected());
  const primary = $("btn-push-robot");
  primary.textContent = sending || (!tab?.local && tab?.saving) ? "Sending…" : "Send to Robot";
  primary.disabled = !tab || !connected || busy || (!tab.local && !tab.dirty);
  primary.title = !tab ? "Open a file first" : !connected ? "Connect to the robot first"
    : tab.local ? "Load this file into the robot program and set PP to main"
    : tab.dirty ? "Write your changes to this module on the robot (Cmd/Ctrl+S)" : "No changes to send";

  const save = $("btn-save");
  save.classList.toggle("hidden", !tab?.local);
  save.disabled = !tab?.local || busy || !tab.dirty;
  save.textContent = tab?.local && tab.saving ? "Saving…" : "Save";

  $("btn-simulate").disabled = !tab;
  $("btn-more").disabled = !tab;
  const reload = $("btn-pull-robot"); reload.disabled = !tab || busy; reload.textContent = tab?.local ? "Reload from disk" : "Reload from robot";
  const diff = $("btn-diff-draft"); diff.disabled = !tab || busy; diff.textContent = editor?.isDiffMode() ? "Close compare" : tab?.local ? "Compare with saved file" : "Compare with robot";
  const draft = $("btn-load-draft"); draft.classList.toggle("hidden", !tab || tab.local || !tab.hasDraft); draft.disabled = busy;
  $("btn-discard-local").disabled = !tab || !tab.dirty || busy;
  $("sim-reload-file")?.classList.toggle("hidden", !tab?.local);
}

// ---- Boot -------------------------------------------------------------------

function init() {
  applyTheme(localStorage.getItem(THEME_KEY) || "light", false);

  editor = createEditorController({
    getActiveContent: activeContent, hasOpenTabs: () => openTabs.size > 0, isDark: isDarkTheme,
    onChange: onEditorChanged, onReady: updateLivePpHighlight,
    onStatus: setSyncStatus, onDiffChange: () => updateActionButtons(),
  });
  robotStream = createRobotStream({
    onStatePatch: (patch) => {
      robot.patchState(patch);
      live3d?.syncPanelState({ opmode: patch.opmode, ctrlstate: patch.controller });
    },
    onMotion: (d) => live3d?.onMotion(d),
    onTpWrite: (text, init) => live3d?.onTpWrite(text, init),
    onElog: () => consolePanel?.refreshActive(),
    onIo: () => consolePanel?.refreshActive(),
    onStatus: (mode) => live3d?.setStreamStatus(mode),
  });
  robot = createRobotControl({
    getTask: () => targetTaskFor("MainModule"),
    isStreamLive: () => robotStream?.isLive(),
    onConnect: () => {
      clearInterval(syncPollTimer);
      syncPollTimer = setInterval(() => robotSync.syncOpenTabs(), SYNC_POLL_MS);
      updateActionButtons(); consolePanel?.onConnectionChange(true); loadTasks();
      robotStream.start();
    },
    onDisconnect: ({ expired }) => {
      clearInterval(syncPollTimer); syncPollTimer = null;
      robotStream.stop();
      if (live3d?.isOpen()) live3d.setOpen(false);
      robotTasks = []; lastPpKey = "";
      updateLivePpHighlight(); updateActionButtons(); consolePanel?.onConnectionChange(false);
      if (!expired) { setSyncStatus(""); sidebar.renderTaskTree([]); closeRobotTabs(); }
    },
    onStateChange: updateLivePpHighlight, onJumpToPP: jumpToLivePP,
    onErrorRefreshElog: () => consolePanel?.refreshElog({ openIfError: true }),
  });
  vmControl = createVmControl({
    onConnect: (endpoint) => {
      $("robot-ip").value = endpoint;
      robot.openConnectDialog();
      toast("VM is ready. Enter the ABB controller credentials.", { type: "info" });
    },
  });
  live3d = createLive3dController({
    isVirtual: () => robot.isVirtual(),
    isDark: isDarkTheme,
    onClose: () => { editor.ensure(); editor.layout(); updateLivePpHighlight(); },
    onStateUpdated: () => robot.pollState(),
    onReloadModules: () => { loadTasks(); robot.pollState(); },
  });
  sidebar = createSidebar({
    openTabs, getActiveTabId: () => activeTab, isConnected: () => robot.isConnected(), getTasks: () => robotTasks,
    onConnectClick: () => robot.openConnectDialog(), onOpenModule: openModule,
    onActivateTab: activateTab, onCloseTab: closeTab,
  });
  simBridge = createSimBridge({
    openTabs, getActiveTabId: () => activeTab, getActiveTab: activeTabObj, editor,
    onReloadLocal: (id, opts) => workspace.reloadTab(id, opts),
    onOpenChange: (open) => { workspace?.persist(); if (!open) updateLivePpHighlight(); },
    onActivateTab: activateTab, onUpdateButtons: updateActionButtons,
  });
  workspace = createWorkspaceManager({
    localTask: LOCAL_TASK, openTabs,
    getActiveTabId: () => activeTab, getActiveTab: activeTabObj, isSimOpen: () => simBridge.isOpen(),
    addTab, activateTab, applySyncedContent, renderTabs, updateSyncStatus, setSyncStatus,
    setEditorValue: (c) => editor.setValue(c), onOpenSimulator: () => simBridge.toggle(),
  });
  robotSync = createRobotSync({
    localTask: LOCAL_TASK, openTabs, getActiveTabId: () => activeTab, getActiveTab: activeTabObj,
    getTasks: () => robotTasks, targetTaskFor, isConnected: () => robot.isConnected(),
    editor, workspace, onErrorRefreshElog: () => consolePanel?.refreshElog({ openIfError: true }),
    renderTabs, updateSyncStatus, setSyncStatus, updateActionButtons, applySyncedContent,
    addTab, activateTab, loadTasks, pollState: () => robot.pollState(),
  });
  consolePanel = createConsolePanel({
    isConnected: () => robot.isConnected(), getTask: () => targetTaskFor("MainModule"),
    getModules: () => (robotTasks.find((x) => x.name === targetTaskFor("MainModule"))?.modules || [])
      .filter((m) => (m.type || "ProgMod") !== "SysMod").map((m) => m.name),
    onSyncCalib: (calib) => robotSync.applySyncedCalibration(calib),
    onLayout: () => editor.layout(),
  });

  bindMenu($("btn-more"), $("more-menu"));
  $("btn-refresh").addEventListener("click", async () => {
    await loadTasks();
    await Promise.all(Array.from(openTabs.keys()).map((id) => robotSync.refreshDraftState(id)));
    robot.pollState(); consolePanel?.refreshActive();
  });
  $("btn-theme").addEventListener("click", () => applyTheme(isDarkTheme() ? "light" : "dark", true));
  $("btn-pull-robot").addEventListener("click", () => robotSync.pullFromRobot());
  $("btn-push-robot").addEventListener("click", () => { const t = activeTabObj(); if (t) t.local ? robotSync.sendLocalToRobot() : robotSync.saveTab(activeTab, { force: true }); });
  $("btn-save").addEventListener("click", () => activeTab && robotSync.saveTab(activeTab, { force: true }));
  $("btn-load-draft").addEventListener("click", () => robotSync.loadDraft());
  $("btn-diff-draft").addEventListener("click", () => robotSync.showDiff());
  $("btn-discard-local").addEventListener("click", () => {
    const t = activeTabObj();
    if (t?.dirty && confirm("Discard local editor changes?")) applySyncedContent(activeTab, t.lastSyncedContent);
  });
  $("btn-simulate").addEventListener("click", () => { if (live3d?.isOpen()) live3d.setOpen(false); simBridge.toggle(); });
  $("btn-live-3d").addEventListener("click", () => { if (simBridge?.isOpen()) simBridge.setOpen(false); live3d.toggle(); });
  $("status-pp").addEventListener("click", jumpToLivePP);
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (activeTab) robotSync.saveTab(activeTab, { force: true }); }
  });

  robot.init(); vmControl.init(); workspace.init();
  sidebar.renderTaskTree([]); sidebar.renderLocalList();
  editor.init(); workspace.restore(); robot.restoreSession();
}

init();
