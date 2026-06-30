"""Local draft storage for agent-proposed RAPID module edits."""

from pathlib import Path

from backend.config import Config


class DraftError(ValueError):
    """Raised when a draft path or operation is invalid."""


def _safe_name(value, label):
    if not value or "/" in value or "\\" in value or value in {".", ".."}:
        raise DraftError(f"invalid {label}")
    return value


def draft_path(task, module):
    """Return the local draft path for a task/module pair."""
    safe_task = _safe_name(task, "task")
    safe_module = _safe_name(module, "module")
    return Config.DRAFTS_DIR / safe_task / f"{safe_module}.mod"


def list_drafts():
    """Return all stored drafts."""
    root = Config.DRAFTS_DIR
    if not root.exists():
        return []

    drafts = []
    for path in sorted(root.glob("*/*.mod")):
        drafts.append({
            "task": path.parent.name,
            "module": path.stem,
            "path": str(path.relative_to(root)),
            "size": path.stat().st_size,
        })
    return drafts


def read_draft(task, module):
    """Read a draft, returning None if it does not exist."""
    path = draft_path(task, module)
    if not path.exists():
        return None
    return path.read_text(encoding="utf-8")


def write_draft(task, module, content):
    """Write a local draft and return its path."""
    path = draft_path(task, module)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def delete_draft(task, module):
    """Delete a draft if present."""
    path = draft_path(task, module)
    if path.exists():
        path.unlink()
        try:
            path.parent.rmdir()
        except OSError:
            pass
    return path
