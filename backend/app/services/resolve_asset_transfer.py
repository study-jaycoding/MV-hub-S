"""이미 있는 어셋 원본을 Resolve에 넘길 메모리 전용 장부."""

from __future__ import annotations

import stat
from collections.abc import Callable
from pathlib import Path

from .. import config
from .asset_destination_admission import validate_relative
from .asset_paths import COMBINED_INTERNAL_PROJECT, INTERNAL_FOLDERS
from .media_types import asset_media_type
from .path_safety import extended_path, path_comparison_key
from .resolve_bridge import validate_asset_bins


def build_asset_manifest(
    project: str,
    paths: list[str],
    resolve_target: dict[str, str],
    *,
    project_dir: Callable[[str], Path],
    resolve_path: Callable[[str, Path, str], Path | None],
) -> dict:
    """라우터가 제공하는 접근 검사로 전체 목록을 검증한다. 파일을 복사하거나 장부를 저장하지 않는다."""
    combined = project == COMBINED_INTERNAL_PROJECT
    if not combined and (not project or validate_relative(project) != project or "/" in project):
        raise ValueError("어셋 프로젝트 이름이 올바르지 않습니다")
    root = extended_path(project_dir(project))
    items = []
    folders = set()
    seen = set()
    for raw in paths:
        # validate_relative는 끝의 구분자를 지우므로 원래 입력에서 먼저 확인한다.
        if not raw or raw.endswith(("/", "\\")):
            raise ValueError("어셋 파일 이름이 비어 있습니다")
        relative = validate_relative(raw)
        folder, _, filename = relative.rpartition("/")
        folders.add(folder)
        head = relative.partition("/")[0]
        if combined and (not folder or head not in INTERNAL_FOLDERS):
            raise ValueError("imp/cap은 imports 또는 captures 아래 파일만 보낼 수 있습니다")
        target = resolve_path(project, root, relative)
        if target is None:
            raise ValueError("어셋 파일 경로가 올바르지 않습니다")
        key = path_comparison_key(target)
        if combined and not key.is_relative_to(path_comparison_key(root / head)):
            raise ValueError("imp/cap의 원본 폴더를 벗어난 파일입니다")
        media_type = asset_media_type(target.name, include_audio=True)
        if not media_type or not asset_media_type(filename, include_audio=True):
            raise ValueError(f"지원하지 않는 어셋 형식입니다: {filename}")
        if key in seen:
            continue
        try:
            info = extended_path(target).stat()
        except OSError as exc:
            raise ValueError(f"어셋 파일을 읽을 수 없습니다: {filename}") from exc
        if not stat.S_ISREG(info.st_mode) or not info.st_size:
            raise ValueError(f"일반 파일이 아니거나 비어 있습니다: {filename}")
        seen.add(key)
        items.append({
            "generation_id": "", "folder_path": folder, "filename": filename,
            "media_type": media_type, "local_path": str(key), "status": "skipped", "error": None,
        })
    validate_asset_bins(folders)
    return {
        "format": "mvhub.resolve-asset-transfer",
        "version": 1,
        "project_id": "",
        "project_name": "imp_cap" if combined else project,
        "project_former_names": [],
        "manifest_root": str(config.DATA_DIR / "resolve-asset-transfers"),
        "resolve_target": resolve_target,
        "status": "complete",
        "total": len(items), "downloaded": 0, "skipped": len(items), "error_count": 0,
        "items": items,
    }
