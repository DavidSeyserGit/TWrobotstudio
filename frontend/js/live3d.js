/**
 * Live 3D View synced in real time to the running Virtual IRC5 (or physical robot)
 * over RWS WebSocket subscriptions, with live EPS stock carving & Virtual Operator Panel.
 */

import { api } from "./api.js";
import { saveBinaryBlob } from "./localFiles.js";
import { $, escapeHtml, toast } from "./ui.js";
import { IDENTITY_POSE, poseMul } from "./sim/math.js";
import { IRB2400_16 } from "./sim/kinematics.js";
import { StockSimulation, resolveStockFrame } from "./sim/stock.js";

const DEFAULT_EPS_CONFIG = {
  wobjName: "wEPS",
  align: "bottom-corner",
  size: [500, 500, 200],
  offset: [0, 0, 0],
  cutterType: "flat",
  cutterAxis: "+Z",
  cutterRadius: 6,
  fluteLength: 50,
  spindleRadius: 40,
  spindleLength: 150,
  resolution: 260,
  frame: { p: [400, 900, 725], q: [0, 0, 1, 0] },
};

const MAX_TRACE = 2400;

export function createLive3dController({ isVirtual, isDark, onClose, onStateUpdated, onReloadModules }) {
  let open = false, viewer = null, stockSim = null, modelDef = IRB2400_16;
  let lastTcpBase = null, lastQBase = null, tracePts = [], tpLines = [];
  let currentModelId = "IRB_2400_16", stockEnabled = true, fitted = false, streamMode = "off";
  let lastMountedTool = { name: "tSpindle", tframe: { p: [158, 0, 122], q: [0.707107, 0, 0.707107, 0] } };
  let vcModels = [];

  function buildMarkup() {
    const panel = $("live3d-panel");
    if (panel.dataset.built) return;
    panel.dataset.built = "1";
    panel.innerHTML = `
      <div class="live3d-toolbar">
        <button id="l3d-close" class="tool-btn">← Editor</button>
        <span class="live3d-badge" id="l3d-stream-badge">Live 3D</span>
        <span class="sim-sep"></span>
        <button class="tool-btn" data-l3d-view="iso">Iso</button>
        <button class="tool-btn" data-l3d-view="top">Top</button>
        <button class="tool-btn" data-l3d-view="front">Front</button>
        <button class="tool-btn" data-l3d-view="side">Side</button>
        <button id="l3d-fit" class="tool-btn">Fit</button>
        <span class="sim-sep"></span>
        <label class="console-check"><input type="checkbox" id="l3d-stock-toggle" checked> Live Stock Cut</label>
        <button id="l3d-stock-reset" class="tool-btn">Reset Stock &amp; Trace</button>
      </div>
      <div class="live3d-body">
        <div class="live3d-viewport" id="l3d-viewport"></div>
        <aside class="live3d-side">
          <div class="vc-sec" id="l3d-vc-panel">
            <div class="vc-sec-title"><span>Virtual IRC5 Panel</span><span id="l3d-bin-size" class="muted"></span></div>
            <div class="vc-row">
              <span class="muted">Mode</span>
              <div class="vc-btn-group" id="vc-opmode-grp">
                <button type="button" data-opmode="AUTO" class="active">AUTO</button>
                <button type="button" data-opmode="MANR">MANR</button>
                <button type="button" data-opmode="MANF">MANF</button>
              </div>
            </div>
            <div class="vc-row">
              <span class="muted">Safety</span>
              <div class="vc-btn-group" id="vc-safety-grp">
                <button type="button" data-safety="ok" class="active">OK</button>
                <button type="button" data-safety="guardstop" class="warn">Guard</button>
                <button type="button" data-safety="emergencystop" class="danger">E-Stop</button>
              </div>
            </div>
            <div class="vc-row">
              <label>Model <select id="vc-model-sel" class="vc-select"></select></label>
              <label>Time <select id="vc-timescale" class="vc-select">
                <option value="1" selected>1× Real</option>
                <option value="4">4×</option>
                <option value="16">16×</option>
                <option value="32">32×</option>
              </select></label>
            </div>
            <div class="vc-row">
              <button type="button" id="vc-snap-save" class="tool-btn">Save .irc5vc</button>
              <button type="button" id="vc-snap-load" class="tool-btn">Load .irc5vc</button>
              <button type="button" id="vc-reset" class="tool-btn">Reset VC</button>
              <input type="file" id="vc-snap-file" accept=".irc5vc" class="hidden">
            </div>
          </div>

          <div class="vc-sec" id="l3d-jog-panel">
            <div class="vc-sec-title">
              <span>Manual Jog</span>
              <div class="vc-btn-group" id="vc-jog-mode">
                <button type="button" data-jogmode="joint" class="active">Joint (5°)</button>
                <button type="button" data-jogmode="base">Base (15mm)</button>
                <button type="button" data-jogmode="tool">Tool (15mm)</button>
              </div>
            </div>
            <div class="vc-jog-grid" id="vc-jog-grid"></div>
          </div>

          <div class="vc-sec">
            <div class="vc-sec-title"><span>Live Telemetry</span><span id="l3d-stock-pct" class="muted"></span></div>
            <div class="vc-readout" id="l3d-readout">Waiting for telemetry…</div>
          </div>

          <div class="vc-sec">
            <div class="vc-sec-title"><span>FlexPendant TPWrite</span><button type="button" id="l3d-tp-clear" class="tool-btn">Clear</button></div>
            <div class="vc-tp-log" id="l3d-tp-log"><div class="empty">No TPWrite messages yet.</div></div>
          </div>
        </aside>
      </div>`;
    bindPanelEvents();
  }

  let jogMode = "joint";

  function renderJogButtons() {
    const labels = jogMode === "joint" ? ["J1", "J2", "J3", "J4", "J5", "J6"] : ["X", "Y", "Z", "RX", "RY", "RZ"];
    const step = jogMode === "joint" ? 5 : 15;
    const grid = $("vc-jog-grid");
    grid.innerHTML = labels.map((lbl, i) => `
      <div class="vc-jog-cell">
        <button type="button" data-jog="${i}" data-dir="-1">−</button>
        <span>${lbl}</span>
        <button type="button" data-jog="${i}" data-dir="1">+</button>
      </div>`).join("");
    grid.querySelectorAll("[data-jog]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.jog), dir = Number(btn.dataset.dir);
        const deltas = [0, 0, 0, 0, 0, 0];
        deltas[idx] = dir * (jogMode !== "joint" && idx >= 3 ? 5 : step);
        const res = await api.vcJog(jogMode, deltas);
        if (!res.ok) toast(res.data.error || "Jog failed", { type: "error" });
        else if (res.data.telemetry) onMotion(res.data.telemetry);
      });
    });
  }

  function bindPanelEvents() {
    $("l3d-close").addEventListener("click", () => setOpen(false));
    $("l3d-fit").addEventListener("click", () => viewer?.fit());
    $("live3d-panel").querySelectorAll("[data-l3d-view]").forEach((b) =>
      b.addEventListener("click", () => viewer?.setView(b.dataset.l3dView))
    );
    $("l3d-stock-toggle").addEventListener("change", (e) => {
      stockEnabled = e.target.checked;
      viewer?.setOptions({ stock: stockEnabled });
    });
    $("l3d-stock-reset").addEventListener("click", resetLiveStockAndTrace);
    $("l3d-tp-clear").addEventListener("click", () => { tpLines = []; renderTp(); });

    $("vc-opmode-grp").querySelectorAll("[data-opmode]").forEach((b) => {
      b.addEventListener("click", async () => {
        const res = await api.vcOpmode(b.dataset.opmode);
        if (res.ok) { syncPanelState(res.data); onStateUpdated?.(); }
      });
    });
    $("vc-safety-grp").querySelectorAll("[data-safety]").forEach((b) => {
      b.addEventListener("click", async () => {
        const res = await api.vcSafety(b.dataset.safety);
        if (res.ok) { syncPanelState(res.data); onStateUpdated?.(); }
      });
    });
    $("vc-model-sel").addEventListener("change", async (e) => {
      const res = await api.vcModel(e.target.value);
      if (res.ok) {
        currentModelId = res.data.model;
        await rebuildViewerForModel(currentModelId);
        onMotion(res.data.telemetry);
        toast(`Switched virtual robot to ${res.data.telemetry.modelName}`, { type: "ok" });
      }
    });
    $("vc-timescale").addEventListener("change", async (e) => {
      const res = await api.vcTimeScale(Number(e.target.value));
      if (res.ok) toast(`Virtual time: ${res.data.timeScale}×`, { type: "info", timeout: 1500 });
    });
    $("vc-jog-mode").querySelectorAll("[data-jogmode]").forEach((b) => {
      b.addEventListener("click", () => {
        jogMode = b.dataset.jogmode;
        $("vc-jog-mode").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
        renderJogButtons();
      });
    });
    $("vc-snap-save").addEventListener("click", async () => {
      const res = await api.vcExportSnapshot();
      if (!res.ok) { toast("Snapshot export failed", { type: "error" }); return; }
      const saved = await saveBinaryBlob(`${currentModelId}.irc5vc`, res.blob);
      if (!saved?.ok) { if (!saved?.cancelled) toast(saved?.error || "Save failed", { type: "error" }); return; }
      toast(`Saved compressed snapshot (${(res.blob.size / 1024).toFixed(1)} KB)`, { type: "ok" });
    });
    $("vc-snap-load").addEventListener("click", () => $("vc-snap-file").click());
    $("vc-snap-file").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      const res = await api.vcImportSnapshot(await file.arrayBuffer());
      if (!res.ok) { toast(res.data.error || "Invalid snapshot", { type: "error" }); return; }
      syncPanelState(res.data.telemetry);
      onReloadModules?.();
      toast(`Restored ${file.name} (${(res.data.size / 1024).toFixed(1)} KB)`, { type: "ok" });
    });
    $("vc-reset").addEventListener("click", async () => {
      if (!confirm("Reset virtual IRC5 controller to clean defaults?")) return;
      const res = await api.vcReset(currentModelId);
      if (res.ok) { resetLiveStockAndTrace(); syncPanelState(res.data.telemetry); onReloadModules?.(); toast("Virtual IRC5 reset", { type: "info" }); }
    });
    renderJogButtons();
  }

  async function rebuildViewerForModel(modelId) {
    const { createViewer } = await import("./sim/viewer.js");
    const found = vcModels.find((m) => m.id === modelId);
    modelDef = found
      ? { ...IRB2400_16, name: found.name, a1: found.a1, d1: found.d1, a2: found.a2, a3: found.a3, d4: found.d4, d6: found.d6 }
      : IRB2400_16;
    if (viewer) { viewer.dispose(); viewer = null; }
    viewer = createViewer($("l3d-viewport"), modelDef, { traceColor: "#00c853" });
    viewer.setTheme(isDark());
    initLiveStock();
    fitted = false;
  }

  function initLiveStock() {
    if (!viewer) return;
    const cfg = {
      ...DEFAULT_EPS_CONFIG,
      frame: resolveStockFrame({ p: [400, 900, 725], q: [0, 0, 1, 0] }, DEFAULT_EPS_CONFIG.size, DEFAULT_EPS_CONFIG.align, DEFAULT_EPS_CONFIG.offset),
    };
    stockSim = new StockSimulation({ samples: [], segments: [] }, cfg);
    viewer.setCutter({
      cutterType: cfg.cutterType, cutterAxis: cfg.cutterAxis, cutterRadius: cfg.cutterRadius,
      fluteLength: cfg.fluteLength, spindleRadius: cfg.spindleRadius, spindleLength: cfg.spindleLength,
    });
    viewer.setStock(stockSim, { xray: false, section: 1, contours: true });
    viewer.setOptions({ stock: stockEnabled, path: false, targets: false, labels: false, trace: true });
  }

  function resetLiveStockAndTrace() {
    lastTcpBase = lastQBase = null;
    tracePts = [];
    if (stockSim && viewer) viewer.updateStock(stockSim.resetStock());
    if ($("l3d-stock-pct")) $("l3d-stock-pct").textContent = "0.0% cut";
  }

  function syncPanelState(tel) {
    if (!tel || !$("live3d-panel").dataset.built) return;
    const mode = tel.opmode || "AUTO";
    $("vc-opmode-grp").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.opmode === mode));
    const safety = tel.ctrlstate === "emergencystop" ? "emergencystop" : tel.ctrlstate === "guardstop" ? "guardstop" : "ok";
    $("vc-safety-grp").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.safety === safety));
    if (tel.model && $("vc-model-sel").value !== tel.model) $("vc-model-sel").value = tel.model;
    if (tel.timeScale) $("vc-timescale").value = String(tel.timeScale);
  }

  function onMotion(d) {
    if (!d?.joints || !Array.isArray(d.joints) || d.joints.length < 6) return;
    if (d.tool && d.tool !== "tool0" && Array.isArray(d.tool_p) && Array.isArray(d.tool_q)) {
      lastMountedTool = { name: d.tool, tframe: { p: d.tool_p, q: d.tool_q } };
    }
    const activeTool = d.tool && d.tool !== "tool0" && d.tool_p ? { name: d.tool, tframe: { p: d.tool_p, q: d.tool_q } } : lastMountedTool;

    // Live stock carving when moving with active cutting tool
    if (open && viewer && stockSim && stockEnabled && d.tool && d.tool !== "tool0" && Array.isArray(d.tcp) && Array.isArray(d.orient)) {
      const wPose = Array.isArray(d.wobj_p) && Array.isArray(d.wobj_q) ? { p: d.wobj_p, q: d.wobj_q } : IDENTITY_POSE;
      const basePose = poseMul(wPose, { p: d.tcp, q: d.orient });
      if (lastTcpBase && (d.kind === "MoveL" || d.kind === "MoveC" || d.kind === "MoveJ")) {
        const dirty = stockSim.stampWorldSegment(lastTcpBase, lastQBase, basePose.p, basePose.q, d.kind === "MoveJ");
        if (dirty) {
          viewer.updateStock(dirty);
          const st = stockSim.stats();
          if ($("l3d-stock-pct")) $("l3d-stock-pct").textContent = `${st.removedPct.toFixed(1)}% cut (${(st.removedMm3 / 1000).toFixed(0)} cm³)`;
        }
      }
      lastTcpBase = basePose.p;
      lastQBase = basePose.q;
    } else if (d.tool === "tool0") {
      lastTcpBase = lastQBase = null;
    }

    if (open && viewer) {
      viewer.setState({ joints: d.joints, tool: activeTool, traceCount: tracePts.length });
      if (!fitted) { fitted = true; requestAnimationFrame(() => viewer.setView("iso")); }
      const jHtml = d.joints.map((v, i) => `<span>J${i + 1} <b>${Number(v).toFixed(1)}°</b></span>`).join("");
      const tcpStr = Array.isArray(d.tcp) ? d.tcp.map((v) => Number(v).toFixed(1)).join(", ") : "—";
      $("l3d-readout").innerHTML = `<div><b>${escapeHtml(d.kind || "Live")}</b> · ${escapeHtml(d.tool || "tool0")} / ${escapeHtml(d.wobj || "wobj0")}</div><div class="vc-joints">${jHtml}</div><div style="margin-top:4px">TCP <b>${tcpStr}</b> mm</div>`;
    }
  }

  function renderTp() {
    const el = $("l3d-tp-log");
    if (!el) return;
    el.innerHTML = tpLines.length
      ? tpLines.map((l) => `<div>↳ ${escapeHtml(l)}</div>`).join("")
      : '<div class="empty">No TPWrite messages yet.</div>';
    el.scrollTop = el.scrollHeight;
  }

  function onTpWrite(text, replaceInit = false) {
    if (replaceInit && tpLines.includes(text)) return;
    tpLines.push(String(text));
    if (tpLines.length > 60) tpLines.shift();
    if (open) renderTp();
  }

  async function setOpen(next) {
    open = Boolean(next);
    buildMarkup();
    $("live3d-panel").classList.toggle("hidden", !open);
    document.querySelector(".app").classList.toggle("live3d-view", open);
    $("btn-live-3d")?.classList.toggle("active", open);
    if (!open) { onClose?.(); return; }

    const virt = isVirtual();
    $("l3d-vc-panel").classList.toggle("hidden", !virt);
    $("l3d-jog-panel").classList.toggle("hidden", !virt);

    try {
      if (virt) {
        const infoRes = await api.vcInfo();
        if (infoRes.ok && infoRes.data.available) {
          vcModels = infoRes.data.models || [];
          currentModelId = infoRes.data.telemetry?.model || "IRB_2400_16";
          $("l3d-bin-size").textContent = infoRes.data.binarySizeKb ? `${infoRes.data.binarySizeKb} KB Rust` : "Rust PyO3";
          $("vc-model-sel").innerHTML = vcModels.map((m) => `<option value="${escapeHtml(m.id)}"${m.id === currentModelId ? " selected" : ""}>${escapeHtml(m.name)}</option>`).join("");
          if (!viewer) await rebuildViewerForModel(currentModelId);
          syncPanelState(infoRes.data.telemetry);
          onMotion(infoRes.data.telemetry);
        }
      } else if (!viewer) {
        await rebuildViewerForModel("IRB_2400_16");
      }
      renderTp();
      applyStreamBadge();
    } catch (err) {
      console.error("Live 3D failed to initialize", err);
      toast("Could not open Live 3D view", { type: "error", hint: String(err?.message || err) });
      setOpen(false);
    }
  }

  function applyStreamBadge() {
    const b = $("l3d-stream-badge");
    if (!b) return;
    b.classList.toggle("ws", streamMode === "ws" || streamMode === "sse");
    b.textContent = streamMode === "ws" ? "Live 3D · WS Push" : streamMode === "sse" ? "Live 3D · SSE Push" : "Live 3D";
  }

  return {
    toggle: () => setOpen(!open),
    setOpen,
    isOpen: () => open,
    setTheme: (dark) => viewer?.setTheme(dark),
    setStreamStatus(mode) { streamMode = mode; applyStreamBadge(); },
    onMotion,
    onTpWrite,
    syncPanelState,
  };
}
