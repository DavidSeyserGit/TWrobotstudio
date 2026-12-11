/**
 * Lazy-loaded bridge between the RAPID editor workspace and the offline
 * 3D IRB 2400-16 simulator panel (`./sim/panel.js`).
 */

import { $, toast } from "./ui.js";

export function createSimBridge({
  openTabs,
  getActiveTabId,
  getActiveTab,
  editor,
  onReloadLocal,
  onOpenChange,
  onActivateTab,
  onUpdateButtons,
}) {
  let simPanel = null;
  let simOpen = false;

  function setOpen(open) {
    simOpen = open;
    $("sim-panel").classList.toggle("hidden", !open);
    document.querySelector(".app").classList.toggle("sim-view", open);
    if (!open) {
      simPanel?.pause();
      if (document.fullscreenElement) document.exitFullscreen();
      editor.clearLineHighlight("sim");
      editor.ensure();
      editor.layout();
    }
    onOpenChange?.(open);
  }

  function reveal(loc) {
    if (!loc?.line) return;
    if (simOpen) setOpen(false);
    const current = getActiveTab();
    if (loc.module && loc.module !== current?.module) {
      const id = Array.from(openTabs.keys()).find(
        (k) => openTabs.get(k).module === loc.module && (!current || openTabs.get(k).task === current.task)
      );
      if (!id) return;
      onActivateTab(id);
    }
    editor.revealLine(loc.line, { center: true, focus: true });
  }

  async function toggle() {
    setOpen(!simOpen);
    if (!simOpen) return;
    if (!simPanel) {
      try {
        const { createSimPanel } = await import("./sim/panel.js");
        simPanel = createSimPanel({
          getProgram: () => {
            const tab = getActiveTab();
            if (!tab) return null;
            const others = Array.from(openTabs.values()).filter((t) => t !== tab && t.task === tab.task);
            return {
              sources: [tab, ...others].map((t) => ({ module: t.module, content: t.content })),
              activeModule: tab.module,
              activeContent: tab.content,
            };
          },
          onLine: (loc) => {
            const match = loc?.line && loc.module === getActiveTab()?.module;
            editor.setLineHighlight("sim", match ? loc.line : null, "sim-current-line", "sim-current-glyph");
            if (match) editor.revealLine(loc.line, { center: false });
          },
          onReveal: reveal,
          onIssues: (issues) => editor.setSimIssues(issues, getActiveTab()?.module),
          onClose: () => setOpen(false),
          onReloadFile: async ({ interactive = true } = {}) => {
            const id = getActiveTabId();
            return id ? onReloadLocal(id, { interactive }) : false;
          },
        });
      } catch (err) {
        console.error("Simulator failed to load", err);
        setOpen(false);
        const msg = String(err?.message || err || "");
        const hint = /three|jsdelivr/i.test(msg)
          ? `${msg} (three.js is loaded from cdn.jsdelivr.net, so internet access is required.)`
          : msg || "Check that the RWS Studio server is running and reload the page.";
        toast("Could not load the 3D simulator", { type: "error", hint });
        return;
      }
    }
    onUpdateButtons?.();
    simPanel.run();
  }

  function notify(immediate = false) {
    if (simOpen && simPanel) simPanel.programChanged({ immediate });
    else editor.clearSimIssues();
  }

  return {
    toggle,
    setOpen,
    notify,
    setTheme: (dark) => simPanel?.setTheme(dark),
    isOpen: () => simOpen,
  };
}
