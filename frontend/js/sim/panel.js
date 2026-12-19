/**
 * Simulation panel controller: runs the offline simulation for open editor
 * modules and drives playback, 3D stock removal, readouts, and issue list.
 */

import { $, bindMenu, escapeHtml } from "../ui.js";
import { IRB2400_16 } from "./kinematics.js";
import { IDENTITY_POSE } from "./math.js";
import { listProcs, simulateProgram } from "./rapidInterp.js";
import { StockSimulation, detectStockConfig, resolveWobjStockFrame } from "./stock.js";
import { DEFAULT_TRACE_COLOR, createViewer } from "./viewer.js";

const DEFAULT_START = "0, 0, 0, 0, 30, 0";
const TRACE_COLOR_KEY = "rws-sim-trace-color";
const SCRUB_MAX = 10000;
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };
const KIND_NAMES = { J: "MoveJ", L: "MoveL", C: "MoveC", AbsJ: "MoveAbsJ", Wait: "Wait" };
const STOCK_INPUT_IDS = [
  "sim-stock-wobj", "sim-stock-align", "sim-stock-sx", "sim-stock-sy", "sim-stock-sz",
  "sim-stock-ox", "sim-stock-oy", "sim-stock-oz", "sim-cutter-type", "sim-cutter-dia",
  "sim-cutter-flute", "sim-spindle-dia", "sim-cutter-axis", "sim-stock-res",
];

function formatDuration(sec, precise = false) {
  if (!Number.isFinite(sec)) return "–";
  if (sec < 60) return `${sec.toFixed(precise ? 2 : 1)} s`;
  const total = Math.round(sec), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const formatDurationLong = (sec) => sec < 60 ? `${sec.toFixed(1)} s` : ((m) => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`)(Math.round(sec / 60));
const isOffsetTool = (tool) => Boolean(tool?.tframe?.p && Math.hypot(...tool.tframe.p) > 1);
function loadTraceColor() {
  try { const c = localStorage.getItem(TRACE_COLOR_KEY); return /^#[0-9a-f]{6}$/i.test(c || "") ? c : DEFAULT_TRACE_COLOR; }
  catch { return DEFAULT_TRACE_COLOR; }
}

export function createSimPanel({ getProgram, onLine, onReveal, onIssues, onClose, onReloadFile }) {
  const model = IRB2400_16;
  const traceColor = loadTraceColor();
  const viewer = createViewer($("sim-viewport"), model, {
    onPick: (t) => t?.line && onReveal({ module: t.module, line: t.line }),
    traceColor,
  });

  let result = null, defaultMountedTool = null, t = 0, playing = false, lastFrame = 0, rafId = 0, debounce = 0;
  let currentSeg = -2, fittedOnce = false, selectedProc = null, sourceLines = new Map();
  let stockSim = null, stockConfig = null, stockUserOverride = false, lastModuleKey = null, stockVisible = true;
  const stockDisplay = { xray: false, section: 1, contours: true };

  function clearStock() {
    if (stockSim) { stockSim.dispose(); stockSim = null; }
    viewer.setCutter(null); viewer.setStock(null);
  }

  function parseStart() {
    const input = $("sim-start"), vals = input.value.split(/[,\s]+/).filter(Boolean).map(Number);
    const ok = vals.length === 6 && vals.every(Number.isFinite);
    input.classList.toggle("invalid", !ok);
    return ok ? vals : DEFAULT_START.split(",").map(Number);
  }

  function updateProcList(content) {
    const names = listProcs(content || "").map((p) => p.name);
    if (!selectedProc || !names.some((n) => n.toLowerCase() === selectedProc.toLowerCase())) {
      selectedProc = names.find((n) => n.toLowerCase() === "main") || names[0] || null;
    }
    const sel = $("sim-proc");
    sel.innerHTML = names.length
      ? names.map((n) => `<option value="${escapeHtml(n)}"${n === selectedProc ? " selected" : ""}>${escapeHtml(n)}</option>`).join("")
      : '<option value="">no PROC</option>';
    sel.disabled = !names.length;
  }

  function populateWobjSelect() {
    const wobjs = result?.meta?.wobjs?.length ? result.meta.wobjs : [{ name: "wobj0", frame: IDENTITY_POSE }];
    $("sim-stock-wobj").innerHTML = wobjs.map((w) => `<option value="${escapeHtml(w.name)}">${escapeHtml(w.name)}</option>`).join("");
  }

  function syncStockInputs() {
    if (!stockConfig) return;
    populateWobjSelect();
    const vals = {
      "sim-stock-wobj": stockConfig.wobjName, "sim-stock-align": stockConfig.align,
      "sim-stock-sx": stockConfig.size[0], "sim-stock-sy": stockConfig.size[1], "sim-stock-sz": stockConfig.size[2],
      "sim-stock-ox": stockConfig.offset[0], "sim-stock-oy": stockConfig.offset[1], "sim-stock-oz": stockConfig.offset[2],
      "sim-cutter-type": stockConfig.cutterType, "sim-cutter-axis": stockConfig.cutterAxis || "+Z",
      "sim-cutter-dia": Number((stockConfig.cutterRadius * 2).toFixed(2)), "sim-cutter-flute": stockConfig.fluteLength,
      "sim-spindle-dia": Number((stockConfig.spindleRadius * 2).toFixed(2)), "sim-stock-res": stockConfig.resolution,
    };
    for (const [id, v] of Object.entries(vals)) $(id).value = String(v);
    const pct = Math.round(stockDisplay.section * 100);
    $("sim-stock-section").value = String(pct); $("sim-stock-section-val").textContent = `${pct}%`;
    $("sim-stock-contours").checked = stockDisplay.contours; $("sim-stock-xray").checked = stockDisplay.xray;
  }

  function applyStockInputs() {
    if (!result || !stockConfig) return;
    stockUserOverride = true;
    const n = (id, fb) => Number($(id).value) || fb;
    stockConfig = {
      ...stockConfig, detected: false,
      wobjName: $("sim-stock-wobj").value || "wobj0", align: $("sim-stock-align").value || "bottom-corner",
      size: [Math.max(10, n("sim-stock-sx", 400)), Math.max(10, n("sim-stock-sy", 400)), Math.max(5, n("sim-stock-sz", 150))],
      offset: [n("sim-stock-ox", 0), n("sim-stock-oy", 0), n("sim-stock-oz", 0)],
      cutterType: $("sim-cutter-type").value === "ball" ? "ball" : "flat",
      cutterAxis: $("sim-cutter-axis").value || "+Z",
      cutterRadius: Math.max(0.5, n("sim-cutter-dia", 12) / 2),
      fluteLength: Math.max(5, n("sim-cutter-flute", 50)),
      spindleRadius: Math.max(0, n("sim-spindle-dia", 0) / 2),
      resolution: n("sim-stock-res", 360),
    };
    stockConfig.frame = resolveWobjStockFrame(result?.meta?.wobjs, stockConfig);
    rebuildStock(); updateFrame();
  }

  function rebuildStock() {
    clearStock();
    if (!result || !stockConfig) return;
    stockSim = new StockSimulation(result, stockConfig);
    viewer.setCutter({
      cutterType: stockConfig.cutterType, cutterAxis: stockConfig.cutterAxis || "+Z",
      cutterRadius: stockConfig.cutterRadius, fluteLength: stockConfig.fluteLength,
      spindleRadius: stockConfig.spindleRadius, spindleLength: stockConfig.spindleLength,
    });
    if (stockVisible && result.samples.length) stockSim.seekTo(sampleIndexAt(t));
    viewer.setStock(stockSim, stockDisplay);
  }

  function run() {
    const prog = getProgram();
    $("sim-empty").classList.toggle("hidden", Boolean(prog));
    if (!prog) { result = defaultMountedTool = null; clearStock(); renderIssues([]); onIssues([]); onLine(null); return; }
    updateProcList(prog.activeContent);
    sourceLines = new Map(prog.sources.map((src) => [src.module, (src.content || "").split("\n")]));
    if (!selectedProc) {
      result = defaultMountedTool = null; clearStock();
      renderIssues([{ severity: "info", message: "Add a PROC without parameters (e.g. main) to simulate." }]);
      onIssues([]); return;
    }
    const t0 = performance.now();
    result = simulateProgram({ sources: prog.sources, entry: selectedProc, model, startJoints: parseStart() });
    result.computeMs = performance.now() - t0;
    defaultMountedTool = result.segments.find((s) => isOffsetTool(s.tool))?.tool || null;
    viewer.setResult(result);

    t = Math.min(t, result.duration);
    const moduleKey = `${prog.activeModule}|${selectedProc}`;
    if (!stockUserOverride || moduleKey !== lastModuleKey) {
      lastModuleKey = moduleKey; stockUserOverride = false;
      stockConfig = detectStockConfig(result); syncStockInputs();
    } else {
      stockConfig.frame = resolveWobjStockFrame(result?.meta?.wobjs, stockConfig);
      populateWobjSelect(); $("sim-stock-wobj").value = stockConfig.wobjName;
    }
    rebuildStock();
    if (!fittedOnce) { fittedOnce = true; requestAnimationFrame(() => viewer.setView("iso")); }
    currentSeg = -2;
    renderIssues(result.issues); onIssues(result.issues); updateFrame();
  }

  function sampleIndexAt(time) {
    const s = result.samples;
    let lo = 0, hi = s.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s[mid].t <= time) lo = mid; else hi = mid - 1; }
    return lo;
  }

  function mountedToolAt(segIdx) {
    const segs = result?.segments || [], active = segIdx >= 0 ? segs[segIdx]?.tool : null;
    if (isOffsetTool(active)) return active;
    for (let k = Math.min(segIdx - 1, segs.length - 1); k >= 0; k--) if (isOffsetTool(segs[k].tool)) return segs[k].tool;
    return defaultMountedTool || active || null;
  }

  function updateFrame() {
    if (!result) return;
    const s = result.samples, i = sampleIndexAt(t), a = s[i], b = s[Math.min(i + 1, s.length - 1)];
    const f = (b.t - a.t) > 1e-9 ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    const joints = a.j.map((v, k) => v + (b.j[k] - v) * f);
    const idx = result.segments.findIndex((seg) => seg.t1 >= t - 1e-9);
    const segIdx = result.segments.length ? (idx === -1 ? result.segments.length - 1 : idx) : -1;
    const seg = segIdx >= 0 ? result.segments[segIdx] : null;
    if (stockSim && stockVisible) {
      const upd = stockSim.seekTo(i);
      if (upd.changed && upd.dirty) viewer.updateStock(upd.dirty);
    }
    viewer.setState({ joints, tool: mountedToolAt(segIdx), traceCount: i + 1 + (f > 0 ? 1 : 0) });
    $("sim-scrub").value = result.duration > 0 ? String(Math.round((t / result.duration) * SCRUB_MAX)) : "0";
    $("sim-time").textContent = `${formatDuration(t, result.duration < 60)} / ${formatDuration(result.duration, result.duration < 60)}`;
    renderReadout(joints, seg, a.p, b.p, f);
    if (segIdx !== currentSeg) { currentSeg = segIdx; onLine(seg?.loc || null); renderCode(seg?.loc || null); }
  }

  function renderReadout(joints, seg, tcpA, tcpB, f) {
    const tcp = tcpA.map((v, k) => v + (tcpB[k] - v) * f);
    const jointRows = joints.map((v, k) => {
      const [lo, hi] = model.limits[k];
      return `<span class="sim-j${(v - lo < 5 || hi - v < 5) ? " near" : ""}" title="limits ${lo}° … ${hi}°">J${k + 1} <b>${v.toFixed(1)}°</b></span>`;
    }).join("");
    const instr = seg ? `${KIND_NAMES[seg.kind] || seg.kind} ${escapeHtml(seg.label || "")}` : "Start";
    const where = seg?.loc?.line ? ` <span class="muted">${escapeHtml(seg.loc.module)}:${seg.loc.line}</span>` : "";
    const lastEvent = [...result.events].reverse().find((e) => e.t <= t + 1e-9);
    let stockLine = "";
    if (stockSim && stockVisible) {
      const st = stockSim.stats();
      const badges = [
        st.collisionSample >= 0 && `<button type="button" class="sim-badge sim-badge-err" data-jump-sample="${st.collisionSample}">⚠ Spindle collision</button>`,
        st.rapidSample >= 0 && `<button type="button" class="sim-badge sim-badge-warn" data-jump-sample="${st.rapidSample}">⚠ Rapid hit stock</button>`,
      ].filter(Boolean).join(" ");
      stockLine = `<div class="sim-stock-line">Stock <b>${st.removedPct.toFixed(1)}%</b> removed <span class="muted">(${(st.removedMm3 / 1000).toFixed(0)} cm³)</span>${badges ? ` ${badges}` : ""}</div>`;
    }
    $("sim-readout").innerHTML = `<div class="sim-instr">${instr}${where}</div><div class="sim-joints">${jointRows}</div><div class="sim-tcp">TCP <b>${tcp.map((v) => v.toFixed(1)).join(", ")}</b> mm <span class="muted">${escapeHtml(seg?.tool?.name || "tool0")} · base frame</span></div>${stockLine}${lastEvent ? `<div class="sim-event">↳ ${escapeHtml(lastEvent.text)}</div>` : ""}`;
  }

  function renderCode(loc) {
    const el = $("sim-code"), lines = loc?.line ? sourceLines.get(loc.module) : null;
    if (!lines) { el.innerHTML = ""; return; }
    let html = "";
    for (let n = Math.max(1, loc.line - 3); n <= Math.min(lines.length, loc.line + 3); n++) {
      html += `<span class="row${n === loc.line ? " cur" : ""}" data-line="${n}"><span class="ln">${n}</span>${escapeHtml(lines[n - 1])}</span>`;
    }
    el.innerHTML = html;
  }

  function renderIssues(issues) {
    const sorted = [...issues].sort((a, b) => (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]) || ((a.line || 0) - (b.line || 0)));
    const counts = { error: 0, warning: 0, info: 0 };
    issues.forEach((i) => counts[i.severity]++);
    const summary = result
      ? `${result.segments.filter((s) => s.kind !== "Wait").length} moves · ${formatDurationLong(result.duration)} est. · <span class="sev-error">${counts.error} errors</span> · <span class="sev-warning">${counts.warning} warnings</span>` : "";
    const missing = new Set(issues.map((i) => /^'(\w+)' is not declared in the open modules/.exec(i.message)?.[1]).filter(Boolean));
    const hint = missing.size
      ? `<div class="sim-missing">Not declared in the open files: <b>${[...missing].map(escapeHtml).join(", ")}</b>. Open the module that declares them too (e.g. <code>CalibData.mod</code>).</div>` : "";
    $("sim-summary").innerHTML = summary + hint;
    $("sim-issues").innerHTML = sorted.length
      ? sorted.map((i) => `<div class="sim-issue sev-${i.severity}"${i.line ? ` data-line="${i.line}" data-module="${escapeHtml(i.module || "")}"` : ""}><span class="sim-issue-icon">${i.severity === "error" ? "✕" : i.severity === "warning" ? "!" : "i"}</span><span class="sim-issue-loc">${i.line ? `${escapeHtml(i.module || "")}:${i.line}` : ""}</span><span class="sim-issue-msg">${escapeHtml(i.message)}</span></div>`).join("")
      : '<div class="sim-issue sev-ok">No problems found.</div>';
  }

  function play() {
    if (!result || result.duration <= 0) return;
    if (t >= result.duration - 1e-6) t = 0;
    playing = true; $("sim-play").textContent = "❚❚"; lastFrame = performance.now();
    const tick = (now) => {
      if (!playing) return;
      t += ((now - lastFrame) / 1000) * (Number($("sim-speed").value) || 1);
      lastFrame = now;
      if (t >= result.duration) { t = result.duration; updateFrame(); pause(); return; }
      updateFrame(); rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function pause() { playing = false; cancelAnimationFrame(rafId); $("sim-play").textContent = "▶"; }

  function step(dir) {
    if (!result || !result.segments.length) return;
    pause();
    const ends = [0, ...result.segments.map((s) => s.t1)];
    t = dir > 0 ? (ends.find((e) => e > t + 1e-6) ?? result.duration) : ([...ends].reverse().find((e) => e < t - 1e-6) ?? 0);
    updateFrame();
  }

  function setSectionPct(pct) {
    const clamped = Math.min(100, Math.max(5, Math.round(Number(pct) || 100)));
    $("sim-stock-section").value = String(clamped); $("sim-stock-section-val").textContent = `${clamped}%`;
    stockDisplay.section = clamped / 100; viewer.setStockDisplay(stockDisplay);
  }

  function onKey(e) {
    if ($("sim-panel").classList.contains("hidden") || ["INPUT", "SELECT", "TEXTAREA"].includes(e.target?.tagName) || e.target?.isContentEditable || e.metaKey || e.ctrlKey || e.altKey) return;
    const views = { 1: "iso", 2: "top", 3: "front", 4: "side" };
    if (e.key === " ") { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    else if (e.key === "Escape") {
      if (document.querySelector("#sim-panel .menu:not(.hidden)")) return;
      const pop = $("sim-stock-popover");
      if (!pop.classList.contains("hidden")) pop.classList.add("hidden");
      else if (!document.fullscreenElement) onClose();
    } else if (e.key === "f" || e.key === "F") viewer.fit();
    else if (views[e.key]) viewer.setView(views[e.key]);
  }

  $("sim-start").value = DEFAULT_START;
  $("sim-play").addEventListener("click", () => (playing ? pause() : play()));
  $("sim-step").addEventListener("click", () => step(1));
  $("sim-step-back").addEventListener("click", () => step(-1));
  $("sim-reload-file")?.addEventListener("click", async () => { if (!(onReloadFile && await onReloadFile({ interactive: true }))) run(); });
  $("sim-fit").addEventListener("click", () => viewer.fit());
  $("sim-close").addEventListener("click", () => onClose());
  document.querySelectorAll("#sim-panel [data-view]").forEach((b) => b.addEventListener("click", () => viewer.setView(b.dataset.view)));
  for (const key of ["robot", "targets", "labels", "path", "trace"]) $(`sim-show-${key}`).addEventListener("change", (e) => viewer.setOptions({ [key]: e.target.checked }));
  $("sim-show-stock").addEventListener("change", (e) => {
    stockVisible = e.target.checked; viewer.setOptions({ stock: stockVisible });
    if (stockVisible && stockSim && result) { const upd = stockSim.seekTo(result.samples.length ? sampleIndexAt(t) : 0); if (upd.changed && upd.dirty) viewer.updateStock(upd.dirty); }
    if (result) updateFrame();
  });
  $("sim-stock-btn").addEventListener("click", () => $("sim-stock-popover").classList.toggle("hidden"));
  $("sim-stock-close").addEventListener("click", () => $("sim-stock-popover").classList.add("hidden"));
  $("sim-stock-auto").addEventListener("click", () => { if (result) { stockUserOverride = false; stockConfig = detectStockConfig(result); syncStockInputs(); rebuildStock(); updateFrame(); } });
  $("sim-stock-contours").addEventListener("change", (e) => { stockDisplay.contours = e.target.checked; viewer.setStockDisplay(stockDisplay); });
  $("sim-stock-xray").addEventListener("change", (e) => { stockDisplay.xray = e.target.checked; viewer.setStockDisplay(stockDisplay); });
  $("sim-stock-section").addEventListener("input", (e) => setSectionPct(e.target.value));
  $("sim-stock-half").addEventListener("click", () => setSectionPct(50));
  $("sim-stock-full").addEventListener("click", () => setSectionPct(100));
  $("sim-stock-reset").addEventListener("click", () => { if (result) { pause(); t = 0; updateFrame(); } });
  $("sim-stock-end").addEventListener("click", () => { if (result) { pause(); t = result.duration; updateFrame(); } });
  STOCK_INPUT_IDS.forEach((id) => $(id).addEventListener("change", applyStockInputs));
  $("sim-readout").addEventListener("click", (e) => {
    const idx = Number(e.target.closest("[data-jump-sample]")?.dataset.jumpSample);
    if (result && Number.isFinite(idx) && result.samples[idx]) { pause(); t = result.samples[idx].t; updateFrame(); }
  });
  $("sim-fullscreen").addEventListener("click", () => (document.fullscreenElement ? document.exitFullscreen() : $("sim-panel").requestFullscreen?.()));
  $("sim-trace-color").value = traceColor; $("sim-legend-trace").style.background = traceColor;
  $("sim-trace-color").addEventListener("input", (e) => {
    viewer.setTraceColor(e.target.value); $("sim-legend-trace").style.background = e.target.value;
    try { localStorage.setItem(TRACE_COLOR_KEY, e.target.value); } catch { /* private mode */ }
  });
  document.addEventListener("fullscreenchange", () => {
    $("sim-fullscreen").textContent = document.fullscreenElement ? "⤓" : "⛶";
    $("sim-fullscreen").title = document.fullscreenElement ? "Exit full screen" : "Full screen";
  });
  document.addEventListener("keydown", onKey);
  bindMenu($("sim-layers-btn"), $("sim-layers-menu"), { closeOnItem: false });
  bindMenu($("sim-setup-btn"), $("sim-setup-menu"));
  $("sim-proc").addEventListener("change", (e) => { selectedProc = e.target.value; t = 0; run(); });
  $("sim-start").addEventListener("change", () => run());
  $("sim-scrub").addEventListener("input", (e) => { if (result) { pause(); t = (Number(e.target.value) / SCRUB_MAX) * result.duration; updateFrame(); } });
  $("sim-issues").addEventListener("click", (e) => { const row = e.target.closest("[data-line]"); if (row) onReveal({ module: row.dataset.module, line: Number(row.dataset.line) }); });

  viewer.setTheme(document.documentElement.dataset.theme === "dark");
  return {
    run, pause,
    programChanged({ immediate = false } = {}) { clearTimeout(debounce); if (immediate) run(); else debounce = setTimeout(run, 450); },
    setTheme: (dark) => viewer.setTheme(dark),
    dispose() { pause(); document.removeEventListener("keydown", onKey); clearTimeout(debounce); clearStock(); viewer.dispose(); },
  };
}
