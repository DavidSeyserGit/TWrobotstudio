/**
 * Small UI helpers.
 */

export const $ = (id) => document.getElementById(id);

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape text for safe insertion into innerHTML. */
export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/**
 * Short notification in the bottom-right corner.
 * type: "ok" | "error" | "info". Errors stay until closed; others fade out.
 */
export function toast(message, { type = "info", hint = "", timeout } = {}) {
  const host = document.getElementById("toasts");
  if (!host) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.setAttribute("role", type === "error" ? "alert" : "status");
  el.innerHTML = `<span class="toast-close" title="Dismiss">×</span>${escapeHtml(message)}`
    + (hint ? `<div class="toast-hint">${escapeHtml(hint)}</div>` : "");
  const remove = () => el.remove();
  el.querySelector(".toast-close").addEventListener("click", remove);
  host.appendChild(el);
  const ms = timeout ?? (type === "error" ? 0 : 4500);
  if (ms > 0) setTimeout(remove, ms);
}

/**
 * Wire a button to a dropdown menu: click toggles, click outside or Escape
 * closes, clicking a menu item closes it. Returns { close }.
 */
export function bindMenu(button, menu, { closeOnItem = true, onOpen } = {}) {
  const close = () => menu.classList.add("hidden");
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = menu.classList.contains("hidden");
    document.querySelectorAll(".menu:not(.hidden)").forEach((m) => m !== menu && m.classList.add("hidden"));
    if (opening && onOpen && onOpen() === false) return;
    menu.classList.toggle("hidden", !opening);
  });
  menu.addEventListener("click", (e) => {
    if (closeOnItem && e.target.closest(".menu-item")) close();
    e.stopPropagation();
  });
  document.addEventListener("click", close);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  return { close };
}
