/**
 * Simulation panel controller: runs the offline simulation for the editor
 * content and drives playback, readouts and the issue list.
 *
 * The host (app.js) supplies callbacks to talk to the editor:
 *   getProgram() -> { sources: [{ module, content }], activeModule, activeContent } | null
 *   onLine(loc | null)      highlight the executing line
 *   onReveal(loc)           jump to a line
 *   onIssues(issues)        show issues as editor markers
 *   onClose()               leave the simulation view
 *   onReloadFile(opts)      optional reload-from-disk hook for local tabs
 */

import { $, bindMenu, escapeHtml } from "../ui.js";
import { IRB2400_16 } from "./kinematics.js";
import { IDENTITY_POSE } from "./math.js";
import { listProcs, simulateProgram } from "./rapidInterp.js";
import { StockSimulation, detectStockConfig, resolveStockFrame } from "./stock.js";
import { DEFAULT_TRACE_COLOR, createViewer } from "./viewer.js";

const DEFAULT_START = "0, 0, 0, 0, 30, 0";
const TRACE_COLOR_KEY = "rws-sim-trace-color";
const SCRUB_MAX = 10000;

/** 9.5 -> "9.5 s", 754 -> "12:34", 10768 -> "2:59:28" */
function formatDuration(sec, precise = false) {
  if (!Number.isFinite(sec)) return "–";
  if (sec < 60) return `${sec.toFixed(precise ? 2 : 1)} s`;
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function formatDurationLong(sec) {
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

function loadTraceColor() {
  try {
    const c = localStorage.getItem(TRACE_COLOR_KEY);
    return /^#[0-9a-f]{6}$/i.test(c || "") ? c : DEFAULT_TRACE_COLOR;
  } catch {
    return DEFAULT_TRACE_COLOR;
  }
}
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };
const KIND_NAMES = { J: "MoveJ", L: "MoveL", C: "MoveC", AbsJ: "MoveAbsJ", Wait: "Wait" };

export function createSimPanel({ getProgram, onLine, onReveal, onIssues, onClose, onReloadFile }) {
  const model = IRB2400_16;
  const traceColor = loadTraceColor();
  const viewer = createViewer($("sim-viewport"), model, {
    onPick: (t) => t?.line && onReveal({ module: t.module, line: t.line }),
    traceColor,
  });

  let result = null;
  let defaultMountedTool = null;
  let t = 0;
  let playing = false;
  let lastFrame = 0;
  let rafId = 0;
  let debounce = 0;
  let currentSeg = -2;
  let fittedOnce = false;
  let selectedProc = null;
  let sourceLines = new Map();
  let stockSim = null;
  let stockConfig = null;
  let stockUserOverride = false;
  let lastModuleKey = null;
  let stockVisible = true;
  const stockDisplay = { xray: false, section: 1, contours: true };

  $("sim-start").value = DEFAULT_START;
  $("sim-play").addEventListener("click", () => (playing ? pause() : play()));
  $("sim-step").addEventListener("click", () => step(1));
  $("sim-step-back").addEventListener("click", () => step(-1));
  $("sim-reload-file")?.addEventListener("click", async () => {
    if (onReloadFile && await onReloadFile({ interactive: true })) return;
    run();
  });
  $("sim-fit").addEventListener("click", () => viewer.fit());
  $("sim-close").addEventListener("click", () => onClose());
  document.querySelectorAll("#sim-panel [data-view]").forEach((btn) => {
    btn.addEventListener("click", () => viewer.setView(btn.dataset.view));
  });
  for (const key of ["robot", "targets", "labels", "path", "trace"]) {
    $(`sim-show-${key}`).addEventListener("change", (e) => viewer.setOptions({ [key]: e.target.checked }));
  }
  $("sim-show-stock").addEventListener("change", (e) => {
    stockVisible = e.target.checked;
    viewer.setOptions({ stock: stockVisible });
    if (stockVisible && stockSim && result) {
      const idx = result.samples.length ? sampleIndexAt(t) : 0;
      const upd = stockSim.seekTo(idx);
      if (upd.changed && upd.dirty) viewer.updateStock(upd.dirty);
      updateFrame();
    } else if (result) {
      updateFrame();
    }
  });
  $("sim-stock-btn").addEventListener("click", () => $("sim-stock-popover").classList.toggle("hidden"));
  $("sim-stock-close").addEventListener("click", () => $("sim-stock-popover").classList.add("hidden"));
  $("sim-stock-auto").addEventListener("click", () => {
    if (!result) return;
    stockUserOverride = false;
    stockConfig = detectStockConfig(result);
    syncStockInputs();
    rebuildStock();
    updateFrame();
  });
  $("sim-stock-contours").addEventListener("change", (e) => {
    stockDisplay.contours = e.target.checked;
    viewer.setStockDisplay(stockDisplay);
  });
  $("sim-stock-xray").addEventListener("change", (e) => {
    stockDisplay.xray = e.target.checked;
    viewer.setStockDisplay(stockDisplay);
  });
  const setSectionPct = (pct) => {
    const clamped = Math.min(100, Math.max(5, Math.round(Number(pct) || 100)));
    $("sim-stock-section").value = String(clamped);
    $("sim-stock-section-val").textContent = `${clamped}%`;
    stockDisplay.section = clamped / 100;
    viewer.setStockDisplay(stockDisplay);
  };
  $("sim-stock-section").addEventListener("input", (e) => setSectionPct(e.target.value));
  $("sim-stock-half").addEventListener("click", () => setSectionPct(50));
  $("sim-stock-full").addEventListener("click", () => setSectionPct(100));
  $("sim-stock-reset").addEventListener("click", () => {
    if (!result) return;
    pause();
    t = 0;
    updateFrame();
  });
  $("sim-stock-end").addEventListener("click", () => {
    if (!result) return;
    pause();
    t = result.duration;
    updateFrame();
  });
  for (const id of [
    "sim-stock-wobj", "sim-stock-align", "sim-stock-sx", "sim-stock-sy", "sim-stock-sz",
    "sim-stock-ox", "sim-stock-oy", "sim-stock-oz", "sim-cutter-type", "sim-cutter-dia",
    "sim-cutter-flute", "sim-spindle-dia", "sim-cutter-axis", "sim-stock-res",
  ]) {
    $(id).addEventListener("change", applyStockInputs);
  }
  $("sim-readout").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-sample]");
    if (!btn || !result) return;
    const idx = Number(btn.dataset.jumpSample);
    if (Number.isFinite(idx) && result.samples[idx]) {
      pause();
      t = result.samples[idx].t;
      updateFrame();
    }
  });
  $("sim-fullscreen").addEventListener("click", toggleFullscreen);
  $("sim-trace-color").value = traceColor;
  $("sim-legend-trace").style.background = traceColor;
  $("sim-trace-color").addEventListener("input", (e) => {
    viewer.setTraceColor(e.target.value);
    $("sim-legend-trace").style.background = e.target.value;
    try { localStorage.setItem(TRACE_COLOR_KEY, e.target.value); } catch { /* private mode */ }
  });
  document.addEventListener("fullscreenchange", () => {
    $("sim-fullscreen").textContent = document.fullscreenElement ? "⤓" : "⛶";
    $("sim-fullscreen").title = document.fullscreenElement ? "Exit full screen" : "Full screen";
  });
  document.addEventListener("keydown", onKey);
  // Registered after onKey so Escape first closes an open menu, not the view.
  bindMenu($("sim-layers-btn"), $("sim-layers-menu"), { closeOnItem: false });
  bindMenu($("sim-setup-btn"), $("sim-setup-menu"));
  $("sim-proc").addEventListener("change", (e) => {
    selectedProc = e.target.value;
    t = 0;
    run();
  });
  $("sim-start").addEventListener("change", () => run());
  $("sim-scrub").addEventListener("input", (e) => {
    if (!result) return;
    pause();
    t = (Number(e.target.value) / SCRUB_MAX) * result.duration;
    updateFrame();
  });
  $("sim-issues").addEventListener("click", (e) => {
    const row = e.target.closest("[data-line]");
    if (row) onReveal({ module: row.dataset.module, line: Number(row.dataset.line) });
  });

  function parseStart() {
    const input = $("sim-start");
    const vals = input.value.split(/[,\s]+/).filter(Boolean).map(Number);
    const ok = vals.length === 6 && vals.every(Number.isFinite);
    input.classList.toggle("invalid", !ok);
    return ok ? vals : DEFAULT_START.split(",").map(Number);
  }

  function updateProcList(content) {
    const procs = listProcs(content || "");
    const select = $("sim-proc");
    const names = procs.map((p) => p.name);
    if (!selectedProc || !names.some((n) => n.toLowerCase() === selectedProc.toLowerCase())) {
      selectedProc = names.find((n) => n.toLowerCase() === "main") || names[0] || null;
    }
    select.innerHTML = names.length
      ? names.map((n) => `<option value="${escapeHtml(n)}"${n === selectedProc ? " selected" : ""}>${escapeHtml(n)}</option>`).join("")
      : "<option value=\"\">no PROC</option>";
    select.disabled = !names.length;
  }

  function populateWobjSelect() {
    const select = $("sim-stock-wobj");
    const wobjs = result?.meta?.wobjs?.length ? result.meta.wobjs : [{ name: "wobj0", frame: IDENTITY_POSE }];
    select.innerHTML = wobjs.map((w) => `<option value="${escapeHtml(w.name)}">${escapeHtml(w.name)}</option>`).join("");
  }

  function syncStockInputs() {
    if (!stockConfig) return;
    populateWobjSelect();
    $("sim-stock-wobj").value = stockConfig.wobjName;
    $("sim-stock-align").value = stockConfig.align;
    $("sim-stock-sx").value = String(stockConfig.size[0]);
    $("sim-stock-sy").value = String(stockConfig.size[1]);
    $("sim-stock-sz").value = String(stockConfig.size[2]);
    $("sim-stock-ox").value = String(stockConfig.offset[0]);
    $("sim-stock-oy").value = String(stockConfig.offset[1]);
    $("sim-stock-oz").value = String(stockConfig.offset[2]);
    $("sim-cutter-type").value = stockConfig.cutterType;
    $("sim-cutter-axis").value = stockConfig.cutterAxis || "+Z";
    $("sim-cutter-dia").value = String(Number((stockConfig.cutterRadius * 2).toFixed(2)));
    $("sim-cutter-flute").value = String(stockConfig.fluteLength);
    $("sim-spindle-dia").value = String(Number((stockConfig.spindleRadius * 2).toFixed(2)));
    $("sim-stock-res").value = String(stockConfig.resolution);
    const pct = Math.round(stockDisplay.section * 100);
    $("sim-stock-section").value = String(pct);
    $("sim-stock-section-val").textContent = `${pct}%`;
    $("sim-stock-contours").checked = stockDisplay.contours;
    $("sim-stock-xray").checked = stockDisplay.xray;
  }

  function resolveConfigWobjFrame(cfg) {
    const wobjs = result?.meta?.wobjs || [];
    const found = wobjs.find((w) => w.name.toLowerCase() === (cfg.wobjName || "").toLowerCase()) || wobjs[0];
    return resolveStockFrame(found?.frame || IDENTITY_POSE, cfg.size, cfg.align, cfg.offset);
  }

  function applyStockInputs() {
    if (!result || !stockConfig) return;
    stockUserOverride = true;
    stockConfig = {
      ...stockConfig,
      wobjName: $("sim-stock-wobj").value || "wobj0",
      align: $("sim-stock-align").value || "bottom-corner",
      size: [
        Math.max(10, Number($("sim-stock-sx").value) || 400),
        Math.max(10, Number($("sim-stock-sy").value) || 400),
        Math.max(5, Number($("sim-stock-sz").value) || 150),
      ],
      offset: [
        Number($("sim-stock-ox").value) || 0,
        Number($("sim-stock-oy").value) || 0,
        Number($("sim-stock-oz").value) || 0,
      ],
      cutterType: $("sim-cutter-type").value === "ball" ? "ball" : "flat",
      cutterAxis: $("sim-cutter-axis").value || "+Z",
      cutterRadius: Math.max(0.5, (Number($("sim-cutter-dia").value) || 12) / 2),
      fluteLength: Math.max(5, Number($("sim-cutter-flute").value) || 50),
      spindleRadius: Math.max(0, (Number($("sim-spindle-dia").value) || 0) / 2),
      resolution: Number($("sim-stock-res").value) || 360,
      detected: false,
    };
    stockConfig.frame = resolveConfigWobjFrame(stockConfig);
    rebuildStock();
    updateFrame();
  }

  function rebuildStock() {
    if (stockSim) {
      stockSim.dispose();
      stockSim = null;
    }
    if (!result || !stockConfig) {
      viewer.setCutter(null);
      viewer.setStock(null);
      return;
    }
    stockSim = new StockSimulation(result, stockConfig);
    viewer.setCutter({
      cutterType: stockConfig.cutterType,
      cutterAxis: stockConfig.cutterAxis || "+Z",
      cutterRadius: stockConfig.cutterRadius,
      fluteLength: stockConfig.fluteLength,
      spindleRadius: stockConfig.spindleRadius,
      spindleLength: stockConfig.spindleLength,
    });
    if (stockVisible && result.samples.length) {
      stockSim.seekTo(sampleIndexAt(t));
    }
    viewer.setStock(stockSim, stockDisplay);
  }

  function run() {
    const prog = getProgram();
    $("sim-empty").classList.toggle("hidden", Boolean(prog));
    if (!prog) {
      result = null;
      defaultMountedTool = null;
      if (stockSim) { stockSim.dispose(); stockSim = null; }
      viewer.setCutter(null);
      viewer.setStock(null);
      renderIssues([]);
      onIssues([]);
      onLine(null);
      return;
    }
    updateProcList(prog.activeContent);
    sourceLines = new Map(prog.sources.map((src) => [src.module, (src.content || "").split("\n")]));
    if (!selectedProc) {
      result = null;
      defaultMountedTool = null;
      if (stockSim) { stockSim.dispose(); stockSim = null; }
      viewer.setCutter(null);
      viewer.setStock(null);
      renderIssues([{ severity: "info", message: "Add a PROC without parameters (e.g. main) to simulate." }]);
      onIssues([]);
      return;
    }
    const startedAt = performance.now();
    result = simulateProgram({ sources: prog.sources, entry: selectedProc, model, startJoints: parseStart() });
    result.computeMs = performance.now() - startedAt;
    defaultMountedTool = result.segments.find((s) => isOffsetTool(s.tool))?.tool || null;
    viewer.setResult(result);

    t = Math.min(t, result.duration);
    const moduleKey = `${prog.activeModule}|${selectedProc}`;
    if (!stockUserOverride || moduleKey !== lastModuleKey) {
      lastModuleKey = moduleKey;
      stockUserOverride = false;
      stockConfig = detectStockConfig(result);
      syncStockInputs();
    } else {
      stockConfig.frame = resolveConfigWobjFrame(stockConfig);
      populateWobjSelect();
      $("sim-stock-wobj").value = stockConfig.wobjName;
    }
    rebuildStock();

    if (!fittedOnce) {
      fittedOnce = true;
      requestAnimationFrame(() => viewer.setView("iso"));
    }
    currentSeg = -2;
    renderIssues(result.issues);
    onIssues(result.issues);
    updateFrame();
  }

  /** Re-run after an edit (debounced) or immediately. */
  function programChanged({ immediate = false } = {}) {
    clearTimeout(debounce);
    if (immediate) run();
    else debounce = setTimeout(run, 450);
  }

  function sampleIndexAt(time) {
    const s = result.samples;
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid].t <= time) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /** Segment executing at `time`; at a boundary, the one that just finished. */
  function segmentAt(time) {
    const segs = result.segments;
    const i = segs.findIndex((s) => s.t1 >= time - 1e-9);
    return i === -1 ? segs.length - 1 : i;
  }

  function isOffsetTool(tool) {
    const p = tool?.tframe?.p;
    return Boolean(p && Math.hypot(p[0], p[1], p[2]) > 1);
  }

  /** Keep the physical spindle mounted when a move runs with tool0. */
  function mountedToolAt(segIdx) {
    const segs = result?.segments || [];
    const activeTool = segIdx >= 0 ? segs[segIdx]?.tool : null;
    if (isOffsetTool(activeTool)) return activeTool;
    for (let k = Math.min(segIdx - 1, segs.length - 1); k >= 0; k--) {
      if (isOffsetTool(segs[k].tool)) return segs[k].tool;
    }
    return defaultMountedTool || activeTool || null;
  }

  function updateFrame() {
    if (!result) return;
    const s = result.samples;
    const i = sampleIndexAt(t);
    const a = s[i];
    const b = s[Math.min(i + 1, s.length - 1)];
    const span = b.t - a.t;
    const f = span > 1e-9 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0;
    const joints = a.j.map((v, k) => v + (b.j[k] - v) * f);
    const segIdx = result.segments.length ? segmentAt(t) : -1;
    const seg = segIdx >= 0 ? result.segments[segIdx] : null;
    if (stockSim && stockVisible) {
      const upd = stockSim.seekTo(i);
      if (upd.changed && upd.dirty) viewer.updateStock(upd.dirty);
    }
    viewer.setState({ joints, tool: mountedToolAt(segIdx), traceCount: i + 1 + (f > 0 ? 1 : 0) });

    $("sim-scrub").value = result.duration > 0 ? String(Math.round((t / result.duration) * SCRUB_MAX)) : "0";
    $("sim-time").textContent = `${formatDuration(t, result.duration < 60)} / ${formatDuration(result.duration, result.duration < 60)}`;
    renderReadout(joints, seg, i, f);

    if (segIdx !== currentSeg) {
      currentSeg = segIdx;
      onLine(seg?.loc || null);
      renderCode(seg?.loc || null);
    }
  }

  function renderReadout(joints, seg, i, f) {
    const tcpA = result.samples[i].p;
    const tcpB = result.samples[Math.min(i + 1, result.samples.length - 1)].p;
    const tcp = tcpA.map((v, k) => v + (tcpB[k] - v) * f);
    const jointRows = joints.map((v, k) => {
      const [lo, hi] = model.limits[k];
      const near = v - lo < 5 || hi - v < 5;
      return `<span class="sim-j${near ? " near" : ""}" title="limits ${lo}° … ${hi}°">J${k + 1} <b>${v.toFixed(1)}°</b></span>`;
    }).join("");
    const instr = seg ? `${KIND_NAMES[seg.kind] || seg.kind} ${escapeHtml(seg.label || "")}` : "Start";
    const where = seg?.loc?.line ? ` <span class="muted">${escapeHtml(seg.loc.module)}:${seg.loc.line}</span>` : "";
    const lastEvent = [...result.events].reverse().find((e) => e.t <= t + 1e-9);
    let stockLine = "";
    if (stockSim && stockVisible) {
      const st = stockSim.stats();
      const cm3 = (st.removedMm3 / 1000).toFixed(0);
      const badges = [];
      if (st.collisionSample >= 0) {
        badges.push(`<button type="button" class="sim-badge sim-badge-err" data-jump-sample="${st.collisionSample}" title="Jump to first spindle collision">⚠ Spindle collision</button>`);
      }
      if (st.rapidSample >= 0) {
        badges.push(`<button type="button" class="sim-badge sim-badge-warn" data-jump-sample="${st.rapidSample}" title="Jump to first rapid move through stock">⚠ Rapid hit stock</button>`);
      }
      stockLine = `<div class="sim-stock-line">Stock <b>${st.removedPct.toFixed(1)}%</b> removed <span class="muted">(${cm3} cm³)</span>${badges.length ? ` ${badges.join(" ")}` : ""}</div>`;
    }
    $("sim-readout").innerHTML = `
      <div class="sim-instr">${instr}${where}</div>
      <div class="sim-joints">${jointRows}</div>
      <div class="sim-tcp">TCP <b>${tcp.map((v) => v.toFixed(1)).join(", ")}</b> mm
        <span class="muted">${escapeHtml(seg?.tool?.name || "tool0")} · base frame</span></div>
      ${stockLine}
      ${lastEvent ? `<div class="sim-event">↳ ${escapeHtml(lastEvent.text)}</div>` : ""}`;
  }

  /** A few lines of source around the executing instruction. */
  function renderCode(loc) {
    const el = $("sim-code");
    const lines = loc?.line ? sourceLines.get(loc.module) : null;
    if (!lines) {
      el.innerHTML = "";
      return;
    }
    const from = Math.max(1, loc.line - 3);
    const to = Math.min(lines.length, loc.line + 3);
    let html = "";
    for (let n = from; n <= to; n++) {
      html += `<span class="row${n === loc.line ? " cur" : ""}" data-line="${n}"><span class="ln">${n}</span>${escapeHtml(lines[n - 1])}</span>`;
    }
    el.innerHTML = html;
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else $("sim-panel").requestFullscreen?.();
  }

  function onKey(e) {
    if ($("sim-panel").classList.contains("hidden")) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || e.target?.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const views = { 1: "iso", 2: "top", 3: "front", 4: "side" };
    if (e.key === " ") { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    else if (e.key === "Escape") {
      const pop = $("sim-stock-popover");
      if (document.querySelector("#sim-panel .menu:not(.hidden)")) return;
      if (!pop.classList.contains("hidden")) pop.classList.add("hidden");
      else if (!document.fullscreenElement) onClose();
    }
    else if (e.key === "f" || e.key === "F") viewer.fit();
    else if (views[e.key]) viewer.setView(views[e.key]);
  }

  function renderIssues(issues) {
    const sorted = [...issues].sort((a, b) => (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]) || ((a.line || 0) - (b.line || 0)));
    const counts = { error: 0, warning: 0, info: 0 };
    issues.forEach((i) => { counts[i.severity]++; });
    const summary = result
      ? `${result.segments.filter((s) => s.kind !== "Wait").length} moves · ${formatDurationLong(result.duration)} est. · ` +
        `<span class="sev-error">${counts.error} errors</span> · <span class="sev-warning">${counts.warning} warnings</span>`
      : "";
    // Data declared in another module (e.g. CalibData) that isn't open here.
    const missing = new Set();
    for (const i of issues) {
      const m = /^'(\w+)' is not declared in the open modules/.exec(i.message);
      if (m) missing.add(m[1]);
    }
    const hint = missing.size
      ? `<div class="sim-missing">Not declared in the open files: <b>${[...missing].map(escapeHtml).join(", ")}</b>.
         Open the module that declares them too (for example <code>CalibData.mod</code>); every open file is simulated together.</div>`
      : "";
    $("sim-summary").innerHTML = summary + hint;
    $("sim-issues").innerHTML = sorted.length
      ? sorted.map((i) => `
        <div class="sim-issue sev-${i.severity}"${i.line ? ` data-line="${i.line}" data-module="${escapeHtml(i.module || "")}"` : ""}>
          <span class="sim-issue-icon">${i.severity === "error" ? "✕" : i.severity === "warning" ? "!" : "i"}</span>
          <span class="sim-issue-loc">${i.line ? `${escapeHtml(i.module || "")}:${i.line}` : ""}</span>
          <span class="sim-issue-msg">${escapeHtml(i.message)}</span>
        </div>`).join("")
      : `<div class="sim-issue sev-ok">No problems found.</div>`;
  }

  function play() {
    if (!result || result.duration <= 0) return;
    if (t >= result.duration - 1e-6) t = 0;
    playing = true;
    $("sim-play").textContent = "❚❚";
    lastFrame = performance.now();
    const tick = (now) => {
      if (!playing) return;
      const speed = Number($("sim-speed").value) || 1;
      t += ((now - lastFrame) / 1000) * speed;
      lastFrame = now;
      if (t >= result.duration) {
        t = result.duration;
        updateFrame();
        pause();
        return;
      }
      updateFrame();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function pause() {
    playing = false;
    cancelAnimationFrame(rafId);
    $("sim-play").textContent = "▶";
  }

  function step(dir) {
    if (!result || !result.segments.length) return;
    pause();
    const ends = [0, ...result.segments.map((s) => s.t1)];
    if (dir > 0) t = ends.find((e) => e > t + 1e-6) ?? result.duration;
    else t = [...ends].reverse().find((e) => e < t - 1e-6) ?? 0;
    updateFrame();
  }

  function setTheme(dark) {
    viewer.setTheme(dark);
  }

  function dispose() {
    pause();
    document.removeEventListener("keydown", onKey);
    clearTimeout(debounce);
    if (stockSim) { stockSim.dispose(); stockSim = null; }
    viewer.dispose();
  }

  setTheme(document.documentElement.dataset.theme === "dark");
  return { run, programChanged, pause, setTheme, dispose };
}
