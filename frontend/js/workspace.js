/**
 * Local file open/reload/save, drag-and-drop, beforeunload protection,
 * and IndexedDB workspace snapshot persistence across reloads.
 */

import { $, toast } from "./ui.js";
import { moduleNameFor, pickLocalFiles, readDroppedFiles, readLocalHandle, saveLocalFile } from "./localFiles.js";
import { loadWorkspace, saveWorkspace } from "./localStore.js";

export function createWorkspaceManager({
  localTask,
  openTabs,
  getActiveTabId,
  getActiveTab,
  isSimOpen,
  addTab,
  activateTab,
  applySyncedContent,
  renderTabs,
  updateSyncStatus,
  setSyncStatus,
  setEditorValue,
  onOpenSimulator,
}) {
  let restoring = false, persistTimer = 0, cacheOk = false;

  async function onOpenFiles() {
    try { openFiles(await pickLocalFiles()); }
    catch (err) { toast("Could not open the file", { type: "error", hint: String(err?.message || err) }); }
  }

  function openFiles(files) {
    for (const file of files) {
      const id = `local/${file.name}`, module = moduleNameFor(file.name, file.content), existing = openTabs.get(id);
      if (existing) {
        if (existing.dirty && existing.content !== file.content && !confirm(`${file.name} has unsaved changes. Replace with file from disk?`)) {
          activateTab(id);
          continue;
        }
        existing.handle = file.handle || existing.handle;
        existing.module = module;
        applySyncedContent(id, file.content, { immediateSim: true });
        activateTab(id);
      } else {
        addTab(id, file.name, file.content, localTask, module, { local: true, fileName: file.name, handle: file.handle });
      }
    }
  }

  async function reloadTab(id, { interactive = true } = {}) {
    const tab = openTabs.get(id);
    if (!tab?.local) return false;
    if (tab.handle) {
      const res = await readLocalHandle(tab.handle, { request: interactive });
      if (res.ok) {
        if (res.content === tab.content && !tab.dirty) {
          if (interactive) setSyncStatus(`${tab.fileName}: already up to date`);
          return false;
        }
        if (tab.dirty && tab.content !== res.content && (!interactive || !confirm(`${tab.fileName} has unsaved changes. Replace from disk?`))) return false;
        tab.module = moduleNameFor(tab.fileName, res.content);
        applySyncedContent(id, res.content, { immediateSim: true });
        setSyncStatus(`Reloaded ${tab.fileName} from disk`);
        return true;
      }
      if (!interactive) return false;
      if (res.reason === "permission") { setSyncStatus(`Permission needed to read ${tab.fileName} from disk`); return false; }
      if (!confirm(`Could not read ${tab.fileName} directly (${res.error || "file unavailable"}). Pick the file from disk?`)) return false;
    }
    if (!interactive) return false;
    const picked = await pickLocalFiles();
    if (!picked.length) return false;
    openFiles(picked);
    return true;
  }

  async function saveTab(id) {
    const tab = openTabs.get(id);
    if (!tab || tab.saving) return;
    tab.saving = true; renderTabs(); updateSyncStatus();
    const contentAtSave = tab.content;
    const res = await saveLocalFile({ name: tab.fileName, content: contentAtSave, handle: tab.handle });
    tab.saving = false;
    if (!res.ok) {
      renderTabs(); updateSyncStatus();
      if (!res.cancelled) { tab.saveError = true; toast(`Could not save ${tab.fileName}`, { type: "error", hint: res.error || "" }); }
      return;
    }
    tab.handle = res.handle;
    tab.lastSyncedContent = contentAtSave;
    tab.dirty = tab.content !== contentAtSave;
    tab.saveError = false;
    tab.module = moduleNameFor(tab.fileName, tab.content);
    persist(); renderTabs(); updateSyncStatus();
    toast(
      res.method === "downloaded" ? `${tab.fileName} downloaded` : `Saved ${tab.fileName}`,
      res.method === "downloaded" ? { type: "info", hint: "This browser can't save in place." } : { type: "ok", timeout: 2000 }
    );
  }

  function persist() {
    if (restoring) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(writeNow, 300);
  }

  async function writeNow() {
    persistTimer = 0;
    const tabs = Array.from(openTabs).filter(([, t]) => t.local).map(([id, t]) => ({
      id, fileName: t.fileName, module: t.module, content: t.content, savedContent: t.lastSyncedContent, handle: t.handle || null,
    }));
    cacheOk = await saveWorkspace({ tabs, activeId: getActiveTab()?.local ? getActiveTabId() : tabs[0]?.id ?? null, simOpen: isSimOpen() });
  }

  async function restore() {
    const snap = await loadWorkspace();
    if (!snap?.tabs?.length) return;
    let reloaded = 0, needsPerm = false;
    restoring = true;
    try {
      for (const s of snap.tabs) {
        if (openTabs.has(s.id)) continue;
        addTab(s.id, s.fileName, s.savedContent ?? s.content, localTask, s.module, { local: true, fileName: s.fileName, handle: s.handle || null });
        const tab = openTabs.get(s.id);
        tab.content = s.content ?? tab.content;
        tab.dirty = tab.content !== tab.lastSyncedContent;
      }
      activateTab(openTabs.has(snap.activeId) ? snap.activeId : snap.tabs[0].id);

      for (const s of snap.tabs) {
        const tab = openTabs.get(s.id);
        if (!tab?.local || !tab.handle || tab.dirty) continue;
        const fresh = await readLocalHandle(tab.handle, { request: false });
        if (fresh.ok && fresh.content !== tab.content) {
          tab.content = tab.lastSyncedContent = fresh.content;
          tab.dirty = false;
          tab.module = moduleNameFor(tab.fileName, fresh.content);
          reloaded++;
        } else if (fresh.reason === "permission") needsPerm = true;
      }
      if (reloaded) { setEditorValue(getActiveTab()?.content ?? ""); renderTabs(); await writeNow(); }
    } finally {
      restoring = false;
    }
    cacheOk = true;
    const n = snap.tabs.length, pl = n === 1 ? "" : "s";
    setSyncStatus(reloaded ? `Restored ${n} local file${pl} (${reloaded} updated from disk)`
      : needsPerm ? `Restored ${n} cached local file${pl} — click Reload to refresh from disk`
      : `Restored ${n} local file${pl}`);
    if (snap.simOpen && !isSimOpen()) onOpenSimulator?.();
  }

  function init() {
    $("btn-open-local").addEventListener("click", onOpenFiles);
    const target = document.querySelector(".main-content");
    let depth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
    target.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; target.classList.add("drop-active"); });
    target.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
    target.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) target.classList.remove("drop-active"); });
    target.addEventListener("drop", async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; target.classList.remove("drop-active");
      try { openFiles(await readDroppedFiles(e.dataTransfer)); }
      catch (err) { toast("Could not open the dropped file", { type: "error", hint: String(err?.message || err) }); }
    });
    window.addEventListener("beforeunload", (e) => {
      if (persistTimer) { clearTimeout(persistTimer); writeNow(); }
      if (!cacheOk && Array.from(openTabs.values()).some((t) => t.local && t.dirty)) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  return { init, openFiles, reloadTab, saveTab, persist, restore };
}
