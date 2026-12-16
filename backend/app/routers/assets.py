"""Assets(구성) 라우터 — project-viewer 의 '구성 탭'(폴더 트리 브라우저) 포팅.

ASSETS_ROOT(= PV PROJECTS_DIR) 아래의 프로젝트 폴더를 트리로 보여주고 파일을 서빙한다.
프로젝트 = 루트 아래 한 폴더. 기본 테스트 폴더는 config.DEFAULT_PROJECT.

경로 보안: 모든 접근은 ASSETS_ROOT/<project> 안으로 제한(traversal 차단) — PV 의
safe_project_dir / safe_resolve 가드를 그대로 따른다.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import hashlib
import json
import logging
import ntpath
import os
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from collections import OrderedDict
from datetime import datetime
from pathlib import Path, PureWindowsPath
from typing import Annotated, Any, Optional
from urllib.parse import unquote, urlsplit

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, model_validator
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from . import _assets_access, assets_metadata
from . import asset_registry as _asset_registry_api
from .. import rbac, repo
from ..usecases import project_names
from ..repo import asset_registry as _registry_repo
from ..config import (
    ASSETS_ROOT,
    AUTH_ENABLED,
    DEFAULT_PROJECT,
    DEFAULT_WORKER_ID,
    MANAGE_ENABLED,
)
from ..db import get_connection
from ..deps import (
    EXPECT_ACCOUNT_HEADER,
    account_global_roles,
    account_scope_uid,
    actor_id,
    expected_account_differs,
)
from ..services.media_types import (
    AUDIO_EXTENSIONS,
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    asset_content_type,
    media_type_from_url,
)
from ..services.async_tools import to_thread_non_abandon, to_native_drag_thread as _drag_start_thread, to_traced_thread
from ..services.request_guards import (
    require_local_machine_request,
    require_loopback_browser_request,
    require_loopback_request,
)
from ..services import (
    asset_io,
    asset_mounts,
    asset_paths,
    asset_tree,
    asset_watcher,
    resolve_library_dialog,
    resolve_project_library,
    resolve_selection_monitor,
    resolve_status_runner,
    thumbs,
    upload_limits,
    windows_drag,
)
from ..services.operational_logging import log_event
from ..services.path_safety import extended_path, path_comparison_key, safe_join, unc_for_drive


_require_mount_manager = _assets_access.require_mount_manager
_require_local_assets = _assets_access.require_local_assets



def _mounts_file() -> Path:
    """등록된 외부 폴더(마운트) 영속 파일 — **활성 계정 DB 폴더 안**(계정별 격리).
    ★DB·마이그레이션과 동일하게 계정 키=이메일(account_key)을 써야 같은 폴더를 가리킨다.
    (예전엔 uid 를 써서 DB 는 email 폴더, 마운트는 uid 폴더로 갈려 로그인 후 마운트가 사라졌다.)
    로그인하면 data/db/acct/<email-slug>/asset_mounts.json, 미로그인/단독이면 레거시 위치."""
    return asset_mounts.mounts_file()

router = APIRouter(prefix="/api/assets", tags=["assets"], dependencies=[Depends(_assets_access.project_name_errors)])
router.include_router(assets_metadata.router)

_PROMPT_IMPORT_PROJECT = asset_paths.PROMPT_IMPORT_PROJECT
# 내장 스크래치 폴더(캡쳐·임포트)를 하나로 보여주는 합본 프로젝트 — 사이드바엔 두 폴더로 표시.
_COMBINED_INTERNAL = asset_paths.COMBINED_INTERNAL_PROJECT
_INTERNAL_FOLDERS = asset_paths.INTERNAL_FOLDERS
_PROJECT_HIDDEN_FOLDERS: dict[str, set[str]] = {
    "뻘뻘뻘": {"mosaic", "reference"},
}


def _tree_hidden_names(project: str, *, auto_project: bool) -> Optional[set[str]]:
    """프로젝트별 표시 제외 폴더를 반환한다. 실제 폴더나 파일은 변경하지 않는다."""
    hidden = set(_PROJECT_HIDDEN_FOLDERS.get(project, set()))
    hidden.add("imp_cap")  # 관리 보관본은 imp/cap 가상 항목에서 사용하고 프로젝트 트리에는 중복 표시하지 않는다.
    if auto_project:
        hidden.add("render")
    return hidden or None


def _media_type(name: str) -> Optional[str]:
    return asset_io.media_type(name)


def _sha256_file(path: Path) -> Optional[str]:
    return asset_io.sha256_file(path)


# ── 업로드 스트리밍(청크) — 큰 파일을 통째로 메모리에 read 하지 않는다 ─────────────────
_UPLOAD_MAX_FILES = asset_io.UPLOAD_MAX_FILES
_UPLOAD_TOTAL_MAX_BYTES = upload_limits.ASSET_UPLOAD_TOTAL_MAX_BYTES
_ZIP_MAX_FILES = asset_io.ZIP_MAX_FILES
_UploadTooLarge = asset_io.UploadTooLarge


async def _stream_upload_tmp(up: UploadFile, dest_dir: Path) -> tuple[Path, int, str]:
    return await asset_io.stream_upload_tmp(up, dest_dir)


async def _stream_reference_tmp(request: Request, dest_dir: Path, expected: int, maximum: int):
    """Raw MCP upload; the browser multipart path keeps its existing policy."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=".mcp-reference-", suffix=".part", dir=dest_dir)
    target = Path(name)
    digest, size, head = hashlib.sha256(), 0, bytearray()
    try:
        with os.fdopen(descriptor, "wb") as output:
            async for chunk in request.stream():
                size += len(chunk)
                if size > maximum:
                    raise HTTPException(413, "참고 그림이 64MiB를 초과합니다.")
                if size > expected:
                    raise HTTPException(400, "Content-Length와 받은 크기가 다릅니다.")
                head.extend(chunk[:max(0, 12 - len(head))])
                digest.update(chunk)
                await to_thread_non_abandon(output.write, chunk)
        if size != expected or not size:
            raise HTTPException(400, "Content-Length와 받은 크기가 다릅니다.")
        return target, size, digest.hexdigest(), bytes(head)
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def _commit_unique_tmp(tmp: Path, dest_dir: Path, raw_name: str) -> Path:
    """temp 를 최종 파일명으로 원자적 확정(덮어쓰기 안 함). 이름 충돌은 _2, _3… 로 회피하되,
    os.link(하드링크)로 '없을 때만 생성'을 원자화해 동일 이름 동시 업로드 race 를 막는다.
    하드링크 불가 파일시스템은 O_EXCL 로 최종 이름을 선점한 뒤 replace 로 폴백."""
    try:
        from ..db import share_operation_write
        with share_operation_write():
            return asset_io.commit_unique_tmp(tmp, dest_dir, raw_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        tmp.unlink(missing_ok=True)


def _find_or_commit_media(tmp, dest, name, digest, kind, size):
    """Keep hashing outside the restore gate; only final file changes hold it."""
    from .. import db
    try:
        dest = dest.resolve()
        key = (os.path.normcase(str(dest)), digest, kind, size)
        with asset_io._media_commit_lock(key):
            existing = asset_io.find_same_media(dest, digest, kind, size)
            if existing is not None:
                db.require_share_operation_epoch()
                return existing, True
            return _commit_unique_tmp(tmp, dest, name), False
    finally:
        tmp.unlink(missing_ok=True)


def _validate_upload_batch(files: list[UploadFile]) -> None:
    """Starlette가 실제로 받은 파일 바이트 합계를 저장 시작 전에 검사한다."""
    try:
        upload_limits.validate_upload_batch(
            files,
            max_files=_UPLOAD_MAX_FILES,
            max_file_bytes=asset_io.UPLOAD_MAX_BYTES,
            max_total_bytes=_UPLOAD_TOTAL_MAX_BYTES,
        )
    except upload_limits.UploadLimitExceeded as exc:
        if exc.kind == "file_count":
            raise HTTPException(
                status_code=400,
                detail=f"한 번에 최대 {_UPLOAD_MAX_FILES}개까지 올릴 수 있습니다",
            ) from exc
        if exc.kind == "file_size":
            raise HTTPException(
                status_code=413,
                detail=(
                    f"{(exc.index or 0) + 1}번째 파일이 너무 큽니다"
                    f"(최대 {upload_limits.format_byte_limit(asset_io.UPLOAD_MAX_BYTES)})"
                ),
                headers=upload_limits.limit_headers(asset_io.UPLOAD_MAX_BYTES),
            ) from exc
        raise HTTPException(
            status_code=413,
            detail=(
                "한 번에 올릴 수 있는 파일 합계가 너무 큽니다"
                f"(최대 {upload_limits.format_byte_limit(_UPLOAD_TOTAL_MAX_BYTES)})"
            ),
            headers=upload_limits.limit_headers(_UPLOAD_TOTAL_MAX_BYTES),
        ) from exc


def _owner_mounts(owner: str) -> list[dict[str, str]]:
    """그 계정(owner)이 등록한 마운트만 — 각자 자기 것만 본다."""
    from .. import db
    with db.pinned_share_operation():
        # Admit the content connection before the file lock, including legacy owner migration.
        with get_connection() as conn:
            restored = asset_mounts.restore_state(conn) is not None
            return asset_mounts.owner_mounts(_mounts_file(), owner, DEFAULT_WORKER_ID, restored=restored)


def _restore_state():
    with get_connection() as conn:
        return asset_mounts.restore_state(conn)


# 마운트 경로 해석 TTL 캐시 — 응답 없는 SMB 공유의 resolve()/is_dir() 는 요청마다 수 초~
# 수십 초 블로킹해(그리드 200장 = /thumb 200회) 스레드풀을 통째로 잠식했다.
# ★코덱스 리뷰 반영 2가지: ①TTL 은 I/O 가 '끝난 시점'부터 센다 — 시작 시점 기준이면
#   resolve 가 30초 걸리는 죽은 공유에서 실패 캐시가 저장 즉시 만료돼 무의미했다.
#   ②같은 경로의 동시 캐시 미스는 한 스레드만 실제 I/O 를 하고 나머지는 그 결과를
#   기다린다(in-flight 단일화) — 안 하면 첫 미스 폭주는 그대로였다.
_MOUNT_PATH_CACHE: dict[str, tuple[float, Optional[Path]]] = {}
_MOUNT_PATH_PENDING: dict[str, threading.Event] = {}
_MOUNT_PATH_LOCK = threading.Lock()
_MOUNT_PATH_TTL_OK = 5.0
_MOUNT_PATH_TTL_DEAD = 30.0


def _resolve_mount_path(raw: str) -> Optional[Path]:
    """경로 문자열 → 실재하는 폴더 Path(없으면 None). TTL 캐시 + 동시 미스 단일화."""
    while True:
        with _MOUNT_PATH_LOCK:
            hit = _MOUNT_PATH_CACHE.get(raw)
            if hit and hit[0] > time.monotonic():
                return hit[1]
            pending = _MOUNT_PATH_PENDING.get(raw)
            if pending is None:
                pending = threading.Event()
                _MOUNT_PATH_PENDING[raw] = pending
                break  # 이 스레드가 해석 담당
        # 다른 스레드가 해석 중 — 끝나면 캐시를 다시 읽는다(해석이 아주 오래 걸리면 재대기).
        pending.wait(timeout=35.0)
    try:
        try:
            # 확장 접두로 돌려준다 — 이 폴더 아래의 모든 경로(safe_join 결과)가 260자를 넘어도 열리게(LongPathsEnabled
            #  꺼진 PC, 2026-10-01). 비교는 path_comparison_key 가, 탐색기·클립보드는 보통 형태로 되돌려 쓴다.
            #  resolve 보다 먼저 붙인다 — 등록 폴더 자체가 260자를 넘어도 풀리게. resolve 는 붙은 접두를 유지한다.
            p = extended_path(Path(os.path.abspath(raw))).resolve()
            result = p if p.is_dir() else None
        except OSError:
            result = None
        ttl = _MOUNT_PATH_TTL_OK if result is not None else _MOUNT_PATH_TTL_DEAD
        with _MOUNT_PATH_LOCK:
            _MOUNT_PATH_CACHE[raw] = (time.monotonic() + ttl, result)
        return result
    finally:
        with _MOUNT_PATH_LOCK:
            _MOUNT_PATH_PENDING.pop(raw, None)
        pending.set()


def _allowed_mount(state, mount, owner: str) -> bool:
    if state is None:
        return True
    if mount.get("project_id"):
        resolved = _resolve_mount_path(mount["path"])
        return project_names.allowed_mount(state, {**mount, "path": str(resolved or mount["path"])}, owner)
    if not any(pair["name"] == mount["name"] for pair in state["confirmed"]):
        return False
    resolved = _resolve_mount_path(mount["path"])
    return asset_mounts.allowed(state, mount["name"], resolved or mount["path"])


def _mount_dir(name: str, owner: str) -> Optional[Path]:
    """등록 이름 → 실제 폴더(그 계정 소유 안에서만 해석 — 남의 마운트엔 접근 못 함)."""
    state = _restore_state()
    for m in _owner_mounts(owner):
        if m["name"] == name and _allowed_mount(state, m, owner):
            return _resolve_mount_path(m["path"])
    return None


def _auto_project_mounts(
    request: Request, workspace_id: Optional[str] = None
) -> list[dict[str, str]]:
    """PM 프로젝트 설정의 root_path 를 Assets 자동 마운트로 노출한다.

    수동 asset_mounts.json 에 쓰지 않고 매번 읽어 합친다. 프로젝트 설정을 바꾸면
    에셋창도 다음 로드부터 그대로 따라가게 하기 위해서다.

    workspace_id 가 오면 그 팀 워크스페이스의 프로젝트만 남긴다(생성 탭과 같은 규칙:
    팀 선택 시만 좁히고 개인·미선택은 전체). 수동 마운트는 이 경로를 타지 않으므로
    워크스페이스와 무관하게 항상 보인다 — 내가 직접 추가한 폴더는 팀 소속이 아니다.
    """
    if not MANAGE_ENABLED:
        return []
    try:
        with get_connection() as conn:
            rows = conn.execute(
                "SELECT project_id, root_path FROM project_folder_link"
            ).fetchall()
        links = {str(r["project_id"]): {"root_path": r["root_path"]} for r in rows}
    except Exception:  # noqa: BLE001 - PM 테이블이 아직 없으면 자동 마운트만 비활성
        links = {}
    # 로컬 링크가 비어도 진행한다 — 팀 공유 렌더 루트(p.render_root_path)만 있는 PC 에서도
    # 프로젝트가 Assets 자동 마운트로 잡히게 한다(아래 루프에서 render_root_path 우선).

    read_all = (not AUTH_ENABLED) or rbac.has_global_cap(account_global_roles(request), "read_all")
    member_uid = None if read_all else (account_scope_uid(request) or "\x00")
    try:
        visible = repo.list_projects(
            include_archived=False, member_uid=member_uid, workspace_id=workspace_id
        ).get("projects") or []
    except Exception:  # noqa: BLE001
        visible = []

    out: list[dict[str, str]] = []
    used: set[str] = set()
    for p in visible:
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "")
        name = str(p.get("name") or "").strip()
        link = links.get(pid) or {}
        # 팀 공유 렌더경로(project.render_root_path) 우선, 없으면 레거시 로컬 링크.
        root = str(p.get("asset_root_path") or p.get("render_root_path") or link.get("root_path") or "").strip()
        if not (pid and name and root) or name in used:
            continue
        # ★여기서 resolve() 하지 않는다(디스크 I/O 없음) — 죽은 NAS 루트가 섞여 있으면
        #  /mounts·/projects 요청마다 블로킹됐다. 실제 해석은 사용 시점에 TTL 캐시
        #  (_resolve_mount_path)가 담당하고, 여기선 문자열 정규화만 한다.
        path = os.path.normpath(str(Path(root).expanduser()))
        used.add(name)
        out.append({"name": name, "path": path, "owner": "project", "project_id": pid})
    return out


def _auto_mount_dir(name: str, request: Request) -> Optional[tuple[Path, str]]:
    state = _restore_state()
    for m in _auto_project_mounts(request):
        if m["name"] == name and _allowed_mount(state, m, actor_id(request)):
            directory = _resolve_mount_path(m["path"])
            if directory is not None:
                return directory, m["project_id"]
    return None


def _project_dir_info(project: str, request: Request) -> Optional[tuple[Path, bool, str]]:
    """프로젝트 이름 → 실제 폴더 + 자동 PM 경로 여부 + watcher 등록 ID.

    두 번째 값이 True 면 PM 프로젝트 설정에서 온 경로다. 이 경우 Assets 트리에서
    Render 폴더는 숨기고, 나머지 제작 폴더만 보여준다.
    """
    # 합본(imp/cap)은 ASSETS_ROOT 기준 — 파일/썸네일 경로가 captures/xxx, imports/xxx 로 해석된다.
    if project == _COMBINED_INTERNAL:
        return ASSETS_ROOT, False, f"combined-root:{project}"
    owner = actor_id(request)
    # 내장 폴더(imports·captures)는 등록 폴더보다 먼저 이 PC 설치 폴더로 푼다 — 같은 이름의 등록
    # 폴더가 있어도 NAS 로 새지 않게(Jay 2026-09-29 옛 방식 복귀, Codex).
    if project in _INTERNAL_FOLDERS:
        cand = (ASSETS_ROOT / project).resolve()
        return (cand, False, asset_watcher.manual_registration_id(owner, project)) if cand.is_dir() else None
    state = _restore_state()
    manual = next((m for m in _owner_mounts(owner) if m["name"] == project), None)
    if manual:
        directory = _mount_dir(project, owner)
        return (directory, False, asset_watcher.manual_registration_id(owner, project)) if directory else None
    with get_connection() as conn:
        identity = repo.resolve_project_name(conn, project)
        known = repo.known_project_name(conn, project)
    for mount in _auto_project_mounts(request):
        if (identity and mount["project_id"] == identity["id"] and mount["name"] == identity["name"]) or (not known and mount["name"] == project):
            directory = _resolve_mount_path(mount["path"])
            if directory and project_names.allowed_mount(state, {**mount, "path": str(directory)}, owner):
                return directory, True, asset_watcher.auto_registration_id(mount["project_id"])
            return None
    if known:
        return None
    cand = (ASSETS_ROOT / project).resolve()
    try:
        cand.relative_to(ASSETS_ROOT)
    except ValueError:
        return None
    if not asset_mounts.allowed(state, project, cand) or not cand.is_dir():
        return None
    return cand, False, asset_watcher.manual_registration_id(owner, project)


def _safe_project_dir(project: str, request: Request) -> Optional[Path]:
    info = _project_dir_info(project, request)
    return info[0] if info else None


def _safe_resolve(project_dir: Path, rel: str) -> Optional[Path]:
    return safe_join(project_dir, rel)  # 경로 이탈 차단은 공용 path_safety.safe_join 으로 단일화


def _safe_project_resolve(project: str, project_dir: Path, rel: str) -> Optional[Path]:
    """합본 뷰는 ASSETS_ROOT 전체가 아니라 captures/imports 아래만 파일 경계로 쓴다."""
    target = _safe_resolve(project_dir, rel)
    if target is None or project != _COMBINED_INTERNAL:
        return target
    for folder in _INTERNAL_FOLDERS:
        try:
            target.relative_to((project_dir / folder).resolve())
            return target
        except ValueError:
            continue
    return None


def _index_by_sha(
    project_dir: Path, wanted: set[str], limit: int = 100000
) -> tuple[dict[str, str], bool]:
    """project_dir 안 미디어 파일을 훑어 wanted(내용 지문 sha256) 에 해당하는 sha→상대경로 인덱스.
    (index, scanned_all) 반환 — limit 초과로 중단되면 scanned_all=False(=끝까지 못 봐 불확실).
    폴더를 한 번만 스캔하고, 필요한 지문을 다 찾으면 조기 종료한다. 재매칭 버튼에서만 호출."""
    index: dict[str, str] = {}
    if not wanted:
        return index, True
    count = 0
    try:
        for p in project_dir.rglob("*"):
            if not p.is_file() or not _media_type(p.name):
                continue
            # symlink 등으로 폴더 밖을 가리키는 파일 차단(_safe_resolve 와 동일 보안 모델).
            try:
                rp = p.resolve()
                rel = rp.relative_to(project_dir)
            except (OSError, ValueError):
                continue
            # 숨김 파일/폴더(부모 포함)는 트리에서 안 보이므로 재매칭 대상에서도 제외.
            if any(asset_tree.is_hidden_name(part) for part in rel.parts):
                continue
            count += 1
            if count > limit:
                return index, False
            digest = _sha256_file(rp)
            if digest and digest in wanted and digest not in index:
                index[digest] = rel.as_posix()
                if len(index) == len(wanted):
                    break  # 필요한 지문을 모두 찾음 → 조기 종료
    except OSError:
        return index, False
    return index, True


# ── 이 PC 사본을 가리키는 참조의 '서버 원본' 찾기(자동 복구 /locate) ──────────────────
# 끌어다 놓은 파일은 브라우저가 **내용만** 준다(원래 경로는 주지 않는다). 그래서 이 PC 사본을 가리키는
# 참조는 자동 복구가 프로젝트 폴더에서 **같은 내용**(사본이 없으면 경로·이름)을 찾아 원본으로 잇는다.
#
# 비용: 파일 내용을 다 읽으면 NAS 에서 너무 느리다 → **크기(stat)로 후보를 좁히고 그 후보만**
# 지문을 계산한다. 폴더 목록은 자동 복구 한 번(scan_id) 동안만 같이 쓴다(아래 스냅샷).
_LOCATE_LIMIT = 60000  # 이 개수를 넘기면 색인을 끊는다(끊기면 '없다'고 단정하지 않는다)
_REPARSE_POINT = 0x400  # FILE_ATTRIBUTE_REPARSE_POINT — 정션 폴더(asset_tree.build_tree 와 같은 판정)


def _walk_media(
    proj_dir: Path, limit: int = _LOCATE_LIMIT, *, hide_render: bool = False
) -> tuple[list[tuple[str, str, int]], bool]:
    """프로젝트 폴더의 미디어 파일 (상대경로, 이름, 크기) 목록과 완주 여부.

    ★os.scandir 로 한 번에 훑는다 — 목록 조회가 항목의 종류·크기를 함께 주므로 파일마다 NAS 에
    다시 묻지 않는다. 예전 `rglob` → 파일마다 `is_file`·`resolve`·`stat` 은 NAS 왕복이 여러 번이라
    뻘뻘뻘(항목 3만) 한 곳에 13.3초가 걸렸다(2026-09-28 실측, scandir 로 2.4초).

    예전과 같게 지키는 것:
      · 숨김 이름은 후보가 아니다 — 숨김 폴더는 **아예 내려가지 않는다**. 그래서 숨김 폴더 안의
        읽기 오류로 '완주 못 함'이 되지 않는다(그 안은 어차피 후보가 아니므로 이쪽이 더 맞다).
      · 링크·정션 폴더는 따라가지 않는다 — 루트 밖으로 샐 수 있다. 정션은 에셋 트리와 같게 재분석 지점
        속성으로 가린다(DirEntry.is_junction 은 파이썬 3.12+ 전용이라 3.11 에서는 locate 가 통째로 실패했다).
      · 파일 링크는 **실제 대상이 루트 안일 때만** 받고, 상대경로도 예전처럼 **대상 자리**로 둔다
        (옛 씬 토큰이 대상 경로를 담고 있을 수 있다 — 바꾸면 경로 뒷부분 일치가 사라진다, Codex).
      · 미디어 수가 limit 를 넘으면 거기서 멈추고 완주가 아니라고 알린다(넘친 항목은 넣지 않는다).
      · 못 읽은 폴더·파일이 있으면 완주가 아니다 — '없다'고 단정하지 않게. 목록을 읽는 **도중** NAS 가
        끊겨도(반복 중 OSError) 마찬가지다 — 예전에는 요청 전체가 500 이 됐다(2026-09-29).
    hide_render: PM 프로젝트로 풀린 폴더는 에셋 트리처럼 render 폴더(깊이 무관)에 내려가지 않는다 — 렌더
    프레임이 한도를 채워 그 프로젝트 전체가 '완주 못 함'이 되지 않게(2026-09-29). 참조가 생길 수 없는 곳이다.
    """
    found: list[tuple[str, str, int]] = []
    scanned_all = True
    stack: list[tuple[str, str]] = [("", str(proj_dir))]
    while stack:
        rel_dir, abs_dir = stack.pop()
        try:
            entries = os.scandir(abs_dir)
        except OSError:
            scanned_all = False
            continue
        with entries:
            try:
                for entry in entries:
                    name = entry.name
                    if asset_tree.is_hidden_name(name):
                        continue
                    rel = f"{rel_dir}/{name}" if rel_dir else name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            attrs = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
                            linked_dir = entry.is_symlink() or bool(attrs & _REPARSE_POINT)
                            if not linked_dir and not (hide_render and name.lower() == "render"):
                                stack.append((rel, entry.path))
                            continue
                        if not _media_type(name):
                            continue
                        if entry.is_symlink():
                            target = Path(entry.path).resolve()
                            rel = target.relative_to(proj_dir).as_posix()  # 루트 밖이면 ValueError
                            name = target.name
                            if not target.is_file():
                                continue
                            size = target.stat().st_size
                        else:
                            if not entry.is_file(follow_symlinks=False):
                                continue
                            size = entry.stat(follow_symlinks=False).st_size
                    except ValueError:
                        continue
                    except OSError:
                        scanned_all = False
                        continue
                    if len(found) >= limit:
                        return found, False
                    found.append((rel, name, size))
            except OSError:
                scanned_all = False  # 목록을 읽는 도중 끊겼다 — 읽은 데까지만 쓰고 완주가 아니라고 한다
    return found, scanned_all


def _build_index(
    proj_dir: Path, *, hide_render: bool = False
) -> tuple[dict[int, list[str]], dict[str, list[str]], bool]:
    """한 번 훑어 두 색인을 만든다 — (크기 → 상대경로들), (파일이름 → 상대경로들). 캐시 없음."""
    entries, scanned_all = _walk_media(proj_dir, hide_render=hide_render)
    index: dict[int, list[str]] = {}
    names: dict[str, list[str]] = {}
    for rel, name, size in entries:
        index.setdefault(size, []).append(rel)
        names.setdefault(name.casefold(), []).append(rel)
    return index, names, scanned_all


# ── 자동 복구 스냅샷 ─────────────────────────────────────────────────────────────
# F5 한 번의 자동 복구가 참조를 200개씩 여러 번 묻는다. 요청마다 NAS 를 처음부터 다시 훑으면
# 같은 폴더를 여러 번 훑는다(실측: 요청 3번 × 16초). 그래서 **같은 복구 작업(scan_id)** 의 요청들은
# 첫 스캔을 같이 쓴다. 새 F5 는 새 scan_id 라 다시 훑으므로 '다른 PC 가 방금 넣은 동명 파일'을
# 놓쳐 '유일하다'고 오판하지 않는다(Codex 2026-09-28).
_SCAN_TTL = 300.0
_SCAN_MAX = 16  # 동시에 들고 있는 (계정·작업·폴더) 스냅샷 수 상한 — 넘치면 오래된 것부터 버린다
_SCAN_WAIT = 60.0  # 같은 폴더를 먼저 훑는 요청을 기다리는 최대 시간
_SCAN_SESSIONS: "OrderedDict[tuple[str, str, str, bool], tuple[float, tuple[dict[int, list[str]], dict[str, list[str]], bool]]]" = OrderedDict()
# 지금 훑는 중인 폴더 — **작업 id 와 무관하게 폴더 기준**. NAS 가 멈춘 채 F5 를 되풀이하면 새 작업 id 마다
# 새 스캔이 같은 죽은 폴더에 붙잡혀 스레드가 쌓인다(Codex 2026-09-28). 폴더당 한 스캔만 돌게 한다.
_SCAN_INFLIGHT: dict[tuple[str, str], threading.Event] = {}
_SCAN_GUARD = threading.Lock()


def _locate_snapshot(
    owner: str, scan_id: str, proj_dir: Path, hide_render: bool = False
) -> tuple[dict[int, list[str]], dict[str, list[str]], bool]:
    """같은 복구 작업 안에서는 첫 스캔을 같이 쓴다. scan_id 가 없으면 매번 새로 훑는다.

    키 = 계정 + 작업 + 폴더 + render 가지치기 — 다른 계정·다른 작업이 섞이지 않게. 같은 물리 폴더를 개인
    등록(render 보임)과 PM(render 숨김)으로 둘 다 훑을 수 있어 가지치기도 키에 넣는다(2026-09-29). 같은 폴더로
    동시에 오면 **하나만** 훑고 나머지는 그 결과를 기다린다(같은 폴더를 동시에 두 번 훑지 않게, Codex).
    """
    if not scan_id:
        return _build_index(proj_dir, hide_render=hide_render)
    folder = os.path.normcase(str(proj_dir))
    key = (owner, scan_id, folder, hide_render)
    flight = (owner, folder)  # 같은 폴더는 작업 id·가지치기가 달라도 동시에 한 번만 훑는다
    while True:
        with _SCAN_GUARD:
            now = time.monotonic()
            for stale in [k for k, (t, _s) in _SCAN_SESSIONS.items() if now - t > _SCAN_TTL]:
                _SCAN_SESSIONS.pop(stale, None)
            hit = _SCAN_SESSIONS.get(key)
            if hit:
                _SCAN_SESSIONS.move_to_end(key)
                return hit[1]
            waiting = _SCAN_INFLIGHT.get(flight)
            mine = waiting is None
            if mine:
                waiting = threading.Event()
                _SCAN_INFLIGHT[flight] = waiting
        if not mine:
            if waiting.wait(timeout=_SCAN_WAIT):  # type: ignore[union-attr]
                continue  # 끝났으면 캐시에 있다. 실패했으면 내가 다시 훑는다.
            # 먼저 훑는 쪽이 NAS 에 멈춰 있다 — 영원히 기다리지 않고 이번엔 '완주 못 함'으로 돌린다.
            # 그러면 이 폴더로는 아무것도 바꾸지 않고, 다음 복구에서 다시 시도한다(Codex 2026-09-28).
            return {}, {}, False
        try:
            snap = _build_index(proj_dir, hide_render=hide_render)
            with _SCAN_GUARD:
                _SCAN_SESSIONS[key] = (time.monotonic(), snap)
                _SCAN_SESSIONS.move_to_end(key)
                while len(_SCAN_SESSIONS) > _SCAN_MAX:
                    _SCAN_SESSIONS.popitem(last=False)
            return snap
        finally:
            with _SCAN_GUARD:
                _SCAN_INFLIGHT.pop(flight, None)
            waiting.set()  # type: ignore[union-attr]


def _locate_by_content(
    proj_dir: Path,
    size: int,
    digest: str,
    name: str,
    snapshot: Optional[tuple[dict[int, list[str]], dict[str, list[str]], bool]] = None,
) -> tuple[Optional[str], bool]:
    """(내용이 같은 파일의 상대경로, 폴더를 끝까지 훑었는가). 못 찾으면 (None, 완주여부).
    후보 순서: 파일명이 같은 것 먼저 → 경로가 짧은 것 → 사전순(같은 입력이면 늘 같은 답).
    ★완주 여부를 함께 돌려주는 이유: 훑다 끊긴 결과를 '없다'로 단정하면 옛 씬을 엉뚱한
    프로젝트로 이어 버린다(Codex 2026-09-28)."""
    if size <= 0 or not digest:
        return None, True
    index, _names, scanned_all = snapshot or _build_index(proj_dir)
    same_size = index.get(size) or []
    if not same_size:
        return None, scanned_all
    ordered = sorted(same_size, key=lambda rel: (rel.rsplit("/", 1)[-1] != name, len(rel), rel))
    for rel in ordered:
        target = _safe_resolve(proj_dir, rel)
        if target and target.is_file() and _sha256_file(target) == digest:
            return rel, scanned_all
    return None, scanned_all


# 확장자만 바뀐 파일을 같은 그림으로 볼 수 있는 묶음 — 이미지는 이미지끼리, 영상은 영상끼리.
_EXT_FAMILIES = (IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, AUDIO_EXTENSIONS)


def _locate_by_path(
    proj_dir: Path,
    rel: str,
    snapshot: Optional[tuple[dict[int, list[str]], dict[str, list[str]], bool]] = None,
) -> tuple[list[str], list[str], list[str], bool]:
    """상대경로로 같은 파일을 찾는다 — 지문이 없는 프로젝트 참조의 길(에셋 창에서 끌어온 참조는 지문이 없다).

    (경로로 맞는 것, 파일 이름만 맞는 것, 확장자만 다른 것, 완주 여부).
      · 경로로 맞는 것 = 경로 **끝의 두 조각 이상**(부모 폴더/파일 이름)이 같은 것. 양방향이다 — 같은 그림이라도
        프로젝트를 어느 깊이로 등록했느냐에 따라 `CH/바바라/x.png` 도 되고 `assets/CH/바바라/x.png` 도 된다.
        한 조각(이름뿐)은 넣지 않는다 — 등록 깊이가 다르면 루트의 `x.png` 가 어느 깊이의 것인지 구조 근거가
        없다(2026-09-29, Codex 합의).
      · 이름만 맞는 것은 **잇는 데 쓰지 않는다** — `download.jpg` 같은 흔한 이름이 엉뚱한 그림을 붙였다
        (2026-09-29). 부르는 쪽이 '서버에 없음' 판정과 확장자 단계를 막는 데만 쓴다.
      · 확장자만 다른 것: 누가 `x.png` 를 `x.jpeg` 로 바꿔 저장해 두면 씬은 옛 `.png` 를 가리킨다
        (Jay 2026-09-28 실측: 매튜_바바라받으려는동작(e025)). **같은 종류끼리**(이미지↔이미지)이고
        **폴더 경로까지 같을 때만** 모은다 — 근거가 가장 약해 맨 마지막이다. 한 조각짜리 참조의 것은
        부르는 쪽이 판정에만 쓴다(잇지 않는다).
    고르는 책임은 부르는 쪽에 둔다(여러 곳이면 바꾸지 않는다).
    """
    _index, names, scanned_all = snapshot or _build_index(proj_dir)
    parts = [part for part in rel.casefold().split("/") if part]
    name = rel.rsplit("/", 1)[-1]
    same_name = names.get(name.casefold()) or []

    def tail_matches(cand: str) -> bool:
        cand_parts = [part for part in cand.casefold().split("/") if part]
        k = min(len(parts), len(cand_parts))
        return k >= 2 and parts[-k:] == cand_parts[-k:]

    exact = [r for r in same_name if tail_matches(r)]
    named = [r for r in same_name if r not in exact]

    other_ext: list[str] = []
    tail = "/" + rel.casefold().lstrip("/")
    stem, dot, ext = name.rpartition(".")
    if dot and stem:
        mine = "." + ext.lower()
        family = next((f for f in _EXT_FAMILIES if mine in f), ())
        tail_stem = tail[: -len(mine)]  # 확장자를 뺀 경로 뒷부분
        for other in family:
            if other == mine:
                continue
            for cand in names.get((stem + other).casefold(), []):
                if ("/" + cand.casefold()).rsplit(".", 1)[0].endswith(tail_stem):
                    other_ext.append(cand)
    return exact, named, other_ext, scanned_all


def _resolve_broken_sources(request: Request, prune: bool) -> tuple[int, list[str]]:
    """원경로에서 사라진 내 소스를 내용 지문으로 재매칭해 다시 잇는다(자가 치유).
    prune=True 면, 재매칭도 실패하고 '폴더를 끝까지 훑어 확실히 없는' 소스만 소스 지정을 해제한다
    (스캔이 limit 로 잘려 불확실하면 보류 — 있는 파일을 실수로 해제하지 않기 위함).
    프로젝트(마운트)별로 폴더를 한 번만 스캔한다."""
    owner = actor_id(request)
    by_project: dict[str, list[tuple[str, Optional[str]]]] = {}
    for project, path, sha in repo.list_source_metas(owner):
        by_project.setdefault(project, []).append((path, sha))

    relinked = 0
    pruned: list[str] = []
    for project, items in by_project.items():
        proj_dir = _safe_project_dir(project, request)
        if not proj_dir:
            continue
        broken: list[tuple[str, Optional[str]]] = []
        for path, sha in items:
            cur = _safe_resolve(proj_dir, path)
            if cur and cur.is_file():
                continue  # 원경로에서 이미 열림 → 손댈 필요 없음
            broken.append((path, sha))
        if not broken:
            continue
        wanted = {sha for _, sha in broken if sha}
        index, scanned_all = _index_by_sha(proj_dir, wanted)
        for path, sha in broken:
            new_rel = index.get(sha) if sha else None
            if new_rel and new_rel != path:
                repo.relink_asset_path(project, path, new_rel, owner, **_assets_access.asset_name_options(project, request))
                relinked += 1
            elif prune and scanned_all:
                # 지문이 없거나(옛 소스) 폴더를 끝까지 훑어도 못 찾음 → 원본이 정말 없음 → 해제.
                repo.set_asset_source(project, path, None, False, owner, **_assets_access.asset_name_options(project, request))
                pruned.append(f"{project}/{path}")
    return relinked, pruned


class ProjectsOut(BaseModel):
    aliases: dict[str, str] = Field(default_factory=dict)
    projects: list[str]
    default: str
    root: str
    linked: list[str] = []  # PM 프로젝트에 연결된(자동 마운트) 이름 — 드롭다운 색 구분용


@router.get(
    "/projects",
    response_model=ProjectsOut,
    dependencies=[Depends(_require_local_assets)],
)
def list_projects(
    request: Request, background: BackgroundTasks, workspace_id: Optional[str] = None
):
    """등록된 외부 폴더(마운트)만 프로젝트로 노출 — **내가 등록한 것만**(계정별 개인 목록).
    디스크 폴더 자동 인식은 하지 않는다 — 사용자가 '폴더 등록'에서 직접 등록한 것만 보인다.
    workspace_id 가 오면 프로젝트 유래 폴더만 그 팀으로 좁힌다(수동 등록은 항상 노출)."""
    projects = [m["name"] for m in _owner_mounts(actor_id(request))]
    manual_names = set(projects) | set(_INTERNAL_FOLDERS) | {_COMBINED_INTERNAL}
    auto_mounts = _auto_project_mounts(request, workspace_id)
    auto_names = [m["name"] for m in auto_mounts]
    for name in auto_names:
        if name not in projects:
            projects.append(name)
    # 내장 스크래치 폴더(captures/imports)는 하나로 합쳐 'imp/cap' 한 항목으로 노출(둘 중 하나라도 파일 있으면).
    #  → 사이드바에서 두 폴더로 갈라 보여준다(asset_tree.read_combined_tree).
    if _COMBINED_INTERNAL not in projects:
        for folder in _INTERNAL_FOLDERS:
            p = ASSETS_ROOT / folder
            if p.is_dir() and any(p.iterdir()):
                projects.append(_COMBINED_INTERNAL)
                break
    # 목록 조회는 디스크 재귀 순회를 유발하지 않는다. 썸네일 준비는 실제로 /tree 를 연
    # 현재 프로젝트에서만 수행한다(등록된 모든 네트워크 폴더를 미리 훑던 지연 제거).
    # 기본 프로젝트가 목록에 있으면 그것, 아니면 첫 항목
    default = DEFAULT_PROJECT if DEFAULT_PROJECT in projects else (projects[0] if projects else "")
    linked_set = set(auto_names) - manual_names
    aliases = {}
    with get_connection() as conn:
        for row in conn.execute("SELECT name,project_id FROM project_name_alias"):
            identity = repo.resolve_project_name(conn, row["name"])
            if row["name"] in manual_names or not identity:
                continue
            for mount in auto_mounts:
                if mount["project_id"] == identity["id"] and mount["name"] in linked_set and row["name"] != mount["name"]:
                    aliases[row["name"]] = mount["name"]
    return ProjectsOut(
        projects=projects,
        default=default,
        root=str(ASSETS_ROOT),
        linked=[p for p in projects if p in linked_set],
        aliases=aliases,
    )


# ── 외부 폴더 등록(마운트) 관리 ──────────────────────────────────────────────
class MountIn(BaseModel):
    name: str
    path: str
    restore_id: Optional[str] = None


class MountConfirmIn(MountIn):
    restore_id: str


def _mounts_payload(request: Request, workspace_id: Optional[str] = None) -> dict:
    """마운트 목록 응답(수동 + 프로젝트 자동, 이름 중복 제거) — GET/POST/DELETE 공통.
    셋이 같은 스키마를 돌려줘야 등록/삭제 직후와 새로고침 목록이 어긋나지 않는다
    (auto 폴더가 사라졌다 되살아나 보이는 현상 방지)."""
    state = _restore_state()
    manual = _owner_mounts(actor_id(request))
    identities = {(m["name"], asset_mounts.normalized_path(m["path"])) for m in manual}
    auto = [{**m, "auto": True} for m in _auto_project_mounts(request, workspace_id)
            if (m["name"], asset_mounts.normalized_path(m["path"])) not in identities]
    mounts = []
    for mount in [*manual, *auto]:
        exists = _resolve_mount_path(mount["path"]) is not None
        confirmed = _allowed_mount(state, mount, actor_id(request))
        mounts.append({"name": mount["name"], "path": mount["path"], "exists": exists,
                       **({"auto": True} if mount.get("auto") else {}),
                       **({"restore_state": "pending" if not confirmed else "confirmed" if exists else "failed"}
                          if state is not None else {})})
    return {"mounts": mounts, "restore_id": state["id"] if state else None,
            "restore_invalid": bool(state and state.get("invalid"))}


@router.get("/mounts", dependencies=[Depends(_require_local_assets)])
def list_mounts(request: Request, workspace_id: Optional[str] = None):
    """**내가 등록한** 외부 폴더 목록(+실제 존재 여부) — 계정별 개인 목록.
    workspace_id 가 오면 프로젝트 유래(auto) 항목만 그 팀으로 좁힌다."""
    return _mounts_payload(request, workspace_id)


@router.post("/mounts", dependencies=[Depends(_require_mount_manager)])
def add_mount(body: MountIn, request: Request):
    """외부 폴더 등록 — **내(actor_id) 개인 목록**에 추가. 같은 이름이 내 목록에 있으면 경로 갱신.
    다른 계정이 같은 이름을 써도 충돌하지 않는다(계정별 네임스페이스). 원격의 임의 등록은
    _require_mount_manager(로그인 필요)로 막는다 — 자기 마운트 범위만 열람 가능."""
    from .. import db
    with db.pinned_share_operation():
        return _add_mount(body, request)


def _checked_mount_path(body: MountIn) -> tuple[str, Path]:
    name = body.name.strip()
    # 사용자가 경로를 따옴표째 붙여넣어도 처리
    path = body.path.strip().strip('"').strip("'")
    if not name:
        raise HTTPException(status_code=400, detail="이름을 입력하세요")
    if not path:
        raise HTTPException(status_code=400, detail="폴더 경로를 입력하세요")
    p = extended_path(Path(os.path.abspath(path))).resolve()  # 260자 넘는 폴더도 확인되게(_resolve_mount_path 와 같은 이유)
    if not p.is_dir():
        raise HTTPException(status_code=400, detail=f"폴더가 존재하지 않습니다: {path}")
    p = Path(str(path_comparison_key(p)))  # 저장·비교는 보통 형태로
    return name, p


def _confirm_mount(body: MountIn, request: Request, *, register: bool):
    owner = actor_id(request)
    state = _restore_state()
    if state is not None and state.get("invalid"):
        raise HTTPException(400, "복원된 폴더 확인 정보가 손상되었습니다. 백업을 다시 복원하세요.")
    if ((state is not None and body.restore_id != state["id"])
            or (state is None and (body.restore_id or not register))):
        raise HTTPException(409, "복원 또는 폴더 정보가 바뀌었습니다. 목록을 새로고침하고 다시 확인하세요.")
    name, p = _checked_mount_path(body)
    manual, source_location = True, None
    if not register:
        # Resolve candidate aliases before admitting a transaction (a disconnected NAS can be slow).
        def same_candidate(m):
            try:
                return m["name"] == name and asset_mounts.canonical_path(m["path"]) == asset_mounts.normalized_path(p)
            except (OSError, ValueError):
                return False
        candidate = next((m for m in asset_mounts.load(_mounts_file()) if same_candidate(m)), None)
        manual = candidate is not None
        source_location = candidate["path"] if candidate else None
        if not manual:
            auto = any(same_candidate(m) for m in _auto_project_mounts(request))
            fallback = safe_join(ASSETS_ROOT, name)
            if not auto and (fallback is None or asset_mounts.normalized_path(fallback) != asset_mounts.normalized_path(p)):
                raise HTTPException(409, "폴더 정보가 바뀌었습니다. 목록을 새로고침하고 다시 확인하세요.")
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            asset_mounts.confirm(conn, _mounts_file(), name=name, location=str(p), owner=owner,
                                 restore_id=body.restore_id, register=register, manual=manual, source_location=source_location)
        except ValueError as exc:
            if str(exc) == "asset_restore_invalid":
                raise HTTPException(400, "복원된 폴더 확인 정보가 손상되었습니다. 백업을 다시 복원하세요.") from exc
            raise HTTPException(409, "복원 또는 폴더 정보가 바뀌었습니다. 목록을 새로고침하고 다시 확인하세요.") from exc
    with _MOUNT_PATH_LOCK:
        _MOUNT_PATH_CACHE.clear()


def _add_mount(body: MountIn, request: Request):
    owner = actor_id(request)
    name = body.name.strip()
    # 내 항목 중 같은 이름만 교체(남의 마운트는 그대로 보존).
    previous = next((m for m in _owner_mounts(owner) if m["name"] == name), None)
    _confirm_mount(body, request, register=True)
    if previous and asset_mounts.normalized_path(previous["path"]) != asset_mounts.normalized_path(body.path):
        asset_watcher.unwatch(asset_watcher.manual_registration_id(owner, name))
    with _MOUNT_PATH_LOCK:  # 방금 검증한 경로가 실패로 캐시돼 있으면(복구 직후 재등록) 즉시 무효화
        _MOUNT_PATH_CACHE.clear()
    return _mounts_payload(request)


@router.post("/mounts/confirm", dependencies=[Depends(_require_mount_manager)])
def confirm_mount(body: MountConfirmIn, request: Request):
    from .. import db
    with db.pinned_share_operation():
        _confirm_mount(body, request, register=False)
        asset_watcher.unwatch(asset_watcher.manual_registration_id(actor_id(request), body.name.strip()))
        return _mounts_payload(request)


@router.delete("/mounts/{name:path}", dependencies=[Depends(_require_mount_manager)])  # 이름의 '/' 도 받는다(서버셋 설계 ①)
def del_mount(name: str, request: Request, path: Optional[str] = None, restore_id: Optional[str] = None):
    """등록된 외부 폴더 해제 — **내 것만** 지운다(남의 등록엔 영향 없음). 원본 폴더는 안 건드림."""
    from .. import db
    with db.pinned_share_operation():
        owner = actor_id(request)
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                asset_mounts.remove(_mounts_file(), name=name, owner=owner, conn=conn, location=path, restore_id=restore_id)
            except ValueError as exc:
                raise HTTPException(409, "복원 또는 폴더 정보가 바뀌었습니다. 목록을 새로고침하고 다시 해제하세요.") from exc
        asset_watcher.unwatch(asset_watcher.manual_registration_id(owner, name))
        return _mounts_payload(request)


@router.get("/tree", dependencies=[Depends(_require_local_assets)])
def project_tree(
    request: Request,
    background: BackgroundTasks,
    project: str = Query(...),
    fresh: bool = Query(False),
):
    """프로젝트 폴더 트리(폴더 + 미디어 파일) — 내가 등록한 마운트 안에서만 해석.
    fresh=1 이면 캐시를 먼저 무효화한다. 같은 프로젝트 동시 요청은 한 번의 순회로 합친다."""
    if project == _COMBINED_INTERNAL:  # 합본 — captures/imports 를 두 폴더로 묶어 반환
        # 합본도 실제 하위 폴더를 감시해야 외부 편집기의 같은 이름 덮어쓰기를 즉시 감지한다.
        try:
            asset_watcher.watch_combined(
                ASSETS_ROOT,
                project,
                tuple(_INTERNAL_FOLDERS),
            )
        except Exception:  # noqa: BLE001 — 감시 등록 실패가 트리 조회를 막지 않게
            pass
        tree_read = asset_tree.read_combined_tree_snapshot(ASSETS_ROOT, _INTERNAL_FOLDERS, fresh=fresh)
        return {"project": project, "name": project, "children": tree_read.children, "complete": tree_read.complete}
    info = _project_dir_info(project, request)
    if not info:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {project}")
    proj_dir, auto_project, registration_id = info
    # 지금 보고 있는 이 프로젝트 폴더를 실시간 감시 등록(이미 감시 중이면 무시).
    # 파일이 바뀌면 watchdog 가 WS 로 알려 프론트가 새로고침 없이 갱신한다(Phase 2). 감시 불가 환경은 무해.
    try:
        asset_watcher.watch(
            proj_dir,
            project,
            hide_render=auto_project,
            registration_id=registration_id,
        )
    except Exception:  # noqa: BLE001 — 감시 등록 실패가 트리 조회를 막지 않게
        pass
    tree_read = asset_tree.read_project_tree_snapshot(
        proj_dir,
        fresh=fresh,
        hidden_names=_tree_hidden_names(project, auto_project=auto_project),
    )
    children = tree_read.children
    # 폴더의 이미지·영상 썸네일/포스터를 백그라운드로 미리 구워 첫 스크롤 딜레이 제거(생성 라이브러리와 동일).
    # 캐시 미스(새로 훑은 경우)에만 + 최근 5분 내 같은 폴더 프리워밍이 있었으면 스킵(포커스 fresh 재조회가
    # 올 때마다 전체 재프리워밍이 재큐잉되던 것 방지). 비디오 ffmpeg 는 세마포어로 폭주 방지.
    if tree_read.scanned:
        media = asset_tree.collect_media(children, proj_dir)
        if media and not thumbs.prewarm_recently(str(proj_dir)):
            background.add_task(thumbs.prewarm_asset_thumbs, media)  # 두 버킷(256/512) 파일 단위 워밍
    return {"project": project, "name": proj_dir.name, "children": children, "complete": tree_read.complete}


def project_tree_snapshot(request: Request, project: str):
    """Internal matching read: completeness travels with the tree, without prewarm jobs."""
    if project == _COMBINED_INTERNAL:
        return ASSETS_ROOT, asset_tree.scan_combined_tree_snapshot(ASSETS_ROOT, _INTERNAL_FOLDERS)
    info = _project_dir_info(project, request)
    if not info:
        raise HTTPException(404, "프로젝트 없음")
    directory, auto_project, _registration = info
    return directory, asset_tree.scan_project_tree_snapshot(
        directory, hidden_names=_tree_hidden_names(project, auto_project=auto_project))


# ── 파일별 메타데이터(소스/태그/코멘트/컬러) ─────────────────────────────
class AssetSourceIn(BaseModel):
    project: str
    path: str
    name: Optional[str] = None
    is_source: bool = True


class AssetSourceBatchItem(BaseModel):
    path: str
    name: Optional[str] = None


class AssetSourcesBatchIn(BaseModel):
    project: str
    items: list[AssetSourceBatchItem] = Field(default_factory=list)


_real_meta_key = asset_paths.real_meta_key


# 메타 쓰기(소스/태그/컬러/개인 노트) — 계정별 개인화라 **로컬 계정 DB** 에 저장한다(서버로
# 위임하지 않는다). 생성탭 @/# 피커(/api/sources)가 같은 로컬 asset_meta 를 읽으므로 여기서
# 서버로 새면 '에셋에서 정한 소스/태그가 생성탭에 안 뜨는' 단절이 생긴다(실측 버그). 디스크
# 파일이 있으면 재연결용 지문만 계산하고, 없어도 메타 자체는 (project,path,owner) 키로 저장한다.
@router.put("/source", dependencies=[Depends(_require_local_assets)])
def asset_set_source(body: AssetSourceIn, request: Request):
    # 에셋 메타는 계정별 개인화 — 내(actor_id) 설정만 만들고 바꾼다(남의 것과 안 섞임).
    # 소스로 켤 때 파일 내용 지문(sha256)을 함께 기록해, 이후 폴더가 바뀌어도 재매칭되게 한다.
    real_project, real_path = _real_meta_key(body.project, body.path)  # 합본이면 실제 폴더 기준으로
    content_sha: Optional[str] = None
    if body.is_source:
        proj_dir = _safe_project_dir(real_project, request)
        target = _safe_resolve(proj_dir, real_path) if proj_dir else None
        if target and target.is_file():
            content_sha = _sha256_file(target)
    repo.set_asset_source(
        real_project, real_path, body.name, body.is_source, actor_id(request), content_sha,
        **_assets_access.asset_name_options(real_project, request),
    )
    return {"ok": True}


@router.put("/sources/batch", dependencies=[Depends(_require_local_assets)])
def asset_set_sources_batch(body: AssetSourcesBatchIn, request: Request):
    if len(body.items) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 파일까지 변경할 수 있습니다")
    prepared: list[tuple[str, str, Optional[str], bool, Optional[str]]] = []
    for item in body.items:
        real_project, real_path = _real_meta_key(body.project, item.path)
        content_sha: Optional[str] = None
        proj_dir = _safe_project_dir(real_project, request)
        target = _safe_resolve(proj_dir, real_path) if proj_dir else None
        if target and target.is_file():
            content_sha = _sha256_file(target)
        prepared.append((real_project, real_path, item.name, True, content_sha))
    count = repo.set_asset_sources_batch(prepared, actor_id(request), **_assets_access.asset_name_options(body.project, request))
    return {"ok": True, "count": count}


@router.post("/sources/relink", dependencies=[Depends(_require_local_assets)])
def relink_broken_sources(request: Request):
    """원경로에서 사라진 내 Assets 소스를, 저장해둔 내용 지문(sha256)으로 같은 폴더를 뒤져 찾아
    경로를 다시 잇는다(자가 치유). 필요할 때만 도는 일괄 작업 — 평소 파일 조회엔 스캔이 없다."""
    relinked, _ = _resolve_broken_sources(request, prune=False)
    return {"relinked": relinked}


@router.post("/sources/prune", dependencies=[Depends(_require_local_assets)])
def prune_broken_sources(request: Request):
    """원본 파일을 확실히 찾을 수 없는 내 Assets 소스의 소스 지정을 해제한다(is_source=0).
    먼저 지문으로 재매칭을 시도해 찾을 수 있으면 다시 잇고, 폴더를 끝까지 훑어도 못 찾은 것만
    해제한다(스캔이 잘려 불확실하면 보류). 파일이 있는 소스와 태그·컬러 등 메타는 보존한다."""
    relinked, pruned = _resolve_broken_sources(request, prune=True)
    return {"pruned": len(pruned), "relinked": relinked, "items": pruned}


@router.get("/file", dependencies=[Depends(_require_local_assets)])
def get_file(request: Request, project: str = Query(...), path: str = Query(...)):
    """프로젝트 내 파일 서빙(경로 보안) — 내가 등록한 마운트 안에서만(img 요청은 쿠키로 인증)."""
    proj_dir = _safe_project_dir(project, request)
    if not proj_dir:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {project}")
    target = _safe_project_resolve(project, proj_dir, path)
    if not target or not target.is_file():
        raise HTTPException(status_code=404, detail="파일 없음")
    content_type = asset_content_type(target.name)
    if content_type is None:
        # 마운트 폴더에는 미디어 외 파일도 있을 수 있다. 트리에서 숨기는 것만으로는 직접 URL을
        # 막지 못하므로 HTTP 경계에서도 차단한다. 특히 HTML/SVG/스크립트를 같은 오리진으로
        # 실행하지 않는 것이 핵심이다.
        raise HTTPException(status_code=415, detail="지원하지 않는 Assets 파일 형식입니다")
    return FileResponse(
        target,
        media_type=content_type,
        filename=target.name,
        content_disposition_type="inline",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cross-Origin-Resource-Policy": "same-origin",
            # 원본은 같은 경로에서 외부 편집기로 교체될 수 있으므로 매번 유효성을 확인한다.
            "Cache-Control": "no-cache",
        },
    )


@router.get("/thumb", dependencies=[Depends(_require_local_assets)])
async def get_thumb(
    request: Request,
    project: str = Query(...),
    path: str = Query(...),
    w: int = Query(512, ge=64, le=1024),
    v: Optional[str] = Query(None),
):
    """이미지 썸네일(리사이즈+디스크 캐시) — 그리드/리스트 스크롤 성능용.
    원본 풀해상도(수 MP) 대신 작은 이미지를 디코딩하게 해 렉을 없앤다.
    v(파일 버전)는 캐시 정책 분기용 — 붙어 있으면 그 URL 은 특정 내용에 1:1 대응이라 영구 캐시한다."""
    def resolve_target():
        proj_dir = _safe_project_dir(project, request)
        if not proj_dir:
            raise HTTPException(status_code=404, detail=f"프로젝트 없음: {project}")
        target = _safe_project_resolve(project, proj_dir, path)
        if not target or not target.is_file():
            raise HTTPException(status_code=404, detail="파일 없음")
        return target
    target = await run_in_threadpool(resolve_target)
    # 썸네일 생성·캐시키는 thumbs 서비스로 단일화 — 엔드포인트와 pre-warm 이 같은 키를 써야
    # 미리 구운 캐시를 엔드포인트가 읽는다(예전엔 여기서 별도 재구현해 계약이 갈릴 위험이 있었다).
    # 이미지=리사이즈, 비디오=ffmpeg 첫 프레임 포스터(내 작업 라이브러리처럼 poster 로 씀).
    mt = _media_type(target.name)
    if mt == "image":
        cache = await thumbs.ensure_thumb_async(target, w)
    elif mt == "video":
        cache = await thumbs.ensure_video_poster_async(target, w)
    else:
        raise HTTPException(status_code=415, detail="썸네일은 이미지·영상만 지원")
    if not cache:
        # 손상 파일·미지원 서브포맷·잠금 등 '그 파일의 문제'다 — 서버 오류(500)로 내면 손상 파일
        # 하나가 그리드 스크롤마다 에러 로그 폭탄을 만든다. 이미지·비디오 모두 404 로 통일
        # (그 타일만 조용히 비고, 배포·서버 상태 경보를 오염시키지 않는다).
        raise HTTPException(status_code=404, detail="썸네일 생성 실패(손상되었거나 열 수 없는 파일)")
    await run_in_threadpool(thumbs.mark_thumb_used, cache)  # 실서빙 히트만 LRU 갱신
    # v(파일 버전)가 붙은 URL 은 그 내용에 1:1 대응 → 영구·immutable 캐시로 다음부턴 요청 없이 즉시 표시.
    # v 가 없으면(옛 저장 URL·직접 호출) 매번 재검증(no-cache)해, 원본을 같은 이름으로 덮어써도
    # 브라우저가 옛 썸네일로 굳지 않게 한다. (버전 캐시버스터가 붙은 새 경로가 정상 경로다.)
    cache_control = "public, max-age=31536000, immutable" if v else "no-cache"
    return FileResponse(
        cache,
        media_type="image/jpeg",
        headers={
            "Cache-Control": cache_control,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cross-Origin-Resource-Policy": "same-origin",
        },
    )


@router.post("/upload", dependencies=[Depends(_require_local_assets)])
async def upload_assets(
    request: Request,
    project: str = Form(...),
    dir: str = Form(""),
    files: list[UploadFile] = File(...),
):
    from ..db import pinned_share_operation
    from ..services.asset_sync import capture_local_operation
    operation = await to_thread_non_abandon(capture_local_operation, request)
    with pinned_share_operation(operation):
        return await _upload_assets(request, project, dir, files)


async def _upload_assets(request, project, dir, files):
    """외부 파일을 현재 폴더(dir, 비면 프로젝트 루트)로 가져오기(드롭 업로드).
    파일명은 basename 만 사용(경로 traversal 차단), 미디어가 아닌 파일은 제외,
    이름 충돌은 _2, _3… 으로 회피(덮어쓰기 안 함)."""
    if project not in _INTERNAL_FOLDERS and project != _COMBINED_INTERNAL:
        return await _queue_folder_upload(request, project, dir, files)
    # SMB 경로 해석(_safe_project_dir — 죽은 NAS 는 최대 수십 초)·목적지 검사·배치 검증을
    # 스레드로(R7 2-G') — async 라우트 위 동기 파일시스템 대기가 전체 요청을 세웠다.
    _validate_upload_batch(files)
    target = await to_thread_non_abandon(_upload_target, request, project, dir)
    proj_dir, dest = target['project_dir'], target['directory']

    saved: list[str] = []
    skipped: list[str] = []
    registered: list[dict] = []
    commit_attempted = [False]
    try:
        await _upload_files_loop(files, dest, proj_dir, saved, skipped, commit_attempted, request, project, registered)
    finally:
        # 취소로 루프가 중단돼도 이미 커밋된 파일이 트리에 반영되게(코덱스 P1) —
        # ★saved 가 아니라 '커밋 시도' 기준(재확인 P1): 커밋 스레드는 완주해 파일을
        # 확정하지만 취소 전파로 saved.append 는 안 돌 수 있다. 무효화는 멱등·저렴.
        if saved or commit_attempted[0]:
            asset_tree.invalidate_project_tree(proj_dir)
    return {"saved": saved, "skipped": skipped, "registered": registered}


def generation_destinations(request: Request, items: list[dict], workspace: dict, owner: str) -> list[dict]:
    from .. import db
    from ..services import asset_destination_admission as admission
    destinations = []
    seen = set()
    try:
        _assets_access.require_local_assets(request)
        for item in items:
            normalized = admission.normalize_request(item["project"], item["dir"], item.get("project_id"))
            destination = folder_destination(request, normalized["project"], normalized["dir"], owner,
                project_id=normalized.get("project_id"), workspace=workspace, strict=True)
            key = (destination["kind"], destination.get("project_id") or destination["project_name"], destination["relative_dir"])
            if key not in seen:
                seen.add(key)
                destination.pop("root_path")
                destinations.append(destination)
    except db.DatabaseEpochChanged:
        raise HTTPException(409, db.DatabaseEpochChanged.code, headers={"X-MVHub-Submission": "not-started"}) from None
    except admission.DestinationError as exc:
        raise HTTPException(exc.status, str(exc), headers={"X-MVHub-Submission": "not-started"}) from None
    except HTTPException as exc:
        exc.headers = {**(exc.headers or {}), "X-MVHub-Submission": "not-started"}
        raise
    return destinations


def folder_destination(request, project, relative_dir, owner, *, project_id=None, workspace=None, strict=False):
    from ..services import asset_destination
    from ..deps import require_project_role
    from ..services import asset_destination_admission as admission
    from .. import active_account, db
    epoch = active_account.account_epoch()
    state = _restore_state()
    internal = project in _INTERNAL_FOLDERS
    if internal and project_id:
        raise HTTPException(409, "asset_destination_project_identity_changed")
    registered = None if internal else next((m for m in _owner_mounts(actor_id(request)) if m["name"] == project), None)
    with get_connection() as conn:
        identity = repo.resolve_project_name(conn, project)
        known = repo.known_project_name(conn, project)
    if strict and not internal:
        if project_id and (not identity or identity["id"] != project_id):
            raise HTTPException(409, "asset_destination_project_identity_changed")
        if registered and identity:
            raise HTTPException(409, "asset_destination_project_name_collision")
        if identity:
            row = repo.get_project(identity["id"])
            if not row or row.get("archived"):
                raise HTTPException(404, "asset_destination_project_not_found")
            require_project_role(request, identity["id"], *rbac.PROJECT_ROLES)
            from ..workspace_context import require_matching_project_workspace
            require_matching_project_workspace(identity["id"], workspace, get_project=repo.get_project)
    candidate_auto = None if registered or internal else next((m for m in _auto_project_mounts(request)
        if identity and m["project_id"] == identity["id"]), None)
    approved_roots = []
    candidate = registered or candidate_auto
    if strict and state is not None and candidate:
        manual_names = project_names.manual_names(owner) if candidate_auto else ()
        with get_connection() as conn:
            for pair in state["confirmed"]:
                if pair["name"] == candidate["name"]:
                    approved_roots.append(pair["path"])
                elif candidate_auto and candidate["name"] not in manual_names and pair["name"] not in manual_names:
                    previous = repo.resolve_project_name(conn, pair["name"])
                    if previous and previous["id"] == candidate["project_id"]:
                        approved_roots.append(pair["path"])

    def admit(candidate):
        if strict and not Path(candidate["root_path"]).is_dir():
            # is_dir() hides OS errors on some Python versions; only definite absence is 404.
            with contextlib.suppress(FileNotFoundError, NotADirectoryError):
                Path(candidate["root_path"]).stat()
            if candidate["kind"] in ("manual", "project"):
                raise admission.DestinationError("asset_root_unreachable", 503)
            raise admission.DestinationError("asset_destination_not_found", 404)
        result = admission.admit(candidate, require_directory=strict)
        if strict:
            root = asset_mounts.canonical_path(result["root_path"]) if state is not None else result["root_path"]
            result["root_fingerprint"] = admission.root_fingerprint(root)
        return result

    def check_destination():
        if internal:
            return admit({"kind": "internal", "root_path": str(ASSETS_ROOT / project),
                "project_name": project, "relative_dir": relative_dir})
        def allowed(mount):
            if not strict:
                return _allowed_mount(state, mount, owner)
            if state is None:
                return True
            if not approved_roots:
                return False
            root = extended_path(Path(mount["path"]).expanduser()).resolve()
            if not root.is_dir():
                raise admission.DestinationError("asset_root_unreachable", 503)
            return any(asset_mounts.normalized_path(path) == asset_mounts.normalized_path(root) for path in approved_roots)

        manual = registered if registered and allowed(registered) else None
        auto = candidate_auto if candidate_auto and allowed(candidate_auto) else None
        if auto and not strict:
            require_project_role(request, auto["project_id"], *rbac.PROJECT_ROLES)
        mount = manual or auto
        if mount:
            root = Path(mount["path"]).expanduser()
            if not root.is_absolute():
                raise HTTPException(status_code=400, detail="대상 폴더 절대 경로가 필요합니다")
            if state is not None:
                resolved = extended_path(root).resolve() if strict else _resolve_mount_path(str(root)) or root
                root = Path(str(path_comparison_key(resolved)))
            return admit({"kind": "manual" if manual else "project", "root_path": os.path.normpath(str(root)),
                    "project_id": mount.get("project_id", ""), "project_name": mount["name"], "relative_dir": relative_dir})
        if registered or known:
            raise HTTPException(status_code=404, detail="프로젝트 폴더를 확인할 수 없습니다")
        if not project or asset_destination.validate_relative(project) != project or "/" in project:
            raise HTTPException(status_code=404, detail="프로젝트 없음")
        local_root = safe_join(ASSETS_ROOT, project)
        if local_root is None or not asset_mounts.allowed(state, project, local_root):
            raise HTTPException(status_code=404, detail="프로젝트 없음")
        if not local_root.is_dir():
            if strict:
                with contextlib.suppress(FileNotFoundError, NotADirectoryError):
                    local_root.stat()
            raise HTTPException(status_code=404, detail="프로젝트 없음")
        return admit({"kind": "internal", "root_path": os.path.normpath(str(local_root)),
                "project_name": project, "relative_dir": relative_dir})

    result = admission.check_filesystem(check_destination) if strict else check_destination()
    if strict:
        db.require_share_operation_epoch()
        if active_account.account_epoch() != epoch:
            raise HTTPException(409, "asset_destination_account_changed")
    return result


def _upload_target(request, project, relative_dir):
    from .. import active_account
    from ..services import asset_destination
    if project in _INTERNAL_FOLDERS or project == _COMBINED_INTERNAL:
        proj_dir = _safe_project_dir(project, request)
        if not proj_dir:
            raise HTTPException(404, "프로젝트 없음")
        if project == _COMBINED_INTERNAL and not relative_dir:
            relative_dir = _PROMPT_IMPORT_PROJECT
        dest = _safe_project_resolve(project, proj_dir, relative_dir) if relative_dir else proj_dir
        if not dest or not dest.is_dir():
            raise HTTPException(400, "대상 폴더 없음")
        return {'project_dir': proj_dir, 'directory': dest, 'destination': None}
    account = getattr(getattr(request, "state", None), "account", None)
    owner = actor_id(request) if account else (active_account.active_uid() or actor_id(request))
    try:
        relative_dir = asset_destination.validate_relative(relative_dir)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    destination = folder_destination(request, project, relative_dir, owner)
    local = ASSETS_ROOT / _PROMPT_IMPORT_PROJECT
    local.mkdir(parents=True, exist_ok=True)
    return {'directory': local, 'destination': destination, 'owner': owner}


def _commit_upload_file(request, project, target, tmp, size, digest, name, *, reuse=False):
    from ..services import asset_destination, asset_sync
    kind, directory = _media_type(name), target['directory']
    if target['destination'] is None:
        path = (_find_or_commit_media(tmp, directory, name, digest, kind, size)[0] if reuse
                else _commit_unique_tmp(tmp, directory, name))
        relative = path.relative_to(target['project_dir']).as_posix()
        receipt = _register_import_sync(request, path, f"asset:{project}|{relative}", digest, size, kind, None)
        if receipt.get('sync_state') != 'registration_failed':
            asset_sync.wake()
        return {'saved': relative, 'registered': receipt}
    path, _ = _find_or_commit_media(tmp, directory, name, digest, kind, size)
    file_path = f"asset:{_PROMPT_IMPORT_PROJECT}|{path.name}"
    try:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            receipt = asset_destination.register(conn, path=path, file_path=file_path, digest=digest,
                size=size, media_type=kind, owner=target['owner'], destination=target['destination'], name=name)
        if receipt['sync_state'] != 'held':
            asset_sync.wake()
        return {'queued': receipt}
    except Exception:
        return {'queued': {"name": name, "file_path": file_path, "asset_content_id": "sha256:" + digest,
                           "sync_state": "registration_failed"}}


async def _queue_folder_upload(request, project, relative_dir, files):
    from ..services import asset_destination
    _validate_upload_batch(files)
    target = await to_thread_non_abandon(_upload_target, request, project, relative_dir)
    local = target['directory']
    queued, skipped = [], []
    for up in files:
        name = Path((up.filename or "").replace("\\", "/")).name
        media_type = _media_type(name)
        if not media_type:
            skipped.append(name)
            continue
        try:
            asset_destination.validate_relative(name)
            tmp, size, digest = await _stream_upload_tmp(up, local)
        except _UploadTooLarge:
            skipped.append(name)
            continue
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            if not size:
                skipped.append(name)
                continue
            result = await to_thread_non_abandon(_commit_upload_file, request, project, target, tmp, size, digest, name)
            queued.append(result['queued'])
        finally:
            await to_thread_non_abandon(tmp.unlink, missing_ok=True)
    return {"saved": [], "skipped": skipped, "queued": queued}


async def _upload_files_loop(
    files: list[UploadFile],
    dest: Path,
    proj_dir: Path,
    saved: list[str],
    skipped: list[str],
    commit_attempted: list[bool],
    request: Request,
    project: str,
    registered: list[dict],
) -> None:
    for up in files:
        raw = os.path.basename((up.filename or "").replace("\\", "/"))
        if not raw:
            continue
        if _media_type(raw) is None:  # 미디어(이미지/영상/오디오)만 — 그 외는 제외
            skipped.append(raw)
            continue
        try:
            tmp, size, digest = await _stream_upload_tmp(up, dest)  # 청크 스트리밍 + 크기 상한
        except _UploadTooLarge:
            skipped.append(raw)  # 상한 초과 파일은 건너뛰고 나머지는 저장
            continue
        except Exception as e:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"저장 실패({raw}): {e}")
        if size == 0:
            tmp.unlink(missing_ok=True)
            skipped.append(raw)
            continue
        # 원자적 확정(hardlink/O_EXCL — 덮어쓰기·race 방지)도 스레드로(R7 2-G') —
        # non-abandon(코덱스 P1): 취소돼도 커밋 스레드 완료까지 대기.
        commit_attempted[0] = True  # 취소돼도 finally 의 트리 무효화가 돌게 먼저 표시
        result = await to_thread_non_abandon(_commit_upload_file, request, project,
            {'directory': dest, 'project_dir': proj_dir, 'destination': None}, tmp, size, digest, raw)
        saved.append(result['saved'])
        registered.append(result['registered'])


def _register_import_sync(request, path, file_path, digest, size, media_type, target_project_id):
    from .. import active_account
    from ..services import asset_sync
    project_id = target_project_id if isinstance(target_project_id,str) else ""
    if len(project_id)>100:
        raise HTTPException(status_code=400,detail="invalid_asset_project")
    try:
        account = getattr(getattr(request,"state",None),"account",None)
        return asset_sync.register_local(path,file_path,digest,size,media_type,
            actor_id(request) if account else (active_account.active_uid() or actor_id(request)),project_id or None)
    except Exception:  # 로컬 바이트는 보존하고 영속 예약 실패를 명시한다.
        return {"asset_content_id":"sha256:"+digest,"sync_state":"registration_failed","target_project_id":project_id or None}


def _commit_capture_and_sync(tmp,cap_dir,name,digest,size,project,proj_dir,request,target_project_id):
    target,reused,token=_commit_capture_with_discard_token(tmp,cap_dir,name,digest,size,project,proj_dir)
    info=_register_import_sync(request,target,f"asset:{project}|{target.relative_to(proj_dir).as_posix()}",digest,size,"image",target_project_id)
    return target,reused,token,info


def _commit_import_and_sync(tmp,dest,name,digest,media_type,size,request,target_project_id):
    target,reused=_find_or_commit_media(tmp,dest,name,digest,media_type,size)
    info=_register_import_sync(request,target,f"asset:{_PROMPT_IMPORT_PROJECT}|{target.name}",digest,size,media_type,target_project_id)
    return target,reused,info


@router.post("/capture", dependencies=[Depends(_require_local_assets)])
async def upload_capture(request: Request, file: UploadFile = File(...),
                         target_project_id: str = Form(""), target_workspace_id: str = Form("")):
    from ..services.asset_sync import capture_local_operation
    from ..db import pinned_share_operation
    operation = await to_thread_non_abandon(capture_local_operation,request)
    with pinned_share_operation(operation):
        return await _upload_capture(request,file,target_project_id,target_workspace_id)


async def _upload_capture(request, file, target_project_id, target_workspace_id):
    """붙여넣은 그림·부분수정 결과를 **이 PC 설치 폴더의 captures** 에 저장 + asset 토큰용 정보 반환.

    ★2026-09-29 Jay "옛 방식으로 해야한다": 09-28 에 프로젝트 폴더(NAS)로 옮겼던 것을 되돌렸다.
    그 PC 에만 있으므로 캔버스가 빨간 테두리·오른쪽 위 마크로 알린다. 옛 앱이 보내는 project 폼 값은
    인자로 받지 않는다 — FastAPI 는 모르는 폼 필드를 거부하지 않으므로 하위호환은 그대로다(2026-10-03 L1-7)."""
    _validate_upload_batch([file])
    project = "captures"  # 응답 토큰도 asset:captures|… 로 고정(같은 이름의 등록 폴더로 새지 않게)
    proj_dir = cap_dir = (ASSETS_ROOT / project).resolve()
    cap_dir.mkdir(parents=True, exist_ok=True)
    try:
        tmp, size, digest = await _stream_upload_tmp(file, cap_dir)
    except _UploadTooLarge:
        raise HTTPException(
            status_code=413,
            detail=(
                "캡쳐가 너무 큽니다"
                f"(최대 {upload_limits.format_byte_limit(asset_io.UPLOAD_MAX_BYTES)})"
            ),
            headers=upload_limits.limit_headers(asset_io.UPLOAD_MAX_BYTES),
        )
    if size == 0:
        tmp.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="빈 캡쳐")
    # 임포트와 동일 — 같은 내용(sha256)이 이미 captures 에 있으면 재사용(중복 방지). 크기 우선 비교로 가속.
    commit_attempted = False
    try:
        name = f"capture-{datetime.now().strftime('%Y%m%d-%H%M%S')}.png"  # 충돌은 _commit 이 _2 로 회피
        commit_attempted = True  # 취소 재전파 전 실제 파일 확정 가능 — finally 무효화 기준
        target, reused, discard_token, sync_info = await to_thread_non_abandon(
            _commit_capture_and_sync,
            tmp,
            cap_dir,
            name,
            digest,
            size,
            project,
            proj_dir,
            request,
            target_project_id,
        )
    except BaseException:
        # 스트리밍이 끝난 뒤 중복 검사·최종 확정에서 실패해도 .part 파일을 남기지 않는다.
        tmp.unlink(missing_ok=True)
        raise
    finally:
        if commit_attempted:
            asset_tree.invalidate_project_tree(proj_dir)
            asset_tree.invalidate_combined_tree(ASSETS_ROOT, _INTERNAL_FOLDERS)  # Assets 의 imp/cap 합본
    rel = target.relative_to(proj_dir).as_posix()
    if reused:
        return {
            "project": project, "path": rel, "name": target.name, "type": "image",
            "reused": True, "sha256": digest, "bytes": size,
            **sync_info,
        }
    return {
        "project": project,
        "path": rel,
        "name": target.name,
        "type": "image",
        "sha256": digest,  # 나중에 원본이 옮겨져도 내용으로 다시 찾기 위한 표식
        "bytes": size,
        **sync_info,
        # 신규 파일에만 1회용 정리 토큰 — 생성 요청이 확정 거절(4xx)로 끝난 고아만
        # 프론트가 이 토큰으로 지울 수 있다(아래 /capture-discard).
        "discard_token": discard_token,
    }


# ── 캡처 고아 정리 — 부분 수정이 올린 캡처가 생성 요청 확정 실패로 잡과 연결되지 못한
# 경우의 1회용 삭제. 임의 경로 삭제를 막기 위해 서버가 신규 업로드에만 발급한 토큰으로만
# 동작하고, reference 가 참조 중이면 지우지 않는다(코덱스 합의). 단일 프로세스 전제의
# 인메모리 토큰(TTL 15분) — 앱 재시작이면 토큰 소멸 = 정리 포기(비파괴 방향).
_CAPTURE_DISCARD_TTL = 15 * 60.0
# token -> (프로젝트, 상대경로, 확정 당시 물리경로 비교키, 내용 지문, 만료 monotonic)
#  ★2026-09-28: 캡처가 프로젝트 폴더로 옮겨가면서 파일명 하나로는 대상을 특정할 수 없다.
#  지우기 직전에 **그때 그 파일이 맞는지**(절대경로·지문)까지 확인한다 — 15분 사이 프로젝트
#  폴더 설정이 바뀌면 같은 상대경로가 다른 파일을 가리킬 수 있다(Codex 지적).
_capture_discard_tokens: dict[str, tuple[str, str, str, str, float]] = {}
# RLock: reuse 확정(_finalize_reused_capture)과 삭제(discard)가 같은 락 경계를 공유해야
# 'B 가 reused 로 고른 파일을 A 의 discard 가 그 사이 지우는' 경합이 닫힌다(코덱스 BLOCK).
_capture_discard_lock = threading.RLock()


def _capture_path_key(target: Path) -> str:
    """같은 물리 파일의 드라이브 대소문자·extended path·알려진 UNC 별칭을 한 키로 맞춘다."""
    resolved = path_comparison_key(target.resolve())
    mapped = unc_for_drive(str(resolved))
    comparable = path_comparison_key(Path(mapped or str(resolved)))
    return os.path.normcase(str(comparable))


def _commit_capture_with_discard_token(
    tmp: Path, cap_dir: Path, name: str, digest: str, size: int, project: str, proj_dir: Path
) -> tuple[Path, bool, Optional[str]]:
    """워커 스레드에서 실행 — 커밋/재사용 판정과 토큰 발급·무효화를 discard 와 같은 락
    안에서 원자로 처리한다(코덱스 BLOCK 2차: 신규 커밋과 토큰 발급 사이에 reuse 가
    끼어들면, reuse 확정 이후 발급된 토큰으로 참조 중인 파일이 삭제될 수 있었다).

    · 신규 커밋 → 같은 락 안에서 토큰 발급 = 이후의 reuse 확정이 반드시 그 토큰을 본다.
    · reuse → 옛 토큰 무효화 + 파일 실존 검증(discard 가 pop→검사→unlink 를 같은 락
      안에서 다 하므로, 여기서 보인 파일은 이후 옛 토큰으로 절대 지워지지 않는다).
      이미 지워졌으면 사라진 경로 응답 대신 409 로 재시도를 유도한다."""
    from ..db import share_operation_write
    try:
        cap_dir = cap_dir.resolve()
        key = (os.path.normcase(str(cap_dir)), digest, "image", size)
        with asset_io._media_commit_lock(key):
            existing = asset_io.find_same_media(cap_dir, digest, "image", size)
            # Admission precedes the discard lock; no DB/gate wait while holding it.
            with share_operation_write(), _capture_discard_lock:
                target = existing or asset_io.commit_unique_tmp(tmp, cap_dir, name)
                rel = target.relative_to(proj_dir).as_posix()
                if existing is not None:
                    _invalidate_capture_discard_tokens(target)
                    if not target.exists():
                        raise HTTPException(status_code=409, detail="캡처가 방금 정리되었습니다 — 다시 시도하세요")
                    return target, True, None
                return target, False, _issue_capture_discard_token(project, rel, target, digest)
    finally:
        tmp.unlink(missing_ok=True)


def _issue_capture_discard_token(project: str, rel: str, target: Path, digest: str) -> str:
    now = time.monotonic()
    target_key = _capture_path_key(target)
    with _capture_discard_lock:
        # 만료 청소 + 같은 파일을 가리키는 옛 토큰 제거(새 업로드가 상태의 기준)
        for t, (_p, _r, key, _sha, exp) in list(_capture_discard_tokens.items()):
            if exp < now or key == target_key:
                _capture_discard_tokens.pop(t, None)
        token = secrets.token_urlsafe(16)
        _capture_discard_tokens[token] = (
            project, rel, target_key, digest, now + _CAPTURE_DISCARD_TTL,
        )
    return token


def _invalidate_capture_discard_tokens(target: Path) -> None:
    target_key = _capture_path_key(target)
    with _capture_discard_lock:
        for t, (_p, _r, key, _sha, _exp) in list(_capture_discard_tokens.items()):
            if key == target_key:
                _capture_discard_tokens.pop(t, None)


class CaptureDiscardIn(BaseModel):
    token: str


@router.post("/capture-discard", dependencies=[Depends(_require_local_assets)])
def discard_capture(body: CaptureDiscardIn, request: Request):
    """캡처 고아 정리 — 신규 업로드에 발급된 1회용 토큰으로만. 프론트는 생성 요청이
    서버에 커밋되지 않았음이 확실한 실패(400/422)일 때만 부른다 — 네트워크 오류·5xx·
    타임아웃은 커밋됐을 수 있어 부르지 않는다(그 잔존은 문서화된 수용 사항)."""
    require_local_machine_request(
        request, "캡처 정리는 해당 작업자 PC에서만 실행할 수 있습니다"
    )
    from .. import db
    with db.pinned_share_operation():
        return _discard_capture(body, request)


def _discard_capture(body: CaptureDiscardIn, request: Request):
    from .. import db
    now = time.monotonic()
    with _capture_discard_lock:
        entry = _capture_discard_tokens.get(body.token)
    if entry is None or entry[4] < now:
        raise HTTPException(status_code=404, detail="정리 토큰이 없거나 만료되었습니다")
    project, rel, committed_key, committed_sha = entry[0], entry[1], entry[2], entry[3]
    proj_dir = _safe_project_dir(project, request)
    target = _safe_resolve(proj_dir, rel) if proj_dir else None
    if not proj_dir or target is None:
        raise HTTPException(status_code=400, detail="잘못된 경로")
    if _capture_path_key(target) != committed_key:
        raise HTTPException(status_code=409, detail="그때 올린 파일이 아니라 지우지 않습니다")
    if target.exists() and _sha256_file(target) != committed_sha:
        raise HTTPException(status_code=409, detail="그때 올린 파일이 아니라 지우지 않습니다")
    with get_connection() as conn:
        row = conn.execute("SELECT 1 FROM reference WHERE file_path = ? LIMIT 1", (f"asset:{project}|{rel}",)).fetchone()
        managed = conn.execute("SELECT 1 FROM asset_sync_outbox o JOIN asset_location l ON l.location_id=o.local_location_id WHERE l.original_file_path=? AND o.project_id<>'' AND o.state IN ('queued','uploading','retrying','ready') LIMIT 1", (f"asset:{project}|{rel}",)).fetchone()
    with db.share_operation_write(), _capture_discard_lock:
        # A reuse between the checks and unlink invalidates this token under the same lock.
        if _capture_discard_tokens.pop(body.token, None) != entry:
            raise HTTPException(status_code=404, detail="정리 토큰이 없거나 만료되었습니다")
        if managed:
            raise HTTPException(status_code=409, detail="서버 보관이 예약된 자료라 로컬 캐시를 유지합니다")
        if row:
            raise HTTPException(status_code=409, detail="생성물이 참조하는 파일이라 지우지 않습니다")
        # 이미 없으면 정리 목적은 달성됐다. 파일이 있을 때만 지문을 확인해 같은 자리에 생긴
        # 다른 파일을 지우지 않는다. 토큰은 위에서 pop 했으므로 이 성공도 1회용이다.
        if target.exists():
            try:
                target.unlink(missing_ok=True)
            except OSError:
                raise HTTPException(status_code=409, detail="파일을 지우지 못했습니다")
        # 한계: 업로드 재사용 없이 다른 project 별칭으로 직접 참조한 경우 exact logical 조회는
        # 그 별칭을 못 본다. 완전 차단은 reference 에 물리경로 색인을 추가하는 별도 DB 작업이다.
    try:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            with _capture_discard_lock:
                # A new capture may recreate this path after unlink; keep its ready location.
                if not target.exists():
                    conn.execute("UPDATE asset_location SET state='missing' WHERE original_file_path=? AND kind='local'", (f"asset:{project}|{rel}",))
    finally:
        asset_tree.invalidate_project_tree(proj_dir)
        asset_tree.invalidate_combined_tree(ASSETS_ROOT, _INTERNAL_FOLDERS)
    return {"ok": True}


_LOCATE_MAX_TOKENS = 200


class LocateFingerprint(BaseModel):
    sha256: str = Field(default="", max_length=128)
    bytes: int = 0


class LocateIn(BaseModel):
    # 한 번에 받는 수·길이 상한(2026-09-30 Codex P2) — 앱은 200개씩 보낸다(LOCATE_BATCH). 같은 PC 의 같은 버전 허브만
    # 부르는 로컬 경로라 옛 앱과 섞이지 않는다.
    tokens: list[Annotated[str, Field(max_length=4096)]] = Field(default_factory=list, max_length=_LOCATE_MAX_TOKENS)
    # 이 캔버스 탭에 지정된 팀 워크스페이스(씬 파일에 함께 온다). 있으면 **그 공간에 등록된
    # 프로젝트 폴더부터** 찾고, 거기서 찾히면 다른 곳은 보지 않는다 — 같은 이름이 여러 곳에
    # 있어도 헷갈리지 않는다(Jay 2026-09-28).
    workspace_id: str = ""
    # 자동 복구 한 번(F5 한 번)을 가리키는 id. 같은 id 의 요청들은 첫 스캔을 같이 쓴다 —
    # 참조를 200개씩 여러 번 묻는 동안 같은 NAS 폴더를 매번 다시 훑지 않게. 없으면 매번 새로 훑는다.
    scan_id: str = Field(default="", max_length=64)
    # 토큰 → 그 참조가 든 내용 지문(씬에 함께 저장된 content_sha·bytes, 2026-09-29). 이 PC 에 사본이 없어도
    # (남이 준 씬) 내용으로 찾게 한다. 한 토큰을 쓰는 참조가 **모두 같은 지문**일 때만 온다(클라이언트가 거른다).
    # 한 번에 받는 토큰 수만큼만 받는다 — 무관한 지문 수만 개로 메모리·CPU 를 쓰게 두지 않는다(Codex).
    fingerprints: dict[Annotated[str, Field(max_length=4096)], LocateFingerprint] = Field(default_factory=dict, max_length=_LOCATE_MAX_TOKENS)
    # '레퍼런스 찾기' 단추(사용자가 누를 때만, Jay 2026-09-29) — PM 프로젝트의 render 폴더까지 훑고, render 안을
    # 가리키는 참조에도 '서버에 없음'을 말한다. 자동 복구는 render 를 훑지 않는다(렌더 프레임이 폴더를 채워 느리다).
    include_render: bool = False
    # 토큰 → 참조에 적힌 에셋 대장 번호(2026-09-30). 한 토큰의 참조가 **모두 같은 번호**일 때만 온다(지문과 같은 규칙).
    # 번호가 있으면 논리 파일을 따른다 — 옮겨졌으면 새 자리로(넣을 때 판과 달라도, 대장이 아는 지금 판이 맞으면).
    registry_ids: dict[Annotated[str, Field(max_length=4096)], Annotated[str, Field(max_length=64)]] = Field(default_factory=dict, max_length=_LOCATE_MAX_TOKENS)


def _valid_fingerprint(fp: Optional[LocateFingerprint]) -> Optional[tuple[str, int]]:
    """모양이 맞는 지문만 쓴다(sha256 16진 64자·크기 1 이상) — 아니면 없는 것으로 본다."""
    if fp is None:
        return None
    sha = fp.sha256.strip().lower()
    if fp.bytes > 0 and len(sha) == 64 and all(c in "0123456789abcdef" for c in sha):
        return sha, fp.bytes
    return None


def lookup_registry(
    request: Request, ids: list[str], shas: list[tuple[str, int]], tails: list[str]
) -> Optional[dict[str, Any]]:
    """에셋 대장 후보 조회(위임 모드면 공유 서버, 아니면 자기 DB). 실패·옛 서버·대장 없음 = None → 직접 훑기."""
    return _asset_registry_api.lookup_for_request(request, ids, shas, tails)


_log = logging.getLogger("mvhub.assets")


@router.post("/locate", dependencies=[Depends(_require_local_assets)])
def locate_legacy_assets(body: LocateIn, request: Request):
    """지금 이 PC 에서 **열리지 않는** 씬 참조를, 보이는 프로젝트 폴더의 같은 파일로 이어 준다.

    ★Jay 2026-09-28: "어느 방식으로 가져와도 서버에 그 파일이 있다면 모두에게 똑같이 보이게".
    그래서 두 가지를 모두 본다.
      · `imports`·`captures` 사본 참조 — 예전에 설치 폴더 안으로 복사된 것
      · 프로젝트 이름은 붙었지만 **이 PC 가 그 프로젝트를 못 보는** 참조 — 같은 폴더를 사람마다
        다른 이름·다른 깊이로 등록해 생긴다(`뻘뻘뻘`=…/10_ai, `뻘뻘뻘_RnD`=…/10_ai/assets).

    무엇으로 같은 그림인지 알아보는지는 참조마다 다르다(2026-09-29, Codex 합의 — `download.jpg` 같은
    흔한 이름이 엉뚱한 그림을 붙였다).
      · **지문이 있으면 내용으로만** — 참조가 든 지문(요청 fingerprints)이 먼저, 없으면 이 PC 사본의 지문.
        못 찾으면 거기서 멈춘다(경로·이름으로 내려가지 않는다).
      · 지문 없는 **사본** 참조(imports·captures)는 **잇지 않는다** — 그 경로는 그 PC 안 임의 사본 자리라
        이름 말고는 근거가 없다. 경로·이름 후보는 '서버에 없음' 판정에만 쓴다.
      · 지문 없는 **프로젝트** 참조(에셋 창에서 끌어온 것 — 지문이 원래 없다)는 경로로 — 끝의 두 조각 이상이
        같은 것(양방향), 없으면 폴더 경로가 같고 확장자만 다른 것. 이름만 같은 것으로는 잇지 않는다.
    어느 단계든 **정확히 한 곳에서만** 찾혔을 때만 바꾼다 — 여러 곳에 있으면 어느 것인지 단정할 수 없어 그대로 둔다.

    못 고친 참조 중 둘은 따로 알려 준다(Jay 2026-09-29 — 캔버스가 빨간 테두리로 그린다).
      · `missing` — 이 PC 에서도 안 열리고, 등록한 폴더를 **전부 끝까지** 훑어도 후보가 하나도 없다.
        이 PC 사본이 참조의 지문과 **다른 그림**이어도 missing 이다(안 그러면 그 다른 그림이 그대로 보인다).
      · `local` — 설치 폴더 안 옛 사본(imports·captures)에만 있다. 같은 내용이 서버에 한 곳도 없다
    NAS 가 끊겨 폴더를 못 읽으면 어느 쪽도 말하지 않는다 — '없는 것'과 '못 읽는 것'을 섞지 않는다.

    나머지 미해결도 둘을 따로 알려 준다(2026-09-29 — 앱이 판정을 기억해 다음 실행에 다시 훑지 않게, Jay "2 새 안").
      · `open` — 이 PC 에서 이미 열린다(손대지 않은 참조).
      · `incomplete` — 판정을 못 끝냈다: 볼 폴더를 다 해석하지 못했거나(NAS 끊김·죽은 옛 등록) 끝까지 못 훑었다.
        앱은 이것만 기억하지 않고 다음 실행에 다시 묻는다. 후보가 여럿이거나 근거가 없어 못 이은 것은 여기 없다.
    missing·local·open·incomplete 는 모두 `unresolved` 의 부분집합이고, 한 토큰은 많아야 하나에 들어간다.
    옛 앱은 open·incomplete 를 모르고 지나간다."""
    started = time.perf_counter()
    fixed: list[dict[str, Any]] = []
    unresolved: list[str] = []
    missing: list[str] = []
    local_only: list[str] = []
    opened: list[str] = []
    incomplete: list[str] = []
    # 토큰 → 실린 목록(missing/local/open/incomplete 중 하나) — 중복 토큰에 같은 답을 싣는다
    status_of: dict[str, list[str]] = {}
    # 판정 보류(어느 목록에도 안 든 unresolved)의 이유 — 캔버스가 빨간 테두리 안에 적는다(Jay 2026-09-30)
    held_why: dict[str, dict[str, Any]] = {}

    def note(token: str, bucket: list[str]) -> None:
        bucket.append(token)
        status_of[token] = bucket

    owner = actor_id(request)
    # 내가 등록한 폴더도 PM 프로젝트도 **모두** 뒤진다 — 둘 다 같은 서버(NAS)를 가리키므로
    # 어느 쪽에서 찾든 같은 파일이다(Jay 2026-09-28). 이름이 겹쳐도 빼지 않는다. 대신 아래에서
    # 후보를 **물리 경로로 묶어** 같은 파일이 두 번 세어지지 않게 한다 — 같은 폴더를 두 이름·두
    # 깊이로 등록하면(`뻘뻘뻘`=…/10_ai, `뻘뻘뻘_RnD`=…/10_ai/assets) 한 그림이 두 곳에서
    # 찾히는데, 그걸 '여럿'으로 세면 도리어 아무것도 못 고친다.
    restore = _restore_state()
    registered_names = {m["name"] for m in _owner_mounts(owner)}
    manual_mounts = [m for m in _owner_mounts(owner) if _allowed_mount(restore, m, owner)]
    auto_mounts = [m for m in _auto_project_mounts(request) if _allowed_mount(restore, m, owner)]
    mounts = [
        m
        for m in [*manual_mounts, *auto_mounts]
        if m["name"] not in _INTERNAL_FOLDERS and m["name"] != _COMBINED_INTERNAL
    ]
    names = {m["name"] for m in mounts}
    manual_names = {m["name"] for m in manual_mounts}
    auto_names = {m["name"] for m in auto_mounts}

    def same_folder(a: dict[str, str], b: dict[str, str]) -> bool:
        pa = _resolve_mount_path(a["path"]) if a.get("path") else None
        pb = _resolve_mount_path(b["path"]) if b.get("path") else None
        return pa is not None and pb is not None and _capture_path_key(pa) == _capture_path_key(pb)

    # 같은 이름을 개인 등록과 PM 이 **서로 다른 실제 폴더**로 가리키면 그 이름으로는 잇지 않는다(2026-09-29,
    # Codex 합의) — 이 PC 는 개인 쪽으로 푸는데 다른 PC 는 PM 쪽으로 풀어, 이은 참조가 PC 마다 다른 폴더를
    # 가리킨다. 한쪽을 해석할 수 없어도 다른 것으로 본다. 같은 폴더를 양쪽에 등록한 흔한 구성은 그대로 잇는다.
    split_names = {
        a["name"] for a in auto_mounts for m in manual_mounts if m["name"] == a["name"] and not same_folder(m, a)
    }
    # 에셋 트리와 같은 규칙 — PM 프로젝트로 풀리는 이름만 render 를 숨긴다(개인 등록이 살아 있으면 이 PC 는
    # 개인 쪽으로 풀어 render 가 보인다, _project_dir_info). 이름마다 한 번만 판정한다.
    render_hidden: dict[str, bool] = {}

    def hides_render(name: str) -> bool:
        if body.include_render:  # '레퍼런스 찾기' 단추 — render 까지 훑는다
            return False
        if name not in render_hidden:
            render_hidden[name] = name in auto_names and (
                name not in manual_names or _mount_dir(name, owner) is None
            )
        return render_hidden[name]

    fingerprints_used = 0  # 참조가 든 지문으로 찾은 토큰 수(기록용) — 지문은 처리하는 토큰 것만 읽는다
    project_dirs: list[tuple[str, Path]] = []
    for name in sorted(names):
        proj_dir = _safe_project_dir(name, request)
        if proj_dir:
            project_dirs.append((name, proj_dir))
    # '서버에 없다'는 등록한 폴더를 **모두 훑었을 때만** 말한다(Codex 2026-09-29). 이름 해석
    # (_safe_project_dir)은 ① 죽은 등록 대신 설치 폴더의 같은 이름 폴더로 넘어가고 ② 같은 이름을 개인
    # 등록과 PM 이 다른 폴더로 가리키면 개인 쪽만 준다 — 그래서 등록한 **원래 경로**가 살아 있고,
    # 그 이름으로 실제로 훑는 폴더와 같은 곳인지 하나씩 본다. 방금 해석한 경로라 대부분 TTL 캐시를 친다.
    # ponytail: 고장 난 옛 등록이 하나라도 있으면 그 PC 는 빨강을 못 낸다(안전한 쪽). 필요해지면
    #   그 경로의 공유 뿌리가 닿는지로 '옛 등록'과 'NAS 끊김'을 가른다.
    searched = dict(project_dirs)

    def searched_as_registered(m: dict[str, str]) -> bool:
        real = _resolve_mount_path(m["path"]) if m.get("path") else None
        here = searched.get(m["name"])
        return real is not None and here is not None and _capture_path_key(real) == _capture_path_key(here)

    can_judge = bool(project_dirs) and all(searched_as_registered(m) for m in mounts)

    # 폴더는 **미리 다 훑지 않는다** — 필요할 때 그 폴더만 훑는다. 공간(1바퀴)에서 다 찾히면 나머지
    # 프로젝트는 아예 안 훑는다. 예전에는 공간으로 좁히기 전에 전부 훑어 좁히기가 속도에 아무
    # 효과가 없었다(Codex 2026-09-28).
    # 한 요청 안에서는 같은 폴더를 한 번만 훑고, 같은 복구 작업(scan_id)의 다음 요청도 그 스냅샷을
    # 이어 쓴다. 새 복구 작업은 새로 훑는다 — 방금 추가된 동명 파일을 놓치지 않게.
    scan_id = (body.scan_id or "").strip()
    snapshots: dict[tuple[str, bool], tuple[dict[int, list[str]], dict[str, list[str]], bool]] = {}

    def snapshot_of(name: str, proj_dir: Path) -> tuple[dict[int, list[str]], dict[str, list[str]], bool]:
        hide = hides_render(name)
        key = (str(proj_dir), hide)
        if key not in snapshots:
            snapshots[key] = _locate_snapshot(owner, scan_id, proj_dir, hide)
        return snapshots[key]

    def cut_short() -> bool:
        """판정을 못 끝냈는가 — 볼 폴더를 다 해석하지 못했거나, 이번 요청에서 훑은 폴더 중 끝까지 못 훑은 것이 있다.
        못 이은 참조는 모두 마지막 바퀴(등록 폴더 전체)를 거쳐 오므로 그때쯤 스냅샷이 다 모여 있다 — 새로 훑지 않는다."""
        return not can_judge or any(not snap[2] for snap in snapshots.values())

    dirs_by_name = dict(project_dirs)
    # 캔버스 탭에 워크스페이스가 지정돼 있으면 **그 공간의 프로젝트만** 먼저 본다(1바퀴).
    # 거기서 못 찾았을 때만 전체를 본다(2바퀴).
    workspace_id = (body.workspace_id or "").strip()
    rounds: list[list[tuple[str, Path]]] = []
    if workspace_id:
        try:
            scoped_mounts = _auto_project_mounts(request, workspace_id)
        except Exception:  # noqa: BLE001 — 그 공간을 못 읽으면 전체로 넘어간다
            scoped_mounts = []
        scoped: list[tuple[str, Path]] = []
        for mount in scoped_mounts:
            if not _allowed_mount(restore, mount, owner):
                continue
            # 이름이 아니라 **공간에 등록된 실제 폴더**를 훑는다. 이 PC 는 같은 이름의 개인 등록을
            # 먼저 보므로, 이름으로 좁히면 공간 밖 폴더를 훑게 된다(Codex 2026-09-28).
            space_dir = _resolve_mount_path(mount["path"])
            if space_dir is None:
                continue
            # 이 PC 에서 그 이름이 **다른 폴더**로 풀리면 쓰지 않는다 — 고친 참조가 이 PC 에서는
            # 엉뚱한 폴더를 가리키게 된다.
            here = dirs_by_name.get(mount["name"])
            if here is not None and _capture_path_key(here) != _capture_path_key(space_dir):
                continue
            scoped.append((mount["name"], space_dir))
        if scoped:
            rounds.append(scoped)
    rounds.append(project_dirs)

    def dedupe(cands: list[tuple[str, str]]) -> list[tuple[str, str]]:
        """같은 물리 파일을 가리키는 후보는 하나로 본다 — 한 폴더를 두 이름으로 등록했을 때
        같은 그림이 두 번 세어져 '여럿이라 못 고른다'가 되는 것을 막는다."""
        out: list[tuple[str, str]] = []
        seen_files: set[str] = set()
        for name, rel in cands:
            base = dirs_by_name.get(name)
            target = _safe_resolve(base, rel) if base else None
            key = _capture_path_key(target) if target else f"{name}|{rel}"
            if key in seen_files:
                continue
            seen_files.add(key)
            out.append((name, rel))
        return out

    def pick(cands: list[tuple[str, str]], complete: bool) -> Optional[dict[str, Any]]:
        """후보가 (같은 파일끼리 묶고 나서) 정확히 하나이고, 폴더를 끝까지 훑었을 때만 고른다.
        개인·PM 이 서로 다른 폴더로 가리키는 이름으로는 잇지 않는다 — 같은 파일이 다른 이름으로도
        찾히면 그 이름을 쓰도록, 묶기 전에 그런 이름을 뒤로 보낸다."""
        if not complete:
            return None
        merged = dedupe(sorted(cands, key=lambda cand: cand[0] in split_names))
        if len(merged) != 1 or merged[0][0] in split_names:
            return None
        return {"project": merged[0][0], "path": merged[0][1]}

    def reason(why: str, cands: list[tuple[str, str]]) -> dict[str, Any]:
        """보류 이유(Jay 2026-09-30 — 캔버스가 빨간 테두리 안에 적는다). 물리 파일로 묶은 뒤의 후보 수·프로젝트 이름."""
        merged = dedupe(cands)
        return {"why": why, "count": len(merged), "projects": sorted({name for name, _rel in merged})[:5]}

    def path_candidates(
        rest: str, link: bool
    ) -> tuple[Optional[dict[str, Any]], bool, Optional[dict[str, Any]]]:
        """(이을 곳, 등록 폴더를 끝까지 훑었는데 경로·이름·확장자 후보가 하나도 없는가, 못 이었을 때 마지막 바퀴의 보류 이유).

        link=False 면 잇지 않고 판정만 한다(지문 없는 사본 참조·지문을 못 찾은 참조) — 그때는 전체 바퀴만 본다.
        잇는 순서: 경로(끝 두 조각 이상) → 이름만 같은 것이 있으면 거기서 멈춤 → 확장자만 다름(참조가 두 조각
        이상일 때만 — 이름뿐인 참조는 폴더 근거가 없다). 이름만 같은 파일이 있다는 건 '이 이름의 그림이 실제로
        있다'는 뜻이라 확장자 단계로 내려가지 않는다(Codex 2026-09-28). 후보는 잇지 않을 때도 판정에는 센다."""
        multi_part = len([part for part in rest.split("/") if part]) >= 2
        scopes = rounds if link else rounds[-1:]
        for i, scope in enumerate(scopes):
            by_path: list[tuple[str, str]] = []
            by_name: list[tuple[str, str]] = []
            by_ext: list[tuple[str, str]] = []
            complete = True
            for name, proj_dir in scope:
                exact, named, other_ext, scanned_all = _locate_by_path(
                    proj_dir, rest, snapshot=snapshot_of(name, proj_dir)
                )
                if not scanned_all:
                    complete = False
                by_path += [(name, r) for r in exact]
                by_name += [(name, r) for r in named]
                by_ext += [(name, r) for r in other_ext]
                # 일찍 끊지 않는다 — 같은 파일을 두 이름으로 등록했을 수도 있어 묶어 보기 전에는 '여럿'인지 모른다.
            if link:
                if by_path:
                    entry = pick(by_path, complete)
                elif by_name or not multi_part:
                    # 같은 이름이 다른 폴더에 있거나 참조가 이름뿐이다 — 이름으로 잇지도, 확장자 단계로 내려가지도 않는다
                    entry = None
                else:
                    entry = pick(by_ext, complete)
                if entry:
                    return entry, False, None
            if i == len(scopes) - 1:  # 마지막 바퀴 = 등록 폴더 전체
                if len(dedupe(by_path)) > 1:
                    hint = reason("multiple", by_path)
                elif by_path:
                    hint = reason("unknown", by_path)  # 하나지만 이을 수 없다(끝까지 못 훑음·개인/PM 이 다른 폴더)
                elif by_name:
                    hint = reason("name_only", by_name)  # 같은 이름이 다른 폴더에 있다
                elif len(dedupe(by_ext)) > 1:
                    hint = reason("multiple", by_ext)
                else:
                    hint = reason("unknown", by_ext)
                return None, complete and not (by_path or by_name or by_ext), hint
        return None, False, None

    # 한 씬의 참조 수백 개가 같은 프로젝트를 가리킨다 — 폴더 해석은 이름마다 한 번만 한다
    # (수동 마운트 조회 + PM DB 조회가 들어 있다, Codex 2026-09-28).
    dir_cache: dict[str, Optional[Path]] = {}

    def project_dir_of(name: str) -> Optional[Path]:
        if name not in dir_cache:
            dir_cache[name] = _safe_project_dir(name, request)
        return dir_cache[name]

    def held_project(name: str) -> bool:
        if name in _INTERNAL_FOLDERS or project_dir_of(name) is not None:
            return False
        if restore is not None or name in registered_names:
            return True
        with get_connection() as conn:
            return repo.known_project_name(conn, name)

    # 이 PC 사본(imports·captures)의 (지문, 크기, 파일 있음) — 대장 단계와 아래 본 판정이 같은 값을 쓴다(두 번 안 읽게).
    local_cache: dict[tuple[str, str], tuple[str, int, bool]] = {}

    def local_copy(project: str, rest_path: str) -> tuple[str, int, bool]:
        key = (project, rest_path)
        if key not in local_cache:
            digest_, size_, exists_ = "", 0, False
            local = _safe_resolve((ASSETS_ROOT / project).resolve(), rest_path)
            if local and local.is_file():
                exists_ = True
                try:
                    size_ = local.stat().st_size
                except OSError:
                    size_ = 0
                if size_ > 0:
                    digest_ = _sha256_file(local) or ""
            local_cache[key] = (digest_, size_, exists_)
        return local_cache[key]

    # ── 에셋 대장 먼저(2026-09-30, docs/ASSET_REGISTRY.md) ─────────────────────────────────────
    # 대장은 **후보**일 뿐이다(Codex 합의): 후보를 이 PC 의 PM 마운트로 풀어 파일을 열고, 크기와 **지문**이 대장이 훑은
    # 그 판과 같을 때만 잇는다(지금 경로가 참조와 같은 후보는 예외 — 아래 path_ids). 그 프로젝트의 마지막 훑기가 완주가 아니거나, 대장이
    # 없으면(옛 서버·꺼짐·실패) 아무것도 하지 않고 아래 직접 훑기가 그대로 맡는다. missing·local·incomplete 판정은
    # 대장이 내지 않는다(훑기 사이 틈). 열리는 참조에는 번호만 알려 준다(open_ids — 같은 물리 파일일 때만).
    registry_fixed: dict[str, dict[str, Any]] = {}
    open_ids: dict[str, str] = {}
    # 토큰 → {물리 경로 열쇠: 번호} — 지금 경로가 참조와 같은 대장 후보. 잇기는 직접 훑기가 하고, 그 답이 이 파일이면 번호만 붙인다.
    path_ids: dict[str, dict[str, Optional[str]]] = {}
    registry_used = False
    pre: dict[str, dict[str, Any]] = {}
    for token in dict.fromkeys(body.tokens[:_LOCATE_MAX_TOKENS]):
        head, sep, rest = token.partition("|")
        project = head[len("asset:"):] if head.startswith("asset:") else ""
        if not sep or not project or not rest:
            continue
        project, rest = asset_paths.real_meta_key(project, rest)
        internal = project in _INTERNAL_FOLDERS
        if held_project(project):
            continue
        info: dict[str, Any] = {"rest": rest, "internal": internal, "open": None,
                                "id": (body.registry_ids.get(token) or "").strip()}
        fp = _valid_fingerprint(body.fingerprints.get(token))
        if internal:
            digest, size, _exists = local_copy(project, rest)
            fp = fp or ((digest, size) if digest and size > 0 else None)
        else:
            current = project_dir_of(project)
            here = _safe_resolve(current, rest) if current else None
            info["open"] = here if here and here.is_file() else None
        info["fp"] = fp
        pre[token] = info
    keys_ids = [i["id"] for i in pre.values() if i["id"]]
    keys_shas = [i["fp"] for i in pre.values() if i["fp"]]
    keys_tails = [i["rest"] for i in pre.values() if not i["internal"] and len([p for p in i["rest"].split("/") if p]) >= 2]
    found = lookup_registry(request, keys_ids, keys_shas, keys_tails) if pre else None
    if found:
        registry_used = True
        complete_pids = {pid for pid, p in (found.get("projects") or {}).items() if p and p.get("complete")}
        mount_by_pid = {m.get("project_id"): m for m in auto_mounts if m.get("project_id")}

        def usable(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
            return [r for r in rows if r and r.get("state") == "present" and r.get("project_id") in complete_pids]

        def local_of(row: dict[str, Any]) -> Optional[tuple[str, Path]]:
            mount = mount_by_pid.get(row["project_id"])
            if not mount or mount["name"] in split_names:
                return None
            base = dirs_by_name.get(mount["name"])
            real = _resolve_mount_path(mount["path"]) if mount.get("path") else None
            if base is None or real is None or _capture_path_key(base) != _capture_path_key(real):
                return None  # 이 PC 에서 그 이름이 다른 폴더로 풀린다 — 이으면 엉뚱한 곳을 가리킨다
            target = _safe_resolve(base, row["path"])
            return (mount["name"], target) if target else None

        def same_version(row: dict[str, Any], target: Path) -> bool:
            # 크기가 같아도 **지문까지** 대조한다(Codex P1 2026-09-30) — 같은 크기로 내용을 바꾸고 수정시각을 보존하면
            # 크기·시각만으로는 다른 그림이 붙는다. 후보 몇 개만 읽으니 NAS 부하는 작다(size+시각은 훑기의 재지문 생략용일 뿐).
            try:
                st = target.stat()
            except OSError:
                return False
            return st.st_size == row.get("bytes") and _sha256_file(target) == row.get("sha256")

        for token, info in pre.items():
            if info["open"] is not None:
                rows = usable((found.get("tails") or {}).get(info["rest"]) or [])
                key = _capture_path_key(info["open"])
                ids = {r["registry_asset_id"] for r in rows
                       for loc in [local_of(r)] if loc and _capture_path_key(loc[1]) == key}
                if len(ids) == 1:
                    open_ids[token] = ids.pop()
                continue
            if info["id"]:
                row = (found.get("ids") or {}).get(info["id"])
                cands = usable([row] if row else [])
            elif info["fp"]:
                sha, size = info["fp"]
                cands = [r for r in usable((found.get("shas") or {}).get(sha) or []) if r.get("bytes") == size]
            elif not info["internal"]:
                cands = usable((found.get("tails") or {}).get(info["rest"]) or [])
                # 지금 경로가 참조와 같은 후보가 있으면 잇기는 아래 직접 훑기에 맡긴다 — 그쪽은 개인 등록 폴더까지 세어 유일할
                # 때만 잇는데, 대장은 PM 만 봐서 개인 폴더의 같은 경로 **다른 파일**을 못 센다(Codex 2026-09-30). 그 답이 이 후보와
                # 같은 물리 파일이면 번호만 붙인다. 지문도 읽지 않는다(실측: 36개 335MB 를 매번 읽어 찾기 2.6초 → 15~18초).
                now = [r for r in cands if _registry_repo.tail_matches(info["rest"], r["path"])]
                if now:
                    ids_here: dict[str, Optional[str]] = {}
                    for r in now:
                        loc = local_of(r)
                        if loc:
                            k = _capture_path_key(loc[1])
                            # 한 물리 파일에 번호가 둘(같은 폴더를 두 PM 프로젝트로 등록)이면 어느 것인지 몰라 붙이지 않는다
                            ids_here[k] = r["registry_asset_id"] if ids_here.get(k, r["registry_asset_id"]) == r["registry_asset_id"] else None
                    path_ids[token] = ids_here
                    continue
            else:
                continue  # 지문 없는 사본 — 대장으로도 근거가 없다(이름으로 잇지 않는다)
            hits: dict[str, tuple[str, dict[str, Any]]] = {}
            for r in cands:
                loc = local_of(r)
                if loc and same_version(r, loc[1]):
                    hits.setdefault(_capture_path_key(loc[1]), (loc[0], r))
            if len(hits) == 1:
                name, r = next(iter(hits.values()))
                registry_fixed[token] = {"project": name, "path": r["path"], "sha256": r["sha256"],
                                         "bytes": r["bytes"], "registry_asset_id": r["registry_asset_id"]}

    registry_path_ids = 0  # 직접 훑기가 이은 답에 대장 번호를 붙인 수(기록용)
    seen: dict[str, Optional[dict[str, Any]]] = {}  # 같은 토큰이 여러 카드에 있어도 한 번만 계산
    for token in body.tokens[:_LOCATE_MAX_TOKENS]:
        if token in seen:
            if seen[token]:
                fixed.append({**seen[token], "token": token})  # type: ignore[dict-item]
            else:
                unresolved.append(token)
                if token in status_of:
                    status_of[token].append(token)
            continue
        seen[token] = None
        head, sep, rest = token.partition("|")
        old_project = head[len("asset:"):] if head.startswith("asset:") else ""
        if not sep or not old_project or not rest:
            unresolved.append(token)
            continue
        old_project, rest = asset_paths.real_meta_key(old_project, rest)
        internal = old_project in _INTERNAL_FOLDERS
        if held_project(old_project):
            unresolved.append(token)
            note(token, incomplete)
            held_why[token] = {"why": "restore_confirmation_required" if restore else "project_unavailable", "count": 0, "projects": []}
            continue
        # render 폴더 안을 가리키는 참조에는 '서버에 없음'을 말하지 않는다 — PM 프로젝트는 render 를 훑지 않는다.
        # '레퍼런스 찾기' 단추는 render 까지 훑으므로 말한다.
        judgeable = can_judge and (
            body.include_render or "render" not in {part.lower() for part in rest.split("/")}
        )

        # 이미 이 PC 에서 열리는 참조는 손대지 않는다 — 멀쩡한 것을 옮기면 더 나빠진다.
        if not internal:
            if token in pre:
                here = pre[token]["open"]  # 대장 단계에서 is_file 까지 확인한 값 — NAS 를 두 번 묻지 않는다(2026-10-03 L1-3)
            else:
                current = project_dir_of(old_project)
                here = _safe_resolve(current, rest) if current else None
                here = here if here and here.is_file() else None
            if here:
                unresolved.append(token)
                note(token, opened)
                continue

        # ⓪ 에셋 대장이 확인까지 마친 자리(위 대장 단계).
        if token in registry_fixed:
            seen[token] = registry_fixed[token]
            fixed.append({**registry_fixed[token], "token": token})
            continue

        # ① 내용 지문 — 참조가 든 지문(씬에 함께 온 것)이 먼저, 없으면 이 PC 사본의 지문. 둘이 다르면 이 PC
        #    사본은 같은 이름의 **다른 그림**이다(PC 마다 imports 이름이 겹칠 수 있다).
        local_exists = False
        local_digest, local_size = "", 0
        if internal:
            local_digest, local_size, local_exists = local_copy(old_project, rest)
        carried = _valid_fingerprint(body.fingerprints.get(token))
        fingerprints_used += bool(carried)
        digest, size = carried or (local_digest, local_size if local_digest else 0)

        entry: Optional[dict[str, Any]] = None
        nothing_found = False  # 전체 바퀴를 끝까지 훑었는데 경로·이름·확장자 후보가 하나도 없다
        hint: Optional[dict[str, Any]] = None
        if digest and size > 0:
            content_absent = False  # 전체 바퀴를 끝까지 훑었는데 같은 내용이 한 곳에도 없다
            last_hits: list[tuple[str, str]] = []
            for i, scope in enumerate(rounds):
                hits: list[tuple[str, str]] = []
                complete = True
                for name, proj_dir in scope:
                    found, scanned_all = _locate_by_content(
                        proj_dir, size, digest, rest.rsplit("/", 1)[-1], snapshot=snapshot_of(name, proj_dir)
                    )
                    if not scanned_all:
                        complete = False
                    if found:
                        hits.append((name, found))
                    # 여기서 일찍 끊지 않는다 — 같은 파일을 두 이름으로 등록했을 수도 있어,
                    # 묶어 보기 전에는 '여럿'인지 알 수 없다.
                entry = pick(hits, complete)
                if entry:
                    break
                if i == len(rounds) - 1:  # 마지막 바퀴 = 등록 폴더 전체
                    content_absent = complete and not hits
                    last_hits = hits
            if entry is None:
                # 지문이 있는데 같은 내용이 없다(또는 여러 곳에 있다). 그런데도 경로·이름으로 이으면 **다른
                # 그림**이 붙는다 — 근거가 약한 단계로 내려가지 않는다(Codex 2026-09-28).
                unresolved.append(token)
                if judgeable and content_absent:
                    if digest == local_digest:
                        # 서버 어디에도 같은 내용이 없다 = 이 PC 안 사본에만 있다(여럿이면 서버에 있는 것이다)
                        note(token, local_only)
                    elif internal and (local_digest or not local_exists):
                        # 받은 사람(사본 없음)이거나, 이 PC 사본이 다른 그림 — 그대로 두면 그 다른 그림이 보인다.
                        # 사본 파일이 있는데 지문을 못 냈으면(0바이트·읽기 실패) 같은 그림인지 몰라 말하지 않는다.
                        note(token, missing)
                    elif not internal and path_candidates(rest, link=False)[1]:
                        # 프로젝트 참조 — 같은 내용이 없어도 그 경로·이름의 파일이 있으면(고쳐 저장됐을 수 있다)
                        # '없다'고 하지 않는다.
                        note(token, missing)
                if token not in status_of and cut_short():
                    note(token, incomplete)
                if token not in status_of:
                    if len(dedupe(last_hits)) > 1:
                        held_why[token] = reason("multiple", last_hits)  # 같은 내용이 여러 곳
                    elif not internal and content_absent:
                        # 같은 자리의 파일은 있는데 내용이 다르다(넣은 뒤 고쳐졌거나 다른 그림). 이름만 같은 파일이 다른 폴더에
                        #  있는 것은 '이름만 같음' 그대로 둔다 — '내용이 다름'은 같은 자리일 때만(Codex P1)
                        found = path_candidates(rest, link=False)[2] or reason("", [])
                        held_why[token] = found if found["why"] == "name_only" else {
                            **found, "why": "changed" if found["count"] else "unknown"}
                    else:
                        held_why[token] = reason("unknown", last_hits)
                continue
            entry |= {"sha256": digest, "bytes": size}
        elif internal:
            # 지문 없는 사본 참조 — 경로·이름으로는 **잇지 않는다**(2026-09-29). 이 PC 에도 사본 파일이 없고
            # 등록 폴더 어디에도 같은 이름조차 없을 때만 '서버에 없음'이다.
            unresolved.append(token)
            # 후보는 늘 센다 — 사본 파일이 이 PC 에 있어도 서버의 같은 이름을 알려 준다(Codex). '서버에 없음'은 사본이 없을 때만.
            judged = path_candidates(rest, link=False)
            if judgeable and not local_exists and judged[1]:
                note(token, missing)
            elif not local_exists and cut_short():
                # 사본 파일은 있는데 지문을 못 낸 것(0바이트·읽기 실패)은 다시 훑어도 같다 — incomplete 아님
                note(token, incomplete)
            if token not in status_of:
                # 서버에 같은 이름이 있는 사본 — 같은 그림인지 확인할 수 없어 잇지 않는다(A안, Jay 2026-09-30)
                found = judged[2] or reason("", [])
                held_why[token] = {**found, "why": "copy_name" if found["count"] else "unknown"}
            continue
        else:
            # ② 경로(끝 두 조각 이상) → 확장자만 다름. 지문 없는 프로젝트 참조(남이 준 씬·다른 등록 깊이)의 길.
            entry, nothing_found, hint = path_candidates(rest, link=True)
            ids_here = path_ids.get(token)
            if entry and ids_here:
                base = dirs_by_name.get(entry["project"])
                target = _safe_resolve(base, entry["path"]) if base else None
                rid = ids_here.get(_capture_path_key(target)) if target else None
                if rid:
                    entry["registry_asset_id"] = rid
                    registry_path_ids += 1

        if entry is None:
            unresolved.append(token)
            if judgeable and nothing_found:
                note(token, missing)
            elif cut_short():
                note(token, incomplete)
            if token not in status_of:
                held_why[token] = hint or reason("unknown", [])
            continue
        seen[token] = entry
        fixed.append({**entry, "token": token})
    # 판정 보류 = 못 이었고 서버에 없음·이 PC 에만·열림·판정 못 끝냄 어디에도 안 든 것. 이유를 붙여 준다(옛 앱은 모른다).
    held = {t: held_why.get(t) or reason("unknown", []) for t in dict.fromkeys(unresolved) if t not in status_of}
    log_event(
        _log,
        "assets_locate",
        tokens=len(body.tokens),
        fingerprints=fingerprints_used,
        fixed=len(fixed),
        workspace=bool(workspace_id),
        scan=scan_id[:8],
        projects=len(project_dirs),
        scanned_folders=len(snapshots),
        missing=len(missing),
        local=len(local_only),
        open=len(opened),
        incomplete=len(incomplete),
        held=len(held),
        render=body.include_render,
        judge=can_judge,
        registry=registry_used,
        registry_fixed=len(registry_fixed),
        registry_path_ids=registry_path_ids,
        registry_open_ids=len(open_ids),
        elapsed_ms=round((time.perf_counter() - started) * 1000, 1),
    )
    return {
        "fixed": fixed,
        "unresolved": unresolved,
        "missing": missing,
        "local": local_only,
        "open": opened,
        "incomplete": incomplete,
        # 열리는 참조의 에셋 대장 번호(토큰 → 번호). 앱이 참조에 적어 두면 나중에 옮겨져도 따라간다. 옛 앱은 모른다.
        "open_ids": open_ids,
        # 판정 보류의 이유(토큰 → {why: multiple·name_only·copy_name·changed·unknown, count, projects}) — Jay 2026-09-30
        "held": held,
    }


@router.post("/reference-import", dependencies=[Depends(_require_local_assets)])
async def upload_reference_import(
    request: Request,
    project: str = Form(""),
    dir: str = Form(""),
    files: list[UploadFile] = File(...),
    target_project_id: str = Form(""),
    target_workspace_id: str = Form(""),
):
    from ..services.asset_sync import capture_local_operation
    from ..db import pinned_share_operation
    operation = await to_thread_non_abandon(capture_local_operation,request)
    with pinned_share_operation(operation):
        return await _upload_reference_import(request,project,dir,files,target_project_id,target_workspace_id)


async def _upload_reference_import(request,project,dir,files,target_project_id,target_workspace_id):
    """프롬프트/캔버스/트레이에 외부 파일을 직접 드롭할 때 쓰는 가져오기 — **이 PC 설치 폴더의
    imports** 한 곳에 모은다(같은 내용은 지문으로 재사용).

    ★2026-09-29 Jay "옛 방식으로 해야한다": 09-28 에 프로젝트 폴더(NAS)로 올리던 것을 되돌렸다.
    로컬 파일은 그 PC 에만 두고, 캔버스가 빨간 테두리·오른쪽 위 마크로 서버에 없음을 알린다.
    같은 내용이 서버에 있으면 자동 복구(/locate)가 원본으로 이어 준다 — 그래서 여기서는 NAS 를
    훑지 않는다(끌어다 놓을 때마다 NAS 전체를 훑던 2초대 지연도 함께 사라진다).
    project/dir 폼 값은 하위호환으로 받되 쓰지 않는다 — 목적지가 그때그때 달라지면 옛
    CH/import/import 오염이 재발한다."""
    out_project = _PROMPT_IMPORT_PROJECT  # 응답 토큰도 asset:imports|… 로 고정
    _validate_upload_batch(files)
    dest = (ASSETS_ROOT / out_project).resolve()
    dest.mkdir(parents=True, exist_ok=True)

    saved: list[dict[str, Any]] = []
    skipped: list[str] = []
    committed_new = False  # 새 파일을 하나라도 확정했으면 트리 캐시 무효화 대상
    commit_attempted = False
    try:
        for up in files:
            raw = os.path.basename((up.filename or "").replace("\\", "/"))
            if not raw:
                continue
            mt = _media_type(raw)
            if mt not in ("image", "video", "audio"):
                skipped.append(raw)
                continue
            try:
                tmp, size, digest = await _stream_upload_tmp(up, dest)  # 스트리밍 + sha 동시 계산
            except _UploadTooLarge:
                skipped.append(raw)
                continue
            except Exception as e:  # noqa: BLE001
                raise HTTPException(status_code=500, detail=f"저장 실패({raw}): {e}")
            if size == 0:
                tmp.unlink(missing_ok=True)
                skipped.append(raw)
                continue
            # 중복 재검색부터 최종 확정까지 같은 동기 임계구역에서 수행하고, 취소돼도 스레드를 버리지 않는다.
            try:
                commit_attempted = True  # 취소 재전파 전 실제 파일 확정 가능 — finally 무효화 기준
                target, reused, sync_info = await to_thread_non_abandon(
                    _commit_import_and_sync,
                    tmp,
                    dest,
                    raw,
                    digest,
                    mt,
                    size,
                    request,
                    target_project_id,
                )
                if reused:
                    saved.append({
                        "project": out_project,
                        "path": target.name,
                        "name": target.name,
                        "type": mt,
                        "reused": True,
                        "sha256": digest,
                        "bytes": size,
                        **sync_info,
                    })
                    continue
            except BaseException:
                # 스트리밍 이후 예외도 정리해 실패한 드롭이 숨은 디스크 찌꺼기를 만들지 않게 한다.
                tmp.unlink(missing_ok=True)
                raise
            committed_new = True
            saved.append({
                "project": out_project,
                "path": target.name,
                "name": target.name,
                "type": mt,
                "sha256": digest,
                "bytes": size,
                **sync_info,
            })
    finally:
        if committed_new or commit_attempted:
            asset_tree.invalidate_project_tree(dest)
            asset_tree.invalidate_combined_tree(ASSETS_ROOT, _INTERNAL_FOLDERS)  # Assets 의 imp/cap 합본
    return {"saved": saved, "skipped": skipped}


@router.get("/zip", dependencies=[Depends(_require_local_assets)])
def export_zip(
    request: Request, project: str = Query(...), paths: list[str] = Query(default=[])
):
    """선택한 여러 파일을 zip 으로 묶어 스트리밍(OS 드래그 다중 내보내기용).
    네이티브 DownloadURL 드래그는 1건만 지원하므로, 다중선택은 이 zip 한 건으로 내보낸다.
    zip 내부는 파일명만으로 평탄화하고 동일 이름은 _2, _3… 으로 회피한다."""
    proj_dir = _safe_project_dir(project, request)
    if not proj_dir:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {project}")
    if not paths:
        raise HTTPException(status_code=400, detail="내보낼 파일이 없음")
    if len(paths) > _ZIP_MAX_FILES:
        raise HTTPException(status_code=400, detail=f"한 번에 최대 {_ZIP_MAX_FILES}개까지 내보낼 수 있습니다")

    tmp = tempfile.NamedTemporaryFile(prefix="ch-export-", suffix=".zip", delete=False)
    tmp_path = tmp.name
    tmp.close()
    used: set[str] = set()
    seen_targets: set[str] = set()  # 같은 파일 반복 요청을 _2,_3… 으로 부풀리지 않게 dedup
    try:
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for rel in paths:
                target = _safe_project_resolve(project, proj_dir, rel)
                if not target or not target.is_file():
                    continue
                key = str(target).lower()
                if key in seen_targets:
                    continue  # 동일 실경로 중복 — 한 번만 담는다
                seen_targets.add(key)
                arc = target.name  # 폴더 구조 평탄화 — 파일명만
                if arc in used:  # 이름 충돌 회피
                    stem, dot, ext = arc.rpartition(".")
                    i = 2
                    while True:
                        cand = f"{stem}_{i}.{ext}" if dot else f"{arc}_{i}"
                        if cand not in used:
                            arc = cand
                            break
                        i += 1
                used.add(arc)
                zf.write(target, arcname=arc)
    except Exception as e:  # noqa: BLE001
        os.unlink(tmp_path)
        raise HTTPException(status_code=500, detail=f"zip 생성 실패: {e}")

    if not used:
        os.unlink(tmp_path)
        raise HTTPException(status_code=404, detail="유효한 파일이 없음")

    return FileResponse(
        tmp_path,
        media_type="application/zip",
        filename=f"assets-{len(used)}.zip",
        headers={"X-Content-Type-Options": "nosniff"},
        background=BackgroundTask(os.unlink, tmp_path),  # 전송 후 임시 zip 삭제
    )


class RevealIn(BaseModel):
    project: str
    path: str


@router.post("/reveal", dependencies=[Depends(_require_local_assets)])
def reveal_file(body: RevealIn, request: Request):
    """OS 파일 탐색기에서 원본 위치를 열고 해당 파일을 선택(로컬 전용). 폴더는 그 안을 연다(왼쪽 폴더 트리 우클릭)."""
    proj_dir = _safe_project_dir(body.project, request)
    if not proj_dir:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {body.project}")
    target = _safe_project_resolve(body.project, proj_dir, body.path)
    if not target or not target.exists():
        raise HTTPException(status_code=404, detail="파일 없음")
    try:
        if target.is_dir():
            # 폴더 = 그 안을 연다(다른 탭의 '원본 위치 열기'와 같은 동작). /select 가 없어 인자 리스트로 넘겨도 공백 경로가 안전하다.
            opener = "explorer" if sys.platform == "win32" else "open" if sys.platform == "darwin" else "xdg-open"
            subprocess.Popen([opener, str(path_comparison_key(target))])
        elif sys.platform == "win32":
            # ★인자 '리스트'로 넘기면 subprocess 가 경로에 공백이 있을 때 "/select,<경로>" 전체를
            #  통째로 따옴표로 감싸버린다(explorer "/select,C:\My Docs\a.png"). 이 형태는 explorer 가
            #  파싱 못 해 파일 선택 대신 기본 폴더(문서 등)가 열린다 → "원본을 못 찾는" 증상.
            #  명령 '문자열'로 넘겨 경로만 따옴표로 감싼(/select,"<경로>") 올바른 형태가 explorer 에
            #  그대로 전달되게 한다. shell=False 라 파일명 속 &, ^ 등 셸 메타문자도 그대로 리터럴(주입 없음).
            #  explorer 는 성공해도 종료코드 1 을 반환하므로 검사하지 않음.
            subprocess.Popen(f'explorer /select,"{path_comparison_key(target)}"')  # 탐색기는 확장 접두를 못 읽는다
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target.parent)])
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"탐색기 열기 실패: {e}")
    return {"ok": True}


class ClipboardCopyIn(BaseModel):
    project: str
    paths: list[str]


class NativeDragIn(BaseModel):
    project: str = Field(min_length=1, max_length=200)
    # 끌기 한 번에 전부 준비해야 시작된다(windows_drag.START_WINDOW_MS 1.5초) — 로컬 실측 100개 ≈ 0.45초.
    #  프런트 exportDrag.ts NATIVE_DRAG_MAX_FILES 와 같게 둔다.
    paths: list[Annotated[str, Field(min_length=1, max_length=4096)]] = Field(min_length=1, max_length=100)
    started_at_ms: int = Field(ge=0)


class NativeDragAssetIn(BaseModel):
    model_config = {"extra": "forbid"}
    project: str = Field(min_length=1, max_length=200)
    path: str = Field(min_length=1, max_length=4096)


class NativeDragPickIn(BaseModel):
    model_config = {"extra": "forbid"}
    generation_id: str = Field(min_length=1, max_length=200)
    file_path: str = Field(min_length=1, max_length=4096)


class NativeGenerationDragIn(BaseModel):
    model_config = {"extra": "forbid"}
    # 결과는 generation_ids(미디어 전부 — 격자) 또는 generation_assets(그 결과의 그 파일 하나 — 캔버스 대표·레퍼런스).
    #  assets·urls 는 레퍼런스 카드의 어셋·원격 파일. 넷을 합쳐 하나 이상, 실을 파일은 합쳐 100개까지(Jay 12-11).
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(default_factory=list, max_length=100)
    generation_assets: list[NativeDragPickIn] = Field(default_factory=list, max_length=100)
    assets: list[NativeDragAssetIn] = Field(default_factory=list, max_length=100)
    urls: list[Annotated[str, Field(min_length=1, max_length=4096, pattern=r"^https?://")]] = Field(default_factory=list, max_length=100)
    # 순서만 정한다. 실제 항목과 권한은 위 입력을 기존 해석기로 다시 확인한다.
    ordered_items: list[Annotated[
        dict[Annotated[str, Field(min_length=1, max_length=32)], Annotated[str, Field(max_length=4096)]],
        Field(max_length=5),
    ]] = Field(default_factory=list, max_length=100)
    started_at_ms: int = Field(ge=0)
    prepare: bool = False
    cache_only: bool = False
    grabbed_id: Optional[Annotated[str, Field(min_length=1, max_length=200)]] = None
    drag_id: Optional[Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{16,80}$")]] = None
    discard_prepared: bool = False

    @model_validator(mode="after")
    def _one_input(self):
        if not (self.generation_ids or self.generation_assets or self.assets or self.urls):
            raise ValueError("끌어낼 것이 없습니다")
        if self.discard_prepared and (not self.drag_id or not (self.prepare or self.cache_only)):
            raise ValueError("준비 취소에는 끌기 식별자와 준비 요청이 필요합니다")
        return self


_native_drag_lock = threading.Lock()
_drag_locations_lock = threading.Lock()
_drag_locations = OrderedDict()
_DRAG_LOCATION_TTL = 15.0
_drag_file_slots = threading.BoundedSemaphore(2)


def _drag_location_key(body, check_context):
    if not body.drag_id:
        return None
    from .. import config
    selection = body.model_dump(exclude={"prepare", "cache_only", "started_at_ms", "discard_prepared"})
    return (body.drag_id, check_context.file_scope, str(config.MEDIA_DIR), str(ASSETS_ROOT),
            json.dumps(selection, sort_keys=True, separators=(",", ":")))


def _drag_location_record(key, *, consume=False, preparing=False):
    """Bounded, short-lived locations only. Closing also fences late publishers."""
    now = time.monotonic()
    with _drag_locations_lock:
        for old_key, record in list(_drag_locations.items()):
            if not record.get("preparing", 0) and record["expires"] <= now:
                record["closed"] = True
                del _drag_locations[old_key]
        record = _drag_locations.get(key)
        if consume:
            if record is None:
                # A start can precede prepare arrival: consume that identity too.
                record = {"expires": now + _DRAG_LOCATION_TTL, "closed": True, "files": {}}
                _drag_locations[key] = record
                files = {}
            else:
                files = dict(record["files"]) if not record["closed"] else {}
                record["closed"] = True
                record["files"].clear()
            while len(_drag_locations) > 128:
                _, removed = _drag_locations.popitem(last=False)
                removed["closed"] = True
            return files
        if record is None:
            record = {"expires": now + _DRAG_LOCATION_TTL, "closed": False, "files": {}}
            _drag_locations[key] = record
        while len(_drag_locations) > 128:
            _, removed = _drag_locations.popitem(last=False)
            removed["closed"] = True
        if preparing:
            record["preparing"] = record.get("preparing", 0) + 1
        return record


def _finish_drag_location_record(record):
    if record is None:
        return
    with _drag_locations_lock:
        record["preparing"] -= 1
        if not record["preparing"]:
            record["expires"] = time.monotonic() + _DRAG_LOCATION_TTL


def _drag_file_identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _publish_drag_location(record, key, root, relative, target):
    if record is None or target is None:
        return
    # No negative observation is retained. Capture the lexical root/relative too,
    # so a later junction change cannot be hidden by the old canonical path.
    try:
        info = Path(target).stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
            return
        location = (Path(root), str(relative), str(path_comparison_key(Path(target))), _drag_file_identity(info))
    except OSError:
        return
    with _drag_locations_lock:
        if not record["closed"] and (record.get("preparing", 0) or record["expires"] > time.monotonic()):
            record["files"][key] = location
            record["expires"] = time.monotonic() + _DRAG_LOCATION_TTL


class _DragFileRecheck:
    def __init__(self):
        self._ready = ()
        self.future = None

    def publish(self, key, path):
        # One writer publishes immutable prefixes. The start reads a reference
        # without waiting for a file check or competing for its lock.
        self._ready = (*self._ready, (key, path))

    def snapshot(self):
        return dict(self._ready)


def _recheck_drag_locations(locations, *, on_checked=None):
    """Pure file IO: no DB/pinned contexts, locks, or request-owned resources."""
    checked = {}
    for key, (root, relative, canonical, identity) in locations.items():
        try:
            target = safe_join(root, relative)
            if target is None or str(path_comparison_key(target)) != canonical:
                continue
            info = target.stat()
            if stat.S_ISREG(info.st_mode) and _drag_file_identity(info) == identity:
                checked[key] = canonical
                if on_checked is not None:
                    on_checked(key, canonical)
        except OSError:
            continue
    return checked


def _start_drag_file_recheck(locations):
    if not locations or not _drag_file_slots.acquire(blocking=False):
        return None
    from ..services.async_tools import native_drag_file_executor
    try:
        # Deliberately do not inherit a request's DB/permission context: this
        # bounded optional worker only owns immutable paths and stat identities.
        checks = _DragFileRecheck()
        checks.future = native_drag_file_executor().submit(_recheck_drag_locations, locations, on_checked=checks.publish)
        checks.future.add_done_callback(lambda _future: _drag_file_slots.release())
        return checks
    except (RuntimeError, OSError):
        _drag_file_slots.release()
        return None
    except BaseException:
        _drag_file_slots.release()
        raise
_HUB_ITEMS_MIME = "application/x-mvhub-items"
_HUB_DRAG_ORIGIN_MIME = "application/x-mvhub-drag-origin"


def _drag_marker(items, request):
    from ..services.mvboard_connection import identity
    details = identity(getattr(request.state, "account", None))
    if not details["hub_id"]:
        return None, "Hub 식별자를 확인하지 못해 앱 사이 표시를 싣지 못했어요"
    if not items:
        return None, None
    if len(items) > 100:
        return None, "100개를 넘어 앱 사이 표시를 싣지 못했어요"
    text = json.dumps({"v": 1, **details, "items": items}, ensure_ascii=False)
    if len(text.encode("utf-8")) > 256 * 1024:
        return None, "표시가 256KB를 넘어 앱 사이 표시를 싣지 못했어요"
    return (_HUB_ITEMS_MIME, text), None


def _drag_marker_formats(marker):
    return [marker, (_HUB_DRAG_ORIGIN_MIME, json.loads(marker[1])["hub_id"])] if marker else []


def _drag_notice(missing, message=None, *, total=None, local_assets=False, has_marker=False):
    notices = []
    if missing and total is not None:
        notice = f"폴더용 파일은 {total - missing}/{total}개 준비됐어요."
        if has_marker:
            notice += " " + (f"나머지 {missing}개는 Hub에서 원본 파일을 찾지 못했어요." if local_assets else
                             "보드·Hub는 파일이 준비되지 않은 항목도 받아 원본을 가져옵니다.")
        notices.append(notice)
    if message:
        notices.append(message)
    return {**({"missing": missing, "files": total - missing, "total": total} if missing and total is not None else {}),
            **({"message": ". ".join(part.rstrip().rstrip(".") for part in notices)
                + ("." if notices[-1].rstrip().endswith(".") else "")} if notices else {})}


def _drag_display(source, kind, name=None):
    name = name or unquote(urlsplit(source).path).replace("\\", "/").rsplit("/", 1)[-1] or "레퍼런스"
    name = "".join(" " if ord(char) < 32 or ord(char) == 127 else char for char in name)[:1024]
    return {"type": kind, "name": name}


def _drag_generation_source(source):
    if not isinstance(source, str) or not 1 <= len(source) <= 4096 or any(ord(char) < 32 or ord(char) == 127 for char in source):
        return False
    if source.startswith(("http://", "https://")):
        try:
            parts = urlsplit(source)
            return bool(parts.hostname and not parts.username and not parts.password)
        except ValueError:
            return False
    if source.startswith("asset-sync:"):
        import re
        return bool(re.fullmatch("asset-sync:[a-f0-9]{32}", source))
    return (source.startswith("/media/") and ".." not in source.replace("\\", "/").split("/")
            and ":" not in source and Path(source).suffix.lower() in IMAGE_EXTENSIONS + VIDEO_EXTENSIONS + AUDIO_EXTENSIONS)


def _ordered_drag_items(items, order):
    if not order:
        return items
    def matches(item, hint):
        return item["kind"] == hint.get("kind") and all(
            item.get(key) == value for key, value in hint.items() if key not in ("kind", "name", "type"))
    result = []
    remaining = list(items)
    for hint in order:
        matched = [item for item in remaining if matches(item, hint)]
        if hint.get("kind") != "generation" or hint.get("file_path"):
            matched = matched[:1]
        result.extend(matched)
        for item in matched:
            remaining.remove(item)
    return result + remaining


@router.get("/native-drag-capabilities", dependencies=[Depends(_require_local_assets)])
def native_drag_capabilities(request: Request):
    require_loopback_browser_request(request, "원본 파일 드래그는 이 PC의 로컬 허브에서만 가능합니다")
    return {"supported": windows_drag.available()}


def _native_drag_files(body: NativeDragIn, request: Request, cancelled: threading.Event):
    if cancelled.is_set():
        return [], "[]"
    directory = _safe_project_dir(body.project, request)
    if cancelled.is_set():
        return [], "[]"
    if directory is None:
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    paths, items, seen = [], [], set()
    for relative in body.paths:
        if cancelled.is_set():
            return [], "[]"
        target = _safe_project_resolve(body.project, directory, relative)
        if cancelled.is_set():
            return [], "[]"
        if target is None:
            raise HTTPException(404, "선택한 원본 파일을 찾을 수 없습니다. 새로고침 후 다시 끌어주세요.")
        if target.is_dir():
            raise HTTPException(422, "이미지·영상·오디오 파일만 끌어낼 수 있습니다")
        suffix = target.suffix.lower()
        kind = ("image" if suffix in IMAGE_EXTENSIONS else "video" if suffix in VIDEO_EXTENSIONS
                else "audio" if suffix in AUDIO_EXTENSIONS else None)
        if kind is None:
            raise HTTPException(422, "이미지·영상·오디오 파일만 끌어낼 수 있습니다")
        key = str(path_comparison_key(target))
        if key.casefold() in seen:
            continue
        seen.add(key.casefold())
        if target.is_file():
            paths.append(key)
        items.append({"project": body.project, "path": relative, "name": target.name, "type": kind})
    return paths, json.dumps(items, ensure_ascii=False)


async def _require_native_drag_local_assets(request: Request):
    # This guard only checks request addresses; avoid the shared AnyIO worker queue.
    with windows_drag.trace_span("local_guard"):
        _require_local_assets(request)


@router.post("/native-drag", dependencies=[Depends(_require_native_drag_local_assets)])
async def native_drag(body: NativeDragIn, request: Request):
    require_loopback_browser_request(request, "원본 파일 드래그는 이 PC의 로컬 허브에서만 가능합니다")
    windows_drag.trace("arrival")
    from ..active_account import capture_account_pin, pinned_account_scope
    pin = await to_thread_non_abandon(capture_account_pin)
    with pinned_account_scope(pin):
        return await _native_drag_pinned(body, request)


async def _native_drag_pinned(body: NativeDragIn, request: Request):
    from ..active_account import active_email
    account = getattr(request.state, "account", None)
    if AUTH_ENABLED and not account:
        raise HTTPException(401, "로그인이 필요합니다")
    owner = account.get("email", "") if AUTH_ENABLED else active_email()
    if not request.headers.get(EXPECT_ACCOUNT_HEADER) or expected_account_differs(request, owner):
        raise HTTPException(409, "계정이 바뀌었습니다. 새로고침 후 다시 끌어주세요.")
    if not windows_drag.available():
        raise HTTPException(400, "원본 파일 드래그는 Windows 로컬 허브에서만 지원됩니다")
    if not windows_drag.ready():
        return {"dropped": False, "reason": "not_ready", "message": "끌기 도우미를 준비 중이에요. 잠시 뒤 다시 끌어주세요"}
    if not _native_drag_lock.acquire(blocking=False):
        raise HTTPException(409, "이미 파일을 끌고 있습니다. 먼저 놓거나 Esc로 취소해주세요.")
    try:
        if not windows_drag.start_is_current(body.started_at_ms):
            return {"dropped": False, "reason": "expired"}
        source_window = windows_drag.capture_source()
        if source_window is None:
            return {"dropped": False}
        cancelled = threading.Event()
        owner_task = asyncio.current_task()

        async def watch_disconnect():
            while not cancelled.is_set():
                if owner_task.cancelling() or await request.is_disconnected():
                    cancelled.set()
                    return
                await asyncio.sleep(0.02)

        watcher = asyncio.create_task(watch_disconnect())
        try:
            paths, payload = await to_thread_non_abandon(_native_drag_files, body, request, cancelled)
            if cancelled.is_set() or await request.is_disconnected():
                return {"dropped": False}
            if not windows_drag.start_is_current(body.started_at_ms):
                return {"dropped": False, "reason": "expired"}
            items = json.loads(payload)
            marker, message = await to_thread_non_abandon(_drag_marker, [{"kind": "asset", **item} for item in items], request)
            formats = [(windows_drag.ASSET_MIME, payload)] + _drag_marker_formats(marker)
            notice = _drag_notice(len(items) - len(paths), message, total=len(items), local_assets=True, has_marker=marker is not None)
            if not paths and not marker:
                return {"dropped": False, "reason": "unavailable", **notice}
            dropped = await to_thread_non_abandon(windows_drag.drag_files, paths, formats, body.started_at_ms, cancelled, source_window)
            return {"dropped": dropped, **notice}
        finally:
            cancelled.set()
            watcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watcher
    except TimeoutError:
        return {"dropped": False, "reason": "expired"}
    except windows_drag.NotReadyError:
        return {"dropped": False, "reason": "not_ready", "message": "끌기 도우미를 준비 중이에요. 잠시 뒤 다시 끌어주세요"}
    except OSError:
        raise HTTPException(503, "Windows 파일 드래그 결과를 확인하지 못했습니다. 놓은 폴더를 먼저 확인해주세요. 원본 파일은 이동하지 않았습니다.") from None
    finally:
        _native_drag_lock.release()


def _drag_project_files(items, request, check_context, *, strict=False, marker_items=None, location_record=None):
    """레퍼런스의 어셋 — 기존 native-drag 와 같은 프로젝트 루트·확장자 검사. 못 쓰는 항목만 뺀다."""
    found = []
    for item in items:
        check_context()
        try:
            directory = _safe_project_dir(item.project, request)
            if strict and directory is None:
                raise HTTPException(404, "프로젝트 원본을 찾을 수 없습니다")
            target = _safe_project_resolve(item.project, directory, item.path) if directory is not None else None
            if strict and target is None:
                raise HTTPException(403, "프로젝트 루트 밖의 원본은 읽을 수 없습니다")
            if target is None or target.is_dir():
                continue
            suffix = target.suffix.lower()
            kind = ("image" if suffix in IMAGE_EXTENSIONS else "video" if suffix in VIDEO_EXTENSIONS
                    else "audio" if suffix in AUDIO_EXTENSIONS else None)
            if kind is None:
                continue
            present = target.is_file()
            if marker_items is not None:
                marker = {"kind": "asset", "project": item.project, "path": item.path, "name": target.name, "type": kind,
                          "_file": str(path_comparison_key(target)) if present else None}
                if marker not in marker_items:
                    marker_items.append(marker)
            if not present:
                continue
            _publish_drag_location(location_record, ("asset", item.project, item.path), directory, item.path, target)
            found.append((str(path_comparison_key(target)),
                          {"project": item.project, "path": item.path, "name": target.name, "type": kind}))
        except (OSError, HTTPException):
            if strict:
                raise
            continue
    check_context()
    return found


class OriginalSelectionRequired(HTTPException):
    def __init__(self):
        super().__init__(409, "원본 하나를 선택해 주세요")


@windows_drag.traced_async("generation_files")
async def _generation_drag_files(body, request, check_context, *, strict=False, marker_items=None, location_record=None, web_download=False, single_original=False):
    from .. import active_account, config
    from ..deps import account_author_uids
    from ..services import media_cache, asset_sync
    from . import _proxy

    paths, generation_ids, states, seen = [], [], [], set()
    asset_items = []
    library = body.grabbed_id is not None
    prepare = body.prepare and not body.cache_only
    thread = to_thread_non_abandon
    tracing = windows_drag.trace_enabled() and windows_drag._trace_request.get() != 0
    if tracing:
        thread = functools.partial(to_traced_thread, "resolve_thread")
    # Wrapped guards (e.g. Board originals) retain their full checks unchanged.
    check_simple = getattr(check_context, "memory_check", check_context) if prepare else check_context
    async def check_iteration():
        if check_simple is check_context:
            await thread(check_context)
        else:
            check_simple()
    account = getattr(request.state, "account", None) or {}
    def read_owners():
        return set(account_author_uids(account)) | {active_account.active_uid(), repo.get_my_uid()}
    owners = await thread(read_owners)
    owners.discard(None)
    # generation_assets 로 고른 결과는 그 파일만, generation_ids 로만 온 결과는 미디어 전부(격자)
    picks = {}
    for pick in body.generation_assets:
        picks.setdefault(pick.generation_id, set()).add(pick.file_path)
    ids = list(dict.fromkeys([*body.generation_ids, *picks]))
    await thread(check_context)
    local = await thread(repo.get_generations_batch, ids) if ids else {}
    def is_own(generation):
        own = bool(generation and generation.get("creator_uid") in owners)
        # Unattributed, private legacy rows belong only to this account's local DB.
        return own or bool(generation and not generation.get("creator_uid") and not generation.get("shared"))
    remote_ids = [key for key in ids if not is_own(local.get(key))]
    remote = {}
    proxying = await thread(_proxy.proxying) if remote_ids else False
    if remote_ids and proxying:
        try:
            response = await thread(_proxy.proxy_json, "POST", "/api/generations/batch",
                                                  body={"gen_ids": remote_ids, "authority": "team"})
            remote = response.get("items", {}) if isinstance(response, dict) else {}
            if not isinstance(remote, dict):
                remote = {}
        except HTTPException as exc:
            await thread(check_context)
            if strict:
                code = 403 if exc.status_code in (401, 403) else 404 if exc.status_code == 404 else 502
                raise HTTPException(code, "원본을 읽을 수 없습니다") from None
    await thread(check_context)
    semaphore = asyncio.Semaphore(8)
    jobs = {}
    completed_paths = set()
    original_names = {}
    url_types = {}
    if marker_items is not None and body.urls:
        try:
            url_types = await thread(repo.get_owned_asset_url_types, body.urls, owners)
        except sqlite3.Error:
            pass  # 선택적인 표시 보강 실패는 기존 URL 끌기를 막지 않는다.
    wanted_urls, selected_url_kinds = set(body.urls), {}
    await thread(check_context)
    async def resolve(asset, own):
        with windows_drag.trace_span("resolve_slot"):
            if tracing:
                semaphore_at = time.perf_counter_ns()
                windows_drag.trace("resolve_semaphore_enter")
            async with semaphore:
                if tracing:
                    windows_drag.trace("resolve_semaphore", elapsed_ms=(time.perf_counter_ns()-semaphore_at)/1_000_000)
                if len(completed_paths) > 100:
                    raise HTTPException(422, "한 번에 100개까지 끌어낼 수 있습니다")
                await check_iteration()
                source = asset.get("file_path") or ""
                try:
                    def validated_target(target, relative_path=None):
                        check_context()
                        if (target is None or not target.is_file() or target.stat().st_size <= 0
                                or target.suffix.lower() not in IMAGE_EXTENSIONS + VIDEO_EXTENSIONS + AUDIO_EXTENSIONS):
                            return None
                        canonical = str(path_comparison_key(target))
                        if location_record is not None:
                            root = config.DATA_DIR / 'asset-download-cache' if source.startswith('asset-sync:') else config.MEDIA_DIR
                            try:
                                relative = relative_path or (source[len('/media/'):] if own and source.startswith('/media/')
                                            and safe_join(config.MEDIA_DIR, source[len('/media/'):]) == target
                                            else str(target.relative_to(root.resolve())))
                                candidate = (source,) if source.startswith('asset-sync:') else (source, asset.get('source_url'), own)
                                _publish_drag_location(location_record, candidate, root, relative, target)
                            except ValueError:
                                pass
                        return canonical
                    if source.startswith("asset-sync:"):
                        import re
                        location_id = source[len("asset-sync:"):]
                        if not re.fullmatch("[a-f0-9]{32}", location_id):
                            return None
                        def remote_target():
                            target, name = asset_sync.remote_cached_file(
                                location_id, request, proxy=_proxy,
                                owner_for=lambda req: asset_sync.local_owner(req, actor_id),
                                prepare=prepare, check_operation=check_context)
                            return validated_target(target), name
                        if tracing:
                            with windows_drag.trace_span("resolve_asset_sync"):
                                key, original_name = await thread(remote_target)
                        else:
                            key, original_name = await thread(remote_target)
                        if original_name:
                            original_names[source] = original_name
                    else:
                        def existing_target():
                            if own and source.startswith("/media/"):
                                path = safe_join(config.MEDIA_DIR, source[len("/media/"):])
                                if strict and path is None:
                                    raise HTTPException(403, "미디어 루트 밖의 원본은 읽을 수 없습니다")
                                if path is not None and path.is_file() and path.stat().st_size > 0:
                                    return True, validated_target(path)
                            return False, None
                        if tracing:
                            with windows_drag.trace_span("resolve_file_check"):
                                found, key = await thread(existing_target)
                        else:
                            found, key = await thread(existing_target)
                        if not found:
                            url = source if source.startswith(("http://", "https://")) else asset.get("source_url")
                            if not isinstance(url, str) or not url.startswith(("http://", "https://")):
                                return None
                            if prepare:
                                with (media_cache.web_download_request() if web_download else media_cache.background_download_request()):
                                    relative = await media_cache.cache_url(url, before_download=check_context)
                            else:
                                relative = await to_thread_non_abandon(media_cache.cached_rel_for, url)
                            def validate_relative():
                                check_simple()
                                if strict and not relative:
                                    raise HTTPException(502, "Hub가 원본을 받지 못했습니다")
                                target = safe_join(config.MEDIA_DIR, relative[len("/media/"):]) if relative and relative.startswith("/media/") else None
                                return validated_target(target, relative[len('/media/'):] if relative else None)
                            if tracing:
                                with windows_drag.trace_span("resolve_final_check"):
                                    key = await thread(validate_relative)
                            else:
                                key = await thread(validate_relative)
                    if key is None:
                        return None
                except (OSError, HTTPException):
                    await thread(check_context)
                    if strict:
                        raise
                    return None
                completed_paths.add(key.casefold())
                if len(completed_paths) > 100:
                    raise HTTPException(422, "한 번에 100개까지 끌어낼 수 있습니다")
                return key
    rows, marked_jobs = [], []
    try:
        for generation_id in ids:
            generation = local.get(generation_id)
            own = is_own(generation)
            if not own:
                if strict and generation and not proxying:
                    raise HTTPException(403, "원본을 읽을 권한이 없습니다")
                generation = remote.get(generation_id)
                if not isinstance(generation, dict) or generation.get("id") != generation_id or not generation.get("shared"):
                    generation = None
            allowed = bool(generation and not generation.get("deleted") and not generation.get("deleted_at"))
            files = []
            wanted = picks.get(generation_id)
            if allowed:
                if single_original and wanted is None and sum(
                    asset.get("type") in ("image", "video", "audio") for asset in generation.get("assets") or []
                ) > 1:
                    raise OriginalSelectionRequired()
                for media in [*(generation.get("assets") or []), *(generation.get("references") or [])]:
                    if media.get("type") in ("image", "video", "audio"):
                        for field in ("file_path", "source_url", "share_url"):
                            if media.get(field) in wanted_urls:
                                selected_url_kinds.setdefault(media[field], set()).add(media["type"])
                for asset in generation.get("assets") or []:
                    if asset.get("type") not in ("image", "video", "audio"):
                        continue
                    # 고른 파일만 — 레퍼런스는 원본 주소(source_url)로 담겨 있을 수 있다(features/canvas/references.ts)
                    if wanted is not None and not ({asset.get("file_path"), asset.get("source_url")} & wanted):
                        continue
                    source = asset.get("file_path") or ""
                    key = (source,) if source.startswith("asset-sync:") else (source, asset.get("source_url"), own)
                    if key not in jobs:
                        jobs[key] = asyncio.create_task(resolve(asset, own))
                    picked = next((pick.file_path for pick in body.generation_assets if pick.generation_id == generation_id
                                   and pick.file_path in {source, asset.get("source_url")}), source)
                    if marker_items is not None and _drag_generation_source(picked):
                        marker = {"kind": "generation", "generation_id": generation_id, "file_path": picked,
                                  **_drag_display(picked, asset["type"])}
                        if marker not in marker_items:
                            marker_items.append(marker)
                            marked_jobs.append((marker, jobs[key]))
                    files.append(jobs[key])
            rows.append((generation_id, allowed, files))
        url_jobs = []
        for url in dict.fromkeys(body.urls):
            key = (url, None, False)
            if key not in jobs:
                jobs[key] = asyncio.create_task(resolve({"file_path": url}, False))
            if marker_items is not None and _drag_generation_source(url):
                selected_kinds = selected_url_kinds.get(url, set())
                if len(selected_kinds) == 1:
                    url_types[url] = next(iter(selected_kinds))
                marker = {"kind": "url", "url": url, **_drag_display(url, url_types.get(url) or media_type_from_url(url))}
                marker_items.append(marker)
                marked_jobs.append((marker, jobs[key]))
            url_jobs.append(jobs[key])
        with windows_drag.trace_span("resolve_gather"):
            await asyncio.gather(*jobs.values())
    finally:
        for job in jobs.values():
            if not job.done():
                job.cancel()
        with windows_drag.trace_span("resolve_cleanup"):
            await asyncio.gather(*jobs.values(), return_exceptions=True)
    for marker, job in marked_jobs:
        marker["_file"] = job.result()
        if marker["kind"] == "url" and marker["url"] not in url_types and marker["_file"]:
            marker["type"] = _media_type(marker["_file"]) or marker["type"]
        original_name = original_names.get(marker.get("file_path"))
        if original_name:
            marker.update(_drag_display(marker["file_path"], marker["type"], original_name))
    picked_assets = await thread(_drag_project_files, body.assets, request, check_context,
                                               strict=strict, marker_items=marker_items,
                                               location_record=location_record) if body.assets else []

    for generation_id, allowed, files in rows:
        await check_iteration()
        count = 0
        for job in files:
            key = job.result()
            if key is None:
                continue
            if library:
                count += 1
            if key.casefold() in seen:
                continue
            seen.add(key.casefold())
            paths.append(key)
            if not library:
                count += 1
            if len(paths) > 100:
                raise HTTPException(422, "한 번에 100개까지 끌어낼 수 있습니다")
        if count or (library and allowed):
            generation_ids.append(generation_id)
        if allowed or not (library or body.cache_only):
            states.append({"generation_id": generation_id, "files": count, "state": "ready" if count else "unavailable"})
    for job in url_jobs:
        key = job.result()
        if key is not None and key.casefold() not in seen:
            seen.add(key.casefold())
            paths.append(key)
    for key, item in picked_assets:
        if key.casefold() not in seen:
            seen.add(key.casefold())
            paths.append(key)
            asset_items.append(item)
    if len(paths) > 100:
        raise HTTPException(422, "한 번에 100개까지 끌어낼 수 있습니다")
    return paths, generation_ids, states, asset_items


def _generation_start_files(body, request, check_cancelled):
    """Fresh authority and D items; optional positive file rechecks never delay OLE."""
    from .. import active_account, config
    from ..deps import account_author_uids
    from ..services import media_cache, asset_sync
    from . import _proxy

    key = _drag_location_key(body, check_cancelled) if body.drag_id else None
    locations = _drag_location_record(key, consume=True) if key is not None else {}
    rechecking = _start_drag_file_recheck(locations)
    with windows_drag.trace_span("lookup"):
        with windows_drag.trace_span("lookup_owner"):
            owners = set(account_author_uids(getattr(request.state, "account", None) or {})) | {active_account.active_uid(), repo.get_my_uid()}
        owners.discard(None)
        picks = {}
        for pick in body.generation_assets:
            picks.setdefault(pick.generation_id, set()).add(pick.file_path)
        ids = list(dict.fromkeys([*body.generation_ids, *picks]))
        local = repo.get_drag_generations_batch(ids) if ids else {}
        def is_own(row):
            return bool(row and (row.get("creator_uid") in owners or not row.get("creator_uid") and not row.get("shared")))
        remote_ids = [key for key in ids if not is_own(local.get(key))]
        remote = {}
        if remote_ids and _proxy.proxying():
            try:
                with windows_drag.trace_span("lookup_team"):
                    response = _proxy.proxy_json("POST", "/api/generations/batch", body={"gen_ids": remote_ids, "authority": "team"})
                remote = response.get("items", {}) if isinstance(response, dict) else {}
                if not isinstance(remote, dict):
                    remote = {}
            except HTTPException:
                check_cancelled()
        url_types = {}
        if body.urls:
            try:
                with windows_drag.trace_span("lookup_url_types"):
                    url_types = repo.get_owned_asset_url_types(body.urls, owners)
            except sqlite3.Error:
                pass
    candidates, rows, marker_items, links = {}, [], [], []
    marked_assets = set()
    location_names = {}
    wanted_urls, selected_kinds = set(body.urls), {}
    for generation_id in ids:
        check_cancelled()
        row = local.get(generation_id)
        own = is_own(row)
        if not own:
            row = remote.get(generation_id)
            if not isinstance(row, dict) or row.get("id") != generation_id or not row.get("shared"):
                row = None
        allowed = bool(row and not row.get("deleted") and not row.get("deleted_at"))
        keys = []
        if allowed:
            for media in [*(row.get("assets") or []), *(row.get("references") or [])]:
                if media.get("type") in ("image", "video", "audio"):
                    for field in ("file_path", "source_url", "share_url"):
                        if media.get(field) in wanted_urls:
                            selected_kinds.setdefault(media[field], set()).add(media["type"])
            for asset in row.get("assets") or []:
                if asset.get("type") not in ("image", "video", "audio"):
                    continue
                source = asset.get("file_path") or ""
                if generation_id in picks and not ({source, asset.get("source_url")} & picks[generation_id]):
                    continue
                key = (source,) if source.startswith("asset-sync:") else (source, asset.get("source_url"), own)
                candidates.setdefault(key, (asset, own))
                keys.append(key)
                original_name = None
                if source.startswith("asset-sync:"):
                    import re
                    location = source[len("asset-sync:"):]
                    if re.fullmatch("[a-f0-9]{32}", location):
                        if location not in location_names:
                            try:
                                locator, name = asset_sync.remote_cached_file(location, request, proxy=_proxy,
                                    owner_for=lambda req: asset_sync.local_owner(req, actor_id), prepare=False,
                                    check_operation=check_cancelled, metadata_only=True)
                                location_names[location] = (name, locator)
                            except HTTPException:
                                check_cancelled()
                                location_names[location] = None
                        if location_names[location] is None:
                            continue
                        original_name = location_names[location][0]
                marker_key = (generation_id, key)
                if marker_key not in marked_assets:
                    marked_assets.add(marker_key)
                    selected = [pick.file_path for pick in body.generation_assets if pick.generation_id == generation_id
                                and pick.file_path in {source, asset.get("source_url")}]
                    if not selected:
                        selected = [source] * max(1, body.generation_ids.count(generation_id))
                    for picked in selected:
                        if _drag_generation_source(picked):
                            marker = {"kind": "generation", "generation_id": generation_id, "file_path": picked,
                                      **_drag_display(picked, asset["type"], original_name)}
                            marker_items.append(marker)
                            links.append((marker, key))
        rows.append((generation_id, allowed, keys))
    url_keys = []
    for url in body.urls:
        key = (url, None, False)
        candidates.setdefault(key, ({"file_path": url}, False))
        url_keys.append(key)
        kinds = selected_kinds.get(url, set())
        if len(kinds) == 1:
            url_types[url] = next(iter(kinds))
        if _drag_generation_source(url):
            marker = {"kind": "url", "url": url, **_drag_display(url, url_types.get(url) or media_type_from_url(url))}
            marker_items.append(marker)
            links.append((marker, key))
    # D is independent of disk discovery. Only previously published positive
    # locations may be checked, in bounded workers, concurrently with fresh ACLs.
    with windows_drag.trace_span("cache"):
        resolved = rechecking.snapshot() if rechecking is not None else {}
        for key in candidates:
            resolved.setdefault(key, None)
            if key[0].startswith('asset-sync:') and resolved[key] is not None:
                current = location_names.get(key[0][len('asset-sync:'):])
                locator = current[1] if current is not None else None
                proof = locations.get(key)
                if (not isinstance(locator, tuple) or len(locator) != 3 or proof is None
                        or proof[0] != locator[0] or PureWindowsPath(proof[1]) != PureWindowsPath(locator[1])
                        or proof[3][2] != locator[2]):
                    resolved[key] = None
        for marker, key in links:
            marker["_file"] = resolved.get(key)
            if marker["kind"] == "url" and marker["url"] not in url_types and marker["_file"]:
                marker["type"] = _media_type(marker["_file"]) or marker["type"]
        picked_assets = []
        for item in body.assets:
            check_cancelled()
            # Keep the existing project access boundary. Candidate file IO is
            # optional; a project reference never waits for per-file discovery.
            try:
                directory = _safe_project_dir(item.project, request)
            except (OSError, HTTPException):
                check_cancelled()
                continue
            relative = PureWindowsPath(item.path)
            reserved = (ntpath.isreserved(item.path) if hasattr(ntpath, "isreserved") else relative.is_reserved())
            if (directory is None or not relative.parts or reserved or relative.is_absolute() or relative.drive or relative.root
                    or ".." in relative.parts or ":" in item.path
                    or any(ord(c) < 32 for c in item.path)):
                continue
            if item.project == _COMBINED_INTERNAL and relative.parts[0] not in _INTERNAL_FOLDERS:
                continue
            kind = _media_type(item.path)
            if kind not in ("image", "video", "audio"):
                continue
            path = resolved.get(("asset", item.project, item.path))
            location = locations.get(("asset", item.project, item.path))
            if location is not None and location[0] != directory:
                path = None  # Mount permissions/root are fresh; an old mount cannot lend its path.
            marker = {"kind": "asset", "project": item.project, "path": item.path,
                      "name": relative.name, "type": kind, "_file": path}
            marker_items.append(marker)
            if path:
                picked_assets.append((path, {k:v for k,v in marker.items() if k not in {"kind", "_file"}}))
    paths, generation_ids, asset_items, seen = [], [], [], set()
    for generation_id, allowed, keys in rows:
        count = 0
        for key in keys:
            path = resolved[key]
            if path is not None and path.casefold() not in seen:
                seen.add(path.casefold())
                paths.append(path)
                count += 1
        if allowed and (keys or body.grabbed_id is not None):
            generation_ids.append(generation_id)
    for key in url_keys:
        path = resolved[key]
        if path is not None and path.casefold() not in seen:
            seen.add(path.casefold())
            paths.append(path)
    for path, item in picked_assets:
        if path.casefold() not in seen:
            seen.add(path.casefold())
            paths.append(path)
            asset_items.append(item)
    if len(paths) > 100:
        raise HTTPException(422, "한 번에 100개까지 끌어낼 수 있습니다")
    return paths, generation_ids, asset_items, marker_items


@contextlib.asynccontextmanager
async def _generation_request(request, *, start=False, prepare_start=None, paired_settings=False):
    from .. import active_account, db
    from ..services import shared_connection, asset_sync
    from . import _proxy

    # Preparation keeps all its guards, but reads each stored pair in one context too.
    paired_settings = start or paired_settings
    windows_drag.trace("generation_request_enter")
    require_loopback_browser_request(request, "원본 파일 가져오기는 이 PC의 로컬 허브에서만 가능합니다")
    if shared_connection.is_shared_team_server():
        raise HTTPException(403, "원본 파일 가져오기는 이 PC의 로컬 허브에서만 가능합니다")
    if not request.headers.get(EXPECT_ACCOUNT_HEADER):
        raise HTTPException(409, "계정이 바뀌었습니다. 새로고침 후 다시 시도해주세요.")
    if AUTH_ENABLED and not getattr(request.state, "account", None):
        raise HTTPException(401, "로그인이 필요합니다")
    def capture_context():
        with active_account.transition_lock:
            operation = asset_sync.capture_local_operation(request)
            with db.pinned_share_operation(operation):
                connection = (shared_connection.stored_connection() if paired_settings else
                              (shared_connection.base_url(), shared_connection.token()))
                return operation, active_account.account_epoch(), connection
    thread = functools.partial(_drag_start_thread, "lookup") if start else to_thread_non_abandon
    operation, epoch, connection = None, None, None
    account = getattr(request.state, "account", None) or {}
    file_identity = (account.get("email"), account.get("uid"), account.get("creator_uid"),
                     request.headers.get(EXPECT_ACCOUNT_HEADER))
    context_ready = threading.Event()
    cancelled = threading.Event()
    owner_task = asyncio.current_task()

    def check_memory_context():
        db.require_share_operation_epoch()
        if cancelled.is_set() or active_account.account_epoch() != epoch:
            raise HTTPException(409, "계정 또는 연결이 바뀌었습니다. 다시 시도해주세요.")

    def check_context():
        with windows_drag.trace_span("check_context"):
            tracing = windows_drag.trace_enabled() and windows_drag._trace_request.get() != 0
            if tracing:
                with windows_drag.trace_span("check_memory_before"):
                    check_memory_context()
                if paired_settings:
                    with windows_drag.trace_span("check_connection_pair"):
                        current_connection = shared_connection.stored_connection()
                else:
                    with windows_drag.trace_span("check_connection_url"):
                        url = shared_connection.base_url()
                    with windows_drag.trace_span("check_connection_token"):
                        token = shared_connection.token()
                    current_connection = (url, token)
            else:
                check_memory_context()
                current_connection = (shared_connection.stored_connection() if paired_settings else
                                      (shared_connection.base_url(), shared_connection.token()))
            if current_connection != connection:
                raise HTTPException(409, "계정 또는 연결이 바뀌었습니다. 다시 시도해주세요.")
            if tracing:
                with windows_drag.trace_span("check_memory_after"):
                    check_memory_context()
            else:
                check_memory_context()

    check_context.memory_check = check_memory_context

    async def watch_context():
        while not cancelled.is_set():
            try:
                if not start:
                    check_memory_context()
                elif context_ready.is_set():
                    with db.pinned_share_operation(operation):
                        check_memory_context()
                if owner_task.cancelling() or await request.is_disconnected():
                    cancelled.set()
                    return
            except (HTTPException, db.DatabaseEpochChanged):
                cancelled.set()
                return
            await asyncio.sleep(0.02)

    async def watch_connection():
        while not cancelled.is_set():
            await asyncio.sleep(0.25)
            try:
                if not start:
                    await thread(check_context)
                elif context_ready.is_set():
                    def check_pinned_context():
                        with db.pinned_share_operation(operation), _proxy.pinned_connection(connection):
                            # This full 250ms connection check is not a cache-loop iteration.
                            with windows_drag.trace_span("watch_connection_check"):
                                check_context()
                    await thread(check_pinned_context)
            except (HTTPException, db.DatabaseEpochChanged):
                cancelled.set()
                return

    try:
        if start:
            def capture_and_prepare():
                nonlocal operation, epoch, connection
                with windows_drag.trace_span("capture_context"):
                    operation, epoch, connection = capture_context()
                check_context.file_scope = check_memory_context.file_scope = (operation, epoch, connection, file_identity)
                with db.pinned_share_operation(operation), _proxy.pinned_connection(connection):
                    check_context()
                    context_ready.set()
                    prepared = prepare_start(cancelled, check_memory_context)
                    check_context()
                    return prepared
            watcher = asyncio.create_task(watch_context())
            connection_watcher = asyncio.create_task(watch_connection())
            try:
                prepared = await _drag_start_thread("prepare", capture_and_prepare, on_cancel=cancelled.set)
                with db.pinned_share_operation(operation), _proxy.pinned_connection(connection):
                    windows_drag.trace("generation_request_ready")
                    yield cancelled, check_context, prepared
            finally:
                cancelled.set()
                watcher.cancel()
                connection_watcher.cancel()
                with windows_drag.trace_span("watch_cleanup"):
                    await asyncio.gather(watcher, connection_watcher, return_exceptions=True)
                windows_drag.trace("generation_request_exit")
            return
        with windows_drag.trace_span("capture_context"):
            operation, epoch, connection = await thread(capture_context)
        check_context.file_scope = check_memory_context.file_scope = (operation, epoch, connection, file_identity)
        windows_drag.trace("pin_enter")
        with db.pinned_share_operation(operation), _proxy.pinned_connection(connection):
            windows_drag.trace("pin_ready")
            await thread(check_context)
            watcher = asyncio.create_task(watch_context())
            connection_watcher = asyncio.create_task(watch_connection())
            try:
                windows_drag.trace("generation_request_ready")
                yield cancelled, check_context
            finally:
                cancelled.set()
                watcher.cancel()
                connection_watcher.cancel()
                with windows_drag.trace_span("watch_cleanup"):
                    await asyncio.gather(watcher, connection_watcher, return_exceptions=True)
                windows_drag.trace("generation_request_exit")
    except db.DatabaseEpochChanged:
        raise HTTPException(409, "자료가 바뀌었습니다. 다시 시도해주세요.") from None
    except TimeoutError:
        raise
    except OSError:
        raise HTTPException(503, "원본 파일을 준비하지 못했습니다. 다시 시도해주세요.") from None


def _native_drag_payload(body, ids, asset_items):
    # 옛 Hub 호환 형식은 단일 종류에만, 섞인 선택은 D 표시로 전달한다.
    results = bool(body.generation_ids or body.generation_assets)
    if results and not (body.assets or body.urls) and ids:
        representative = body.grabbed_id if body.grabbed_id in ids else ids[0]
        return [("application/x-ch-genlist", ",".join(ids)), ("application/x-ch-gen", representative)]
    if body.assets and not (results or body.urls) and asset_items:
        return [(windows_drag.ASSET_MIME, json.dumps(asset_items, ensure_ascii=False))]
    return []


@router.post("/native-drag-generations", dependencies=[Depends(_require_native_drag_local_assets)])
@windows_drag.traced_async("handler", trace_result=True)
async def native_drag_generations(body: NativeGenerationDragIn, request: Request):
    locked = False
    if body.prepare or body.cache_only:
        windows_drag.trace("planning")
        try:
            async with _generation_request(request, paired_settings=body.prepare and not body.cache_only) as (cancelled, check_context):
                if not body.cache_only and not windows_drag.available():
                    raise HTTPException(400, "원본 파일 드래그는 Windows 로컬 허브에서만 지원됩니다")
                key = _drag_location_key(body, check_context)
                if body.discard_prepared:
                    if key is not None:
                        _drag_location_record(key, consume=True)
                    return {"ready": False, "files": 0}
                record = _drag_location_record(key, preparing=True) if key is not None else None
                try:
                    paths, ids, states, _asset_items = await _generation_drag_files(
                        body, request, check_context, location_record=record)
                    await to_thread_non_abandon(check_context)
                except BaseException:
                    if key is not None:
                        _drag_location_record(key, consume=True)
                    raise
                finally:
                    _finish_drag_location_record(record)
                return {"ready": bool(paths), "items": states, "generation_ids": ids, "files": len(paths)}
        except TimeoutError:
            return {"dropped": False, "reason": "expired"}
    windows_drag.trace("arrival")
    def prepare_start(cancelled, check_cancelled):
        nonlocal locked
        if not windows_drag.available():
            raise HTTPException(400, "원본 파일 드래그는 Windows 로컬 허브에서만 지원됩니다")
        if not windows_drag.ready():
            return {"dropped": False, "reason": "not_ready", "message": "끌기 도우미를 준비 중이에요. 잠시 뒤 다시 끌어주세요"}
        if not windows_drag.start_is_current(body.started_at_ms):
            return {"dropped": False, "reason": "expired"}
        with windows_drag.trace_span("drag_lock"):
            locked = _native_drag_lock.acquire(blocking=False)
        if not locked:
            raise HTTPException(409, "이미 파일을 끌고 있습니다. 먼저 놓거나 Esc로 취소해주세요.")
        with windows_drag.trace_span("capture_source"):
            source_window = windows_drag.capture_source()
        if source_window is None:
            return {"dropped": False}
        with windows_drag.trace_span("generation_files"):
            paths, ids, asset_items, marker_items = _generation_start_files(body, request, check_cancelled)
        with windows_drag.trace_span("marker"):
            marker_items = _ordered_drag_items(marker_items, body.ordered_items)
            files = [item.pop("_file") for item in marker_items]
            missing = files.count(None)
            ordered_paths, seen = [], set()
            for path in [*filter(None, files), *paths]:
                if path.casefold() not in seen:
                    ordered_paths.append(path)
                    seen.add(path.casefold())
            marker, message = _drag_marker(marker_items, request)
            notice = _drag_notice(missing, message, total=len(marker_items), has_marker=marker is not None)
            if not ordered_paths and not marker:
                return {"dropped": False, "reason": "unavailable", **notice}
            formats = _native_drag_payload(body, ids, asset_items)
            if body.ordered_items:
                formats.append(("application/x-mvhub-canvas-drag", "1"))
            formats += _drag_marker_formats(marker)
        if not windows_drag.start_is_current(body.started_at_ms):
            return {"dropped": False, "reason": "expired"}
        check_cancelled()
        return ordered_paths, formats, source_window, notice
    try:
        async with _generation_request(request, start=True, prepare_start=prepare_start) as (cancelled, check_context, prepared):
            if isinstance(prepared, dict):
                return prepared
            paths, formats, source_window, notice = prepared
            try:
                dropped = await _drag_start_thread("helper", windows_drag.drag_files, paths, formats,
                                                       body.started_at_ms, cancelled, source_window,
                                                       before_drop=check_context)
            except windows_drag.NotReadyError:
                return {"dropped": False, "reason": "not_ready", "message": "끌기 도우미를 준비 중이에요. 잠시 뒤 다시 끌어주세요"}
            if cancelled.is_set():
                raise HTTPException(409, "계정 또는 연결이 바뀌었습니다. 다시 시도해주세요.")
            return {"dropped": dropped, **notice}
    except TimeoutError:
        return {"dropped": False, "reason": "expired"}
    finally:
        if locked:
            _native_drag_lock.release()


class GenerationImportIn(BaseModel):
    model_config = {"extra": "forbid"}
    project: str = Field(min_length=1, max_length=200)
    dir: str = Field(default="", max_length=4096)
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(min_length=1, max_length=100)


def _copy_generation_original(source, directory, remaining, check_context):
    # Only the disposable copy may reach commit helpers, which move/unlink their input.
    temporary = None
    try:
        with Path(source).open('rb') as original, tempfile.NamedTemporaryFile(dir=directory, suffix='.part', delete=False) as output:
            temporary = Path(output.name)
            digest, size = hashlib.sha256(), 0
            while chunk := original.read(asset_io.UPLOAD_CHUNK_SIZE):
                check_context()
                size += len(chunk)
                if size > asset_io.UPLOAD_MAX_BYTES:
                    raise _UploadTooLarge()
                if size > remaining:
                    raise HTTPException(413, "한 번에 올릴 수 있는 파일 합계가 너무 큽니다")
                digest.update(chunk)
                output.write(chunk)
            check_context()
        return temporary, size, digest.hexdigest()
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise


@router.post("/import-generations", dependencies=[Depends(_require_local_assets)])
async def import_generations(body: GenerationImportIn, request: Request):
    from types import SimpleNamespace
    staged = []
    async with _generation_request(request) as (_cancelled, check_context):
        paths, _ids, states, _assets = await _generation_drag_files(NativeGenerationDragIn(
            generation_ids=body.generation_ids, started_at_ms=0, prepare=True), request, check_context)
        check_context()
        target = await to_thread_non_abandon(_upload_target, request, body.project, body.dir)
        local = ASSETS_ROOT / _PROMPT_IMPORT_PROJECT
        await to_thread_non_abandon(local.mkdir, parents=True, exist_ok=True)
        skipped, accepted = [], []
        for source in paths:
            size = await to_thread_non_abandon(lambda path=source: Path(path).stat().st_size)
            if size > asset_io.UPLOAD_MAX_BYTES:
                skipped.append(Path(source).name)
            else:
                accepted.append((source, size))
        _validate_upload_batch([SimpleNamespace(size=size, file=None) for _path, size in accepted])
        result = {'saved': [], 'skipped': skipped, 'queued' if target['destination'] is not None else 'registered': [],
                  'excluded_generations': sum(not item['files'] for item in states)}
        total = 0
        try:
            for source, _size in accepted:
                check_context()
                try:
                    def stage():
                        copied = _copy_generation_original(source, local, _UPLOAD_TOTAL_MAX_BYTES - total, check_context)
                        staged.append((*copied, Path(source).name))
                        return copied
                    tmp, size, digest = await to_thread_non_abandon(stage)
                except _UploadTooLarge:
                    skipped.append(Path(source).name)
                    continue
                if not size:
                    staged.pop()
                    await to_thread_non_abandon(tmp.unlink, missing_ok=True)
                    skipped.append(Path(source).name)
                    continue
                total += size
            for tmp, size, digest, name in staged:
                def commit():
                    check_context()
                    return _commit_upload_file(request, body.project, target, tmp, size, digest, name, reuse=True)
                stored = await to_thread_non_abandon(commit)
                check_context()
                for key, value in stored.items():
                    result[key].append(value)
            return result
        finally:
            for tmp, _size, _digest, _name in staged:
                await to_thread_non_abandon(tmp.unlink, missing_ok=True)
            if target['destination'] is None and staged:
                asset_tree.invalidate_project_tree(target['project_dir'])


class ResolveLibraryDialogIn(BaseModel):
    project: str = Field(min_length=1, max_length=200)
    dir: str = Field(min_length=1, max_length=1000)


class ResolveProjectOpenIn(ResolveLibraryDialogIn):
    name: str = Field(min_length=1, max_length=500)
    folder_path: str = Field(default="", max_length=1000)
    # 이 열기가 부른 켜기의 번호(/resolve-library/launch 응답) — 켜는 동안엔 이것이 맞는 열기만 Resolve 에 닿는다.
    launch_id: str = Field(default="", max_length=64)


# 열기가 이 이유로 실패하면 'Resolve 가 아직 준비되지 않음'이다 — 화면이 Resolve 를 켜고 다시 시도한다(503).
# resolve_busy(다른 가져오기·연결이 Resolve 를 쓰는 중)·launching(다른 화면이 켠 Resolve 가 켜지는 중)도
# 기다리면 풀린다(Codex P1).
_RESOLVE_NOT_READY_CODES = frozenset(
    {"not_running", "api_unavailable", "manager_unavailable", "resolve_busy", "launching"}
)


def _resolve_davinci_root(project: str, directory: str, request: Request) -> Path:
    normalized_dir = directory.replace("\\", "/").strip("/")
    if normalized_dir.casefold() != "@davinci":
        raise HTTPException(status_code=400, detail="프로젝트 루트의 @davinci 폴더만 사용할 수 있습니다")
    project_dir = _safe_project_dir(project, request)
    if not project_dir:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {project}")
    target = _safe_project_resolve(project, project_dir, normalized_dir)
    if not target:
        raise HTTPException(status_code=400, detail="잘못된 @davinci 경로입니다")
    # Resolve 와 그 설정 파일(dblist.conf)에는 보통 형태로 — 등록 폴더의 긴 경로용 확장 접두를 넘기지 않는다(2026-10-01)
    return Path(str(path_comparison_key(target)))


@router.get("/resolve-library/projects", dependencies=[Depends(_require_local_assets)])
def list_resolve_library_projects(
    request: Request,
    project: str = Query(..., min_length=1, max_length=200),
    dir: str = Query("@davinci", min_length=1, max_length=1000),
):
    target = _resolve_davinci_root(project, dir, request)
    try:
        projects = resolve_project_library.list_disk_projects(target)
    except resolve_project_library.ResolveProjectLibraryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        # Resolve 에 실제로 등록된 이름(해시 전 옛 이름일 수 있다) — 화면이 상태의 database_name 과 비교한다.
        "library_name": resolve_library_dialog.registered_library_name(target)
        or resolve_library_dialog.library_name_for_project(project, target),
        "library_path": str(target),
        "projects": projects,
    }


@router.get("/resolve-library/thumbnails", dependencies=[Depends(_require_local_assets)])
async def list_resolve_library_thumbnails(
    request: Request,
    project: str = Query(..., min_length=1, max_length=200),
    dir: str = Query("@davinci", min_length=1, max_length=1000),
):
    """프로젝트마다 Resolve 가 저장해 둔 대표 그림(JPEG base64)과 카드 정보(타임라인 수·해상도·fps).

    표시 전용 — 못 읽은 것은 빠진다. {"thumbnails": {...}, "details": {...}}(details 는 2026-09-22 추가).
    """
    # NAS 경로 해석(죽은 SMB 는 수 초~수십 초·같은 경로 해석 대기 최대 35초)은 스레드로 — async 라우트가 허브 전체를 세우지 않게
    # (R7 2-G' 의 upload_assets 와 같은 원인, 2026-10-03 점검 L1-1·CXB-3)
    target = await asyncio.to_thread(_resolve_davinci_root, project, dir, request)
    try:
        return await asyncio.to_thread(resolve_project_library.project_cards, target)
    except resolve_project_library.ResolveProjectLibraryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/resolve-library/launch", dependencies=[Depends(_require_local_assets)])
async def launch_resolve_for_library(request: Request):
    """Resolve 가 꺼져 있으면 켜고 바로 돌아온다({status: running|starting, launch_id}). 준비는 화면이 launch-state 로 본다.

    선택 감시를 멈춘 채 켠다 — Resolve 가 막 꺼졌을 때 아직 살아 있던 감시 자식을 먼저 거둔다(Codex P1).
    켜기 창이 열린 뒤엔 감시의 _held() 가 재시작을 막는다.
    """
    require_loopback_browser_request(request, "Resolve 켜기는 로컬 MV Hub에서만 사용할 수 있습니다")
    try:
        async with resolve_selection_monitor.selection_monitor.suspended():
            return await asyncio.to_thread(resolve_project_library.launch_resolve)
    except resolve_project_library.ResolveProjectLibraryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/resolve-library/launch-state", dependencies=[Depends(_require_local_assets)])
async def resolve_launch_state():
    """Resolve 가 떴는지·창이 생겼는지(작업 목록만 본다 — Resolve API 는 부르지 않는다)."""
    title = await asyncio.to_thread(resolve_project_library.resolve_window_title)
    return {"running": title is not None, "window": bool(title)}


@router.post("/resolve-library/connect-dialog", dependencies=[Depends(_require_local_assets)])
async def open_resolve_library_connect_dialog(body: ResolveLibraryDialogIn, request: Request):
    """Assets의 루트 @davinci 폴더를 Resolve 프로젝트 라이브러리로 연결한다(Connect 까지).

    OS 프로그램을 앞으로 가져오는 부수효과가 있으므로 loopback 브라우저 문맥까지 확인한다.
    이미 등록된 폴더면 창을 열지 않는다(resolve_library_dialog.open_library_connect_dialog).
    """
    require_loopback_browser_request(
        request, "Resolve 라이브러리 연결은 로컬 MV Hub에서만 사용할 수 있습니다"
    )
    target = await asyncio.to_thread(_resolve_davinci_root, body.project, body.dir, request)  # NAS 해석은 스레드로(L1-1)
    try:
        async with resolve_selection_monitor.selection_monitor.suspended():
            return await to_thread_non_abandon(
                resolve_library_dialog.open_library_connect_dialog,
                target,
                body.project,
            )
    except resolve_library_dialog.ResolveLibraryDialogError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/resolve-library/open", dependencies=[Depends(_require_local_assets)])
async def open_resolve_library_project(body: ResolveProjectOpenIn, request: Request):
    require_loopback_browser_request(
        request, "Resolve 프로젝트 열기는 로컬 MV Hub에서만 사용할 수 있습니다"
    )
    target = await asyncio.to_thread(_resolve_davinci_root, body.project, body.dir, request)  # NAS 해석은 스레드로(L1-1)
    try:
        async with resolve_selection_monitor.selection_monitor.suspended():
            result = await to_thread_non_abandon(
                resolve_project_library.open_disk_project,
                target,
                body.project,
                body.name,
                body.folder_path.replace("\\", "/").strip("/"),
                body.launch_id.strip(),
            )
    except resolve_project_library.ResolveProjectLibraryError as exc:
        not_ready = exc.code in _RESOLVE_NOT_READY_CODES
        # 코드가 있는 실패 = Resolve 쪽 작업이 답했다 → 켜기는 끝났다. 코드가 빈 실패는 디스크 쪽(목록·폴더)이라
        # Resolve 준비와 무관하다 — 창은 그대로 두고 만료나 다음 성공에 맡긴다.
        if exc.code and not not_ready:
            resolve_status_runner.end_launch_window()
        raise HTTPException(status_code=503 if not_ready else 400, detail=str(exc)) from exc
    # 열렸다(complete) = Resolve API 가 준비됐다 → 켜기 창을 닫는다.
    resolve_status_runner.end_launch_window()
    return result


# 이미지는 Claude 지원 세트(JPEG/PNG/GIF/WebP)만(BMP 제외). 여기에 모든 영상·오디오를 더한다.
# OS 클립보드는 파일 종류를 안 가리므로 미디어 파일이면 올린다 — 붙여넣는 대상(claude.ai 등)이 그 종류를
# 받는지는 대상 앱에 달림(이미지는 확실, 영상·오디오는 대상에 따라 다름).
_CLIPBOARD_IMAGE_EXT = (".png", ".jpg", ".jpeg", ".gif", ".webp")
_CLIPBOARD_MEDIA_EXT = _CLIPBOARD_IMAGE_EXT + VIDEO_EXTENSIONS + AUDIO_EXTENSIONS
_CLIPBOARD_MAX = 20  # 한 번에 올릴 최대 개수(과다 복사 방지)


@router.post("/clipboard-copy", dependencies=[Depends(_require_local_assets)])
def clipboard_copy_files(body: ClipboardCopyIn, request: Request):
    """선택한 어셋 원본 미디어(이미지·영상·오디오) 파일들을 OS 클립보드에 '파일 목록'(CF_HDROP)으로
    올린다(Windows·로컬 전용). 사용자가 외부 대화창(claude.ai)에서 Ctrl+V 하면 여러 파일이 한 번에
    첨부된다(탐색기 파일복사와 동일 원리). 브라우저 클립보드는 이미지 1장만 담기는 한계가 있어(영상·오디오
    불가), 로컬 백엔드가 대신 OS 클립보드를 채운다. (대상 앱이 그 종류를 받는지는 대상에 달림.)"""
    # 클립보드 덮어쓰기는 단순 조회보다 부작용이 크다 → AUTH 여부와 무관하게 loopback 을 직접 강제.
    require_loopback_request(request, "클립보드 복사는 로컬 허브에서만 가능합니다")
    if sys.platform != "win32":
        raise HTTPException(status_code=400, detail="이 기능은 Windows에서만 지원됩니다")
    proj_dir = _safe_project_dir(body.project, request)
    if not proj_dir:
        raise HTTPException(status_code=404, detail=f"프로젝트 없음: {body.project}")

    abs_paths: list[str] = []
    seen: set[str] = set()
    skipped = 0
    for rel in body.paths:
        target = _safe_project_resolve(body.project, proj_dir, rel)
        # is_file() 로 폴더 배제 + 허용 미디어(이미지·영상·오디오) 확장자만.
        if not target or not target.is_file() or target.suffix.lower() not in _CLIPBOARD_MEDIA_EXT:
            skipped += 1
            continue
        key = str(path_comparison_key(target))  # 클립보드를 받는 앱에는 확장 접두 없는 보통 형태로
        if key in seen:  # 중복 제거(순서 보존)
            continue
        seen.add(key)
        abs_paths.append(key)
        if len(abs_paths) >= _CLIPBOARD_MAX:
            break

    if not abs_paths:
        raise HTTPException(status_code=404, detail="복사할 미디어 파일이 없습니다")

    # 경로들을 임시 파일에 한 줄씩(UTF-8 BOM) 기록 → PowerShell 이 그 파일에서 읽어 클립보드에 올린다.
    #  ★경로를 명령 문자열에 직접 넣지 않는다(파일명 속 따옴표·$·백틱 인젝션 원천 차단). tmp 경로조차
    #   명령에 안 넣고 환경변수(MVHUB_CLIP_LIST)로 넘긴다. Windows 파일명에 개행 불가라 줄 구분이 안전.
    #  -Sta: 클립보드 API 는 STA 스레드 필요. Set-Clipboard 는 실제 데이터를 복사하므로 프로세스 종료 후 유지.
    fd, list_path = tempfile.mkstemp(suffix=".txt", prefix="mvhub_clip_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8-sig", newline="\n") as f:
            f.write("\n".join(abs_paths))
        ps_cmd = (
            "Set-Clipboard -LiteralPath "
            "(Get-Content -LiteralPath $env:MVHUB_CLIP_LIST -Encoding UTF8 | Where-Object { $_ })"
        )
        try:
            proc = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Sta", "-Command", ps_cmd],
                env={**os.environ, "MVHUB_CLIP_LIST": list_path},
                capture_output=True,
                text=True,
                errors="replace",
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            raise HTTPException(status_code=500, detail="클립보드 복사 시간 초과")
        if proc.returncode != 0:
            detail = (proc.stderr or "").strip() or "PowerShell 오류"
            raise HTTPException(status_code=500, detail=f"클립보드 복사 실패: {detail}")
    finally:
        try:
            os.unlink(list_path)
        except OSError:
            pass

    return {"ok": True, "count": len(abs_paths), "skipped": skipped}
