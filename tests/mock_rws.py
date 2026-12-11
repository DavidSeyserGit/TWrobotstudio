"""In-memory mock ABB IRC5 RWS HTTP server shared across API and MCP tests."""

from __future__ import annotations

import json
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent


class MockRWSState:
    """In-memory mock ABB IRC5 RWS controller state."""

    def __init__(self):
        self.opmode = "AUTO"
        self.execstate = "stopped"
        self.ctrlstate = "motoron"
        self.speedratio = 50
        self.mastership_held = False
        self.mastership_requests = 0
        self.loadmod_calls = []
        self.resetpp_calls = 0
        self.files: dict[str, bytes] = {
            "/fileservice/$HOME/MainModule.mod": (PROJECT_ROOT / "programs" / "BowlMill6Axis.mod").read_bytes(),
            "/fileservice/$HOME/CalibData.mod": (PROJECT_ROOT / "programs" / "CalibData.mod").read_bytes(),
            "/fileservice/$HOME/readme.txt": b"IRB 2400-16 lab robot\n",
        }
        self.symbols: dict[tuple[str, str, str], str] = {
            ("T_ROB1", "CalibData", "tSpindle"): "[TRUE,[[158,0,122],[0.707107,0,0.707107,0]],[8,[60,0,115],[1,0,0,0],0,0,0]]",
            ("T_ROB1", "CalibData", "wEPS"): '[FALSE,TRUE,"",[[400,900,725],[0,0,1,0]],[[0,0,0],[1,0,0,0]]]',
            ("T_ROB1", "MainModule", "nHalfCorr"): "0",
            ("T_ROB1", "MainModule", "nAirCut"): "1",
        }
        self.symbol_meta: dict[tuple[str, str, str], tuple[str, str]] = {
            ("T_ROB1", "CalibData", "tSpindle"): ("per", "tooldata"),
            ("T_ROB1", "CalibData", "wEPS"): ("per", "wobjdata"),
            ("T_ROB1", "MainModule", "nHalfCorr"): ("per", "num"),
            ("T_ROB1", "MainModule", "nAirCut"): ("per", "num"),
        }
        self.io_signals: list[dict[str, str]] = [
            {"name": "doSpindleOn", "type": "DO", "lvalue": "0", "lstate": "not simulated", "category": "Spindle", "device": "d652"},
            {"name": "doAirBlast", "type": "DO", "lvalue": "1", "lstate": "not simulated", "category": "Spindle", "device": "d652"},
            {"name": "diDoorClosed", "type": "DI", "lvalue": "1", "lstate": "not simulated", "category": "Safety", "device": "d652"},
            {"name": "aoSpindleRpm", "type": "AO", "lvalue": "12000", "lstate": "not simulated", "category": "Spindle", "device": "d652"},
        ]


def start_mock_rws_server(state: MockRWSState):
    """Start a local HTTP mock IRC5 RWS server on an ephemeral port."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def _send_json(self, payload, status=200):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_bytes(self, data: bytes, content_type="text/plain; charset=utf-8", status=200):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            path, qs = parsed.path, urllib.parse.parse_qs(parsed.query)

            simple = {
                "/rw/system": {"_title": "system", "_embedded": {"_state": [{"name": "IRB2400_Lab", "rwversion": "6.15.01"}]}},
                "/rw/panel/opmode": {"_embedded": {"_state": [{"opmode": state.opmode}]}},
                "/rw/rapid/execution": {"_embedded": {"_state": [{"ctrlexecstate": state.execstate}]}},
                "/rw/panel/ctrlstate": {"_embedded": {"_state": [{"ctrlstate": state.ctrlstate}]}},
                "/rw/panel/speedratio": {"_embedded": {"_state": [{"speedratio": str(state.speedratio)}]}},
                "/rw/iosystem/signals": {"_embedded": {"_state": list(state.io_signals)}},
                "/rw/rapid/tasks/T_ROB1/pcp": {"_embedded": {"_state": [{"_title": "progpointer", "modulename": "MainModule", "routinename": "main", "beginposition": "63,5"}]}},
                "/rw/rapid/tasks": {"_embedded": {"_state": [{"name": "T_ROB1", "type": "normal", "taskstate": "started"}, {"name": "T_FTSensor", "type": "semistatic", "taskstate": "started"}]}},
                "/rw/rapid/tasks/T_ROB1": {"_links": {"modules": {"href": "/rw/rapid/tasks/T_ROB1/modules?json=1"}}},
                "/rw/rapid/tasks/T_ROB1/modules": {"_embedded": {"_state": [{"name": "MainModule", "type": "ProgMod"}, {"name": "CalibData", "type": "ProgMod"}, {"name": "user", "type": "SysMod"}]}},
                "/rw/rapid/tasks/T_FTSensor": {"_links": {}},
                "/rw/motionsystem/mechunits/ROB_1/jointtarget": {"_embedded": {"_state": [{"j1": "90.0", "j2": "0.0", "j3": "10.0", "j4": "0.0", "j5": "-45.0", "j6": "0.0"}]}},
                "/rw/motionsystem/mechunits/ROB_1/robtarget": {"_embedded": {"_state": [{"x": "400.0", "y": "900.0", "z": "825.0", "q1": "0.0", "q2": "0.0", "q3": "1.0", "q4": "0.0", "cf1": "0", "cf4": "0", "cf6": "0", "cfx": "0"}]}},
                "/rw/elog/0": {"_embedded": {"_state": [
                    {"seqnum": "101", "code": "50050", "msgtype": "2", "title": "Position outside reach", "tstamp": "2026-12-10 T 12:00:00", "desc": "Joint out of range"},
                    {"seqnum": "102", "code": "10012", "msgtype": "1", "title": "Motors On state", "tstamp": "2026-12-10 T 12:05:00", "desc": "System entered Motors On"},
                ]}},
            }
            if path in simple:
                self._send_json(simple[path])
                return

            if path == "/rw/rapid/modules":
                task_param = (qs.get("task") or ["T_ROB1"])[0]
                mod = "FTS_Main" if task_param == "T_FTSensor" else "MainModule"
                self._send_json({"_embedded": {"_state": [{"name": mod, "type": "ProgMod"}]}})
                return

            if path.startswith("/rw/rapid/symbol/data/RAPID/"):
                parts = path[len("/rw/rapid/symbol/data/RAPID/"):].split("/")
                if len(parts) == 3 and (parts[0], parts[1], parts[2]) in state.symbols:
                    val = state.symbols[(parts[0], parts[1], parts[2])]
                    self._send_json({"_embedded": {"_state": [{"_title": parts[2], "value": val}]}})
                    return
                self._send_json({"status": {"code": "404", "msg": "symbol not found"}}, status=404)
                return

            if path == "/fileservice/$HOME/":
                if qs.get("json") == ["1"]:
                    entries = [{"_title": f.rsplit("/", 1)[-1], "href": f.rsplit("/", 1)[-1]} for f in sorted(state.files)]
                    self._send_json({"_embedded": {"_state": entries}})
                else:
                    self._send_bytes(b"<html></html>", content_type="text/html")
                return

            if path in state.files:
                self._send_bytes(state.files[path])
                return
            self._send_json({"status": {"code": "404", "msg": "not found"}}, status=404)

        def do_PUT(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            state.files[parsed.path] = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            self._send_json({"ok": True}, status=201)

        def do_POST(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            form = urllib.parse.parse_qs(self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode("utf-8", errors="replace"))
            action = (qs.get("action") or [""])[0]

            if "application/x-www-form-urlencoded" not in self.headers.get("Content-Type", ""):
                self._send_json({"status": {"code": "415", "msg": "Unsupported Media Type"}}, status=415)
                return

            if parsed.path == "/rw/mastership":
                if action == "request":
                    state.mastership_held = True
                    state.mastership_requests += 1
                    self._send_json({"ok": True}, status=204)
                    return
                if action == "release":
                    state.mastership_held = False
                    self._send_json({"ok": True}, status=204)
                    return

            if parsed.path.startswith("/rw/rapid/tasks/") and action == "loadmod":
                if not state.mastership_held:
                    self._send_json({"status": {"code": "403", "msg": "Mastership required"}}, status=403)
                    return
                state.loadmod_calls.append({"path": parsed.path, "form": form})
                self._send_json({"ok": True}, status=204)
                return

            if parsed.path == "/rw/rapid/execution":
                if action == "resetpp":
                    if not state.mastership_held:
                        self._send_json({"status": {"code": "403", "msg": "Mastership required"}}, status=403)
                        return
                    state.resetpp_calls += 1
                    self._send_json({"ok": True}, status=204)
                    return
                if action == "start":
                    state.execstate = "running"
                    self._send_json({"ok": True}, status=204)
                    return
                if action == "stop":
                    state.execstate = "stopped"
                    self._send_json({"ok": True}, status=204)
                    return

            if parsed.path == "/rw/panel/speedratio" and action == "setspeedratio":
                state.speedratio = int((form.get("speed-ratio") or ["100"])[0])
                self._send_json({"ok": True}, status=204)
                return

            if parsed.path == "/rw/panel/ctrlstate" and action == "setctrlstate":
                state.ctrlstate = (form.get("ctrl-state") or ["motoroff"])[0]
                self._send_json({"ok": True}, status=204)
                return

            if parsed.path == "/rw/rapid/symbol/search":
                blockurl = (form.get("blockurl") or ["RAPID/T_ROB1"])[0]
                items = [
                    {"name": name, "symurl": f"RAPID/{t}/{m}/{name}", "symtyp": state.symbol_meta.get((t, m, name), ("per", "num"))[0], "dattyp": state.symbol_meta.get((t, m, name), ("per", "num"))[1]}
                    for (t, m, name) in state.symbols
                    if f"RAPID/{t}/{m}/{name}".startswith(blockurl)
                ]
                self._send_json({"_embedded": {"_state": items}})
                return

            if parsed.path.startswith("/rw/rapid/symbol/data/RAPID/") and action == "set":
                if not state.mastership_held:
                    self._send_json({"status": {"code": "403", "msg": "Mastership required"}}, status=403)
                    return
                parts = parsed.path[len("/rw/rapid/symbol/data/RAPID/"):].split("/")
                if len(parts) == 3 and (parts[0], parts[1], parts[2]) in state.symbols:
                    state.symbols[(parts[0], parts[1], parts[2])] = (form.get("value") or [""])[0]
                    self._send_json({"ok": True}, status=204)
                    return
                self._send_json({"status": {"code": "404", "msg": "symbol not found"}}, status=404)
                return

            if parsed.path.startswith("/rw/iosystem/signals/") and action == "set":
                sig_name = urllib.parse.unquote(parsed.path[len("/rw/iosystem/signals/"):])
                for sig in state.io_signals:
                    if sig["name"] == sig_name:
                        sig["lvalue"] = (form.get("lvalue") or [""])[0]
                        self._send_json({"ok": True}, status=204)
                        return
                self._send_json({"status": {"code": "404", "msg": "signal not found"}}, status=404)
                return

            self._send_json({"status": {"code": "404", "msg": "unknown POST"}}, status=404)

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"127.0.0.1:{server.server_port}"
