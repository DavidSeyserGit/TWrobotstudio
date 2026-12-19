"""End-to-end preflight diagnostics for student VMware + ABB license-server setups."""

from __future__ import annotations

import platform
import socket
import urllib.parse
from pathlib import Path

from backend.rws_client import probe_rws_endpoint
from backend.vm_config import DEFAULTS, load_config, validate
from backend.vmware import VMwareDriver, find_vmrun, inspect_vmx_arch

COMMON_LICENSE_PORTS = (
    (27000, "FlexNet / lmgrd"),
    (5093, "Sentinel RMS"),
    (443, "HTTPS / ABB CLS"),
    (80, "HTTP"),
)
_LOOPBACK = {"127.0.0.1", "localhost", "::1", "0.0.0.0", "::", ""}


def _host_arch() -> str:
    machine = platform.machine().lower()
    if machine in {"arm64", "aarch64"}:
        return "arm64"
    if machine in {"x86_64", "amd64", "x64"}:
        return "x86_64"
    return machine or "unknown"


def parse_license_target(raw: str) -> tuple[str, int | None]:
    """Parse 'host', 'host:port', 'port@host', or 'https://host[:port]'."""
    text = (raw or "").strip()
    if not text:
        return "", None
    if "://" in text:
        parsed = urllib.parse.urlparse(text)
        return (parsed.hostname or "").strip(), parsed.port
    if "@" in text:
        left, right = text.split("@", 1)
        if left.isdigit() and right.strip():
            return right.strip(), int(left)
    if text.count(":") == 1:
        host, maybe_port = text.rsplit(":", 1)
        if maybe_port.isdigit():
            return host.strip(), int(maybe_port)
    return text.strip("[]"), None


def _tcp_open(host: str, port: int, timeout: float = 1.2) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def _check_license_server(raw: str) -> dict:
    host, explicit_port = parse_license_target(raw)
    if not host:
        return {
            "id": "license_server",
            "label": "Domain license server",
            "status": "skip",
            "detail": "No domain license server configured.",
            "hint": "Enter your domain license server (e.g. lic.uni.edu or 27000@lic.uni.edu) to test DNS and VPN reachability.",
        }
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        resolved_ip = infos[0][4][0] if infos else host
    except OSError as exc:
        return {
            "id": "license_server",
            "label": "Domain license server",
            "status": "fail",
            "detail": f"DNS lookup failed for '{host}' ({exc}).",
            "hint": "Connect to campus Wi-Fi or university VPN so internal domain hostnames resolve.",
        }

    if explicit_port:
        if _tcp_open(host, explicit_port, timeout=1.8):
            return {
                "id": "license_server",
                "label": "Domain license server",
                "status": "ok",
                "detail": f"Resolved {host} ({resolved_ip}) and reached TCP port {explicit_port}.",
            }
        if explicit_port == 5093:
            return {
                "id": "license_server",
                "label": "Domain license server",
                "status": "warn",
                "detail": f"Resolved {host} ({resolved_ip}); TCP 5093 did not answer (Sentinel RMS commonly uses UDP 5093).",
                "hint": "Verify license checkout inside the Windows VM with scripts/windows_abb_guest_setup.ps1.",
            }
        return {
            "id": "license_server",
            "label": "Domain license server",
            "status": "fail",
            "detail": f"Resolved {host} ({resolved_ip}), but TCP port {explicit_port} was unreachable.",
            "hint": "Check campus VPN or firewall access to the license server port.",
        }

    for port, label in COMMON_LICENSE_PORTS:
        if _tcp_open(host, port, timeout=0.9):
            return {
                "id": "license_server",
                "label": "Domain license server",
                "status": "ok",
                "detail": f"Resolved {host} ({resolved_ip}) and reached TCP port {port} ({label}).",
            }
    return {
        "id": "license_server",
        "label": "Domain license server",
        "status": "warn",
        "detail": f"Resolved {host} ({resolved_ip}), but standard TCP ports (27000, 5093, 443) did not accept a TCP connection.",
        "hint": "If your ABB server uses Sentinel RMS UDP 5093 or a custom port (enter port@host or host:port), verify checkout inside Windows with scripts/windows_abb_guest_setup.ps1.",
    }


def _check_vmware_and_vmx(config: dict, host_arch: str) -> list[dict]:
    checks = []
    vmrun = find_vmrun(config["vmrun_path"])
    external_only = not config["vmx_path"] and config["rws_host"].lower() not in _LOOPBACK
    if vmrun:
        checks.append({
            "id": "vmware",
            "label": "VMware vmrun CLI",
            "status": "ok",
            "detail": f"Found {vmrun} (mode: {config['vm_type']}).",
        })
    else:
        checks.append({
            "id": "vmware",
            "label": "VMware vmrun CLI",
            "status": "skip" if external_only else "fail",
            "detail": "VMware vmrun was not found on this machine.",
            "hint": (
                "Not required when connecting to an external Windows VC IP."
                if external_only
                else "Install VMware Fusion (macOS) or VMware Workstation/Player (Linux/Windows), or use Built-in Virtual IRC5."
            ),
        })

    vmx_str = config["vmx_path"]
    if not vmx_str:
        checks.append({
            "id": "vmx_arch",
            "label": "Windows VM image (.vmx)",
            "status": "skip" if external_only else "warn",
            "detail": "No local .vmx image selected.",
            "hint": "Select your licensed Windows ABB .vmx file, or enter a running Windows VC IP in 'RWS host or guest IP'.",
        })
        return checks

    vmx_path = Path(vmx_str)
    if not vmx_path.is_file():
        checks.append({
            "id": "vmx_arch",
            "label": "Windows VM image (.vmx)",
            "status": "fail",
            "detail": f".vmx file does not exist: {vmx_path}",
        })
        return checks

    meta = inspect_vmx_arch(vmx_path)
    guest_os, guest_arch = meta["guest_os"], meta["guest_arch"]
    if host_arch == "arm64" and guest_arch in {"x86_64", "x86"}:
        checks.append({
            "id": "vmx_arch",
            "label": "Windows VM image (.vmx)",
            "status": "fail",
            "detail": f"Architecture mismatch: {vmx_path.name} targets {guest_os} ({guest_arch}), but this Mac is Apple Silicon (arm64).",
            "hint": "VMware Fusion on Apple Silicon only boots ARM64 VMs (Windows 11 ARM64). Test ABB VC under Windows 11 ARM64 x64 emulation or use Built-in Virtual IRC5 on Apple Silicon.",
        })
    elif host_arch == "x86_64" and guest_arch == "arm64":
        checks.append({
            "id": "vmx_arch",
            "label": "Windows VM image (.vmx)",
            "status": "fail",
            "detail": f"Architecture mismatch: {vmx_path.name} targets {guest_os} (arm64), but this host is x86_64.",
        })
    else:
        checks.append({
            "id": "vmx_arch",
            "label": "Windows VM image (.vmx)",
            "status": "ok",
            "detail": f"Found {vmx_path.name} (guestOS: {guest_os or 'unspecified'}, host: {host_arch}).",
        })
    return checks


def run_preflight(
    overrides: dict | None = None,
    *,
    username: str = "Default User",
    password: str = "robotics",
    driver_cls=VMwareDriver,
) -> dict:
    """Run non-destructive preflight checks across VMware, DNS/license server, and ABB RWS."""
    base = load_config()
    if overrides:
        filtered = {k: v for k, v in overrides.items() if k in DEFAULTS}
        config = validate({**base, **filtered})
    else:
        config = base

    host_arch = _host_arch()
    checks = _check_vmware_and_vmx(config, host_arch)
    checks.append(_check_license_server(config["license_server"]))

    vm = driver_cls(config).status()
    guest_ip = vm.get("guest_ip") or ""
    state = vm.get("state", "unknown")
    if state == "running":
        checks.append({
            "id": "vm_network",
            "label": "VM state & guest IP",
            "status": "ok" if guest_ip else "warn",
            "detail": f"VM is running (guest IP: {guest_ip})." if guest_ip else "VM is running, but VMware Tools has not reported a guest IP.",
            "hint": "" if guest_ip else "Install VMware Tools in Windows or set 'RWS host or guest IP' manually.",
        })
    elif state == "stopped":
        checks.append({
            "id": "vm_network",
            "label": "VM state & guest IP",
            "status": "warn",
            "detail": "VM is stopped. Start the VM to test guest networking and ABB RWS.",
        })
    else:
        checks.append({
            "id": "vm_network",
            "label": "VM state & guest IP",
            "status": "skip",
            "detail": f"Local VM state is '{state}'; probing {config['rws_host']}:{config['rws_port']} directly.",
        })

    target_host = config["rws_host"]
    port = int(config["rws_port"])
    probe = probe_rws_endpoint(target_host, port, username=username, password=password, timeout=2.0)
    used_guest_ip = False
    if not probe["is_rws"] and target_host.lower() in _LOOPBACK and guest_ip:
        alt = probe_rws_endpoint(guest_ip, port, username=username, password=password, timeout=2.0)
        if alt["reachable"] or alt["is_rws"]:
            probe = alt
            target_host = guest_ip
            used_guest_ip = True

    if probe["is_rws"]:
        note = f" via auto-detected guest IP {guest_ip}" if used_guest_ip else ""
        checks.append({
            "id": "rws_http",
            "label": "ABB RWS HTTP endpoint",
            "status": "ok",
            "detail": f"ABB RWS responded at {probe['endpoint']}{note} (HTTP {probe['status_code']}).",
        })
    elif probe["reachable"]:
        srv = probe.get("server") or "non-RWS HTTP service"
        checks.append({
            "id": "rws_http",
            "label": "ABB RWS HTTP endpoint",
            "status": "fail",
            "detail": f"{probe['endpoint']} answered HTTP {probe['status_code']} ({srv}), which is not ABB RWS.",
            "hint": "Stop Windows IIS/World Wide Web Publishing Service or move ABB VC / portproxy to a free port.",
        })
    else:
        running = state == "running"
        checks.append({
            "id": "rws_http",
            "label": "ABB RWS HTTP endpoint",
            "status": "fail" if running else "warn",
            "detail": f"No HTTP response at {probe['endpoint']}" + (" while VM is running." if running else " (VM not running)."),
            "hint": (
                "Inside Windows: confirm ABB Virtual Controller is started, then run "
                "scripts/windows_abb_guest_setup.ps1 -ApplyPortProxy as Administrator to open Windows Firewall and expose 127.0.0.1 RWS."
                if running
                else "Start the VM (or verify the external Windows VC IP and firewall) and test again."
            ),
        })

    if not probe["is_rws"]:
        checks.append({
            "id": "rws_auth",
            "label": "Controller login & RobotWare boot",
            "status": "skip",
            "detail": "Skipped until ABB RWS HTTP endpoint is reachable.",
        })
    elif probe.get("authenticated"):
        ctrl = (probe.get("ctrlstate") or "unknown").lower()
        mode = probe.get("opmode") or "unknown"
        rw = probe.get("rw_version") or "RobotWare"
        name = probe.get("system_name") or "ABB VC"
        if ctrl == "sysfail":
            checks.append({
                "id": "rws_auth",
                "label": "Controller login & RobotWare boot",
                "status": "fail",
                "detail": f"Authenticated to {name} ({rw}), but controller state is SYSFAIL.",
                "hint": "Check ABB RobotStudio / Event Log in Windows — license checkout or controller startup failed.",
            })
        else:
            checks.append({
                "id": "rws_auth",
                "label": "Controller login & RobotWare boot",
                "status": "ok",
                "detail": f"Authenticated to {name} ({rw}) · mode={mode} · state={ctrl}.",
            })
    else:
        checks.append({
            "id": "rws_auth",
            "label": "Controller login & RobotWare boot",
            "status": "warn",
            "detail": f"ABB RWS is up, but Digest login for '{username}' returned HTTP {probe.get('auth_status_code', 401)}.",
            "hint": "Connect and sign in with your custom ABB UAS controller username and password.",
        })

    has_fail = any(c["status"] == "fail" for c in checks)
    return {
        "ok": not has_fail,
        "ready_to_connect": bool(probe["is_rws"]),
        "endpoint": probe["endpoint"],
        "discovered_guest_ip": guest_ip,
        "host_platform": {"system": platform.system().lower(), "arch": host_arch},
        "checks": checks,
    }
