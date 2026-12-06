"""File destination checks shared by HTTP admission and the copy worker."""
from __future__ import annotations

import hashlib
import os
import re
import contextvars
import threading
from pathlib import Path

from .path_safety import safe_join


class DestinationError(ValueError):
    def __init__(self, code: str, status: int):
        super().__init__(code)
        self.status = status


_CHECK_TIMEOUT = 3.0
_check_slots = threading.BoundedSemaphore(4)


def check_filesystem(check):
    """Only read-only filesystem checks may outlive an admission request."""
    if not _check_slots.acquire(blocking=False):
        raise DestinationError("asset_root_check_busy", 503)
    done = threading.Event()
    result = []
    context = contextvars.copy_context()
    slots = _check_slots

    def run():
        try:
            result.append((True, context.run(check)))
        except BaseException as exc:
            result.append((False, exc))
        finally:
            slots.release()
            done.set()

    thread = threading.Thread(target=run, name="asset-admission-check", daemon=True)
    try:
        thread.start()
    except BaseException:
        slots.release()
        raise
    if not done.wait(_CHECK_TIMEOUT):
        raise DestinationError("asset_root_unreachable", 503)
    success, value = result[0]
    if success:
        return value
    if isinstance(value, OSError):
        raise DestinationError("asset_root_unreachable", 503) from None
    raise value


def validate_relative(value: str) -> str:
    parts = value.replace("\\", "/").split("/")
    if (value.startswith(("/", "\\")) or any(
        p in (".", "..") or re.search(r'[<>:"|?*\x00-\x1f]', p)
        or p.endswith((".", " "))
        or re.fullmatch(r"(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", p)
        for p in parts
    )):
        raise DestinationError("unsafe_asset_destination", 400)
    return "/".join(p for p in parts if p)


def normalize_request(project: str, relative_dir: str, project_id: str | None = None) -> dict:
    relative_dir = validate_relative(relative_dir)
    if project == "imp/cap":
        head, _, tail = relative_dir.partition("/")
        if head not in ("imports", "captures") or project_id:
            raise DestinationError("asset_destination_select_internal_folder", 400)
        project, relative_dir = head, tail
    if not project or validate_relative(project) != project or "/" in project:
        raise DestinationError("unsafe_asset_destination", 400)
    return {"project": project, "dir": relative_dir, **({"project_id": project_id} if project_id else {})}


def admit(candidate: dict, *, require_directory: bool) -> dict:
    """The adapter supplies an authorized, registered candidate, never a user root."""
    relative = validate_relative(candidate["relative_dir"])
    root = Path(candidate["root_path"]).expanduser()
    if not root.is_absolute():
        raise DestinationError("asset_destination_absolute_root_required", 400)
    if require_directory:
        target = safe_join(root, relative)
        if target is None:
            raise DestinationError("unsafe_asset_destination", 400)
        if not target.is_dir():
            raise DestinationError("asset_destination_not_found", 404)
    return {**candidate, "root_path": os.path.normpath(str(root)), "relative_dir": relative}


def root_fingerprint(root: str) -> str:
    from .asset_mounts import normalized_path
    return hashlib.sha256(normalized_path(root).encode()).hexdigest()
