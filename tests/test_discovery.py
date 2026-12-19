#!/usr/bin/env python3
"""Tests for ABB RWS controller & local VMware .vmx auto-discovery."""

from __future__ import annotations

import ipaddress
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.app import create_app
from backend.discovery_service import discover_controllers, discover_vmware, local_lan_subnets
from backend.vm_config import CONFIG_ENV

SAMPLE_IFCONFIG = """\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 10.0.0.5 netmask 0xffffff00 broadcast 10.0.0.255
en5: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.125.10 netmask 0xffffff00 broadcast 192.168.125.255
utun1: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280
\tinet 100.77.111.65 --> 100.77.111.65 netmask 0xffffffff
utun7: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1400
\tinet 172.31.184.4 --> 172.31.184.1 netmask 0xfffffe00
"""


class TestAutoDiscovery(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(
            os.environ,
            {CONFIG_ENV: str(Path(self.temp.name) / "vmware.json")},
            clear=False,
        )
        self.env.start()
        self.client = create_app().test_client()

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def test_local_lan_subnets_prioritizes_service_port_and_skips_vpn(self):
        def fake_runner(cmd, **kwargs):
            if cmd[0] == "ip":
                raise FileNotFoundError
            return subprocess.CompletedProcess(cmd, 0, stdout=SAMPLE_IFCONFIG, stderr="")

        with mock.patch("backend.discovery_service.os.name", "posix"):
            nets = local_lan_subnets(runner=fake_runner)
        self.assertEqual([str(n["network"]) for n in nets], ["192.168.125.0/24", "10.0.0.0/24"])
        self.assertEqual(nets[0]["iface"], "en5")

    def test_discover_controllers_filters_non_rws_and_ranks_service_port_first(self):
        subnets = [
            {"iface": "en5", "ip": "192.168.125.10", "network": ipaddress.IPv4Network("192.168.125.1/30", strict=False)},
            {"iface": "en0", "ip": "10.0.0.2", "network": ipaddress.IPv4Network("10.0.0.0/30", strict=False)},
        ]
        open_hosts = {("192.168.125.1", 80), ("10.0.0.1", 80), ("172.16.50.10", 8080)}

        def fake_probe(host, port, **kwargs):
            if (host, port) == ("10.0.0.1", 80):
                return {"reachable": True, "is_rws": False, "endpoint": "10.0.0.1:80"}
            if (host, port) == ("192.168.125.1", 80):
                return {
                    "reachable": True,
                    "is_rws": True,
                    "authenticated": True,
                    "system_name": "IRB2400_Lab",
                    "rw_version": "RobotWare 6.15",
                    "opmode": "MANR",
                    "ctrlstate": "motoroff",
                }
            return {"reachable": True, "is_rws": True, "authenticated": False}

        guests = [{"vmx_path": "/vms/ABB.vmx", "name": "ABB VC", "guest_ip": "172.16.50.10"}]
        with mock.patch("backend.discovery_service._tcp_open", side_effect=lambda h, p, **_: (h, p) in open_hosts), \
             mock.patch("backend.discovery_service.probe_rws_endpoint", side_effect=fake_probe), \
             mock.patch("backend.discovery_service._running_vmware_guests", return_value=guests):
            res = discover_controllers(exclude_port=8080, subnets=subnets)

        endpoints = [c["endpoint"] for c in res["controllers"]]
        self.assertEqual(endpoints, ["192.168.125.1", "172.16.50.10:8080"])
        self.assertEqual(res["controllers"][0]["name"], "IRB2400_Lab")
        self.assertEqual(res["controllers"][0]["source"], "service_port")

    def test_discover_vmware_finds_and_ranks_vmx_bundles_and_guards_route(self):
        root = Path(self.temp.name) / "Virtual Machines.localized"
        abb_bundle = root / "ABB RobotWare.vmwarevm"
        other_bundle = root / "Ubuntu.vmwarevm"
        abb_bundle.mkdir(parents=True)
        other_bundle.mkdir(parents=True)
        abb_vmx = abb_bundle / "ABB RobotWare.vmx"
        other_vmx = other_bundle / "Ubuntu.vmx"
        abb_vmx.write_text('guestOS = "arm-windows11-64"\n', encoding="utf-8")
        other_vmx.write_text('guestOS = "ubuntu-64"\n', encoding="utf-8")

        with mock.patch("backend.discovery_service._host_arch", return_value="arm64"), \
             mock.patch("backend.discovery_service.find_vmrun", return_value="/fake/vmrun"), \
             mock.patch("backend.discovery_service._running_vmware_guests", return_value=[]):
            found = discover_vmware(search_roots=[root])

        self.assertEqual(len(found["vms"]), 2)
        self.assertEqual(found["recommended"]["name"], "ABB RobotWare")
        self.assertTrue(found["recommended"]["compatible"])
        self.assertFalse(found["vms"][1]["compatible"])

        remote = self.client.get("/api/vm/discover", environ_overrides={"REMOTE_ADDR": "10.0.0.50"})
        self.assertEqual(remote.status_code, 403)
        local = self.client.get("/api/robot/discover")
        self.assertEqual(local.status_code, 200)


if __name__ == "__main__":
    unittest.main()
