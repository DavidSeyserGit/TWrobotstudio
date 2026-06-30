/**
 * Small UI helpers.
 */

export const $ = (id) => document.getElementById(id);

export function show(element, type, message) {
  element.textContent = message;
  element.className = `status ${type}`;
  element.classList.remove("hidden");
}

export function hide(element) {
  element.classList.add("hidden");
}

export function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}
