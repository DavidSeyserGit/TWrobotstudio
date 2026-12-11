"""End-to-end stdio tests for the official-SDK ABB Robot MCP server."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from tests.mock_rws import MockRWSState, start_mock_rws_server


class TestMCPStdioEndToEnd(unittest.TestCase):
    def setUp(self):
        self.mock_state = MockRWSState()
        self.server, self.addr = start_mock_rws_server(self.mock_state)
        self.tmp_drafts = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp_drafts.cleanup()

    def _server_params(self, extra_env: dict[str, str] | None = None) -> StdioServerParameters:
        env = dict(os.environ)
        env["ROBOT_DRAFTS_DIR"] = self.tmp_drafts.name
        env.pop("ROBOT_IP", None)
        env.pop("ROBOT_MCP_READ_ONLY", None)
        if extra_env:
            env.update(extra_env)
        return StdioServerParameters(command=sys.executable, args=["-m", "robot_mcp"], cwd=str(PROJECT_ROOT), env=env)

    def test_full_mcp_workflow_over_stdio(self):
        async def scenario():
            async with stdio_client(self._server_params()) as (read, write):
                async with ClientSession(read, write) as session:
                    init = await session.initialize()
                    self.assertEqual(init.serverInfo.name, "abb-robot-rws")

                    tool_names = {t.name for t in (await session.list_tools()).tools}
                    expected = {
                        "robot_connect", "robot_disconnect", "robot_status", "robot_get_position",
                        "robot_read_elog", "robot_list_tasks", "robot_read_module", "robot_read_symbol",
                        "robot_list_symbols", "robot_list_io", "robot_list_files", "robot_read_file",
                        "robot_simulate", "robot_list_drafts", "robot_read_draft", "robot_write_draft",
                        "robot_diff_draft", "robot_clear_draft", "robot_push_module",
                    }
                    self.assertTrue(expected.issubset(tool_names), f"Missing: {expected - tool_names}")
                    self.assertNotIn("robot_start", tool_names)
                    self.assertNotIn("robot_motors", tool_names)

                    self.assertIn("robot://programs", {str(r.uri) for r in (await session.list_resources()).resources})
                    self.assertIn("review_rapid_module", {p.name for p in (await session.list_prompts()).prompts})
                    self.assertTrue((await session.get_prompt("review_rapid_module", {"task": "T_ROB1", "module": "MainModule"})).messages)

                    progs = json.loads((await session.read_resource("robot://programs")).contents[0].text)["programs"]
                    self.assertIn("BowlMill6Axis.mod", [p["name"] for p in progs])

                    sim_call = await session.call_tool("robot_simulate", {"program_files": ["BowlMill6Axis.mod", "CalibData.mod"]})
                    self.assertFalse(sim_call.isError)
                    sim_data = json.loads(sim_call.content[0].text)
                    self.assertTrue(sim_data["ok"])
                    self.assertEqual(sim_data["stock"]["collisionCells"], 0)

                    conn = await session.call_tool("robot_connect", {"ip": self.addr})
                    self.assertEqual(json.loads(conn.content[0].text)["state"]["opmode"], "AUTO")

                    pos = json.loads((await session.call_tool("robot_get_position", {})).content[0].text)
                    self.assertEqual(pos["joints"], [90.0, 0.0, 10.0, 0.0, -45.0, 0.0])

                    sym = json.loads((await session.call_tool("robot_read_symbol", {"task": "T_ROB1", "module": "CalibData", "symbol": "wEPS"})).content[0].text)
                    self.assertIn("400,900,725", sym["value"])

                    syms_list = json.loads((await session.call_tool("robot_list_symbols", {"task": "T_ROB1"})).content[0].text)["symbols"]
                    self.assertIn("tSpindle", [s["name"] for s in syms_list])

                    io_list = json.loads((await session.call_tool("robot_list_io", {"signal_type": "DO"})).content[0].text)["signals"]
                    self.assertIn("doSpindleOn", [s["name"] for s in io_list])

                    elog = json.loads((await session.call_tool("robot_read_elog", {"limit": 5})).content[0].text)
                    self.assertEqual(elog["entries"][0]["code"], "10012")

                    tasks = json.loads((await session.call_tool("robot_list_tasks", {})).content[0].text)["tasks"]
                    self.assertEqual([m["name"] for m in next(t["modules"] for t in tasks if t["name"] == "T_FTSensor")], ["FTS_Main"])

                    files = json.loads((await session.call_tool("robot_list_files", {})).content[0].text)
                    self.assertIn("readme.txt", [e["name"] for e in files["entries"]])
                    self.assertIn("IRB 2400-16", (await session.call_tool("robot_read_file", {"path": "$HOME/readme.txt"})).content[0].text)

                    orig_main = (await session.call_tool("robot_read_module", {"task": "T_ROB1", "module": "MainModule"})).content[0].text
                    edited_main = orig_main.replace("PERS num nHalfCorr := 0;", "PERS num nHalfCorr := -0.5;")
                    wd = await session.call_tool("robot_write_draft", {"task": "T_ROB1", "module": "MainModule", "content": edited_main, "simulate": True})
                    self.assertTrue(json.loads(wd.content[0].text)["simulation"]["ok"])

                    diff_text = (await session.call_tool("robot_diff_draft", {"task": "T_ROB1", "module": "MainModule"})).content[0].text
                    self.assertIn("+  PERS num nHalfCorr := -0.5;", diff_text)

                    calib_block = await session.call_tool("robot_push_module", {"task": "T_ROB1", "module": "CalibData", "content": (PROJECT_ROOT / "programs" / "CalibData.mod").read_text()})
                    self.assertTrue(calib_block.isError)
                    self.assertIn("allow_calib_overwrite", calib_block.content[0].text)

                    broken = "MODULE MainModule\n  PROC main()\n    MoveJ pDoesNotExist, v100, fine, tool0;\n  ENDPROC\nENDMODULE\n"
                    bad_push = await session.call_tool("robot_push_module", {"task": "T_ROB1", "module": "MainModule", "content": broken})
                    self.assertTrue(bad_push.isError)
                    self.assertIn("Pre-flight simulation failed", bad_push.content[0].text)

                    dry = await session.call_tool("robot_push_module", {"task": "T_ROB1", "module": "MainModule", "from_draft": True, "dry_run": True})
                    self.assertTrue(json.loads(dry.content[0].text)["dry_run"])
                    self.assertEqual(len(self.mock_state.loadmod_calls), 0)

                    pushed = await session.call_tool("robot_push_module", {"task": "T_ROB1", "module": "MainModule", "from_draft": True})
                    self.assertFalse(pushed.isError, pushed.content[0].text)
                    push_data = json.loads(pushed.content[0].text)
                    self.assertTrue(push_data["ok"] and push_data["ppMain"])
                    self.assertTrue(Path(push_data["backup_path"]).is_file())
                    self.assertEqual(len(self.mock_state.loadmod_calls), 1)
                    self.assertFalse(self.mock_state.mastership_held)
                    self.assertIn("nHalfCorr := -0.5;", self.mock_state.files["/fileservice/$HOME/MainModule.mod"].decode())

                    await session.call_tool("robot_clear_draft", {"task": "T_ROB1", "module": "MainModule"})
                    self.assertEqual(json.loads((await session.call_tool("robot_list_drafts", {})).content[0].text)["drafts"], [])

        asyncio.run(scenario())

    def test_read_only_mode_blocks_push(self):
        async def scenario():
            params = self._server_params({"ROBOT_IP": self.addr, "ROBOT_MCP_READ_ONLY": "1"})
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    st = json.loads((await session.call_tool("robot_status", {})).content[0].text)
                    self.assertTrue(st["read_only_mcp"] and st["state"]["reachable"])
                    res = await session.call_tool("robot_push_module", {"task": "T_ROB1", "module": "MainModule", "content": "MODULE MainModule\nENDMODULE\n"})
                    self.assertTrue(res.isError)
                    self.assertIn("read-only mode", res.content[0].text)

        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
