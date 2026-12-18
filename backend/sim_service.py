"""Python bridge to the offline IRB 2400-16 Node.js simulator."""

import json
import shutil
import subprocess
from pathlib import Path

from backend.paths import resource_root

PROJECT_ROOT = resource_root()
SIM_RUNNER = PROJECT_ROOT / "robot_mcp" / "sim_runner.mjs"


class SimError(RuntimeError):
    """Raised when the offline simulator cannot be executed."""


def simulate_rapid(
    sources,
    entry=None,
    start_joints=None,
    check_stock=True,
    stock_overrides=None,
    timeout=30,
):
    """Run the offline IRB 2400-16 simulator on RAPID sources and return a report dict.

    `sources`: list of `{"module": str, "content": str}`.
    """
    node_bin = shutil.which("node")
    if not node_bin:
        raise SimError("Node.js ('node') was not found on PATH; offline simulation requires Node.js.")
    if not SIM_RUNNER.exists():
        raise SimError(f"Simulator runner not found: {SIM_RUNNER}")

    payload = {
        "sources": sources,
        "entry": entry,
        "startJoints": start_joints,
        "checkStock": bool(check_stock),
        "stockOverrides": stock_overrides or {},
    }
    try:
        proc = subprocess.run(
            [node_bin, str(SIM_RUNNER)],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=str(PROJECT_ROOT),
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SimError(f"Simulation timed out after {timeout}s.") from exc
    except OSError as exc:
        raise SimError(f"Failed to launch Node.js simulator: {exc}") from exc

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        raise SimError(f"Simulation failed: {err[:500]}")

    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise SimError(f"Invalid simulator JSON output: {exc}") from exc
