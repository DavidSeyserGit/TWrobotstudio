/**
 * Left sidebar trees: local files list and connected robot task/module explorer.
 */

import { $ } from "./ui.js";

function makeTreeNode(label, icon, { bold = false, cls = "", onClick } = {}) {
  const div = document.createElement("div");
  div.className = `tree-node ${cls}`.trim();
  const i = document.createElement("span");
  i.className = `icon${cls.includes("group-row") ? " chev" : ""}`;
  i.textContent = icon;
  const l = document.createElement("span");
  l.className = bold ? "label strong" : "label";
  l.textContent = label;
  div.append(i, l);
  if (onClick) div.addEventListener("click", onClick);
  return div;
}

export function createSidebar({
  openTabs,
  getActiveTabId,
  isConnected,
  getTasks,
  onConnectClick,
  onOpenModule,
  onActivateTab,
  onCloseTab,
}) {
  const collapsedGroups = new Set();

  function renderTaskTree(tasks = getTasks()) {
    const container = $("task-tree");
    container.innerHTML = "";
    if (!isConnected()) {
      const hint = document.createElement("div");
      hint.className = "tree-hint";
      hint.innerHTML = 'Not connected.<br><button type="button" class="tool-btn">Connect…</button>';
      hint.querySelector("button").addEventListener("click", onConnectClick);
      container.appendChild(hint);
      return;
    }
    if (!tasks.length) {
      container.appendChild(makeTreeNode("No tasks loaded", "", { cls: "empty" }));
      return;
    }

    const toggleGroup = (key) => {
      collapsedGroups.has(key) ? collapsedGroups.delete(key) : collapsedGroups.add(key);
      renderTaskTree(getTasks());
    };
    const activeId = getActiveTabId();

    tasks.forEach((task, idx) => {
      const taskKey = `task:${task.name}`;
      if (idx > 0 && !collapsedGroups.has(`seen:${taskKey}`)) {
        collapsedGroups.add(`seen:${taskKey}`);
        collapsedGroups.add(taskKey);
      }
      const collapsed = collapsedGroups.has(taskKey);
      const taskNode = makeTreeNode(task.name, collapsed ? "▸" : "▾", {
        bold: true,
        cls: "group-row",
        onClick: () => toggleGroup(taskKey),
      });
      if (task.state) {
        const s = document.createElement("span");
        s.className = "state-label";
        s.textContent = task.state;
        taskNode.appendChild(s);
      }
      container.appendChild(taskNode);
      if (collapsed) return;

      const children = document.createElement("div");
      children.className = "tree-children";
      const mods = task.modules || [];
      const prog = mods.filter((m) => (m.type || "ProgMod") !== "SysMod");
      const sys = mods.filter((m) => (m.type || "ProgMod") === "SysMod");
      const addMod = (parent, m) => parent.appendChild(makeTreeNode(m.name, "📄", {
        cls: activeId === `${task.name}/${m.name}` ? "active" : "",
        onClick: () => onOpenModule(task.name, m.name),
      }));
      if (prog.length) prog.forEach((m) => addMod(children, m));
      else children.appendChild(makeTreeNode("No program modules", "", { cls: "empty" }));

      if (sys.length) {
        const sysKey = `open:sys:${task.name}`, sysOpen = collapsedGroups.has(sysKey);
        children.appendChild(makeTreeNode(`System modules (${sys.length})`, sysOpen ? "▾" : "▸", {
          cls: "group group-row",
          onClick: () => toggleGroup(sysKey),
        }));
        if (sysOpen) {
          const sub = document.createElement("div");
          sub.className = "tree-children";
          sys.forEach((m) => addMod(sub, m));
          children.appendChild(sub);
        }
      }
      container.appendChild(children);
    });
  }

  function renderLocalList() {
    const container = $("local-list");
    container.innerHTML = "";
    const locals = Array.from(openTabs).filter(([, t]) => t.local);
    if (!locals.length) {
      const hint = document.createElement("div");
      hint.className = "tree-hint";
      hint.textContent = "Open or drop .mod files to edit and simulate them without a robot.";
      container.appendChild(hint);
      return;
    }
    const activeId = getActiveTabId();
    for (const [id, tab] of locals) {
      const node = makeTreeNode(tab.fileName, "📄", {
        cls: id === activeId ? "active" : "",
        onClick: () => onActivateTab(id),
      });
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
      close.addEventListener("click", (e) => onCloseTab(e, id));
      node.appendChild(close);
      node.title = `${tab.fileName} · MODULE ${tab.module}`;
      container.appendChild(node);
    }
  }

  return { renderTaskTree, renderLocalList };
}
