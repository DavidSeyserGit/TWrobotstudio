"""VMware lifecycle operations and RWS readiness for the desktop bundle."""

from __future__ import annotations

import threading
import time

from backend.rws_client import probe_rws_endpoint
from backend.vm_config import load_config, save_config
from backend.vmware import VMwareDriver, VMwareError

_LOCK = threading.RLock()
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "0.0.0.0", "::", ""}


def _endpoint(host: str, port: int) -> str:
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{host}:{port}"


def _probe(config: dict, timeout: float = 1.0, host: str | None = None) -> bool:
    target = (host if host is not None else config["rws_host"]).strip()
    if target in {"0.0.0.0", "::", ""}:
        target = "127.0.0.1"
    info = probe_rws_endpoint(target, int(config["rws_port"]), timeout=timeout)
    return bool(info.get("is_rws"))


def _resolve_rws(config: dict, vm: dict, timeout: float = 0.7) -> dict:
    configured = config["rws_host"]
    port = int(config["rws_port"])
    guest_ip = vm.get("guest_ip") or ""
    if vm.get("state") != "running":
        return {
            "host": configured,
            "port": port,
            "endpoint": _endpoint(configured, port),
            "ready": False,
            "discovered_guest_ip": guest_ip,
        }
    if _probe(config, timeout=timeout, host=configured):
        return {
            "host": configured,
            "port": port,
            "endpoint": _endpoint(configured, port),
            "ready": True,
            "discovered_guest_ip": guest_ip,
        }
    if configured.lower() in _LOOPBACK_HOSTS and guest_ip and _probe(config, timeout=timeout, host=guest_ip):
        return {
            "host": guest_ip,
            "port": port,
            "endpoint": _endpoint(guest_ip, port),
            "ready": True,
            "discovered_guest_ip": guest_ip,
        }
    effective = guest_ip if (configured.lower() in _LOOPBACK_HOSTS and guest_ip) else configured
    return {
        "host": effective,
        "port": port,
        "endpoint": _endpoint(effective, port),
        "ready": False,
        "discovered_guest_ip": guest_ip,
    }


def _wait_until_ready(config: dict, driver: VMwareDriver | None = None) -> bool:
    deadline = time.monotonic() + int(config["start_timeout"])
    while time.monotonic() < deadline:
        if _probe(config):
            return True
        if driver and config["rws_host"].lower() in _LOOPBACK_HOSTS:
            ip = driver.guest_ip()
            if ip and _probe(config, host=ip):
                return True
        time.sleep(1)
    return _probe(config)


def get_status() -> dict:
    config = load_config()
    with _LOCK:
        vm = VMwareDriver(config).status()
    rws = _resolve_rws(config, vm, timeout=0.6)
    return {
        "ok": True,
        "config": config,
        "vm": vm,
        "rws": rws,
        "license_server_metadata_present": bool(config["license_server"]),
        "license_notice": "License-server enrollment must already be configured inside the Windows ABB image.",
    }


def update_config(patch: dict) -> dict:
    with _LOCK:
        save_config(patch)
    return get_status()


def start_vm() -> dict:
    config = load_config()
    if not config["vmx_path"]:
        raise VMwareError("Choose the Windows ABB VM's .vmx file before starting it.")
    with _LOCK:
        driver = VMwareDriver(config)
        vm = driver.start()
    ready = _wait_until_ready(config, driver=driver) if vm["state"] == "running" else False
    result = get_status()
    if ready:
        result["rws"]["ready"] = True
    if not result["rws"]["ready"]:
        result["warning"] = (
            f"VM is running, but ABB RWS is not reachable at {result['rws']['endpoint']} yet. "
            "Run 'Test setup' for step-by-step diagnostics."
        )
    return result


def stop_vm() -> dict:
    config = load_config()
    with _LOCK:
        VMwareDriver(config).stop()
    return get_status()


def launcher_startup() -> None:
    """Best-effort opt-in VM start; never prevents the native UI from opening."""
    config = load_config()
    if config["auto_start"] and config["vmx_path"]:
        start_vm()


def launcher_shutdown() -> None:
    config = load_config()
    if config["stop_on_exit"] and config["vmx_path"]:
        stop_vm()
