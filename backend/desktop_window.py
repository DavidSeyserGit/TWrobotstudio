"""Native OS desktop window (WKWebView / WebView2 / WebKitGTK) and file dialog bridge."""

from __future__ import annotations

import base64
from pathlib import Path

from backend.paths import user_data_dir

RAPID_FILTER = (
    "RAPID modules (*.mod;*.modx;*.sys;*.sysx;*.prg;*.txt)",
    "All files (*.*)",
)
VMX_FILTER = ("VMware Virtual Machine (*.vmx)", "All files (*.*)")


def _first_path(selected) -> str | None:
    if not selected:
        return None
    if isinstance(selected, str):
        return selected
    return str(selected[0]) if len(selected) > 0 else None


class DesktopBridge:
    """JS-callable native file picker/saver (`window.pywebview.api`)."""

    def __init__(self, window_getter=None):
        self._window_getter = window_getter
        self._window = None

    def bind(self, window) -> None:
        self._window = window

    @property
    def window(self):
        return self._window or (self._window_getter() if self._window_getter else None)

    def _dialog(self, mode, **kwargs):
        win = self.window
        if win is None:
            return None
        return win.create_file_dialog(mode, **kwargs)

    def pick_rapid_files(self) -> list[dict]:
        import webview

        selected = self._dialog(
            webview.FileDialog.OPEN,
            allow_multiple=True,
            file_types=RAPID_FILTER,
        )
        if not selected:
            return []
        paths = [selected] if isinstance(selected, str) else list(selected)
        out = []
        for raw in paths:
            path = Path(raw)
            try:
                content = path.read_text(encoding="utf-8", errors="replace")
                out.append({"name": path.name, "content": content, "nativePath": str(path)})
            except OSError:
                continue
        return out

    def read_local_file(self, native_path: str) -> dict:
        if not native_path:
            return {"ok": False, "reason": "no-handle"}
        path = Path(native_path)
        try:
            content = path.read_text(encoding="utf-8")
            return {"ok": True, "name": path.name, "content": content}
        except OSError as exc:
            return {"ok": False, "reason": "error", "error": str(exc)}

    def save_rapid_file(self, suggested_name: str, content: str, native_path: str = "") -> dict:
        import webview

        target_str = (native_path or "").strip()
        if not target_str:
            chosen = self._dialog(
                webview.FileDialog.SAVE,
                save_filename=suggested_name or "Module1.mod",
                file_types=RAPID_FILTER,
            )
            target_str = _first_path(chosen) or ""
            if not target_str:
                return {"ok": False, "cancelled": True}
        path = Path(target_str)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content or "", encoding="utf-8")
            return {"ok": True, "name": path.name, "nativePath": str(path), "method": "saved"}
        except OSError as exc:
            return {"ok": False, "error": str(exc)}

    def save_binary_base64(self, suggested_name: str, b64_data: str) -> dict:
        import webview

        chosen = self._dialog(
            webview.FileDialog.SAVE,
            save_filename=suggested_name or "controller.irc5vc",
        )
        target_str = _first_path(chosen) or ""
        if not target_str:
            return {"ok": False, "cancelled": True}
        path = Path(target_str)
        try:
            raw = base64.b64decode(b64_data or "")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
            return {"ok": True, "name": path.name, "nativePath": str(path)}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def pick_vmx_file(self) -> str:
        import webview

        chosen = self._dialog(
            webview.FileDialog.OPEN,
            allow_multiple=False,
            file_types=VMX_FILTER,
        )
        return _first_path(chosen) or ""


def open_desktop_window(url: str, title: str = "RWS Studio") -> bool:
    """Open RWS Studio in a native OS window; blocks until closed. Returns False if unavailable."""
    try:
        import webview
    except Exception:
        return False

    storage = user_data_dir() / "webview"
    try:
        storage.mkdir(parents=True, exist_ok=True)
        webview.settings["ALLOW_DOWNLOADS"] = True
        webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
        bridge = DesktopBridge()
        win = webview.create_window(
            title,
            url=url,
            js_api=bridge,
            width=1420,
            height=880,
            min_size=(960, 620),
            text_select=True,
            zoomable=True,
            background_color="#181c24",
        )
        bridge.bind(win)
        webview.start(private_mode=False, storage_path=str(storage))
        return True
    except Exception:
        return False


def close_desktop_windows() -> None:
    """Best-effort close of any active native windows on SIGTERM/SIGINT."""
    try:
        import webview
        for win in list(getattr(webview, "windows", ())):
            try:
                win.destroy()
            except Exception:
                pass
    except Exception:
        pass
