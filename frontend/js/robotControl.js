/**
 * Robot connection dialog, session restore, adaptive state polling,
 * status pill dropdown, and live execution bar (Start/Stop/PP/Motors/Speed).
 */

import { api, clearSessionId } from "./api.js";
import { $, bindMenu, escapeHtml, toast } from "./ui.js";

const LAST_IP_KEY = "rws-last-ip";
const STATE_POLL_IDLE_MS = 5000;
const STATE_POLL_RUN_MS = 1000;
const OPMODE_NAMES = { AUTO: "AUTO", MANR: "Manual", MANF: "Manual 100%" };

export function formatPp(pp) {
  return pp ? `${pp.module} › ${pp.routine || "?"}${pp.line ? ` (line ${pp.line})` : ""}` : "—";
}

export function createRobotControl({
  getTask,
  isStreamLive,
  onConnect,
  onDisconnect,
  onStateChange,
  onJumpToPP,
  onErrorRefreshElog,
}) {
  let connected = false, robotIp = "", robotState = null;
  let execBusy = false, speedDragging = false, pollTimer = null, scanBusy = false;

  const isVirtual = () => /^virtual($|:|\/)/i.test(robotIp);

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  function scheduleNextPoll() {
    if (!connected) return;
    stopPolling();
    const ms = isStreamLive?.() ? 15000 : (robotState?.execution === "running" ? STATE_POLL_RUN_MS : STATE_POLL_IDLE_MS);
    pollTimer = setTimeout(pollState, ms);
  }

  function patchState(patch) {
    if (!connected || !patch) return;
    robotState = { ...(robotState || { reachable: true }), ...patch };
    renderPill();
    renderExecBar();
    onStateChange?.(robotState);
  }

  function applyState(state) {
    robotState = state;
    renderPill();
    renderExecBar();
    onStateChange?.(robotState);
    scheduleNextPoll();
  }

  async function pollState() {
    if (!connected) return;
    const res = await api.robotState(getTask());
    if (res.status === 401) {
      stopPolling();
      connected = false;
      robotState = null;
      renderPill();
      renderExecBar();
      onDisconnect?.({ expired: true });
      toast("The robot session ended", { type: "info", hint: "Click Connect to log in again." });
      return;
    }
    applyState(res.ok ? res.data : { reachable: false });
  }

  async function scanControllers() {
    const list = $("discover-list"), btn = $("btn-discover-scan");
    if (!list || scanBusy) return;
    scanBusy = true;
    if (btn) btn.disabled = true;
    list.innerHTML = '<div class="discover-empty">Scanning Service Port, local LAN &amp; VMware…</div>';
    try {
      const res = await api.robotDiscover();
      const items = res.ok ? (res.data.controllers || []) : [];
      const nets = res.ok ? (res.data.scanned_subnets || []) : [];
      if (!items.length) {
        const scope = nets.length ? ` on ${escapeHtml(nets.join(", "))}` : "";
        list.innerHTML = `<div class="discover-empty">No ABB RWS controller found${scope}. Enter an IP below or run Virtual IRC5.</div>`;
        return;
      }
      list.innerHTML = items.map((c, idx) => {
        const meta = [c.endpoint, c.rw_version, OPMODE_NAMES[c.opmode] || c.opmode].filter(Boolean).join(" · ");
        return `<div class="discover-row" data-idx="${idx}">
          <div class="discover-main">
            <div class="discover-title"><strong>${escapeHtml(c.name)}</strong> <span class="discover-badge">${escapeHtml(c.source_label)}</span></div>
            <div class="discover-sub">${escapeHtml(meta)}</div>
          </div>
          <button type="button" class="tool-btn primary discover-use" data-idx="${idx}">Connect</button>
        </div>`;
      }).join("");
      list.querySelectorAll(".discover-row").forEach((row) => {
        row.addEventListener("click", (e) => {
          const item = items[Number(row.dataset.idx)];
          if (!item) return;
          $("robot-ip").value = item.endpoint;
          if (e.target.closest(".discover-use")) {
            connectWith(item.endpoint, $("username").value, $("password").value);
          }
        });
      });
    } finally {
      scanBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  function openConnectDialog() {
    try {
      const last = localStorage.getItem(LAST_IP_KEY);
      if (last && !robotIp) $("robot-ip").value = last;
    } catch { /* storage blocked */ }
    $("connect-error").classList.add("hidden");
    $("connect-dialog").showModal();
    $("robot-ip").select();
    scanControllers();
  }

  function onAuthenticated(ip) {
    robotIp = ip;
    connected = true;
    renderPill();
    renderExecBar();
    onConnect?.(ip);
    pollState();
  }

  async function connectWith(ip, user, pwd) {
    const showError = (msg) => { $("connect-error").textContent = msg; $("connect-error").classList.remove("hidden"); };
    if (!ip) return showError("Enter the robot's IP address.");

    const btn = $("btn-connect"), vbtn = $("btn-connect-virtual");
    btn.disabled = true; if (vbtn) vbtn.disabled = true;
    btn.textContent = "Connecting…";
    try {
      const res = await api.connect(ip);
      if (!res.ok) return showError(res.data.error || `Could not reach ${ip} (HTTP ${res.status})`);
      const loginRes = await api.login(user, pwd);
      if (!loginRes.ok || !loginRes.data.ok) return showError(loginRes.data.error || `Login failed (HTTP ${loginRes.status})`);
      $("connect-dialog").close();
      try { localStorage.setItem(LAST_IP_KEY, ip); } catch { /* storage blocked */ }
      onAuthenticated(ip);
      toast(isVirtual() ? "Connected to native Rust Virtual IRC5" : `Connected to ${ip}`, { type: "ok" });
    } finally {
      btn.disabled = false; if (vbtn) vbtn.disabled = false;
      btn.textContent = "Connect";
    }
  }

  function onConnectSubmit(event) {
    event.preventDefault();
    connectWith($("robot-ip").value.trim(), $("username").value, $("password").value);
  }

  async function restoreSession() {
    const res = await api.me();
    if (!res.ok) return;
    if (res.data.ip) $("robot-ip").value = res.data.ip;
    if (res.data.authenticated && res.data.ip) onAuthenticated(res.data.ip);
  }

  async function disconnect() {
    await api.logout();
    clearSessionId();
    stopPolling();
    connected = false;
    robotState = null;
    renderPill();
    renderExecBar();
    onDisconnect?.({ expired: false });
    toast("Disconnected from the robot", { type: "info" });
  }

  function renderPill() {
    const pill = $("robot-pill"), dot = $("robot-dot"), text = $("robot-pill-text");
    pill.classList.toggle("disconnected", !connected);
    if (!connected) {
      text.textContent = "Connect to robot";
      pill.title = "Connect to a robot controller";
      $("robot-menu-info").innerHTML = "";
      return;
    }

    const st = robotState;
    const parts = [`<span>${escapeHtml(robotIp)}</span>`];
    let dotClass = "ok";
    if (st?.reachable === false) {
      parts.push('<span class="warn">unreachable</span>');
      dotClass = "offline";
    } else if (st) {
      parts.push(escapeHtml(OPMODE_NAMES[st.opmode] || st.opmode || "?"));
      if (st.execution === "running") { parts.push("<b>running</b>"); dotClass = "running"; }
      else { parts.push(escapeHtml(st.execution || "?")); if (st.opmode?.startsWith("MAN")) dotClass = "manual"; }
      if (st.controller && st.controller !== "motoron" && st.controller !== "motoroff") {
        parts.push(`<span class="warn">${escapeHtml(st.controller)}</span>`);
        dotClass = "offline";
      }
    }
    text.innerHTML = parts.join('<span class="sep"> · </span>');
    dot.className = `status-dot ${dotClass}`;
    pill.title = "Robot status — click for details";

    const pp = st?.pp;
    const ppHtml = pp ? `<button type="button" class="pp-link" id="btn-menu-pp">${escapeHtml(formatPp(pp))}</button>` : "<b>—</b>";
    const speedText = typeof st?.speedratio === "number" ? `${st.speedratio}%` : "—";
    $("robot-menu-info").innerHTML = st?.reachable === false
      ? `<b>${escapeHtml(robotIp)}</b> is not answering.<br>Check the network cable or controller.`
      : `<b>${escapeHtml(robotIp)}</b><br>`
        + `Mode: <b>${escapeHtml(OPMODE_NAMES[st?.opmode] || st?.opmode || "—")}</b> · Program: <b>${escapeHtml(st?.execution || "—")}</b><br>`
        + `Motors: <b>${escapeHtml(st?.controller || "—")}</b> · Speed: <b>${escapeHtml(speedText)}</b><br>`
        + `PP: ${ppHtml}`;
    $("btn-menu-pp")?.addEventListener("click", () => {
      $("robot-menu").classList.add("hidden");
      onJumpToPP?.();
    });
  }

  function renderExecBar() {
    $("exec-bar").classList.toggle("hidden", !connected);
    if (!connected) return;

    const st = robotState;
    const reachable = Boolean(st && st.reachable !== false);
    const isAuto = st?.opmode === "AUTO", motorsOn = st?.controller === "motoron", running = st?.execution === "running";

    const startBtn = $("btn-exec-start");
    startBtn.disabled = !reachable || execBusy || !isAuto || !motorsOn || running;
    startBtn.title = !reachable ? "Controller unreachable"
      : !isAuto ? `Cannot start in ${OPMODE_NAMES[st?.opmode] || st?.opmode || "manual"} mode — switch to AUTO`
      : !motorsOn ? `Turn Motors ON first (${st?.controller || "motors off"})`
      : running ? "Program is already running"
      : "Start RAPID execution from current PP (asks for confirmation)";

    $("btn-exec-stop").disabled = !reachable; // Never block Stop when reachable.
    const ppBtn = $("btn-exec-pp");
    ppBtn.disabled = !reachable || execBusy || running;
    ppBtn.title = running ? "Stop program before resetting PP to Main" : "Reset Program Pointer to Main";

    const motorsBtn = $("btn-exec-motors");
    motorsBtn.classList.toggle("on", motorsOn);
    motorsBtn.textContent = motorsOn ? "Motors ON" : (st?.controller && st.controller !== "motoroff" ? st.controller : "Motors OFF");
    motorsBtn.disabled = !reachable || execBusy || (!motorsOn && !isAuto);
    motorsBtn.title = motorsOn ? "Turn controller motors OFF" : isAuto ? "Turn controller motors ON (AUTO)" : "Motors ON remotely requires AUTO mode";

    const slider = $("speed-slider");
    slider.disabled = !reachable || execBusy;
    if (!speedDragging) {
      if (typeof st?.speedratio === "number") { slider.value = String(st.speedratio); $("speed-val").textContent = `${st.speedratio}%`; }
      else $("speed-val").textContent = "—";
    }
  }

  async function runControl(callFn, { okMsg, errPrefix, okType = "ok", lock = true, refreshElogOnError = true } = {}) {
    if (!connected || (lock && execBusy)) return;
    if (lock) { execBusy = true; renderExecBar(); }
    try {
      const res = await callFn(getTask());
      if (res.ok) {
        if (res.data.state) applyState(res.data.state); else pollState();
        if (okMsg) toast(okMsg, { type: okType, timeout: 2200 });
      } else {
        const d = res.data || {};
        toast(`${errPrefix}: ${d.error || `HTTP ${res.status}`}`, { type: "error", hint: d.hint || "" });
        if (refreshElogOnError) onErrorRefreshElog?.();
        renderExecBar();
      }
    } finally {
      if (lock) { execBusy = false; renderExecBar(); }
    }
  }

  function openStartDialog() {
    if (!connected || !robotState) return;
    const st = robotState;
    const speedText = typeof st.speedratio === "number" ? `${st.speedratio}%` : "unknown";
    $("start-summary").innerHTML =
      `Robot: <b>${escapeHtml(robotIp)}</b> (${escapeHtml(getTask())})<br>`
      + `Mode: <b>${escapeHtml(OPMODE_NAMES[st.opmode] || st.opmode || "—")}</b> · Motors: <b>${escapeHtml(st.controller || "—")}</b><br>`
      + `Speed override: <b>${escapeHtml(speedText)}</b><br>`
      + `Program Pointer: <b>${escapeHtml(formatPp(st.pp))}</b>`;
    $("start-dialog").showModal();
  }

  function onConfirmStart(e) {
    e.preventDefault();
    $("start-dialog").close();
    runControl((task) => api.robotStart(task), { okMsg: "Program started", errPrefix: "Could not start program" });
  }

  function onToggleMotors() {
    const next = robotState?.controller === "motoron" ? "motoroff" : "motoron";
    if (next === "motoron" && !confirm("Turn controller motors ON?")) return;
    runControl((task) => api.robotMotors(next, task), {
      okMsg: next === "motoron" ? "Motors turned ON" : "Motors turned OFF",
      errPrefix: "Motors command failed",
      okType: next === "motoron" ? "ok" : "info",
    });
  }

  function init() {
    $("connect-form").addEventListener("submit", onConnectSubmit);
    $("btn-discover-scan")?.addEventListener("click", scanControllers);
    $("btn-connect-virtual")?.addEventListener("click", () => connectWith("virtual", "Default User", "robotics"));
    $("btn-connect-cancel").addEventListener("click", () => $("connect-dialog").close());
    bindMenu($("robot-pill"), $("robot-menu"), {
      onOpen: () => (connected ? true : (openConnectDialog(), false)),
    });
    $("btn-disconnect").addEventListener("click", disconnect);
    $("btn-exec-start").addEventListener("click", openStartDialog);
    $("start-form").addEventListener("submit", onConfirmStart);
    $("btn-start-cancel").addEventListener("click", () => $("start-dialog").close());
    $("btn-exec-stop").addEventListener("click", () => runControl((task) => api.robotStop(task), {
      okMsg: "Program stopped", errPrefix: "Stop failed", okType: "info", lock: false, refreshElogOnError: false,
    }));
    $("btn-exec-pp").addEventListener("click", () => runControl((task) => api.robotResetPP(task), {
      okMsg: "Program pointer set to Main", errPrefix: "Could not reset PP",
    }));
    $("btn-exec-motors").addEventListener("click", onToggleMotors);
    $("speed-slider").addEventListener("input", (e) => { speedDragging = true; $("speed-val").textContent = `${e.target.value}%`; });
    $("speed-slider").addEventListener("change", (e) => {
      speedDragging = false;
      const val = Number(e.target.value);
      runControl((task) => api.robotSpeed(val, task), {
        okMsg: `Speed override: ${val}%`, errPrefix: `Could not set speed to ${val}%`, lock: false, refreshElogOnError: false,
      });
    });
    renderPill();
    renderExecBar();
  }

  return {
    init,
    restoreSession,
    openConnectDialog,
    pollState,
    patchState,
    disconnect,
    isConnected: () => connected,
    isVirtual,
    getIp: () => robotIp,
    getState: () => robotState,
  };
}
