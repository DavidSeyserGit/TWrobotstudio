"""VMware lifecycle operations and RWS readiness for the desktop bundle."""

from __future__ import annotations

import socket
import threading
import time

from backend.vm_config import load_config, save_config
from backend.vmware import VMwareDriver, VMwareError

_LOCK = threading.RLock()


def _endpoint(config: dict) -> str:
    host = config["rws_host"]
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{host}:{config['rws_port']}"


def _probe(config: dict, timeout: float = 1.0) -> bool:
    host = config["rws_host"]
    if host in {"0.0.0.0", "::", ""}:
        host = "127.0.0.1"
    try:
        with socket.create_connection((host.strip("[]"), int(config["rws_port"])), timeout=timeout):
            return True
    except (OSError, ValueError):
        return False


def _wait_until_ready(config: dict) -> bool:
    deadline = time.monotonic() + int(config["start_timeout"])
    while time.monotonic() < deadline:
        if _probe(config):
            return True
        time.sleep(1)
    return _probe(config)


def get_status() -> dict:
    config = load_config()
    with _LOCK:
        vm = VMwareDriver(config).status()
    ready = _probe(config, timeout=0.5) if vm["state"] == "running" else False
    return {
        "ok": True,
        "config": config,
        "vm": vm,
        "rws": {
            "host": config["rws_host"],
            "port": config["rws_port"],
            "endpoint": _endpoint(config),
            "ready": ready,
        },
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
        vm = VMwareDriver(config).start()
    ready = _wait_until_ready(config) if vm["state"] == "running" else False
    result = get_status()
    result["rws"]["ready"] = ready
    if not ready:
        result["warning"] = (
            f"VM is running, but RWS is not reachable at {_endpoint(config)} yet. "
            "Check VMware networking, the ABB VC, and license-server enrollment."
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
