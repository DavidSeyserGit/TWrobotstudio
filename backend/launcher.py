"""Small localhost web-server launcher used by the frozen desktop bundle."""

from __future__ import annotations

import os
import threading
import webbrowser

from werkzeug.serving import make_server

from backend.app import create_app


def _enabled(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "on"}


def _display_host(host: str) -> str:
    if host in {"0.0.0.0", "::", ""}:
        return "127.0.0.1"
    return f"[{host}]" if ":" in host and not host.startswith("[") else host


def _log(message: str) -> None:
    try:
        print(message, flush=True)
    except (AttributeError, OSError):
        pass


def _vm_hook(name: str) -> None:
    try:
        from backend import vm_service
        getattr(vm_service, name)()
    except Exception as exc:
        _log(f"VM {name} skipped: {exc}")


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "0"))
    server = make_server(host, port, create_app(), threaded=True)
    url = f"http://{_display_host(host)}:{server.server_port}"
    thread = threading.Thread(target=server.serve_forever, name="rws-studio-http", daemon=True)
    thread.start()
    threading.Thread(target=_vm_hook, args=("launcher_startup",), name="rws-studio-vm", daemon=True).start()
    _log(f"RWS Studio is available at {url}")
    if not _enabled(os.environ.get("RWS_STUDIO_NO_BROWSER")):
        try:
            webbrowser.open(url)
        except Exception as exc:
            _log(f"Could not open a browser automatically: {exc}")
    try:
        while thread.is_alive():
            thread.join(timeout=1)
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()
        _vm_hook("launcher_shutdown")
