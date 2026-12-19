"""Small, injectable VMware vmrun adapter for headless local VMs."""

from __future__ import annotations

import ipaddress
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


class VMwareError(RuntimeError):
    """A VMware executable or VM operation failed."""


def default_vm_type() -> str:
    return "fusion" if sys.platform == "darwin" else "ws"


def find_vmrun(configured: str = "") -> str | None:
    candidates = []
    if configured:
        candidates.append(Path(configured).expanduser())
    else:
        found = shutil.which("vmrun")
        if found:
            candidates.append(Path(found))
        if sys.platform == "darwin":
            candidates.extend([
                Path("/Applications/VMware Fusion.app/Contents/Public/vmrun"),
                Path("/Applications/VMware Fusion.app/Contents/Library/vmrun"),
            ])
        elif os.name == "nt":
            for root in (os.environ.get("PROGRAMFILES(X86)"), os.environ.get("PROGRAMFILES")):
                if root:
                    candidates.extend([
                        Path(root) / "VMware" / "VMware Workstation" / "vmrun.exe",
                        Path(root) / "VMware" / "VMware Player" / "vmrun.exe",
                    ])
        else:
            candidates.extend([Path("/usr/bin/vmrun"), Path("/usr/local/bin/vmrun")])
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def _same_path(left: str, right: str) -> bool:
    return os.path.normcase(str(Path(left).expanduser().resolve())) == os.path.normcase(
        str(Path(right).expanduser().resolve())
    )


_GUEST_OS_RE = re.compile(r'^\s*guestos\s*=\s*"([^"]*)"', re.IGNORECASE | re.MULTILINE)


def inspect_vmx_arch(vmx_path: Path) -> dict:
    """Read guestOS from a .vmx file and classify its target CPU architecture."""
    try:
        raw = Path(vmx_path).expanduser().read_bytes()[:65536].decode("utf-8", errors="replace")
    except OSError:
        return {"guest_os": "", "guest_arch": "unknown"}
    match = _GUEST_OS_RE.search(raw)
    guest_os = match.group(1).strip() if match else ""
    lower = guest_os.lower()
    if not lower:
        arch = "unknown"
    elif lower.startswith("arm-") or "-arm" in lower or "aarch64" in lower:
        arch = "arm64"
    elif "64" in lower:
        arch = "x86_64"
    else:
        arch = "x86"
    return {"guest_os": guest_os, "guest_arch": arch}


class VMwareDriver:
    def __init__(self, config: dict, runner=None):
        self.config = config
        self.runner = runner or subprocess.run

    @property
    def vm_type(self) -> str:
        configured = self.config.get("vm_type", "auto")
        return default_vm_type() if configured == "auto" else configured

    @property
    def vmx_path(self) -> Path:
        return Path(self.config.get("vmx_path", "")).expanduser()

    def _executable(self) -> str:
        executable = find_vmrun(self.config.get("vmrun_path", ""))
        if not executable:
            raise VMwareError(
                "VMware vmrun was not found. Install VMware Fusion/Workstation/Player "
                "or set vmrun_path in the VM settings."
            )
        return executable

    def _execute(self, arguments: list[str], timeout: int = 45) -> str:
        command = [self._executable(), "-T", self.vm_type, *arguments]
        try:
            result = self.runner(
                command,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise VMwareError(f"VMware command timed out: {' '.join(arguments)}") from exc
        except OSError as exc:
            raise VMwareError(f"Could not execute VMware vmrun: {exc}") from exc
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or f"exit code {result.returncode}").strip()
            raise VMwareError(f"VMware command failed: {detail[:500]}")
        return result.stdout or ""

    def _running_paths(self) -> list[str]:
        output = self._execute(["list"])
        paths = []
        for line in output.splitlines():
            value = line.strip().strip('"')
            if value.lower().endswith(".vmx"):
                paths.append(value)
        return paths

    def guest_ip(self, timeout: int = 3) -> str:
        """Return the running guest's DHCP IP via VMware Tools, or '' if unavailable."""
        if not self.config.get("vmx_path") or not self.vmx_path.is_file():
            return ""
        try:
            output = self._execute(["getGuestIPAddress", str(self.vmx_path)], timeout=timeout)
        except VMwareError:
            return ""
        for line in output.splitlines():
            token = line.strip().strip('"')
            if not token:
                continue
            try:
                addr = ipaddress.ip_address(token)
            except ValueError:
                continue
            if addr.is_unspecified or addr.is_loopback or addr.is_link_local:
                continue
            return str(addr)
        return ""

    def status(self) -> dict:
        vmx = self.vmx_path
        base = {
            "provider": "vmware",
            "vmx_path": str(vmx) if self.config.get("vmx_path") else "",
            "vm_type": self.vm_type,
            "vmrun_path": find_vmrun(self.config.get("vmrun_path", "")) or "",
            "guest_os": "",
            "guest_arch": "unknown",
            "guest_ip": "",
        }
        if not self.config.get("vmx_path"):
            return {**base, "state": "unconfigured"}
        if not vmx.is_file():
            return {**base, "state": "missing"}
        base.update(inspect_vmx_arch(vmx))
        if not base["vmrun_path"]:
            return {**base, "state": "unavailable"}
        running = any(_same_path(vmx, path) for path in self._running_paths())
        if running:
            base["guest_ip"] = self.guest_ip()
        return {**base, "state": "running" if running else "stopped"}

    def start(self) -> dict:
        current = self.status()
        if current["state"] == "running":
            return current
        if current["state"] != "stopped":
            raise VMwareError(f"VM cannot be started while its state is {current['state']}")
        self._execute(["start", str(self.vmx_path), "nogui"], timeout=90)
        return self.status()

    def stop(self) -> dict:
        current = self.status()
        if current["state"] != "running":
            return current
        self._execute(["stop", str(self.vmx_path), "soft"], timeout=90)
        return self.status()
