"""Small localhost web-server launcher with native desktop window support."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import urllib.request
import webbrowser

from werkzeug.serving import make_server

from backend.app import create_app
from backend.desktop_window import close_desktop_windows, open_desktop_window

PREFERRED_PORTS = (8080, 18080, 0)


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


def _port_listening(host: str, port: int) -> bool:
    if port <= 0:
        return False
    target = _display_host(host).strip("[]")
    try:
        with socket.create_connection((target, port), timeout=0.25):
            return True
    except OSError:
        return False


def _is_rws_studio_running(host: str, port: int) -> bool:
    if port <= 0:
        return False
    url = f"http://{_display_host(host)}:{port}/api/vm/status"
    try:
        with urllib.request.urlopen(url, timeout=0.4) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            return isinstance(data, dict) and "discovered_guest_ip" in (data.get("rws") or {})
    except Exception:
        return False


def _bind_server(host: str, app):
    raw_port = os.environ.get("PORT", "").strip()
    if raw_port:
        return make_server(host, int(raw_port), app, threaded=True), False
    for port in PREFERRED_PORTS:
        if port and _port_listening(host, port):
            if _is_rws_studio_running(host, port):
                return f"http://{_display_host(host)}:{port}", True
            continue
        try:
            return make_server(host, port, app, threaded=True), False
        except OSError:
            continue
    return make_server(host, 0, app, threaded=True), False


def _focus_existing_or_open(url: str, browser_mode: bool, headless: bool) -> None:
    if headless:
        return
    if browser_mode:
        try:
            webbrowser.open(url)
        except Exception:
            pass
        return
    if sys.platform == "darwin":
        subprocess.run(
            ["osascript", "-e", 'tell application id "studio.rws.desktop" to activate'],
            capture_output=True,
            check=False,
        )


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    headless = _enabled(os.environ.get("RWS_STUDIO_NO_BROWSER")) or _enabled(os.environ.get("RWS_STUDIO_HEADLESS"))
    browser_mode = _enabled(os.environ.get("RWS_STUDIO_BROWSER"))

    bound, reused = _bind_server(host, create_app())
    if reused:
        _log(f"RWS Studio is already running at {bound}")
        _focus_existing_or_open(bound, browser_mode, headless)
        return

    server = bound
    url = f"http://{_display_host(host)}:{server.server_port}"
    stop_event = threading.Event()

    def _handle_stop(*_):
        stop_event.set()
        close_desktop_windows()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _handle_stop)
        except (ValueError, OSError):
            pass

    thread = threading.Thread(target=server.serve_forever, name="rws-studio-http", daemon=True)
    thread.start()
    threading.Thread(target=_vm_hook, args=("launcher_startup",), name="rws-studio-vm", daemon=True).start()
    _log(f"RWS Studio is available at {url}")

    try:
        if not headless and not browser_mode and open_desktop_window(url):
            return
        if not headless:
            try:
                webbrowser.open(url)
            except Exception as exc:
                _log(f"Could not open a browser automatically: {exc}")
        while thread.is_alive() and not stop_event.is_set():
            stop_event.wait(timeout=1.0)
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()
        _vm_hook("launcher_shutdown")
