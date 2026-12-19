/** API client for the Flask backend (persists X-Session-Id across reloads). */

const STORAGE_KEY = "rws-session-id";
const sessionId = (() => {
  let id = localStorage.getItem(STORAGE_KEY);
  if (!id) {
    id = Math.random().toString(36).slice(2);
    localStorage.setItem(STORAGE_KEY, id);
  }
  return id;
})();

export function getSessionId() {
  return sessionId;
}

export function clearSessionId() {
  localStorage.removeItem(STORAGE_KEY);
}

const enc = encodeURIComponent;

async function call(method, path, { json, text, raw = false } = {}) {
  const headers = { "X-Session-Id": sessionId };
  const opts = { method, headers };
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(json);
  } else if (text !== undefined) {
    headers["Content-Type"] = "text/plain; charset=utf-8";
    opts.body = text;
  }
  const resp = await fetch(path, opts);
  const body = await resp.text();
  let data = {};
  if (!raw || !resp.ok) {
    try { data = JSON.parse(body); }
    catch { data = raw ? { error: body || `HTTP ${resp.status}` } : { raw: body }; }
  }
  return raw
    ? { ok: resp.ok, status: resp.status, data, text: body, headers: resp.headers }
    : { ok: resp.ok, status: resp.status, data };
}

export const api = {
  me: () => call("GET", "/api/me"),
  robotDiscover: () => call("GET", "/api/robot/discover"),
  connect: (ip) => call("POST", "/api/connect", { json: { ip } }),
  login: (username, password) => call("POST", "/api/login", { json: { username, password } }),
  logout: () => call("POST", "/api/logout", { json: {} }),
  tasks: () => call("GET", "/api/rapid/tasks"),
  robotState: (task = "T_ROB1") => call("GET", `/api/robot/state?task=${enc(task)}`),
  robotPosition: (mechunit = "ROB_1") => call("GET", `/api/robot/position?mechunit=${enc(mechunit)}`),
  robotElog: (limit = 40, domain = 0) => call("GET", `/api/robot/elog?domain=${enc(domain)}&limit=${enc(limit)}`),
  robotStart: (task = "T_ROB1") => call("POST", "/api/robot/start", { json: { task } }),
  robotStop: (task = "T_ROB1") => call("POST", "/api/robot/stop", { json: { task } }),
  robotResetPP: (task = "T_ROB1") => call("POST", "/api/robot/resetpp", { json: { task } }),
  robotSpeed: (speed, task = "T_ROB1") => call("POST", "/api/robot/speed", { json: { speed, task } }),
  robotMotors: (state, task = "T_ROB1") => call("POST", "/api/robot/motors", { json: { state, task } }),
  module: (task, module) => call("GET", `/api/rapid/module?task=${enc(task)}&module=${enc(module)}`, { raw: true }),
  sendModule: (task, module, content, ppMain = true) =>
    call("POST", `/api/rapid/push?task=${enc(task)}&module=${enc(module)}&pp=${ppMain ? "main" : "keep"}`, { text: content }),
  rapidSymbols: (task = "T_ROB1", module = "", includeConst = false) =>
    call("GET", `/api/rapid/symbols?task=${enc(task)}&module=${enc(module)}&const=${includeConst ? "1" : "0"}`),
  writeRapidSymbol: (task, module, symbol, value) =>
    call("POST", "/api/rapid/symbol", { json: { task, module, symbol, value } }),
  robotCalibration: (task = "T_ROB1", module = "CalibData") =>
    call("GET", `/api/robot/calibration?task=${enc(task)}&module=${enc(module)}`),
  ioSignals: (type = "", q = "") => call("GET", `/api/io/signals?type=${enc(type)}&q=${enc(q)}`),
  setIoSignal: (name, value) => call("POST", "/api/io/signal", { json: { name, value } }),
  draft: (task, module) => call("GET", `/api/draft?task=${enc(task)}&module=${enc(module)}`, { raw: true }),
  vmStatus: () => call("GET", "/api/vm/status"),
  vmConfig: (config) => call("PUT", "/api/vm/config", { json: config }),
  vmStart: () => call("POST", "/api/vm/start", { json: {} }),
  vmStop: () => call("POST", "/api/vm/stop", { json: {} }),
  vmDiagnose: (payload = {}) => call("POST", "/api/vm/diagnose", { json: payload }),
  vmDiscover: () => call("GET", "/api/vm/discover"),
  vcInfo: () => call("GET", "/api/vc/info"),
  vcTelemetry: () => call("GET", "/api/vc/telemetry"),
  vcOpmode: (mode) => call("POST", "/api/vc/opmode", { json: { mode } }),
  vcSafety: (state) => call("POST", "/api/vc/safety", { json: { state } }),
  vcInput: (name, value) => call("POST", "/api/vc/input", { json: { name, value } }),
  vcJog: (mode, deltas) => call("POST", "/api/vc/jog", { json: { mode, deltas } }),
  vcModel: (model) => call("POST", "/api/vc/model", { json: { model } }),
  vcTimeScale: (scale) => call("POST", "/api/vc/timescale", { json: { scale } }),
  vcReset: (model) => call("POST", "/api/vc/reset", { json: model ? { model } : {} }),
  vcSnapshotUrl: () => `/api/vc/snapshot`,
  async vcExportSnapshot() {
    const resp = await fetch("/api/vc/snapshot", { headers: { "X-Session-Id": sessionId } });
    return resp.ok ? { ok: true, blob: await resp.blob() } : { ok: false, status: resp.status };
  },
  async vcImportSnapshot(buffer) {
    const resp = await fetch("/api/vc/snapshot", {
      method: "POST",
      headers: { "X-Session-Id": sessionId, "Content-Type": "application/octet-stream" },
      body: buffer,
    });
    let data = {};
    try { data = await resp.json(); } catch { /* ignore */ }
    return { ok: resp.ok, status: resp.status, data };
  },
  robotWsUrl: () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/robot/ws?sid=${enc(sessionId)}`,
  robotStreamUrl: () => `/api/robot/stream?sid=${enc(sessionId)}`,
};
