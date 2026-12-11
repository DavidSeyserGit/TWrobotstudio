"""Tests for RWS parsers, shared robot/sim services, Flask endpoints, and the MCP server."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.app import create_app
from backend.parsers import (
    parse_elog,
    parse_jointtarget,
    parse_robtarget,
    parse_symbol_value,
)
from backend.sim_service import simulate_rapid


class MockRWSState:
    """In-memory mock ABB IRC5 RWS controller state."""

    def __init__(self):
        self.opmode = "AUTO"
        self.execstate = "stopped"
        self.ctrlstate = "motoron"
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
        }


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
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/rw/system":
                self._send_json({
                    "_title": "system",
                    "_embedded": {"_state": [{"name": "IRB2400_Lab", "rwversion": "6.15.01"}]},
                })
                return

            if path == "/rw/panel/opmode":
                self._send_json({"_embedded": {"_state": [{"opmode": state.opmode}]}})
                return

            if path == "/rw/rapid/execution":
                self._send_json({"_embedded": {"_state": [{"ctrlexecstate": state.execstate}]}})
                return

            if path == "/rw/panel/ctrlstate":
                self._send_json({"_embedded": {"_state": [{"ctrlstate": state.ctrlstate}]}})
                return

            if path == "/rw/rapid/tasks/T_ROB1/pcp":
                self._send_json({
                    "_embedded": {
                        "_state": [{
                            "_title": "progpointer",
                            "modulename": "MainModule",
                            "routinename": "main",
                            "beginposition": "63,5",
                        }]
                    }
                })
                return

            if path == "/rw/rapid/tasks":
                self._send_json({
                    "_embedded": {
                        "_state": [
                            {"name": "T_ROB1", "type": "normal", "taskstate": "started"},
                            {"name": "T_FTSensor", "type": "semistatic", "taskstate": "started"},
                        ]
                    }
                })
                return

            if path == "/rw/rapid/tasks/T_ROB1":
                self._send_json({
                    "_links": {"modules": {"href": "/rw/rapid/tasks/T_ROB1/modules?json=1"}},
                })
                return

            if path == "/rw/rapid/tasks/T_ROB1/modules":
                self._send_json({
                    "_embedded": {
                        "_state": [
                            {"name": "MainModule", "type": "ProgMod"},
                            {"name": "CalibData", "type": "ProgMod"},
                            {"name": "user", "type": "SysMod"},
                        ]
                    }
                })
                return

            if path == "/rw/rapid/tasks/T_FTSensor":
                self._send_json({"_links": {}})
                return

            if path == "/rw/rapid/modules":
                # Simulate IRC5 returning task-scoped modules when task= is given,
                # and defaulting to T_ROB1 if task= is missing.
                task_param = (qs.get("task") or ["T_ROB1"])[0]
                if task_param == "T_FTSensor":
                    self._send_json({"_embedded": {"_state": [{"name": "FTS_Main", "type": "ProgMod"}]}})
                else:
                    self._send_json({"_embedded": {"_state": [{"name": "MainModule", "type": "ProgMod"}]}})
                return

            if path == "/rw/motionsystem/mechunits/ROB_1/jointtarget":
                self._send_json({
                    "_embedded": {
                        "_state": [{
                            "j1": "90.0", "j2": "0.0", "j3": "10.0",
                            "j4": "0.0", "j5": "-45.0", "j6": "0.0",
                        }]
                    }
                })
                return

            if path == "/rw/motionsystem/mechunits/ROB_1/robtarget":
                self._send_json({
                    "_embedded": {
                        "_state": [{
                            "x": "400.0", "y": "900.0", "z": "825.0",
                            "q1": "0.0", "q2": "0.0", "q3": "1.0", "q4": "0.0",
                            "cf1": "0", "cf4": "0", "cf6": "0", "cfx": "0",
                        }]
                    }
                })
                return

            if path.startswith("/rw/rapid/symbol/data/RAPID/"):
                parts = path[len("/rw/rapid/symbol/data/RAPID/"):].split("/")
                if len(parts) == 3:
                    key = (parts[0], parts[1], parts[2])
                    if key in state.symbols:
                        self._send_json({
                            "_embedded": {
                                "_state": [{"_title": parts[2], "value": state.symbols[key]}]
                            }
                        })
                        return
                self._send_json({"status": {"code": "404", "msg": "symbol not found"}}, status=404)
                return

            if path == "/rw/elog/0":
                self._send_json({
                    "_embedded": {
                        "_state": [
                            {
                                "seqnum": "101",
                                "code": "50050",
                                "msgtype": "2",
                                "title": "Position outside reach",
                                "tstamp": "2026-12-10 T 12:00:00",
                                "desc": "Joint out of range",
                            },
                            {
                                "seqnum": "102",
                                "code": "10012",
                                "msgtype": "1",
                                "title": "Motors On state",
                                "tstamp": "2026-12-10 T 12:05:00",
                                "desc": "System entered Motors On",
                            },
                        ]
                    }
                })
                return

            if path == "/fileservice/$HOME/":
                if qs.get("json") == ["1"]:
                    entries = []
                    for fpath in sorted(state.files):
                        name = fpath.rsplit("/", 1)[-1]
                        entries.append({"_title": name, "href": name})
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
            length = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(length)
            state.files[parsed.path] = data
            self._send_json({"ok": True}, status=201)

        def do_POST(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace")
            form = urllib.parse.parse_qs(raw)
            action = (qs.get("action") or [""])[0]

            # Real IRC5 rejects POSTs without form content type (HTTP 415).
            ctype = self.headers.get("Content-Type", "")
            if "application/x-www-form-urlencoded" not in ctype:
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

            if parsed.path == "/rw/rapid/execution" and action == "resetpp":
                state.resetpp_calls += 1
                self._send_json({"ok": True}, status=204)
                return

            self._send_json({"status": {"code": "404", "msg": "unknown POST"}}, status=404)

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"127.0.0.1:{server.server_port}"


class TestParsersAndSim(unittest.TestCase):
    def test_parsers(self):
        jt = parse_jointtarget({"_embedded": {"_state": [{"j1": "10.5", "j2": "-2", "j3": "3", "j4": "4", "j5": "-45", "j6": "6"}]}})
        self.assertEqual(jt["joints"], [10.5, -2.0, 3.0, 4.0, -45.0, 6.0])

        rt = parse_robtarget({"_embedded": {"_state": [{"x": "100", "y": "200", "z": "300", "q1": "1", "q2": "0", "q3": "0", "q4": "0", "cf1": "1", "cf4": "0", "cf6": "-1", "cfx": "0"}]}})
        self.assertEqual(rt["x"], 100.0)
        self.assertEqual(rt["conf"], [1, 0, -1, 0])

        sym = parse_symbol_value({"_embedded": {"_state": [{"_title": "nHalfCorr", "value": "1.5"}]}})
        self.assertEqual(sym["value"], "1.5")

        elog = parse_elog({"_embedded": {"_state": [{"seqnum": "5", "code": "100", "title": "Old"}, {"seqnum": "9", "code": "200", "title": "New"}]}}, limit=1)
        self.assertEqual(len(elog), 1)
        self.assertEqual(elog[0]["title"], "New")

    def test_sim_service_on_workspace_programs(self):
        sources = [
            {"module": "MainModule", "content": (PROJECT_ROOT / "programs" / "BowlMill6Axis.mod").read_text()},
            {"module": "CalibData", "content": (PROJECT_ROOT / "programs" / "CalibData.mod").read_text()},
        ]
        report = simulate_rapid(sources)
        self.assertTrue(report["ok"])
        self.assertEqual(report["errorCount"], 0)
        self.assertEqual(report["stock"]["collisionCells"], 0)
        self.assertEqual(report["stock"]["rapidCells"], 0)
        self.assertGreater(report["moves"], 100)


class TestFlaskNewEndpoints(unittest.TestCase):
    def setUp(self):
        self.mock_state = MockRWSState()
        self.server, self.addr = start_mock_rws_server(self.mock_state)
        self.app = create_app()
        self.client = self.app.test_client()
        self.headers = {"X-Session-Id": "flask-test"}
        self.client.post("/api/connect", json={"ip": self.addr}, headers=self.headers)
        self.client.post("/api/login", json={"username": "Default User", "password": "robotics"}, headers=self.headers)

    def tearDown(self):
        self.client.post("/api/logout", headers=self.headers)
        self.server.shutdown()
        self.server.server_close()

    def test_position_symbol_elog_and_task_isolation(self):
        r_pos = self.client.get("/api/robot/position", headers=self.headers)
        self.assertEqual(r_pos.status_code, 200)
        self.assertEqual(r_pos.get_json()["joints"], [90.0, 0.0, 10.0, 0.0, -45.0, 0.0])

        r_sym = self.client.get("/api/rapid/symbol?task=T_ROB1&module=CalibData&symbol=wEPS", headers=self.headers)
        self.assertEqual(r_sym.status_code, 200)
        self.assertIn("400,900,725", r_sym.get_json()["value"])

        r_elog = self.client.get("/api/robot/elog?limit=5", headers=self.headers)
        self.assertEqual(r_elog.status_code, 200)
        entries = r_elog.get_json()["entries"]
        self.assertEqual(entries[0]["seqnum"], 102)

        r_tasks = self.client.get("/api/rapid/tasks", headers=self.headers)
        self.assertEqual(r_tasks.status_code, 200)
        by_name = {t["name"]: [m["name"] for m in t["modules"]] for t in r_tasks.get_json()["tasks"]}
        self.assertIn("MainModule", by_name["T_ROB1"])
        self.assertEqual(by_name["T_FTSensor"], ["FTS_Main"])


class TestMCPStdioEndToEnd(unittest.TestCase):
    def setUp(self):
        self.mock_state = MockRWSState()
        self.server, self.addr = start_mock_rws_server(self.mock_state)
        self.tmp_drafts = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp_drafts.cleanup()

    def _run_async(self, coro):
        return asyncio.run(coro)

    def _server_params(self, extra_env: dict[str, str] | None = None) -> StdioServerParameters:
        env = dict(os.environ)
        env["ROBOT_DRAFTS_DIR"] = self.tmp_drafts.name
        env.pop("ROBOT_IP", None)
        env.pop("ROBOT_MCP_READ_ONLY", None)
        if extra_env:
            env.update(extra_env)
        return StdioServerParameters(
            command=sys.executable,
            args=["-m", "robot_mcp"],
            cwd=str(PROJECT_ROOT),
            env=env,
        )

    def test_full_mcp_workflow_over_stdio(self):
        async def scenario():
            async with stdio_client(self._server_params()) as (read, write):
                async with ClientSession(read, write) as session:
                    init = await session.initialize()
                    self.assertEqual(init.serverInfo.name, "abb-robot-rws")

                    tools_resp = await session.list_tools()
                    tool_names = {t.name for t in tools_resp.tools}
                    expected = {
                        "robot_connect", "robot_disconnect", "robot_status", "robot_get_position",
                        "robot_read_elog", "robot_list_tasks", "robot_read_module", "robot_read_symbol",
                        "robot_list_files", "robot_read_file", "robot_simulate",
                        "robot_list_drafts", "robot_read_draft", "robot_write_draft",
                        "robot_diff_draft", "robot_clear_draft", "robot_push_module",
                    }
                    self.assertTrue(expected.issubset(tool_names), f"Missing: {expected - tool_names}")

                    # Resources & prompts advertised
                    resources = await session.list_resources()
                    self.assertIn("robot://programs", {str(r.uri) for r in resources.resources})
                    prompts = await session.list_prompts()
                    self.assertIn("review_rapid_module", {p.name for p in prompts.prompts})
                    prompt_res = await session.get_prompt("review_rapid_module", {"task": "T_ROB1", "module": "MainModule"})
                    self.assertTrue(prompt_res.messages)

                    # Read resource offline
                    prog_res = await session.read_resource("robot://programs")
                    progs = json.loads(prog_res.contents[0].text)["programs"]
                    self.assertIn("BowlMill6Axis.mod", [p["name"] for p in progs])

                    # 1. Offline simulation works with no robot connected
                    sim_call = await session.call_tool(
                        "robot_simulate",
                        {"program_files": ["BowlMill6Axis.mod", "CalibData.mod"]},
                    )
                    self.assertFalse(sim_call.isError)
                    sim_data = json.loads(sim_call.content[0].text)
                    self.assertTrue(sim_data["ok"])
                    self.assertEqual(sim_data["errorCount"], 0)
                    self.assertEqual(sim_data["stock"]["collisionCells"], 0)

                    # 2. Connect to mock IRC5 controller
                    conn = await session.call_tool("robot_connect", {"ip": self.addr})
                    self.assertFalse(conn.isError)
                    conn_data = json.loads(conn.content[0].text)
                    self.assertEqual(conn_data["state"]["opmode"], "AUTO")

                    # 3. Live status, position, tasks, symbol, elog, files
                    pos = json.loads((await session.call_tool("robot_get_position", {})).content[0].text)
                    self.assertEqual(pos["joints"], [90.0, 0.0, 10.0, 0.0, -45.0, 0.0])

                    sym = json.loads((await session.call_tool(
                        "robot_read_symbol",
                        {"task": "T_ROB1", "module": "CalibData", "symbol": "wEPS"},
                    )).content[0].text)
                    self.assertIn("400,900,725", sym["value"])

                    elog = json.loads((await session.call_tool("robot_read_elog", {"limit": 5})).content[0].text)
                    self.assertEqual(elog["entries"][0]["code"], "10012")

                    tasks = json.loads((await session.call_tool("robot_list_tasks", {})).content[0].text)["tasks"]
                    ft_mods = next(t["modules"] for t in tasks if t["name"] == "T_FTSensor")
                    self.assertEqual([m["name"] for m in ft_mods], ["FTS_Main"])

                    files = json.loads((await session.call_tool("robot_list_files", {})).content[0].text)
                    self.assertIn("readme.txt", [e["name"] for e in files["entries"]])
                    readme = (await session.call_tool("robot_read_file", {"path": "$HOME/readme.txt"})).content[0].text
                    self.assertIn("IRB 2400-16", readme)

                    # 4. Draft workflow (with simulation check + diff)
                    orig_main = (await session.call_tool(
                        "robot_read_module", {"task": "T_ROB1", "module": "MainModule"}
                    )).content[0].text
                    edited_main = orig_main.replace("PERS num nHalfCorr := 0;", "PERS num nHalfCorr := -0.5;")

                    wd = await session.call_tool(
                        "robot_write_draft",
                        {"task": "T_ROB1", "module": "MainModule", "content": edited_main, "simulate": True},
                    )
                    self.assertFalse(wd.isError)
                    wd_data = json.loads(wd.content[0].text)
                    self.assertTrue(wd_data["simulation"]["ok"])

                    diff_text = (await session.call_tool(
                        "robot_diff_draft", {"task": "T_ROB1", "module": "MainModule"}
                    )).content[0].text
                    self.assertIn("-  PERS num nHalfCorr := 0;", diff_text)
                    self.assertIn("+  PERS num nHalfCorr := -0.5;", diff_text)

                    # 5. Calibration overwrite guardrail blocks CalibData push by default
                    calib_src = (PROJECT_ROOT / "programs" / "CalibData.mod").read_text()
                    calib_block = await session.call_tool(
                        "robot_push_module",
                        {"task": "T_ROB1", "module": "CalibData", "content": calib_src},
                    )
                    self.assertTrue(calib_block.isError)
                    self.assertIn("allow_calib_overwrite", calib_block.content[0].text)

                    # 6. Pre-flight simulation guardrail blocks broken MainModule
                    broken = "MODULE MainModule\n  PROC main()\n    MoveJ pDoesNotExist, v100, fine, tool0;\n  ENDPROC\nENDMODULE\n"
                    bad_push = await session.call_tool(
                        "robot_push_module",
                        {"task": "T_ROB1", "module": "MainModule", "content": broken},
                    )
                    self.assertTrue(bad_push.isError)
                    self.assertIn("Pre-flight simulation failed", bad_push.content[0].text)

                    # 7. Dry-run push previews diff & simulation without touching controller
                    dry = await session.call_tool(
                        "robot_push_module",
                        {"task": "T_ROB1", "module": "MainModule", "from_draft": True, "dry_run": True},
                    )
                    self.assertFalse(dry.isError)
                    dry_data = json.loads(dry.content[0].text)
                    self.assertTrue(dry_data["dry_run"])
                    self.assertEqual(len(self.mock_state.loadmod_calls), 0)

                    # 8. Real guarded push from draft succeeds, backs up previous file, loads & resets PP
                    pushed = await session.call_tool(
                        "robot_push_module",
                        {"task": "T_ROB1", "module": "MainModule", "from_draft": True},
                    )
                    self.assertFalse(pushed.isError, pushed.content[0].text)
                    push_data = json.loads(pushed.content[0].text)
                    self.assertTrue(push_data["ok"])
                    self.assertTrue(push_data["ppMain"])
                    self.assertTrue(Path(push_data["backup_path"]).is_file())
                    self.assertEqual(len(self.mock_state.loadmod_calls), 1)
                    self.assertEqual(self.mock_state.resetpp_calls, 1)
                    self.assertFalse(self.mock_state.mastership_held)
                    self.assertIn("nHalfCorr := -0.5;", self.mock_state.files["/fileservice/$HOME/MainModule.mod"].decode())

                    # Draft cleanup
                    await session.call_tool("robot_clear_draft", {"task": "T_ROB1", "module": "MainModule"})
                    drafts = json.loads((await session.call_tool("robot_list_drafts", {})).content[0].text)["drafts"]
                    self.assertEqual(drafts, [])

        self._run_async(scenario())

    def test_read_only_mode_blocks_push(self):
        async def scenario():
            params = self._server_params({"ROBOT_IP": self.addr, "ROBOT_MCP_READ_ONLY": "1"})
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    # Auto-connect via ROBOT_IP works for read-only status
                    st = await session.call_tool("robot_status", {})
                    self.assertFalse(st.isError)
                    st_data = json.loads(st.content[0].text)
                    self.assertTrue(st_data["read_only_mcp"])
                    self.assertTrue(st_data["state"]["reachable"])

                    # Push is refused in read-only mode
                    res = await session.call_tool(
                        "robot_push_module",
                        {"task": "T_ROB1", "module": "MainModule", "content": "MODULE MainModule\nENDMODULE\n"},
                    )
                    self.assertTrue(res.isError)
                    self.assertIn("read-only mode", res.content[0].text)

        self._run_async(scenario())


if __name__ == "__main__":
    unittest.main()
