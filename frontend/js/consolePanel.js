/**
 * Collapsible bottom controller console:
 *   - Event Log (severity filter, search, expandable details, unread badge)
 *   - Program Data (live PERS/VAR table, inline edit, 1-click Sync CalibData)
 *   - I/O Signals (filterable DI/DO/AI/AO/GI/GO, confirmed DO toggling)
 */

import { api } from "./api.js";
import { $, escapeHtml, toast } from "./ui.js";

function elogSeverity(entry) {
  const raw = String(entry?.msgtype ?? "").trim().toLowerCase();
  if (raw === "3" || raw.includes("err")) return "error";
  if (raw === "2" || raw.includes("warn")) return "warning";
  return "info";
}

function formatElogTime(tstamp) {
  if (!tstamp) return "—";
  const m = String(tstamp).match(/(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : String(tstamp).slice(0, 16);
}

const stripHtml = (s) => String(s || "")
  .replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&").trim();

function makeEl(tag, cls = "", text = "") {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== "") node.textContent = text;
  return node;
}

function renderTable(container, headers, rows) {
  const table = makeEl("table", "console-table");
  table.innerHTML = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
  const tbody = document.createElement("tbody");
  for (const tr of rows) tbody.appendChild(tr);
  table.appendChild(tbody);
  container.innerHTML = "";
  container.appendChild(table);
}

export function createConsolePanel({ isConnected, getTask, getModules, onSyncCalib, onLayout }) {
  const drawer = $("console-drawer");
  const toggleBtn = $("btn-console-toggle");
  const metaEl = $("console-meta");
  const elogBadge = $("elog-badge");
  const syncCalibBtn = $("btn-sync-calib");

  let collapsed = true, activeTab = "elog";
  let elogEntries = [], elogFilter = "all", elogSearch = "", elogLastSeen = null;
  const elogExpanded = new Set(), busyKeys = new Set();
  let dataSymbols = [], dataFilter = "", dataModule = "", dataIncludeConst = false, editingKey = null;
  let ioSignals = [], ioFilter = "", ioType = "";

  const seqKey = (e) => String(e?.seqnum ?? e?.tstamp ?? e?.code ?? "");
  const symKey = (s) => `${s.task}/${s.module}/${s.name}`;

  function setCollapsed(next) {
    collapsed = next;
    drawer.classList.toggle("collapsed", collapsed);
    toggleBtn.textContent = collapsed ? "▴" : "▾";
    toggleBtn.title = collapsed ? "Expand panel" : "Collapse panel";
    if (!collapsed) {
      if (activeTab === "elog") acknowledgeElog();
      refreshActive();
    }
    requestAnimationFrame(() => onLayout?.());
  }

  function openTab(tabName) {
    activeTab = tabName;
    drawer.querySelectorAll(".console-tab").forEach((b) => {
      const on = b.dataset.tab === tabName;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    drawer.querySelectorAll(".console-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tabName}`));
    if (collapsed) setCollapsed(false);
    else {
      if (tabName === "elog") acknowledgeElog();
      refreshActive();
    }
  }

  function acknowledgeElog() {
    if (elogEntries.length) elogLastSeen = seqKey(elogEntries[0]);
    updateElogBadge();
  }

  function updateElogBadge() {
    if (!isConnected() || !elogEntries.length) { elogBadge.classList.add("hidden"); return; }
    let unread = 0;
    for (const e of elogEntries) {
      if (elogLastSeen !== null && seqKey(e) === elogLastSeen) break;
      if (elogSeverity(e) !== "info") unread++;
    }
    const show = unread > 0 && (collapsed || activeTab !== "elog");
    elogBadge.classList.toggle("hidden", !show);
    if (show) elogBadge.textContent = unread > 99 ? "99+" : String(unread);
  }

  async function withBusy(key, rerender, fn) {
    busyKeys.add(key);
    rerender();
    try { await fn(); } finally { busyKeys.delete(key); rerender(); }
  }

  // ---- Event Log ------------------------------------------------------------

  async function loadElog({ openIfError = false } = {}) {
    if (!isConnected()) { elogEntries = []; renderElog(); updateElogBadge(); return; }
    const active = !collapsed && activeTab === "elog";
    if (active) metaEl.textContent = "Loading…";
    const res = await api.robotElog(50, 0);
    if (!res.ok) {
      if (active) {
        metaEl.textContent = "";
        $("elog-list").innerHTML = `<div class="console-empty">Could not read event log: ${escapeHtml(res.data?.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    const prevTop = elogEntries[0] ? seqKey(elogEntries[0]) : null;
    elogEntries = res.data.entries || [];
    if (elogLastSeen === null && elogEntries.length && !openIfError) elogLastSeen = "";
    if (active) acknowledgeElog(); else updateElogBadge();
    renderElog();
    if (active) metaEl.textContent = `${elogEntries.length} events`;
    if (openIfError && elogEntries.length && elogSeverity(elogEntries[0]) === "error" && (seqKey(elogEntries[0]) !== prevTop || collapsed)) {
      openTab("elog");
    }
  }

  function renderElog() {
    const list = $("elog-list");
    if (!isConnected()) { list.innerHTML = '<div class="console-empty">Connect to a robot controller to view live Event Log entries.</div>'; return; }
    const needle = elogSearch.trim().toLowerCase();
    const rows = elogEntries.filter((e) => {
      if (elogFilter === "issues" && elogSeverity(e) === "info") return false;
      return !needle || `${e.code || ""} ${e.title || ""} ${e.desc || ""}`.toLowerCase().includes(needle);
    });
    if (!rows.length) {
      list.innerHTML = `<div class="console-empty">${elogEntries.length ? "No events match the current filter." : "No event log entries."}</div>`;
      return;
    }
    list.innerHTML = "";
    for (const e of rows) {
      const sev = elogSeverity(e), key = `${e.seqnum ?? ""}:${e.code ?? ""}:${e.tstamp ?? ""}`, open = elogExpanded.has(key);
      const row = makeEl("div", `elog-row sev-${sev}${open ? " open" : ""}`);
      const head = makeEl("div", "elog-head");
      head.innerHTML = `<span class="elog-time">${escapeHtml(formatElogTime(e.tstamp))}</span><span class="elog-code">${escapeHtml(e.code || "—")}</span><span class="elog-title">${escapeHtml(e.title || "(no title)")}</span>`;
      head.addEventListener("click", () => { open ? elogExpanded.delete(key) : elogExpanded.add(key); renderElog(); });
      row.appendChild(head);
      if (open) {
        const parts = [e.tstamp && `Time: ${e.tstamp}`, e.desc && stripHtml(e.desc), e.causes && `Causes: ${stripHtml(e.causes)}`, e.actions && `Actions: ${stripHtml(e.actions)}`].filter(Boolean);
        row.appendChild(makeEl("div", "elog-detail", parts.join("\n") || "No additional details."));
      }
      list.appendChild(row);
    }
  }

  // ---- Program Data & Sync CalibData ---------------------------------------

  function updateModules() {
    const names = [...new Set([...(getModules?.() || []), ...dataSymbols.map((s) => s.module)].filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const sel = $("data-module");
    sel.innerHTML = '<option value="">All modules</option>' + names.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
    sel.value = names.includes(dataModule) ? dataModule : "";
  }

  async function loadProgramData() {
    syncCalibBtn.disabled = !isConnected();
    if (!isConnected()) { dataSymbols = []; editingKey = null; renderProgramData(); return; }
    const task = getTask?.() || "T_ROB1", active = !collapsed && activeTab === "data";
    if (active) metaEl.textContent = "Loading…";
    const res = await api.rapidSymbols(task, dataModule, dataIncludeConst);
    if (!res.ok) {
      if (active) {
        metaEl.textContent = "";
        $("data-list").innerHTML = `<div class="console-empty">Could not read program data: ${escapeHtml(res.data?.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    dataSymbols = res.data.symbols || [];
    updateModules();
    renderProgramData();
    if (active) metaEl.textContent = `${dataSymbols.length} symbols (${task})`;
  }

  async function saveSymbolEdit(sym, val) {
    const trimmed = String(val ?? "").trim();
    if (!trimmed) { toast("Value cannot be empty", { type: "error" }); return; }
    await withBusy(symKey(sym), renderProgramData, async () => {
      const res = await api.writeRapidSymbol(sym.task, sym.module, sym.name, trimmed);
      if (!res.ok) {
        toast(`Could not update ${sym.name}`, { type: "error", hint: res.data?.hint || res.data?.error || `HTTP ${res.status}` });
        return;
      }
      sym.value = res.data.value ?? trimmed;
      editingKey = null;
      toast(`Updated ${sym.name} = ${sym.value}`, { type: "ok", timeout: 2500 });
    });
  }

  function renderProgramData() {
    const container = $("data-list");
    if (!isConnected()) { container.innerHTML = '<div class="console-empty">Connect to a robot controller to inspect live RAPID PERS / VAR values and sync CalibData.</div>'; return; }
    const needle = dataFilter.trim().toLowerCase();
    const list = dataSymbols.filter((s) =>
      (!dataModule || s.module.toLowerCase() === dataModule.toLowerCase())
      && (!needle || `${s.name} ${s.module} ${s.dattyp} ${s.symtyp} ${s.value ?? ""}`.toLowerCase().includes(needle))
    );
    if (!list.length) {
      container.innerHTML = `<div class="console-empty">${dataSymbols.length ? "No symbols match your filter." : "No PERS/VAR symbols found in this task."}</div>`;
      return;
    }

    renderTable(container, ["Symbol", "Type", "Module", "Live Value", ""], list.map((sym) => {
      const key = symKey(sym), editing = editingKey === key, busy = busyKeys.has(key);
      const tr = document.createElement("tr");
      const tdName = makeEl("td", "mono-cell"); tdName.innerHTML = `<b>${escapeHtml(sym.name)}</b>`;
      const tdType = makeEl("td", "muted-cell"); tdType.innerHTML = `<span class="pill-tag ${sym.symtyp === "PERS" ? "pers" : ""}">${escapeHtml(sym.symtyp)}</span> ${escapeHtml(sym.dattyp || "—")}`;
      const tdMod = makeEl("td", "muted-cell", sym.module || "—");
      const tdVal = makeEl("td", "mono-cell"), tdAct = document.createElement("td");

      if (editing) {
        const wrap = makeEl("div", "inline-edit");
        const input = makeEl("input"); input.type = "text"; input.value = sym.value ?? ""; input.disabled = busy;
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); saveSymbolEdit(sym, input.value); }
          else if (e.key === "Escape") { editingKey = null; renderProgramData(); }
        });
        const saveBtn = makeEl("button", "row-btn primary", busy ? "…" : "Save"); saveBtn.type = "button"; saveBtn.disabled = busy;
        saveBtn.addEventListener("click", () => saveSymbolEdit(sym, input.value));
        const cancelBtn = makeEl("button", "row-btn", "×"); cancelBtn.type = "button"; cancelBtn.disabled = busy;
        cancelBtn.addEventListener("click", () => { editingKey = null; renderProgramData(); });
        wrap.append(input, saveBtn, cancelBtn);
        tdVal.appendChild(wrap);
        requestAnimationFrame(() => input.focus());
      } else {
        tdVal.textContent = sym.value ?? "—";
        if (sym.editable) {
          const btn = makeEl("button", "row-btn", "Edit"); btn.type = "button";
          btn.title = `Edit live ${sym.name} on the controller`;
          btn.addEventListener("click", () => { editingKey = key; renderProgramData(); });
          tdAct.appendChild(btn);
        }
      }
      tr.append(tdName, tdType, tdMod, tdVal, tdAct);
      return tr;
    }));
  }

  async function onSyncCalibClick() {
    if (!isConnected()) return;
    syncCalibBtn.disabled = true;
    syncCalibBtn.textContent = "Syncing…";
    try {
      const res = await api.robotCalibration(getTask?.() || "T_ROB1", "CalibData");
      if (!res.ok) toast("Could not sync CalibData from the robot", { type: "error", hint: res.data?.hint || res.data?.error || `HTTP ${res.status}` });
      else onSyncCalib?.(res.data);
    } finally {
      syncCalibBtn.disabled = !isConnected();
      syncCalibBtn.textContent = "Sync CalibData";
    }
  }

  // ---- I/O Signals ----------------------------------------------------------

  async function loadIoSignals() {
    if (!isConnected()) { ioSignals = []; renderIoSignals(); return; }
    const active = !collapsed && activeTab === "io";
    if (active) metaEl.textContent = "Loading…";
    const res = await api.ioSignals(ioType, "");
    if (!res.ok) {
      if (active) {
        metaEl.textContent = "";
        $("io-list").innerHTML = `<div class="console-empty">Could not read I/O signals: ${escapeHtml(res.data?.error || `HTTP ${res.status}`)}</div>`;
      }
      return;
    }
    ioSignals = res.data.signals || [];
    renderIoSignals();
    if (active) metaEl.textContent = `${ioSignals.length} of ${res.data.total ?? ioSignals.length} signals`;
  }

  async function updateIoSignal(sig, nextVal, label) {
    await withBusy(`io:${sig.name}`, renderIoSignals, async () => {
      const res = await api.setIoSignal(sig.name, nextVal);
      if (!res.ok) {
        toast(`Could not set ${sig.name}`, { type: "error", hint: res.data?.hint || res.data?.error || `HTTP ${res.status}` });
        return;
      }
      sig.lvalue = nextVal;
      toast(`Set ${sig.name} = ${label}`, { type: "ok", timeout: 2000 });
    });
  }

  function renderIoSignals() {
    const container = $("io-list");
    if (!isConnected()) { container.innerHTML = '<div class="console-empty">Connect to a robot controller to inspect and toggle live I/O signals.</div>'; return; }
    const needle = ioFilter.trim().toLowerCase();
    const list = ioSignals.filter((s) => !needle || `${s.name} ${s.type} ${s.device || ""} ${s.category || ""}`.toLowerCase().includes(needle));
    if (!list.length) {
      container.innerHTML = `<div class="console-empty">${ioSignals.length ? "No signals match your filter." : "No I/O signals returned by the controller."}</div>`;
      return;
    }

    renderTable(container, ["Signal", "Type", "Value", "Device / Category"], list.map((sig) => {
      const tr = document.createElement("tr"), busy = busyKeys.has(`io:${sig.name}`), t = (sig.type || "").toUpperCase();
      const tdName = makeEl("td", "mono-cell"); tdName.innerHTML = `<b>${escapeHtml(sig.name)}</b>`;
      const cls = t === "DO" ? "do" : t === "DI" ? "di" : (t === "AI" || t === "AO") ? "analog" : "";
      const tdType = document.createElement("td"); tdType.innerHTML = `<span class="pill-tag ${cls}">${escapeHtml(t || "—")}</span>`;
      const tdVal = document.createElement("td");

      if (t === "DO") {
        const high = String(sig.lvalue) === "1";
        const btn = makeEl("button", `io-toggle${high ? " high" : ""}`, busy ? "…" : high ? "1 ON" : "0 OFF");
        btn.type = "button"; btn.disabled = busy; btn.title = `Toggle ${sig.name}`;
        btn.addEventListener("click", () => {
          const next = high ? "0" : "1", label = next === "1" ? "ON (1)" : "OFF (0)";
          if (confirm(`Set digital output "${sig.name}" to ${label} on the robot?`)) updateIoSignal(sig, next, label);
        });
        tdVal.appendChild(btn);
      } else if (t === "AO" || t === "GO") {
        const btn = makeEl("button", "row-btn", "Set"); btn.type = "button"; btn.style.marginLeft = "6px"; btn.disabled = busy;
        btn.addEventListener("click", () => {
          const v = prompt(`Enter new value for ${sig.type} "${sig.name}":`, String(sig.lvalue ?? "0"));
          if (v !== null && v.trim()) updateIoSignal(sig, v.trim(), v.trim());
        });
        tdVal.append(makeEl("span", "io-val", sig.lvalue ?? "—"), btn);
      } else {
        tdVal.appendChild(makeEl("span", `io-val${t === "DI" && String(sig.lvalue) === "1" ? " high" : ""}`, sig.lvalue ?? "—"));
      }

      const meta = [sig.device, sig.category, sig.lstate?.toLowerCase() === "simulated" ? "simulated" : ""].filter(Boolean);
      tr.append(tdName, tdType, tdVal, makeEl("td", "muted-cell", meta.join(" · ") || "—"));
      return tr;
    }));
  }

  function refreshActive() {
    if (activeTab === "elog") return loadElog();
    if (activeTab === "data") return loadProgramData();
    return loadIoSignals();
  }

  // ---- Wire events ----------------------------------------------------------

  drawer.querySelectorAll(".console-tab").forEach((b) => b.addEventListener("click", () => openTab(b.dataset.tab)));
  toggleBtn.addEventListener("click", () => setCollapsed(!collapsed));
  $("btn-console-refresh").addEventListener("click", refreshActive);
  drawer.querySelectorAll("[data-elog-filter]").forEach((b) => b.addEventListener("click", () => {
    elogFilter = b.dataset.elogFilter;
    drawer.querySelectorAll("[data-elog-filter]").forEach((x) => x.classList.toggle("active", x === b));
    renderElog();
  }));
  $("elog-search").addEventListener("input", (e) => { elogSearch = e.target.value; renderElog(); });
  $("data-filter").addEventListener("input", (e) => { dataFilter = e.target.value; renderProgramData(); });
  $("data-module").addEventListener("change", (e) => { dataModule = e.target.value; loadProgramData(); });
  $("data-const").addEventListener("change", (e) => { dataIncludeConst = e.target.checked; loadProgramData(); });
  syncCalibBtn.addEventListener("click", onSyncCalibClick);
  $("io-filter").addEventListener("input", (e) => { ioFilter = e.target.value; renderIoSignals(); });
  $("io-type").addEventListener("change", (e) => { ioType = e.target.value; loadIoSignals(); });

  renderElog(); renderProgramData(); renderIoSignals();
  syncCalibBtn.disabled = true;

  return {
    onConnectionChange(connected) {
      syncCalibBtn.disabled = !connected;
      if (!connected) {
        elogEntries = []; elogLastSeen = null; dataSymbols = []; ioSignals = []; editingKey = null; metaEl.textContent = "";
        updateElogBadge(); renderElog(); renderProgramData(); renderIoSignals();
        return;
      }
      updateModules();
      loadElog();
      if (!collapsed && activeTab !== "elog") refreshActive();
    },
    refreshActive, refreshElog: loadElog, openTab, updateModules,
  };
}
