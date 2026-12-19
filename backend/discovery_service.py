"""Auto-discovery for ABB RWS controllers (Service Port, LAN, VMware) and local .vmx images."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import ipaddress
import os
import platform
from pathlib import Path
import re
import socket
import subprocess

from backend.rws_client import probe_rws_endpoint
from backend.vm_config import load_config
from backend.vmware import VMwareDriver, VMwareError, _same_path, find_vmrun, inspect_vmx_arch

_SKIP_IFACE_PREFIXES = (
    "lo", "utun", "tun", "tap", "wg", "ppp", "ipsec", "gif", "stf", "awdl", "llw", "anpi", "nan",
)
_CGNAT = ipaddress.IPv4Network("100.64.0.0/10")
_SERVICE_NET = ipaddress.IPv4Network("192.168.125.0/24")
_IFACE_HDR_RE = re.compile(r"^([A-Za-z0-9_.-]+):\s+flags=([0-9a-fA-Fx]+)<([^>]*)>")
_INET_UNIX_RE = re.compile(r"\binet\s+(\d+\.\d+\.\d+\.\d+)(?:/(\d+)|\s+.*?netmask\s+(0x[0-9a-fA-F]{8}|\d+\.\d+\.\d+\.\d+))")


def _host_arch() -> str:
    m = platform.machine().lower()
    if m in {"arm64", "aarch64"}:
        return "arm64"
    if m in {"x86_64", "amd64", "x64"}:
        return "x86_64"
    return m or "unknown"


def _tcp_open(host: str, port: int, timeout: float = 0.22) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def _add_subnet(out: list[dict], seen: set[str], iface: str, ip_str: str, mask_str: str) -> None:
    low = iface.lower()
    if any(low.startswith(p) for p in _SKIP_IFACE_PREFIXES):
        return
    try:
        if mask_str.lower().startswith("0x"):
            mask = str(ipaddress.IPv4Address(int(mask_str, 16)))
            net = ipaddress.IPv4Network(f"{ip_str}/{mask}", strict=False)
        else:
            net = ipaddress.IPv4Network(f"{ip_str}/{mask_str}", strict=False)
        host_ip = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return
    if host_ip.is_loopback or host_ip.is_link_local or host_ip in _CGNAT:
        return
    if not net.is_private or not (24 <= net.prefixlen <= 30):
        return
    key = str(net)
    if key not in seen:
        seen.add(key)
        out.append({"iface": iface, "ip": str(host_ip), "network": net})


def local_lan_subnets(runner=subprocess.run) -> list[dict]:
    """Return local non-VPN /24../30 private IPv4 subnets suitable for fast RWS discovery."""
    out, seen = [], set()
    if os.name == "nt":
        try:
            txt = runner(["ipconfig"], capture_output=True, text=True, timeout=3, check=False).stdout or ""
        except OSError:
            return []
        adapter, ip_val = "Ethernet", ""
        for line in txt.splitlines():
            if line and not line[0].isspace() and line.strip().endswith(":"):
                adapter, ip_val = line.strip().rstrip(":"), ""
            elif any(tok in adapter.lower() for tok in ("vpn", "tap", "wintun", "tailscale", "loopback")):
                continue
            elif "IPv4" in line and ":" in line:
                m = re.search(r"(\d+\.\d+\.\d+\.\d+)", line.split(":", 1)[1])
                ip_val = m.group(1) if m else ""
            elif "Subnet Mask" in line and ":" in line and ip_val:
                m = re.search(r"(\d+\.\d+\.\d+\.\d+)", line.split(":", 1)[1])
                if m:
                    _add_subnet(out, seen, adapter, ip_val, m.group(1))
                ip_val = ""
    else:
        for cmd in (["ip", "-4", "-o", "addr", "show"], ["ifconfig"]):
            try:
                res = runner(cmd, capture_output=True, text=True, timeout=3, check=False)
            except OSError:
                continue
            if res.returncode != 0 or not res.stdout:
                continue
            if cmd[0] == "ip":
                for line in res.stdout.splitlines():
                    parts = line.split()
                    if len(parts) >= 4 and parts[2] == "inet" and "/" in parts[3]:
                        ip_s, plen = parts[3].split("/", 1)
                        _add_subnet(out, seen, parts[1], ip_s, plen)
            else:
                iface, skip = "", False
                for line in res.stdout.splitlines():
                    hdr = _IFACE_HDR_RE.match(line)
                    if hdr:
                        iface = hdr.group(1)
                        flags = hdr.group(3).upper()
                        skip = "LOOPBACK" in flags or "POINTOPOINT" in flags or "UP" not in flags
                        continue
                    if skip or not iface:
                        continue
                    m = _INET_UNIX_RE.search(line)
                    if m:
                        _add_subnet(out, seen, iface, m.group(1), m.group(2) or m.group(3))
            if out:
                break

    def _priority(item: dict) -> tuple[int, str]:
        net, low = item["network"], item["iface"].lower()
        if net == _SERVICE_NET:
            return (0, low)
        if low.startswith(("vmnet", "bridge")):
            return (1, low)
        return (2, low)

    out.sort(key=_priority)
    return out[:3]


def _running_vmware_guests(config: dict) -> list[dict]:
    vmrun = find_vmrun(config.get("vmrun_path", ""))
    if not vmrun:
        return []
    driver = VMwareDriver({**config, "vmrun_path": vmrun})
    try:
        vmx_paths = driver._running_paths()
    except VMwareError:
        return []
    guests = []
    for vmx in vmx_paths:
        sub = VMwareDriver({**config, "vmrun_path": vmrun, "vmx_path": vmx})
        ip = sub.guest_ip(timeout=2)
        guests.append({"vmx_path": vmx, "name": Path(vmx).stem, "guest_ip": ip})
    return guests


def discover_controllers(*, exclude_port: int | None = None, subnets: list[dict] | None = None) -> dict:
    """Scan localhost, running VMware guests, ABB Service Port, and local /24 LANs for ABB RWS."""
    config = load_config()
    nets = local_lan_subnets() if subnets is None else subnets
    candidates: list[tuple[str, int, str, str]] = []
    seen: set[tuple[str, int]] = set()

    def _add(host: str, port: int, source: str, label: str) -> None:
        h = (host or "").strip()
        if not h or (h in {"127.0.0.1", "localhost"} and port == exclude_port):
            return
        if (h, port) not in seen:
            seen.add((h, port))
            candidates.append((h, port, source, label))

    for pt in (80, 8080):
        _add("127.0.0.1", pt, "localhost", "Localhost VC")
    _add(config["rws_host"], int(config["rws_port"]), "vmware", "Configured VM")

    for guest in _running_vmware_guests(config):
        if guest["guest_ip"]:
            for pt in (80, 8080):
                _add(guest["guest_ip"], pt, "vmware", f"VMware ({guest['name']})")

    for item in nets:
        net, self_ip, iface = item["network"], item["ip"], item["iface"]
        if net == _SERVICE_NET and self_ip != "192.168.125.1":
            _add("192.168.125.1", 80, "service_port", f"Service Port ({iface})")
        for addr in net.hosts():
            ip_s = str(addr)
            if ip_s != self_ip:
                src = "service_port" if ip_s == "192.168.125.1" else "lan"
                lbl = f"Service Port ({iface})" if src == "service_port" else f"LAN ({iface})"
                _add(ip_s, 80, src, lbl)

    open_targets: list[tuple[str, int, str, str]] = []
    if candidates:
        with ThreadPoolExecutor(max_workers=min(48, len(candidates))) as pool:
            flags = list(pool.map(lambda c: _tcp_open(c[0], c[1]), candidates))
        open_targets = [c for c, ok in zip(candidates, flags) if ok]

    controllers = []
    if open_targets:
        def _verify(c: tuple[str, int, str, str]):
            host, port, source, label = c
            info = probe_rws_endpoint(host, port, username="Default User", password="robotics", timeout=1.0)
            if not info.get("is_rws"):
                return None
            endpoint = host if port == 80 else f"{host}:{port}"
            return {
                "endpoint": endpoint,
                "ip": host,
                "port": port,
                "source": source,
                "source_label": label,
                "name": info.get("system_name") or ("ABB IRC5" if source == "service_port" else "ABB RWS Controller"),
                "rw_version": info.get("rw_version") or "",
                "opmode": info.get("opmode") or "",
                "ctrlstate": info.get("ctrlstate") or "",
                "default_auth": bool(info.get("authenticated")),
            }

        with ThreadPoolExecutor(max_workers=min(8, len(open_targets))) as pool:
            for item in pool.map(_verify, open_targets):
                if item:
                    controllers.append(item)

    rank = {"service_port": 0, "vmware": 1, "localhost": 2, "lan": 3}
    controllers.sort(key=lambda c: (rank.get(c["source"], 9), c["endpoint"]))
    return {
        "ok": True,
        "scanned_subnets": [f"{n['network']} ({n['iface']})" for n in nets],
        "controllers": controllers,
    }


def _vm_search_roots() -> list[Path]:
    home = Path.home()
    roots = [
        home / "Virtual Machines.localized",
        home / "Virtual Machines",
        home / "Documents" / "Virtual Machines",
        home / "vmware",
    ]
    if os.name != "nt":
        roots.append(Path("/Users/Shared/Virtual Machines"))
    return [r for r in roots if r.is_dir()]


def _find_vmx_files(roots: list[Path]) -> list[Path]:
    found: list[Path] = []
    for root in roots:
        for depth_glob in ("*.vmx", "*/*.vmx", "*/*/*.vmx"):
            for path in root.glob(depth_glob):
                if path.is_file() and "caches" not in (p.lower() for p in path.parts):
                    found.append(path)
    return found


def discover_vmware(*, search_roots: list[Path] | None = None) -> dict:
    """Auto-discover vmrun, local .vmx images, running guest IPs, and active RWS ports."""
    config = load_config()
    host_arch = _host_arch()
    vmrun = find_vmrun(config.get("vmrun_path", "")) or ""
    running_guests = _running_vmware_guests({**config, "vmrun_path": vmrun}) if vmrun else []

    candidates = _find_vmx_files(_vm_search_roots() if search_roots is None else search_roots)
    if config.get("vmx_path") and Path(config["vmx_path"]).is_file():
        candidates.insert(0, Path(config["vmx_path"]))
    for guest in running_guests:
        if Path(guest["vmx_path"]).is_file():
            candidates.insert(0, Path(guest["vmx_path"]))

    unique: list[Path] = []
    for path in candidates:
        if not any(_same_path(str(path), str(existing)) for existing in unique):
            unique.append(path)

    vms = []
    for path in unique[:20]:
        meta = inspect_vmx_arch(path)
        guest_os, guest_arch = meta["guest_os"], meta["guest_arch"]
        compatible = not (
            (host_arch == "arm64" and guest_arch in {"x86_64", "x86"})
            or (host_arch == "x86_64" and guest_arch == "arm64")
        )
        run_match = next((g for g in running_guests if _same_path(g["vmx_path"], str(path))), None)
        running = run_match is not None
        guest_ip = (run_match or {}).get("guest_ip") or ""
        rws_host, rws_port, rws_ready = guest_ip or "127.0.0.1", int(config["rws_port"]), False
        if running:
            probe_targets = [(h, p) for h in ([guest_ip, "127.0.0.1"] if guest_ip else ["127.0.0.1"]) for p in (80, 8080)]
            for h, p in probe_targets:
                if _tcp_open(h, p, timeout=0.25) and probe_rws_endpoint(h, p, timeout=0.8).get("is_rws"):
                    rws_host, rws_port, rws_ready = h, p, True
                    break

        low_name = f"{path.stem} {guest_os}".lower()
        is_abb_hint = any(tok in low_name for tok in ("abb", "irc5", "robot", "rw"))
        is_windows = "win" in low_name
        vms.append({
            "name": path.stem,
            "vmx_path": str(path.resolve()),
            "guest_os": guest_os,
            "guest_arch": guest_arch,
            "compatible": compatible,
            "running": running,
            "guest_ip": guest_ip,
            "rws_host": rws_host,
            "rws_port": rws_port,
            "rws_ready": rws_ready,
            "_rank": (not rws_ready, not running, not compatible, not is_abb_hint, not is_windows, path.stem.lower()),
        })

    vms.sort(key=lambda item: item.pop("_rank"))
    recommended = next((v for v in vms if v["compatible"]), vms[0] if vms else None)
    return {
        "ok": True,
        "host_arch": host_arch,
        "vmrun_path": vmrun,
        "vms": vms,
        "recommended": recommended,
    }
