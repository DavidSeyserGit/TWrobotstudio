/**
 * Controller module synchronization: save/push, pull, diff, draft loading,
 * background controller polling, and live CalibData synchronization.
 */

import { api } from "./api.js";
import { toast } from "./ui.js";
import { moduleNameFor } from "./localFiles.js";

export function createRobotSync({
  localTask,
  openTabs,
  getActiveTabId,
  getActiveTab,
  getTasks,
  targetTaskFor,
  isConnected,
  editor,
  workspace,
  onErrorRefreshElog,
  renderTabs,
  updateSyncStatus,
  setSyncStatus,
  updateActionButtons,
  applySyncedContent,
  addTab,
  activateTab,
  loadTasks,
  pollState,
}) {
  let sendingToRobot = false;
  let syncInFlight = null;

  async function saveTab(id, options = {}) {
    const tab = openTabs.get(id);
    if (!tab) return;
    if (tab.local) { await workspace.saveTab(id); return; }
    if (!tab.dirty || (tab.conflict && !options.force)) return;

    tab.saving = true; renderTabs(); updateSyncStatus();
    const contentAtSave = tab.content;
    const res = await api.sendModule(tab.task, tab.module, contentAtSave, false);
    tab.saving = false;

    if (!res.ok) {
      tab.saveError = true; renderTabs(); setSyncStatus("Send failed");
      const d = res.data || {};
      toast(`Could not write ${tab.module} to the robot${d.step ? ` (${d.step})` : ""}: ${d.error || `HTTP ${res.status}`}`, { type: "error", hint: d.hint || "" });
      onErrorRefreshElog?.();
      return;
    }
    tab.lastSyncedContent = contentAtSave;
    tab.dirty = tab.content !== tab.lastSyncedContent;
    tab.conflict = tab.saveError = false;
    renderTabs(); updateSyncStatus();
    toast(`${tab.module} written to the robot`, { type: "ok" });
  }

  async function sendLocalToRobot() {
    const tab = getActiveTab();
    if (!tab?.local || !isConnected() || sendingToRobot) return;
    const content = tab.content, module = moduleNameFor(tab.fileName, content), task = targetTaskFor(module);
    const tasks = getTasks();
    const replaces = tasks.some((t) => t.name === task && (t.modules || []).some((m) => m.name.toLowerCase() === module.toLowerCase()));
    const hasMain = /^\s*PROC\s+main\s*\(/im.test(content);
    const promptLines = [
      `Load "${module}" into ${task} on the robot?`, "",
      replaces ? `This replaces the module "${module}" that is loaded there now.` : `"${module}" is new in ${task}.`,
      hasMain ? "The program pointer moves to main." : "The program pointer is not changed.",
      "The program must be stopped.",
    ];
    if (!confirm(promptLines.join("\n"))) return;

    sendingToRobot = true; updateActionButtons(); setSyncStatus(`Sending ${module} to ${task}…`);
    try {
      const res = await api.sendModule(task, module, content, hasMain);
      if (res.ok) {
        toast(`Loaded ${module} into ${task}${res.data.ppMain ? " · program pointer at main" : ""}`, { type: "ok" });
        loadTasks(); pollState();
      } else {
        const d = res.data || {};
        toast(`Could not send ${module} to the robot${d.step ? ` (${d.step})` : ""}: ${d.error || `HTTP ${res.status}`}`, { type: "error", hint: d.hint || "" });
        onErrorRefreshElog?.();
      }
      updateSyncStatus();
    } finally {
      sendingToRobot = false; updateActionButtons();
    }
  }

  async function pullFromRobot() {
    const id = getActiveTabId(), tab = getActiveTab();
    if (!tab) return;
    if (tab.local) { await workspace.reloadTab(id, { interactive: true }); return; }
    if (tab.dirty && !confirm("Discard local editor changes and pull from robot?")) return;
    const res = await api.module(tab.task, tab.module);
    if (!res.ok) { toast(`Could not reload ${tab.module} from the robot`, { type: "error", hint: res.data.error || `HTTP ${res.status}` }); return; }
    applySyncedContent(id, res.text || "");
    toast(`Reloaded ${tab.module} from the robot`, { type: "ok" });
  }

  async function loadDraft() {
    const tab = getActiveTab();
    if (!tab || tab.local) return;
    const res = await api.draft(tab.task, tab.module);
    if (!res.ok) {
      toast("Could not load the draft", { type: "error", hint: res.data.error || `HTTP ${res.status}` });
      tab.hasDraft = false; updateActionButtons();
      return;
    }
    tab.content = res.text || "";
    tab.dirty = tab.content !== tab.lastSyncedContent;
    tab.saveError = false;
    editor.setValue(tab.content); renderTabs(); updateSyncStatus();
  }

  async function showDiff() {
    const tab = getActiveTab();
    if (!tab) return;
    if (editor.isDiffMode()) { editor.closeDiff(); return; }
    if (tab.local) { editor.showDiff(tab.lastSyncedContent, tab.content, "Diff: saved file left, editor right"); return; }
    const res = await api.module(tab.task, tab.module);
    if (!res.ok) { toast("Could not load the robot version to compare", { type: "error", hint: res.data.error || `HTTP ${res.status}` }); return; }
    editor.showDiff(res.text || "", tab.content);
  }

  async function syncOpenTabs() {
    if (syncInFlight || !openTabs.size) return;
    syncInFlight = Promise.all(Array.from(openTabs.keys()).map(async (id) => {
      const tab = openTabs.get(id);
      if (!tab || tab.local || tab.saving || editor.isDiffMode()) return;
      const res = await api.module(tab.task, tab.module);
      if (!res.ok) { tab.conflict = true; tab.saveError = false; renderTabs(); setSyncStatus(`Pull failed: ${res.data.error || `HTTP ${res.status}`}`); return; }
      const remote = res.text || "";
      if (remote === tab.lastSyncedContent) return;
      if (tab.dirty && remote !== tab.content) { tab.conflict = true; tab.saveError = false; renderTabs(); setSyncStatus(`Conflict: ${tab.label}; Cmd/Ctrl+S overwrites`); return; }
      applySyncedContent(id, remote);
    })).finally(() => { syncInFlight = null; updateSyncStatus(); });
  }

  async function refreshDraftState(id) {
    const tab = openTabs.get(id);
    if (!tab || tab.local) return;
    tab.hasDraft = (await api.draft(tab.task, tab.module)).ok;
    if (id === getActiveTabId()) updateActionButtons();
  }

  function applySyncedCalibration(calib) {
    if (!calib?.content) return;
    const modName = calib.module || "CalibData", fileName = `${modName}.mod`;
    const existing = Array.from(openTabs.entries()).find(
      ([, t]) => t.local && (t.module.toLowerCase() === modName.toLowerCase() || t.fileName.toLowerCase() === fileName.toLowerCase())
    );
    if (existing) {
      const [id, tab] = existing;
      tab.content = calib.content;
      tab.dirty = tab.content !== tab.lastSyncedContent;
      tab.module = modName;
      activateTab(id);
      renderTabs(); updateSyncStatus(); workspace.persist();
    } else {
      const id = `local/${fileName}`;
      addTab(id, fileName, calib.content, localTask, modName, { local: true, fileName, handle: null });
      const tab = openTabs.get(id);
      if (tab) { tab.dirty = true; renderTabs(); updateSyncStatus(); workspace.persist(); }
    }
    const names = (calib.symbols || []).map((s) => s.name).join(", ");
    toast(`Synced ${names || modName} from controller into ${fileName}`, {
      type: "ok", hint: "Press Save (Cmd/Ctrl+S) to write the updated calibration to disk.",
    });
  }

  return {
    saveTab, sendLocalToRobot, pullFromRobot, loadDraft, showDiff,
    syncOpenTabs, refreshDraftState, applySyncedCalibration,
    isSending: () => sendingToRobot,
  };
}
