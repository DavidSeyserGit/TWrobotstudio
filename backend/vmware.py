"""Small, injectable VMware vmrun adapter for headless local VMs."""

from __future__ import annotations

import os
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

    def status(self) -> dict:
        vmx = self.vmx_path
        base = {
            "provider": "vmware",
            "vmx_path": str(vmx) if self.config.get("vmx_path") else "",
            "vm_type": self.vm_type,
            "vmrun_path": find_vmrun(self.config.get("vmrun_path", "")) or "",
        }
        if not self.config.get("vmx_path"):
            return {**base, "state": "unconfigured"}
        if not vmx.is_file():
            return {**base, "state": "missing"}
        if not find_vmrun(self.config.get("vmrun_path", "")):
            return {**base, "state": "unavailable"}
        running = any(_same_path(vmx, path) for path in self._running_paths())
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
