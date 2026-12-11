"""Unit tests for RWS parsers, offline simulator bridge, and Flask API endpoints."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.app import create_app
from backend.parsers import (
    parse_elog,
    parse_io_signals,
    parse_jointtarget,
    parse_robtarget,
    parse_speed_ratio,
    parse_symbol_list,
    parse_symbol_value,
)
from backend.sim_service import simulate_rapid
from tests.mock_rws import MockRWSState, start_mock_rws_server


class TestParsersAndSim(unittest.TestCase):
    def test_parsers(self):
        jt = parse_jointtarget({"_embedded": {"_state": [{"j1": "10.5", "j2": "-2", "j3": "3", "j4": "4", "j5": "-45", "j6": "6"}]}})
        self.assertEqual(jt["joints"], [10.5, -2.0, 3.0, 4.0, -45.0, 6.0])

        rt = parse_robtarget({"_embedded": {"_state": [{"x": "100", "y": "200", "z": "300", "q1": "1", "q2": "0", "q3": "0", "q4": "0", "cf1": "1", "cf4": "0", "cf6": "-1", "cfx": "0"}]}})
        self.assertEqual(rt["x"], 100.0)
        self.assertEqual(rt["conf"], [1, 0, -1, 0])

        self.assertEqual(parse_symbol_value({"_embedded": {"_state": [{"_title": "nHalfCorr", "value": "1.5"}]}})["value"], "1.5")

        elog = parse_elog({"_embedded": {"_state": [{"seqnum": "5", "code": "100", "title": "Old"}, {"seqnum": "9", "code": "200", "title": "New"}]}}, limit=1)
        self.assertEqual([e["title"] for e in elog], ["New"])

        self.assertEqual(parse_speed_ratio({"_embedded": {"_state": [{"speedratio": "75"}]}}), 75)
        self.assertIsNone(parse_speed_ratio({}))

        syms = parse_symbol_list({"_embedded": {"_state": [{"symurl": "RAPID/T_ROB1/CalibData/wEPS", "symtyp": "per", "dattyp": "wobjdata"}]}})
        self.assertEqual((syms[0]["task"], syms[0]["module"], syms[0]["name"]), ("T_ROB1", "CalibData", "wEPS"))

        sigs = parse_io_signals({"_embedded": {"_state": [{"name": "doSpindleOn", "type": "do", "lvalue": "1"}, {"name": "diDoor", "type": "DI", "lvalue": "0"}]}})
        self.assertEqual([s["name"] for s in sigs], ["diDoor", "doSpindleOn"])
        self.assertEqual(sigs[1]["type"], "DO")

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


class TestFlaskEndpoints(unittest.TestCase):
    def setUp(self):
        self.mock_state = MockRWSState()
        self.server, self.addr = start_mock_rws_server(self.mock_state)
        self.client = create_app().test_client()
        self.headers = {"X-Session-Id": "flask-test"}
        self.client.post("/api/connect", json={"ip": self.addr}, headers=self.headers)
        self.client.post("/api/login", json={"username": "Default User", "password": "robotics"}, headers=self.headers)

    def tearDown(self):
        self.client.post("/api/logout", headers=self.headers)
        self.server.shutdown()
        self.server.server_close()

    def test_position_symbol_elog_and_task_isolation(self):
        self.assertEqual(self.client.get("/api/robot/position", headers=self.headers).get_json()["joints"], [90.0, 0.0, 10.0, 0.0, -45.0, 0.0])
        self.assertIn("400,900,725", self.client.get("/api/rapid/symbol?task=T_ROB1&module=CalibData&symbol=wEPS", headers=self.headers).get_json()["value"])
        self.assertEqual(self.client.get("/api/robot/elog?limit=5", headers=self.headers).get_json()["entries"][0]["seqnum"], 102)

        by_name = {t["name"]: [m["name"] for m in t["modules"]] for t in self.client.get("/api/rapid/tasks", headers=self.headers).get_json()["tasks"]}
        self.assertIn("MainModule", by_name["T_ROB1"])
        self.assertEqual(by_name["T_FTSensor"], ["FTS_Main"])

    def test_execution_controls_and_safety_guards(self):
        self.assertEqual(self.client.get("/api/robot/state", headers=self.headers).get_json()["speedratio"], 50)

        self.mock_state.opmode = "MANR"
        self.assertEqual(self.client.post("/api/robot/start", json={}, headers=self.headers).status_code, 409)
        self.assertEqual(self.client.post("/api/robot/motors", json={"state": "motoron"}, headers=self.headers).status_code, 409)

        self.mock_state.opmode = "AUTO"
        self.assertEqual(self.client.post("/api/robot/motors", json={"state": "motoroff"}, headers=self.headers).status_code, 200)
        self.assertEqual(self.client.post("/api/robot/start", json={}, headers=self.headers).status_code, 409)

        self.assertEqual(self.client.post("/api/robot/motors", json={"state": "motoron"}, headers=self.headers).status_code, 200)
        r = self.client.post("/api/robot/start", json={}, headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["state"]["execution"], "running")

        self.assertEqual(self.client.post("/api/robot/resetpp", json={}, headers=self.headers).status_code, 409)
        self.assertEqual(self.client.post("/api/robot/stop", json={}, headers=self.headers).get_json()["state"]["execution"], "stopped")
        self.assertEqual(self.client.post("/api/robot/resetpp", json={}, headers=self.headers).status_code, 200)
        self.assertFalse(self.mock_state.mastership_held)

        self.assertEqual(self.client.post("/api/robot/speed", json={"speed": 150}, headers=self.headers).status_code, 409)
        self.assertEqual(self.client.post("/api/robot/speed", json={"speed": 25}, headers=self.headers).status_code, 200)
        self.assertEqual(self.mock_state.speedratio, 25)

    def test_symbols_calibration_sync_and_io(self):
        syms = {s["name"]: s for s in self.client.get("/api/rapid/symbols?task=T_ROB1", headers=self.headers).get_json()["symbols"]}
        self.assertIn("tSpindle", syms)
        self.assertEqual(syms["nHalfCorr"]["value"], "0")
        self.assertTrue(syms["nHalfCorr"]["editable"])

        rw = self.client.post("/api/rapid/symbol", json={"task": "T_ROB1", "module": "MainModule", "symbol": "nHalfCorr", "value": "-1.5"}, headers=self.headers)
        self.assertEqual(rw.status_code, 200)
        self.assertEqual(self.mock_state.symbols[("T_ROB1", "MainModule", "nHalfCorr")], "-1.5")
        self.assertFalse(self.mock_state.mastership_held)

        self.mock_state.symbols[("T_ROB1", "CalibData", "wEPS")] = '[FALSE,TRUE,"",[[412.5,905.2,728.0],[0,0,1,0]],[[0,0,0],[1,0,0,0]]]'
        calib = self.client.get("/api/robot/calibration?task=T_ROB1&module=CalibData", headers=self.headers).get_json()
        self.assertIn("412.5,905.2,728.0", calib["content"])
        self.assertIn("TASK PERS wobjdata wEPS :=", calib["content"])
        self.assertEqual(len(calib["symbols"]), 2)

        self.assertEqual([s["name"] for s in self.client.get("/api/io/signals?type=DO&q=spindle", headers=self.headers).get_json()["signals"]], ["doAirBlast", "doSpindleOn"])
        self.assertEqual([s["name"] for s in self.client.get("/api/io/signals?type=DO&q=spindleOn", headers=self.headers).get_json()["signals"]], ["doSpindleOn"])
        self.assertEqual(self.client.post("/api/io/signal", json={"name": "doSpindleOn", "value": "1"}, headers=self.headers).status_code, 200)
        self.assertEqual(next(s for s in self.mock_state.io_signals if s["name"] == "doSpindleOn")["lvalue"], "1")


if __name__ == "__main__":
    unittest.main()
