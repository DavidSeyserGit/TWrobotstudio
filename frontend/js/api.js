/**
 * API client for the backend.
 *
 * The session id is persisted in localStorage so a page reload keeps the
 * backend session (and therefore the robot auth) alive.
 */

const STORAGE_KEY = "rws-session-id";

function getSessionId() {
  let id = localStorage.getItem(STORAGE_KEY);
  if (!id) {
    id = Math.random().toString(36).slice(2);
    localStorage.setItem(STORAGE_KEY, id);
  }
  return id;
}

export function clearSessionId() {
  localStorage.removeItem(STORAGE_KEY);
}

const sessionId = getSessionId();
const JSON_HEADERS = {
  "Content-Type": "application/json",
  "X-Session-Id": sessionId,
};

async function request(method, path, body = null) {
  const options = { method, headers: JSON_HEADERS };
  if (body !== null) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(path, options);
  const text = await response.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }

  return { ok: response.ok, status: response.status, data };
}

async function requestText(method, path) {
  const response = await fetch(path, { method, headers: JSON_HEADERS });
  const text = await response.text();

  let data = {};
  if (!response.ok) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text || `HTTP ${response.status}` };
    }
  }

  return { ok: response.ok, status: response.status, data, text, headers: response.headers };
}

async function sendText(method, path, text) {
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Session-Id": sessionId,
  };
  const response = await fetch(path, { method, headers, body: text });
  const responseText = await response.text();

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    data = { raw: responseText };
  }

  return { ok: response.ok, status: response.status, data };
}

export const api = {
  me: () => request("GET", "/api/me"),
  connect: (ip) => request("POST", "/api/connect", { ip }),
  login: (username, password) => request("POST", "/api/login", { username, password }),
  logout: () => request("POST", "/api/logout", {}),
  tasks: () => request("GET", "/api/rapid/tasks"),
  robotState: (task = "T_ROB1") => request("GET", `/api/robot/state?task=${encodeURIComponent(task)}`),
  module: (task, module) => requestText("GET", `/api/rapid/module?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`),
  sendModule: (task, module, content, ppMain = true) => sendText("POST", `/api/rapid/push?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}&pp=${ppMain ? "main" : "keep"}`, content),
  saveModule: (task, module, content) => sendText("PUT", `/api/rapid/module?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`, content),
  listDrafts: () => request("GET", "/api/drafts"),
  draft: (task, module) => requestText("GET", `/api/draft?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`),
  draftDiff: (task, module) => requestText("GET", `/api/draft/diff?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`),
  getFile: (path) => request("GET", `/api/file?path=${encodeURIComponent(path)}`),
};
