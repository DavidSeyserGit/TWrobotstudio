#!/usr/bin/env python3
"""Tests for the native Rust PyO3 IRC5 Virtual Controller, RWS parity, WebSocket push, and .irc5vc snapshots."""

from __future__ import annotations

import json
import sys
import time
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.app import create_app
from backend.vc_service import binary_size_kb, get_vc, reset_vc


class TestNativeRustVirtualController(unittest.TestCase):
    def setUp(self):
        reset_vc("IRB_2400_16")
        self.app = create_app()
        self.client = self.app.test_client()
        self.hdr = {"X-Session-Id": "vc-test-session"}

    def test_binary_is_compact_and_models_exposed(self):
        size_kb = binary_size_kb()
        self.assertIsNotNone(size_kb)
        self.assertLess(size_kb, 1500.0, f"Expected compact Rust binary < 1.5 MB, got {size_kb} KB")

        res = self.client.get("/api/vc/info", headers=self.hdr)
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertTrue(data["available"])
        ids = {m["id"] for m in data["models"]}
        self.assertIn("IRB_2400_16", ids)
        self.assertGreaterEqual(len(ids), 6)

    def test_rws_http_415_and_full_flask_workflow_on_virtual_ip(self):
        vc = get_vc()
        st415, _, _ = vc.request("POST", "/rw/rapid/execution?action=start", b"", {})
        self.assertEqual(st415, 415)

        r = self.client.post("/api/connect", json={"ip": "virtual"}, headers=self.hdr)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.get_json()["system"]["virtual"])

        r = self.client.post("/api/login", json={"username": "Default User", "password": "robotics"}, headers=self.hdr)
        self.assertEqual(r.status_code, 200)

        # Tasks, modules, symbols, calibration sync, and I/O all work identically via RWS
        tasks = self.client.get("/api/rapid/tasks", headers=self.hdr).get_json()["tasks"]
        t1 = next(t for t in tasks if t["name"] == "T_ROB1")
        mod_names = {m["name"] for m in t1["modules"]}
        self.assertIn("MainModule", mod_names)
        self.assertIn("CalibData", mod_names)

        syms = self.client.get("/api/rapid/symbols?task=T_ROB1", headers=self.hdr).get_json()["symbols"]
        self.assertIn("tSpindle", {s["name"] for s in syms})
        self.assertIn("wEPS", {s["name"] for s in syms})

        # Write live PERS variable and read back
        wr = self.client.post(
            "/api/rapid/symbol",
            json={"task": "T_ROB1", "module": "MainModule", "symbol": "nAirCut", "value": "1"},
            headers=self.hdr,
        )
        self.assertEqual(wr.status_code, 200)
        rd = self.client.get("/api/rapid/symbol?task=T_ROB1&module=MainModule&symbol=nAirCut", headers=self.hdr)
        self.assertEqual(rd.get_json()["value"], "1")

        # I/O toggle + simulated DI input
        io_set = self.client.post("/api/io/signal", json={"name": "doSpindleOn", "value": "1"}, headers=self.hdr)
        self.assertEqual(io_set.status_code, 200)
        di_sim = self.client.post("/api/vc/input", json={"name": "diDoorClosed", "value": 0}, headers=self.hdr)
        self.assertEqual(di_sim.status_code, 200)

    def test_realtime_6axis_execution_subscriptions_jog_and_snapshot(self):
        self.client.post("/api/connect", json={"ip": "virtual"}, headers=self.hdr)
        self.client.post("/api/login", json={"username": "Default User", "password": "robotics"}, headers=self.hdr)

        # Create RWS /subscription
        sub = self.client.post("/api/robot/subscription", json={}, headers=self.hdr).get_json()
        self.assertTrue(sub["ok"])
        self.assertTrue(sub["location"].startswith("/poll/"))

        # Test safety interlocks: MANR blocks remote Start
        self.client.post("/api/vc/opmode", json={"mode": "MANR"}, headers=self.hdr)
        bad_start = self.client.post("/api/robot/start", json={"task": "T_ROB1"}, headers=self.hdr)
        self.assertEqual(bad_start.status_code, 409)

        # Jog while stopped in AUTO + Motors ON
        self.client.post("/api/vc/opmode", json={"mode": "AUTO"}, headers=self.hdr)
        jog = self.client.post("/api/vc/jog", json={"mode": "joint", "deltas": [10, 0, 0, 0, 0, 0]}, headers=self.hdr)
        self.assertEqual(jog.status_code, 200)
        self.assertAlmostEqual(jog.get_json()["joints"][0], 10.0, places=2)

        # Fast-forward BowlMill6Axis live and verify real-time joint motion + zero errors
        self.client.post("/api/vc/timescale", json={"scale": 32.0}, headers=self.hdr)
        self.assertEqual(self.client.post("/api/robot/start", json={"task": "T_ROB1"}, headers=self.hdr).status_code, 200)
        time.sleep(0.6)
        tel = self.client.get("/api/vc/telemetry", headers=self.hdr).get_json()
        self.assertEqual(tel["execution"], "running")
        self.assertNotEqual(round(tel["joints"][0], 1), 10.0)

        self.assertEqual(self.client.post("/api/robot/stop", json={"task": "T_ROB1"}, headers=self.hdr).status_code, 200)
        elog = self.client.get("/api/robot/elog?domain=0&limit=30", headers=self.hdr).get_json()["entries"]
        self.assertEqual([e for e in elog if e.get("severity") == "error"], [])

        # Compressed .irc5vc snapshot round-trip
        snap_resp = self.client.get("/api/vc/snapshot", headers=self.hdr)
        self.assertEqual(snap_resp.status_code, 200)
        blob = snap_resp.data
        self.assertGreater(len(blob), 100)
        self.assertLess(len(blob), 16000)

        # Mutate model, then restore snapshot and confirm IRB_2400_16 + state restored
        self.client.post("/api/vc/model", json={"model": "IRB_6700_200"}, headers=self.hdr)
        self.assertEqual(self.client.get("/api/vc/telemetry", headers=self.hdr).get_json()["model"], "IRB_6700_200")
        rest = self.client.post("/api/vc/snapshot", data=blob, content_type="application/octet-stream", headers=self.hdr)
        self.assertEqual(rest.status_code, 200)
        self.assertEqual(rest.get_json()["telemetry"]["model"], "IRB_2400_16")


if __name__ == "__main__":
    unittest.main()
