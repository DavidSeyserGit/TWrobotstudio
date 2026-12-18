#!/usr/bin/env python3
"""Tests for portable paths and the injectable VMware lifecycle adapter."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.app import create_app
from backend.paths import programs_dir, resource_root, writable_root
from backend.vm_config import CONFIG_ENV, ENV_FIELDS, load_config, save_config, validate
from backend.vmware import VMwareDriver, VMwareError, find_vmrun


class EnvironmentTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.config_file = Path(self.temp.name) / "vmware.json"
        self.env = mock.patch.dict(os.environ, {CONFIG_ENV: str(self.config_file)}, clear=False)
        self.env.start()
        for name in ENV_FIELDS:
            os.environ.pop(name, None)

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()


class TestVMConfig(EnvironmentTestCase):
    def test_defaults_save_and_validation(self):
        self.assertEqual(load_config()["rws_port"], 80)
        saved = save_config({"rws_port": 8081, "auto_start": True, "license_server": "ls.internal"})
        self.assertEqual(saved["rws_port"], 8081)
        self.assertTrue(saved["auto_start"])
        self.assertEqual(load_config()["license_server"], "ls.internal")
        self.assertEqual(os.stat(self.config_file).st_mode & 0o777, 0o600)
        with self.assertRaises(ValueError):
            save_config({"rws_port": 0})
        with self.assertRaises(ValueError):
            save_config({"unknown": True})
        with self.assertRaises(ValueError):
            save_config({"rws_host": "http://controller.internal"})
        relative = save_config({"vmx_path": "relative.vmx"})
        self.assertTrue(Path(relative["vmx_path"]).is_absolute())

    def test_environment_overrides_are_validated(self):
        os.environ["ABB_VC_PORT"] = "8082"
        os.environ["ABB_VM_AUTO_START"] = "yes"
        config = load_config()
        self.assertEqual(config["rws_port"], 8082)
        self.assertTrue(config["auto_start"])


class FakeRunner:
    def __init__(self, vmx):
        self.vmx = str(vmx)
        self.running = False
        self.commands = []

    def __call__(self, command, **kwargs):
        self.commands.append(command)
        action = command[3]
        if action == "list":
            output = f"Total running VMs: {int(self.running)}\n"
            if self.running:
                output += self.vmx + "\n"
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")
        if action == "start":
            self.running = True
        elif action == "stop":
            self.running = False
        else:
            return subprocess.CompletedProcess(command, 1, stdout="", stderr="unknown action")
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")


class TestVMwareDriver(EnvironmentTestCase):
    def setUp(self):
        super().setUp()
        self.vmx = Path(self.temp.name) / "ABB VC.vmx"
        self.vmx.write_text("config", encoding="utf-8")
        self.vmrun = Path(self.temp.name) / "vmrun"
        self.vmrun.write_text("fake", encoding="utf-8")
        self.config = validate({
            "vmx_path": str(self.vmx),
            "vmrun_path": str(self.vmrun),
            "vm_type": "ws",
        })

    def test_headless_start_and_soft_stop(self):
        runner = FakeRunner(self.vmx)
        driver = VMwareDriver(self.config, runner=runner)
        self.assertEqual(driver.status()["state"], "stopped")
        self.assertEqual(driver.start()["state"], "running")
        self.assertEqual(driver.stop()["state"], "stopped")
        start_command = next(command for command in runner.commands if command[3] == "start")
        stop_command = next(command for command in runner.commands if command[3] == "stop")
        self.assertEqual(start_command[-1], "nogui")
        self.assertEqual(stop_command[-1], "soft")
        self.assertEqual(start_command[1:3], ["-T", "ws"])

    def test_missing_vmrun_is_reported_without_running_a_command(self):
        config = {**self.config, "vmrun_path": str(Path(self.temp.name) / "missing-vmrun")}
        driver = VMwareDriver(config, runner=FakeRunner(self.vmx))
        self.assertEqual(driver.status()["state"], "unavailable")
        with self.assertRaises(VMwareError):
            driver.start()

    def test_configured_vmrun_must_exist(self):
        self.assertIsNone(find_vmrun(str(Path(self.temp.name) / "missing")))


class FakeDriver:
    state = "stopped"

    def __init__(self, config):
        self.config = config

    def status(self):
        return {"state": self.state, "provider": "vmware", "vmx_path": self.config["vmx_path"]}

    def start(self):
        type(self).state = "running"
        return self.status()

    def stop(self):
        type(self).state = "stopped"
        return self.status()


class TestVMRoutes(EnvironmentTestCase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_loopback_config_and_remote_rejection(self):
        response = self.client.get("/api/vm/status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["vm"]["state"], "unconfigured")
        response = self.client.put("/api/vm/config", json={"rws_port": 8081})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["config"]["rws_port"], 8081)
        response = self.client.get("/api/vm/status", environ_overrides={"REMOTE_ADDR": "10.0.0.8"})
        self.assertEqual(response.status_code, 403)

    def test_start_returns_rws_handoff_without_real_vmware(self):
        save_config({"vmx_path": str(Path(self.temp.name) / "fake.vmx")})
        FakeDriver.state = "stopped"
        with mock.patch("backend.vm_service.VMwareDriver", FakeDriver), \
             mock.patch("backend.vm_service._wait_until_ready", return_value=True), \
             mock.patch("backend.vm_service._probe", return_value=True):
            response = self.client.post("/api/vm/start", json={})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["vm"]["state"], "running")
        self.assertTrue(response.get_json()["rws"]["ready"])


class TestFrozenPaths(EnvironmentTestCase):
    def test_launcher_formats_ipv6_url_hosts(self):
        from backend.launcher import _display_host
        self.assertEqual(_display_host("::1"), "[::1]")
        self.assertEqual(_display_host("0.0.0.0"), "127.0.0.1")

    def test_source_and_frozen_roots_are_distinct(self):
        self.assertEqual(resource_root(), PROJECT_ROOT)
        self.assertEqual(writable_root(), PROJECT_ROOT)
        with mock.patch.dict(os.environ, {"RWS_STUDIO_DATA_DIR": self.temp.name}), \
             mock.patch.object(sys, "frozen", True, create=True), \
             mock.patch.object(sys, "_MEIPASS", str(Path(self.temp.name) / "bundle"), create=True):
            self.assertEqual(resource_root(), (Path(self.temp.name) / "bundle").resolve())
            self.assertEqual(writable_root(), Path(self.temp.name))
            self.assertEqual(programs_dir(), Path(self.temp.name) / "programs")


if __name__ == "__main__":
    unittest.main()
