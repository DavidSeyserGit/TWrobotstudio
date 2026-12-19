/** VMware ABB VC setup, preflight diagnostics, headless lifecycle, and RWS handoff. */

import { api } from "./api.js";
import { $, escapeHtml, toast } from "./ui.js";

const POLL_MS = 2500;
const BADGE_TEXT = { ok: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP" };

export function createVmControl({ onConnect }) {
  let dialog = null;
  let latest = null;
  let diagReport = null;
  let timer = null;
  let busy = false;

  function build() {
    if (dialog) return;
    dialog = document.createElement("dialog");
    dialog.id = "vm-dialog";
    dialog.className = "dialog vm-dialog";
    dialog.innerHTML = `
      <form id="vm-form">
        <h2>VMware ABB Virtual Controller</h2>
        <p class="vm-intro">Start a licensed Windows ABB image headlessly. ABB RobotWare and domain license-server enrollment run inside the Windows guest.</p>
        <div class="vm-grid">
          <label class="vm-wide">Windows VM (.vmx)
            <span class="vm-input-row">
              <input id="vm-vmx" type="text" placeholder="/path/to/ABB VC.vmwarevm/ABB VC.vmx" autocomplete="off">
              <button type="button" class="tool-btn" id="vm-discover">Auto-discover</button>
              <button type="button" class="tool-btn hidden" id="vm-browse-vmx">Browse…</button>
            </span>
          </label>
          <div id="vm-found-list" class="discover-list vm-wide hidden"></div>
          <label class="vm-wide">vmrun path (optional; auto-detected) <input id="vm-vmrun" type="text" placeholder="/Applications/VMware Fusion.app/Contents/Public/vmrun" autocomplete="off"></label>
          <label>VMware type <select id="vm-type"><option value="auto">Auto</option><option value="fusion">Fusion</option><option value="ws">Workstation</option><option value="player">Player</option></select></label>
          <label>RWS port <input id="vm-port" type="number" min="1" max="65535" value="80"></label>
          <label class="vm-wide">RWS host or guest IP (127.0.0.1 auto-falls back to VMware Tools guest IP) <input id="vm-host" type="text" value="127.0.0.1" autocomplete="off"></label>
          <label class="vm-wide">Domain license server (host, host:port, or port@host) <input id="vm-license" type="text" placeholder="lic.uni.edu or 27000@lic.uni.edu" autocomplete="off"></label>
          <label>Start timeout (seconds) <input id="vm-timeout" type="number" min="5" max="600" value="120"></label>
          <div class="vm-checks vm-wide">
            <label><input id="vm-auto-start" type="checkbox"> Start VM when RWS Studio launches</label>
            <label><input id="vm-stop-exit" type="checkbox"> Stop VM when RWS Studio exits</label>
          </div>
        </div>
        <p class="vm-license-note">Use <strong>Test setup</strong> to check VMware architecture compatibility, campus DNS/license-server reachability, guest IP discovery, and genuine ABB RWS login.</p>
        <div id="vm-status" class="vm-status">Not checked</div>
        <div id="vm-diag" class="vm-diag hidden"></div>
        <p id="vm-error" class="dialog-error hidden"></p>
        <div class="dialog-actions vm-actions">
          <button type="button" class="tool-btn" id="vm-close">Close</button>
          <button type="button" class="tool-btn" id="vm-diagnose">Test setup</button>
          <button type="button" class="tool-btn" id="vm-save">Save settings</button>
          <button type="button" class="tool-btn danger" id="vm-stop">Stop VM</button>
          <button type="button" class="tool-btn primary" id="vm-start">Start VM</button>
          <button type="button" class="tool-btn primary" id="vm-connect" disabled>Connect to controller</button>
        </div>
      </form>`;
    document.body.appendChild(dialog);
    $("vm-close").addEventListener("click", () => dialog.close());
    $("vm-discover").addEventListener("click", () => discoverVms({ autoFill: true, notify: true }));
    $("vm-browse-vmx").addEventListener("click", async () => {
      const picked = await window.pywebview?.api?.pick_vmx_file?.();
      if (picked) $("vm-vmx").value = picked;
    });
    $("vm-diagnose").addEventListener("click", () => diagnose());
    $("vm-save").addEventListener("click", () => save());
    $("vm-start").addEventListener("click", () => start());
    $("vm-stop").addEventListener("click", () => stop());
    $("vm-connect").addEventListener("click", connect);
    $("vm-form").addEventListener("submit", (event) => event.preventDefault());
    dialog.addEventListener("close", () => { clearInterval(timer); timer = null; });
  }

  function showError(message) {
    const node = $("vm-error");
    node.textContent = message || "";
    node.classList.toggle("hidden", !message);
  }

  function fillForm(config) {
    const values = {
      "vm-vmx": config.vmx_path,
      "vm-vmrun": config.vmrun_path,
      "vm-type": config.vm_type,
      "vm-host": config.rws_host,
      "vm-port": config.rws_port,
      "vm-license": config.license_server,
      "vm-timeout": config.start_timeout,
    };
    Object.entries(values).forEach(([id, value]) => { $(id).value = value ?? ""; });
    $("vm-auto-start").checked = Boolean(config.auto_start);
    $("vm-stop-exit").checked = Boolean(config.stop_on_exit);
  }

  function formConfig() {
    return {
      vmx_path: $("vm-vmx").value.trim(),
      vmrun_path: $("vm-vmrun").value.trim(),
      vm_type: $("vm-type").value,
      rws_host: $("vm-host").value.trim(),
      rws_port: Number($("vm-port").value),
      license_server: $("vm-license").value.trim(),
      start_timeout: Number($("vm-timeout").value),
      auto_start: $("vm-auto-start").checked,
      stop_on_exit: $("vm-stop-exit").checked,
    };
  }

  function renderDiagnostics() {
    const box = $("vm-diag");
    if (!diagReport?.checks?.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = diagReport.checks.map((item) => {
      const st = item.status || "skip";
      const hint = item.hint ? `<div class="vm-diag-hint">${escapeHtml(item.hint)}</div>` : "";
      return `<div class="vm-diag-item" data-status="${escapeHtml(st)}">
        <div class="vm-diag-head">
          <span class="vm-diag-badge" data-status="${escapeHtml(st)}">${BADGE_TEXT[st] || st.toUpperCase()}</span>
          <strong>${escapeHtml(item.label)}</strong>
        </div>
        <div class="vm-diag-detail">${escapeHtml(item.detail || "")}</div>
        ${hint}
      </div>`;
    }).join("");
  }

  function activeEndpoint() {
    if (latest?.rws?.ready) return latest.rws.endpoint;
    if (diagReport?.ready_to_connect) return diagReport.endpoint;
    return "";
  }

  function render() {
    if (!latest) return;
    const state = latest.vm?.state || "unknown";
    const guestIp = latest.vm?.guest_ip || latest.rws?.discovered_guest_ip || "";
    const ready = Boolean(latest.rws?.ready || diagReport?.ready_to_connect);
    const endpoint = activeEndpoint() || latest.rws?.endpoint || "—";
    const guestNote = guestIp ? ` · Guest IP: ${guestIp}` : "";
    $("vm-status").textContent = `VM: ${state}${guestNote} · RWS ${endpoint}: ${ready ? "ready" : "not ready"}`;
    $("vm-status").dataset.state = state;
    $("vm-start").disabled = busy || state === "running";
    $("vm-stop").disabled = busy || state !== "running";
    $("vm-save").disabled = busy;
    $("vm-diagnose").disabled = busy;
    $("vm-connect").disabled = busy || !ready;
    if (latest.warning) showError(latest.warning);
  }

  async function refresh(fill = false) {
    try {
      const res = await api.vmStatus();
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      latest = res.data;
      if (fill) fillForm(latest.config || {});
      showError(latest.warning || "");
      render();
    } catch (error) {
      showError(error.message || "Could not read VM status");
    }
  }

  async function diagnose() {
    if (busy) return;
    busy = true; render(); showError("");
    try {
      const res = await api.vmDiagnose({ config: formConfig() });
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      diagReport = res.data;
      renderDiagnostics();
      if (diagReport.discovered_guest_ip && $("vm-host").value.trim() === "127.0.0.1" && diagReport.ready_to_connect) {
        const hostOnly = String(diagReport.endpoint || "").replace(/:\d+$/, "");
        if (hostOnly) $("vm-host").value = hostOnly;
      }
      toast(
        diagReport.ok ? "Preflight checks passed" : "Preflight found setup issues",
        { type: diagReport.ok ? "ok" : "error", timeout: 2600 },
      );
    } catch (error) {
      showError(error.message || "Preflight check failed");
    } finally {
      busy = false; render();
    }
  }

  async function save() {
    if (busy) return false;
    busy = true; render(); showError("");
    try {
      const res = await api.vmConfig(formConfig());
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      latest = res.data;
      fillForm(latest.config || {});
      render();
      toast("VM settings saved", { type: "ok", timeout: 1800 });
      return true;
    } catch (error) {
      showError(error.message || "Could not save VM settings");
      return false;
    } finally {
      busy = false; render();
    }
  }

  async function start() {
    if (busy || !(await save())) return;
    busy = true; render(); showError("");
    try {
      const res = await api.vmStart();
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      latest = res.data;
      render();
      if (latest.warning) toast("VM started; RWS is not ready yet", { type: "error", hint: latest.warning });
      else toast("VMware ABB VC is running", { type: "ok" });
      refresh();
    } catch (error) {
      showError(error.message || "Could not start VM");
    } finally {
      busy = false; render();
    }
  }

  async function stop() {
    if (busy || !confirm("Stop the VMware ABB virtual machine?")) return;
    busy = true; render(); showError("");
    try {
      const res = await api.vmStop();
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      latest = res.data; render();
      toast("VM stop requested", { type: "info" });
    } catch (error) {
      showError(error.message || "Could not stop VM");
    } finally {
      busy = false; render();
    }
  }

  function connect() {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    dialog.close();
    onConnect?.(endpoint);
  }

  async function discoverVms({ autoFill = false, notify = false } = {}) {
    const box = $("vm-found-list");
    if (!box) return;
    $("vm-discover").disabled = true;
    try {
      const res = await api.vmDiscover();
      if (!res.ok) throw new Error(res.data.error || `HTTP ${res.status}`);
      const { vmrun_path: vmrun, vms = [], recommended } = res.data;
      if (vmrun && !$("vm-vmrun").value.trim()) $("vm-vmrun").value = vmrun;
      if (autoFill && recommended && !$("vm-vmx").value.trim()) {
        $("vm-vmx").value = recommended.vmx_path;
        if (recommended.rws_ready) {
          $("vm-host").value = recommended.rws_host;
          $("vm-port").value = recommended.rws_port;
        }
      }
      if (!vms.length) {
        box.classList.toggle("hidden", !notify);
        if (notify) box.innerHTML = '<div class="discover-empty">No local .vmx images found in standard VMware folders.</div>';
        return;
      }
      box.classList.remove("hidden");
      box.innerHTML = vms.map((vm, i) => {
        const badges = [
          vm.running ? "RUNNING" : "STOPPED",
          vm.guest_os || vm.guest_arch,
          !vm.compatible ? "ARCH MISMATCH" : "",
          vm.rws_ready ? `RWS ${vm.rws_host}:${vm.rws_port}` : (vm.guest_ip ? `IP ${vm.guest_ip}` : ""),
        ].filter(Boolean);
        return `<div class="discover-row" data-idx="${i}">
          <div class="discover-main">
            <div class="discover-title"><strong>${escapeHtml(vm.name)}</strong> ${badges.map((b) => `<span class="discover-badge">${escapeHtml(b)}</span>`).join(" ")}</div>
            <div class="discover-sub">${escapeHtml(vm.vmx_path)}</div>
          </div>
          <button type="button" class="tool-btn discover-use">Select</button>
        </div>`;
      }).join("");
      box.querySelectorAll(".discover-row").forEach((row) => {
        row.addEventListener("click", () => {
          const picked = vms[Number(row.dataset.idx)];
          if (!picked) return;
          $("vm-vmx").value = picked.vmx_path;
          if (picked.rws_ready || picked.guest_ip) $("vm-host").value = picked.rws_host;
          if (picked.rws_ready) $("vm-port").value = picked.rws_port;
          toast(`Selected ${picked.name}`, { type: "ok", timeout: 1600 });
        });
      });
    } catch (error) {
      if (notify) showError(error.message || "VM discovery failed");
    } finally {
      $("vm-discover").disabled = busy;
    }
  }

  async function open() {
    build();
    $("vm-browse-vmx")?.classList.toggle("hidden", !window.pywebview?.api?.pick_vmx_file);
    showError("");
    dialog.showModal();
    await refresh(true);
    discoverVms({ autoFill: !$("vm-vmx").value.trim(), notify: false });
    clearInterval(timer);
    timer = setInterval(() => { if (!busy) refresh(); }, POLL_MS);
  }

  function init() {
    build();
    $("btn-connect-vmware")?.addEventListener("click", open);
  }

  return { init, open, refresh };
}
