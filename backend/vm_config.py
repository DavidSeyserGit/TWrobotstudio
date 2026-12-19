"""Per-user VMware and ABB VC settings; no credentials are stored here."""

from __future__ import annotations

import json
import os
from pathlib import Path

from backend.paths import user_config_dir

CONFIG_ENV = "RWS_STUDIO_VM_CONFIG"
DEFAULTS = {
    "provider": "vmware",
    "vmx_path": "",
    "vmrun_path": "",
    "vm_type": "auto",
    "rws_host": "127.0.0.1",
    "rws_port": 80,
    "license_server": "",
    "auto_start": False,
    "stop_on_exit": False,
    "start_timeout": 120,
}
ENV_FIELDS = {
    "ABB_VM_VMX": "vmx_path",
    "ABB_VMRUN": "vmrun_path",
    "ABB_VM_TYPE": "vm_type",
    "ABB_VC_HOST": "rws_host",
    "ABB_VC_PORT": "rws_port",
    "ABB_LICENSE_SERVER": "license_server",
    "ABB_VM_AUTO_START": "auto_start",
    "ABB_VM_STOP_ON_EXIT": "stop_on_exit",
    "ABB_VM_START_TIMEOUT": "start_timeout",
}
BOOL_FIELDS = {"auto_start", "stop_on_exit"}
INT_FIELDS = {"rws_port", "start_timeout"}
TEXT_FIELDS = {"provider", "vmx_path", "vmrun_path", "vm_type", "rws_host", "license_server"}


def config_path() -> Path:
    override = os.environ.get(CONFIG_ENV, "").strip()
    return Path(override).expanduser() if override else user_config_dir() / "vmware.json"


def _boolean(value, field):
    if isinstance(value, bool):
        return value
    if isinstance(value, str) and value.strip().lower() in {"1", "true", "yes", "on"}:
        return True
    if isinstance(value, str) and value.strip().lower() in {"0", "false", "no", "off", ""}:
        return False
    raise ValueError(f"{field} must be true or false")


def validate(config: dict) -> dict:
    unknown = set(config) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"Unknown VM settings: {', '.join(sorted(unknown))}")
    result = dict(DEFAULTS)
    result.update(config)
    for field in TEXT_FIELDS:
        value = result[field]
        if not isinstance(value, str):
            raise ValueError(f"{field} must be text")
        result[field] = value.strip()
    for field in BOOL_FIELDS:
        result[field] = _boolean(result[field], field)
    for field in INT_FIELDS:
        try:
            result[field] = int(result[field])
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{field} must be an integer") from exc
    if result["provider"] != "vmware":
        raise ValueError("Only the vmware provider is supported by this bundle")
    if result["vm_type"] not in {"auto", "fusion", "ws", "player"}:
        raise ValueError("vm_type must be auto, fusion, ws, or player")
    if not result["rws_host"] or "://" in result["rws_host"] or "/" in result["rws_host"] or any(
        char.isspace() for char in result["rws_host"]
    ):
        raise ValueError("rws_host must be a host name or IP address without a scheme or path")
    if not 1 <= result["rws_port"] <= 65535:
        raise ValueError("rws_port must be between 1 and 65535")
    if not 5 <= result["start_timeout"] <= 600:
        raise ValueError("start_timeout must be between 5 and 600 seconds")
    if len(result["license_server"]) > 512:
        raise ValueError("license_server is too long")
    for field in ("vmx_path", "vmrun_path"):
        if result[field]:
            result[field] = str(Path(result[field]).expanduser().resolve())
    return result


def _read_file() -> dict:
    path = config_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Could not read VM configuration {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("VM configuration must be a JSON object")
    return data


def load_config() -> dict:
    """Load file settings and apply optional environment overrides."""
    config = _read_file()
    for env_name, field in ENV_FIELDS.items():
        if env_name in os.environ:
            config[field] = os.environ[env_name]
    return validate(config)


def save_config(patch: dict) -> dict:
    """Validate and atomically save non-secret settings for the current user."""
    if not isinstance(patch, dict):
        raise ValueError("VM settings must be a JSON object")
    config = validate({**_read_file(), **patch})
    path = config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(config, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    try:
        os.chmod(temporary, 0o600)
    except OSError:
        pass
    os.replace(temporary, path)
    return load_config()
