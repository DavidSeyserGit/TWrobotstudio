"""In-process PyO3 Rust IRC5 Virtual Controller manager and RWS adapter."""

from __future__ import annotations

import json
import sys
import threading
from pathlib import Path

from backend.paths import programs_dir, resource_root

PROJECT_ROOT = resource_root()
BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

try:
    import irc5_vc  # type: ignore[import-not-found]
except ImportError:
    irc5_vc = None

_LOCK = threading.Lock()
_VC_INSTANCE = None


def is_virtual_ip(ip: str | None) -> bool:
    if not ip:
        return False
    low = ip.strip().lower()
    return low == "virtual" or low.startswith("virtual:") or low.startswith("virtual://")


def _model_from_ip(ip: str | None) -> str:
    if not ip:
        return "IRB_2400_16"
    low = ip.strip()
    for prefix in ("virtual://", "virtual:"):
        if low.lower().startswith(prefix):
            rest = low[len(prefix):].strip("/")
            if rest:
                return rest
    return "IRB_2400_16"


def ensure_available():
    if irc5_vc is None:
        raise RuntimeError(
            "Native Rust virtual controller (irc5_vc) is not built yet. "
            "Run: .venv/bin/python scripts/build_vc.py"
        )
    return irc5_vc


def get_vc(ip: str | None = None, model: str | None = None):
    """Return (creating lazily if needed) the embedded Rust VirtualController."""
    global _VC_INSTANCE
    mod = ensure_available()
    with _LOCK:
        if _VC_INSTANCE is None:
            chosen = model or _model_from_ip(ip)
            pdir = programs_dir()
            _VC_INSTANCE = mod.VirtualController(
                model=chosen,
                programs_dir=str(pdir) if pdir.is_dir() else None,
            )
        return _VC_INSTANCE


def reset_vc(model: str | None = None):
    """Close and recreate the virtual controller cleanly."""
    global _VC_INSTANCE
    mod = ensure_available()
    with _LOCK:
        if _VC_INSTANCE is not None:
            try:
                _VC_INSTANCE.close()
            except Exception:
                pass
            _VC_INSTANCE = None
        pdir = programs_dir()
        _VC_INSTANCE = mod.VirtualController(
            model=model or "IRB_2400_16",
            programs_dir=str(pdir) if pdir.is_dir() else None,
        )
        return _VC_INSTANCE


class VCResponse:
    """requests.Response-compatible wrapper returned by in-process irc5_vc RWS calls."""

    def __init__(self, status_code: int, headers: dict[str, str], content: bytes):
        self.status_code = int(status_code)
        self.headers = dict(headers)
        self.content = bytes(content)

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", errors="replace")

    def json(self):
        return json.loads(self.text)


def dispatch_rws(method: str, path: str, ip: str | None = None, *, data=None, headers=None) -> VCResponse:
    vc = get_vc(ip=ip)
    if data is None:
        body = b""
    elif isinstance(data, bytes):
        body = data
    elif isinstance(data, str):
        body = data.encode("utf-8")
    else:
        body = bytes(data)
    hdrs = {str(k): str(v) for k, v in (headers or {}).items()}
    status, resp_headers, resp_body = vc.request(method, path, body, hdrs)
    return VCResponse(status, resp_headers, resp_body)


def binary_size_kb() -> float | None:
    for root in (BACKEND_DIR, PROJECT_ROOT):
        for name in ("irc5_vc.so", "irc5_vc.pyd", "irc5_vc.dll"):
            p = root / name
            if p.is_file():
                return round(p.stat().st_size / 1024.0, 1)
    return None


def vc_info() -> dict:
    if irc5_vc is None:
        return {"available": False, "error": "Run .venv/bin/python scripts/build_vc.py"}
    vc = get_vc()
    return {
        "available": True,
        "version": irc5_vc.version(),
        "binarySizeKb": binary_size_kb(),
        "models": irc5_vc.models(),
        "telemetry": json.loads(vc.live_telemetry()),
    }


def vc_telemetry() -> dict:
    return json.loads(get_vc().live_telemetry())


def vc_set_opmode(mode: str) -> dict:
    vc = get_vc()
    vc.set_opmode(mode)
    return json.loads(vc.live_telemetry())


def vc_set_safety(state: str) -> dict:
    vc = get_vc()
    vc.set_safety(state)
    return json.loads(vc.live_telemetry())


def vc_set_input(name: str, value: float) -> dict:
    vc = get_vc()
    vc.set_input_signal(name, float(value))
    return {"ok": True, "name": name, "value": float(value)}


def vc_jog(mode: str, deltas: list[float]) -> dict:
    if len(deltas) != 6:
        raise ValueError("deltas must have 6 numeric elements")
    vc = get_vc()
    joints = vc.jog(mode, [float(x) for x in deltas])
    return {"ok": True, "joints": list(joints), "telemetry": json.loads(vc.live_telemetry())}


def vc_set_model(model_id: str) -> dict:
    vc = get_vc()
    resolved = vc.set_model(model_id)
    return {"ok": True, "model": resolved, "telemetry": json.loads(vc.live_telemetry())}


def vc_set_time_scale(scale: float) -> dict:
    vc = get_vc()
    actual = vc.set_time_scale(float(scale))
    return {"ok": True, "timeScale": actual}


def vc_export_snapshot() -> bytes:
    return bytes(get_vc().export_snapshot())


def vc_import_snapshot(data: bytes) -> dict:
    vc = get_vc()
    vc.import_snapshot(bytes(data))
    return {"ok": True, "size": len(data), "telemetry": json.loads(vc.live_telemetry())}
