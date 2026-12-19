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
from backend.desktop_window import DesktopBridge
from backend.paths import programs_dir, resource_root, writable_root
from backend.rws_client import probe_rws_endpoint
from backend.vm_config import CONFIG_ENV, ENV_FIELDS, load_config, save_config, validate
from backend.vm_diagnostics import parse_license_target, run_preflight
from backend.vmware import VMwareDriver, VMwareError, find_vmrun, inspect_vmx_arch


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
        if os.name != "nt":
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
    def __init__(self, vmx, guest_ip=""):
        self.vmx = str(vmx)
        self.running = False
        self.guest_ip = guest_ip
        self.commands = []

    def __call__(self, command, **kwargs):
        self.commands.append(command)
        action = command[3]
        if action == "list":
            output = f"Total running VMs: {int(self.running)}\n"
            if self.running:
                output += self.vmx + "\n"
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")
        if action == "getGuestIPAddress":
            if self.running and self.guest_ip:
                return subprocess.CompletedProcess(command, 0, stdout=self.guest_ip + "\n", stderr="")
            return subprocess.CompletedProcess(command, 1, stdout="", stderr="Error: Unable to get the IP address")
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

    def test_guest_ip_discovery_and_vmx_arch_inspection(self):
        self.vmx.write_text('guestOS = "windows11-64"\n', encoding="utf-8")
        self.assertEqual(inspect_vmx_arch(self.vmx), {"guest_os": "windows11-64", "guest_arch": "x86_64"})
        arm_vmx = Path(self.temp.name) / "ARM.vmx"
        arm_vmx.write_text('guestOS = "arm-windows11-64"\n', encoding="utf-8")
        self.assertEqual(inspect_vmx_arch(arm_vmx)["guest_arch"], "arm64")

        runner = FakeRunner(self.vmx, guest_ip="169.254.10.20")
        driver = VMwareDriver(self.config, runner=runner)
        driver.start()
        self.assertEqual(driver.guest_ip(), "")
        runner.guest_ip = "172.16.42.130"
        st = driver.status()
        self.assertEqual(st["guest_ip"], "172.16.42.130")
        self.assertEqual(st["guest_arch"], "x86_64")


class FakeDriver:
    state = "stopped"
    guest_ip_val = ""

    def __init__(self, config):
        self.config = config

    def guest_ip(self):
        return self.guest_ip_val

    def status(self):
        return {
            "state": self.state,
            "provider": "vmware",
            "vmx_path": self.config["vmx_path"],
            "guest_ip": self.guest_ip_val if self.state == "running" else "",
        }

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
        from backend.launcher import _bind_server, _display_host
        self.assertEqual(_display_host("::1"), "[::1]")
        self.assertEqual(_display_host("0.0.0.0"), "127.0.0.1")
        with mock.patch.dict(os.environ, {"PORT": ""}, clear=False), \
             mock.patch("backend.launcher._port_listening", side_effect=lambda _h, p: p in {8080, 18080}), \
             mock.patch("backend.launcher._is_rws_studio_running", side_effect=lambda _h, p: p == 18080):
            bound, reused = _bind_server("127.0.0.1", create_app())
        self.assertTrue(reused)
        self.assertEqual(bound, "http://127.0.0.1:18080")

    def test_source_and_frozen_roots_are_distinct(self):
        self.assertEqual(resource_root(), PROJECT_ROOT)
        self.assertEqual(writable_root(), PROJECT_ROOT)
        with mock.patch.dict(os.environ, {"RWS_STUDIO_DATA_DIR": self.temp.name}), \
             mock.patch.object(sys, "frozen", True, create=True), \
             mock.patch.object(sys, "_MEIPASS", str(Path(self.temp.name) / "bundle"), create=True):
            self.assertEqual(resource_root(), (Path(self.temp.name) / "bundle").resolve())
            self.assertEqual(writable_root(), Path(self.temp.name))
            self.assertEqual(programs_dir(), Path(self.temp.name) / "programs")

    def test_desktop_bridge_native_open_read_and_save(self):
        import base64
        sample = Path(self.temp.name) / "MainModule.mod"
        sample.write_text("MODULE MainModule\nENDMODULE\n", encoding="utf-8")
        saved_as = Path(self.temp.name) / "SavedAs.mod"
        snap_out = Path(self.temp.name) / "test.irc5vc"

        class StubWindow:
            next_result = (str(sample),)

            def create_file_dialog(self, *args, **kwargs):
                return self.next_result

        win = StubWindow()
        bridge = DesktopBridge(lambda: win)
        picked = bridge.pick_rapid_files()
        self.assertEqual(len(picked), 1)
        self.assertEqual(picked[0]["name"], "MainModule.mod")
        self.assertEqual(bridge.read_local_file(str(sample))["content"], "MODULE MainModule\nENDMODULE\n")

        # Direct in-place save without opening Save-As dialog
        res = bridge.save_rapid_file("MainModule.mod", "MODULE MainModule\n! edited\nENDMODULE\n", str(sample))
        self.assertTrue(res["ok"])
        self.assertIn("! edited", sample.read_text(encoding="utf-8"))

        # Save-As when Cocoa returns a str path instead of a tuple
        win.next_result = str(saved_as)
        res2 = bridge.save_rapid_file("SavedAs.mod", "MODULE SavedAs\nENDMODULE\n", "")
        self.assertEqual(res2["nativePath"], str(saved_as))
        self.assertTrue(saved_as.is_file())

        win.next_result = str(snap_out)
        res3 = bridge.save_binary_base64("test.irc5vc", base64.b64encode(b"vc-bytes").decode())
        self.assertTrue(res3["ok"])
        self.assertEqual(snap_out.read_bytes(), b"vc-bytes")


class TestPreflightDiagnostics(EnvironmentTestCase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()
        self.vmx = Path(self.temp.name) / "StudentVC.vmx"
        self.vmx.write_text('guestOS = "windows11-64"\n', encoding="utf-8")
        self.vmrun = Path(self.temp.name) / "vmrun"
        self.vmrun.write_text("fake", encoding="utf-8")

    def test_license_target_parsing(self):
        self.assertEqual(parse_license_target("27000@lic.uni.edu"), ("lic.uni.edu", 27000))
        self.assertEqual(parse_license_target("lic.uni.edu:5093"), ("lic.uni.edu", 5093))
        self.assertEqual(parse_license_target("https://cls.abb.example:8443/api"), ("cls.abb.example", 8443))
        self.assertEqual(parse_license_target("lic.uni.edu"), ("lic.uni.edu", None))

    def test_apple_silicon_flags_x86_vmx_and_non_rws_port_80(self):
        FakeDriver.state = "running"
        FakeDriver.guest_ip_val = "172.16.99.10"
        fake_iis = {
            "reachable": True,
            "is_rws": False,
            "endpoint": "127.0.0.1:80",
            "status_code": 200,
            "server": "Microsoft-IIS/10.0",
        }
        with mock.patch("backend.vm_diagnostics._host_arch", return_value="arm64"), \
             mock.patch("backend.vm_diagnostics.probe_rws_endpoint", return_value=fake_iis), \
             mock.patch("backend.vm_diagnostics.socket.getaddrinfo", return_value=[(0, 0, 0, "", ("10.1.2.3", 0))]), \
             mock.patch("backend.vm_diagnostics._tcp_open", return_value=True):
            report = run_preflight(
                {
                    "vmx_path": str(self.vmx),
                    "vmrun_path": str(self.vmrun),
                    "license_server": "27000@lic.uni.edu",
                },
                driver_cls=FakeDriver,
            )
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertFalse(report["ok"])
        self.assertEqual(by_id["vmx_arch"]["status"], "fail")
        self.assertIn("Apple Silicon", by_id["vmx_arch"]["detail"])
        self.assertEqual(by_id["license_server"]["status"], "ok")
        self.assertEqual(by_id["rws_http"]["status"], "fail")
        self.assertIn("Microsoft-IIS", by_id["rws_http"]["detail"])

    def test_diagnose_route_auto_discovers_guest_ip_and_detects_sysfail(self):
        FakeDriver.state = "running"
        FakeDriver.guest_ip_val = "172.16.99.55"

        def fake_probe(host, port, **kwargs):
            if host == "127.0.0.1":
                return {"reachable": False, "is_rws": False, "endpoint": f"127.0.0.1:{port}"}
            return {
                "reachable": True,
                "is_rws": True,
                "endpoint": f"{host}:{port}",
                "status_code": 401,
                "authenticated": True,
                "rw_version": "RobotWare 6.15",
                "system_name": "IRB2400_Student",
                "opmode": "AUTO",
                "ctrlstate": "motoroff",
            }

        with mock.patch("backend.vm_diagnostics._host_arch", return_value="x86_64"), \
             mock.patch("backend.routes.vm.run_preflight", wraps=lambda *a, **kw: run_preflight(*a, driver_cls=FakeDriver, **kw)), \
             mock.patch("backend.vm_diagnostics.probe_rws_endpoint", side_effect=fake_probe):
            res = self.client.post("/api/vm/diagnose", json={
                "config": {"vmx_path": str(self.vmx), "vmrun_path": str(self.vmrun), "rws_host": "127.0.0.1"},
            })
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        self.assertTrue(body["ready_to_connect"])
        self.assertEqual(body["endpoint"], "172.16.99.55:80")
        remote = self.client.post("/api/vm/diagnose", json={}, environ_overrides={"REMOTE_ADDR": "10.0.0.9"})
        self.assertEqual(remote.status_code, 403)

    def test_probe_rws_endpoint_distinguishes_digest_rws_from_plain_http(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        mode = {"rws": False}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if not mode["rws"]:
                    self.send_response(200)
                    self.send_header("Server", "Microsoft-IIS/10.0")
                    self.end_headers()
                    self.wfile.write(b"<html>IIS Welcome</html>")
                    return
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Digest realm="validusers@robapi.abb", nonce="abc"')
                self.end_headers()

            def log_message(self, *args):
                return

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            plain = probe_rws_endpoint("127.0.0.1", port)
            self.assertTrue(plain["reachable"])
            self.assertFalse(plain["is_rws"])
            mode["rws"] = True
            rws = probe_rws_endpoint("127.0.0.1", port)
            self.assertTrue(rws["reachable"])
            self.assertTrue(rws["is_rws"])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
