/**
 * Push-based live robot telemetry stream backed by RWS `/subscription`
 * over RFC 6455 WebSocket (`/api/robot/ws`) with automatic SSE fallback.
 */

import { api } from "./api.js";

export function createRobotStream({ onStatePatch, onMotion, onElog, onIo, onTpWrite, onStatus }) {
  let ws = null, sse = null, active = false, retryTimer = null, wsFailed = false;

  function handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === "telemetry" && msg.data) {
      const d = msg.data;
      onStatePatch?.({
        reachable: true,
        opmode: d.opmode,
        controller: d.ctrlstate,
        execution: d.execution,
        speedratio: d.speedratio,
        pp: d.pp,
      });
      onMotion?.(d);
      if (Array.isArray(d.tp)) d.tp.forEach((t) => onTpWrite?.(t, true));
      return;
    }

    if (msg.type === "state" && msg.data) {
      onStatePatch?.(msg.data);
      return;
    }

    if (!Array.isArray(msg.events)) return;
    const patch = {};
    for (const ev of msg.events) {
      const uri = (ev.uri || "").toLowerCase();
      const d = ev.data || {};
      if (uri === "/rw/panel/opmode" && d.opmode) patch.opmode = d.opmode;
      else if (uri === "/rw/panel/ctrlstate" && d.ctrlstate) patch.controller = d.ctrlstate;
      else if (uri === "/rw/panel/speedratio" && d.speedratio !== undefined) patch.speedratio = Number(d.speedratio);
      else if (uri === "/rw/rapid/execution" && d.ctrlexecstate) patch.execution = d.ctrlexecstate;
      else if (uri.endsWith("/pcp") && d.module) patch.pp = { module: d.module, routine: d.routine, line: Number(d.line) || null };
      else if (uri.includes("/jointtarget")) onMotion?.(d);
      else if (uri.startsWith("/rw/elog")) onElog?.(d);
      else if (uri.startsWith("/rw/iosystem/signals")) onIo?.(d);
      else if (uri === "/rw/tpwrite" && d.text) onTpWrite?.(d.text, false);
    }
    if (Object.keys(patch).length) onStatePatch?.({ reachable: true, ...patch });
  }

  function connectWs() {
    if (!active) return;
    try {
      ws = new WebSocket(api.robotWsUrl());
    } catch {
      wsFailed = true;
      connectSse();
      return;
    }
    let opened = false;
    ws.addEventListener("open", () => { opened = true; wsFailed = false; onStatus?.("ws"); });
    ws.addEventListener("message", (ev) => handleMessage(ev.data));
    ws.addEventListener("error", () => { if (!opened) wsFailed = true; });
    ws.addEventListener("close", () => {
      ws = null;
      if (!active) return;
      onStatus?.("reconnecting");
      if (wsFailed) connectSse();
      else retryTimer = setTimeout(connectWs, 1500);
    });
  }

  function connectSse() {
    if (!active || sse) return;
    sse = new EventSource(api.robotStreamUrl());
    sse.addEventListener("open", () => onStatus?.("sse"));
    sse.addEventListener("message", (ev) => handleMessage(ev.data));
    sse.addEventListener("error", () => {
      if (!active) return;
      onStatus?.("reconnecting");
    });
  }

  function start() {
    stop();
    active = true;
    wsFailed = false;
    connectWs();
  }

  function stop() {
    active = false;
    clearTimeout(retryTimer);
    retryTimer = null;
    if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
    if (sse) { try { sse.close(); } catch { /* ignore */ } sse = null; }
    onStatus?.("off");
  }

  return {
    start,
    stop,
    isLive: () => Boolean((ws && ws.readyState === WebSocket.OPEN) || (sse && sse.readyState === EventSource.OPEN)),
  };
}
