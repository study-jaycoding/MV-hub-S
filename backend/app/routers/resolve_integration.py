"""MV Hub ↔ DaVinci Resolve 로컬 연동 API."""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import secrets
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncIterator, Literal

from ..services import kt_result
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import _assets_access, _proxy, assets
from .. import active_account, config, db, repo
from ..repo import resolve_usage
from ..services import resolve_panel_installer, share_commands, shared_connection
from ..services.resolve_usage import identify_clips, unidentified_edit_cuts
from ..deps import (
    account_scope_uid,
    batch_view_member_projects,
    can_view_generation_with_member_projects,
)
from ..services import resolve_lock, resolve_queue
from ..services.resolve_asset_transfer import build_asset_manifest
from ..services.resolve_bridge import AssetBinCollision
from ..services.resolve_status_runner import (
    LAUNCHING_MESSAGE,
    launch_window_active,
    resolve_connection_status_bounded,
    read_edit_timeline,
    run_resolve_import_isolated,
    run_resolve_timeline_isolated,
)
from ..services.resolve_timeline import TimelinePlanError, validate_plan
from ..services.resolve_selection_monitor import selection_monitor as resolve_selection_monitor
from ..services.resolve_diagnostics import resolve_environment_diagnostics
from ..services.resolve_python_installer import (
    ResolvePythonInstallError,
    start_python_installer,
)
from ..services.release_update import update_in_progress
from ..services.resolve_transfer_gate import ResolveTransferGateBusy, ResolveTransferGateError
from ..services.request_guards import require_local_machine_request
from ..services.resolve_script_installer import (
    ResolveScriptInstallError,
    install_resolve_script,
    resolve_script_status,
)
from ..services.resolve_transfer import (
    ResolveTransferError,
    list_pending_manifests,
    load_manifest,
    save_manifest,
    track_active,
    # Send to Resolve의 직접 준비 경로.
    transfer_generations,
)


router = APIRouter(prefix="/api/resolve", tags=["resolve"])


class ResolveTransferIn(BaseModel):
    gen_ids: list[str] = Field(min_length=1, max_length=500)
    resolve_project_id: str = Field(default="", max_length=200)
    resolve_project_name: str = Field(default="", max_length=500)


class ResolveAssetTransferIn(BaseModel):
    project: str = Field(min_length=1, max_length=200)
    # 빈 문자열은 잘못된 파일 경로(400)로 분류한다.
    paths: list[Annotated[str, Field(max_length=4096)]] = Field(min_length=1, max_length=500)
    resolve_project_id: str = Field(default="", max_length=200)
    resolve_project_name: str = Field(default="", max_length=500)


class ResolveTimelineIn(ResolveTransferIn):
    # 편집 탭이 만든 타임라인 계획(format mvhub.edit-timeline) — 모양과 값은 services/resolve_timeline.validate_plan 이 본다.
    timeline: dict[str, Any]


class ResolveRetryIn(BaseModel):
    project_id: str = Field(min_length=1, max_length=200)
    transfer_id: str = Field(min_length=1, max_length=80)


class ResolveManualResultIn(BaseModel):
    project_id: str = Field(min_length=1, max_length=200)
    transfer_id: str = Field(min_length=1, max_length=80)
    status: Literal["complete", "partial", "failed"]
    total: int = Field(ge=1, le=500)
    imported: int = Field(ge=0, le=500)
    skipped: int = Field(ge=0, le=500)
    error_count: int = Field(ge=0, le=500)
    error: str | None = Field(default=None, max_length=1000)
    error_code: str | None = Field(default=None, max_length=100)
    warnings: list[Annotated[str, Field(max_length=1000)]] = Field(default_factory=list, max_length=20)
    target_root: str = Field(default="MV Hub", max_length=1000)


def _reject_while_launching() -> None:
    """앱이 Resolve 를 켜는 중이면 준비·가져오기를 시작하지 않는다(503) — 전송 기록에 실패를 남기지 않게(Codex P1).

    실행 직전 관문(run_resolve_import_isolated → _select_interpreter)은 이 확인과 켜기 사이 경쟁 구간을 막는다.
    """
    if launch_window_active():
        raise HTTPException(status_code=503, detail=LAUNCHING_MESSAGE)


def _reject_if_update_in_progress() -> None:
    """gen_requests·comfy 와 같은 게이트 — 업데이트(checking 이후)가 진행 중이면 새 전송을 받지 않는다."""
    if update_in_progress():
        raise HTTPException(
            status_code=409,
            detail="업데이트 중이거나 상태를 확인할 수 없어 Resolve 전송을 시작할 수 없습니다. 프로그램을 다시 실행한 뒤에도 계속되면 관리자에게 문의하세요",
        )


def _require_local_resolve(request: Request) -> None:
    require_local_machine_request(
        request, "DaVinci Resolve 연동은 이 PC의 로컬 MV Hub에서만 사용할 수 있습니다"
    )


@contextlib.asynccontextmanager
async def _tracked_resolve_transfer() -> AsyncIterator[None]:
    """전송 전체의 보호 핸들 오류를 HTTP 응답으로 바꾼다."""
    try:
        async with track_active():
            yield
    except ResolveTransferGateBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ResolveTransferGateError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _capture_account_pin() -> tuple[str, str | None]:
    """계정 DB 키와 그 계정의 uid 를 **같은 전환 락 구간**에서 한 쌍으로 캡처한다.

    share·프로젝트 이동과 같은 공용 캡처를 사용하며 async 호출자는 워커에서 실행한다.
    """
    return active_account.capture_account_pin()


@contextlib.asynccontextmanager
async def _pinned_account_scope() -> AsyncIterator[str]:
    """라우트 전체를 접수 시점 계정으로 고정한다(R11~13 패턴의 async 판).

    접수는 로컬 배치 조회 → 멤버십 판정 → (위임이면) 원격 batch → manifest 기록으로
    이어지고, 이 단계들은 전부 **호출 시점의** 활성 계정 DB 를 읽는다. 원격 왕복을
    기다리는 사이 다른 창에서 A→B 로 전환하면 'A 로 판정하고 B 로 기록'이 조용히 생기고,
    그 계정 scope 가 manifest 에 박혀 워커가 잘못된 계정으로 재개한다.

    ★async 라우트라 전환 락은 워커 스레드에서 잡는다 — 이벤트 루프에서 기다리면
    로그인 마이그레이션·DB 복원이 초 단위로 서버 전체를 세운다.
    """
    pin = await asyncio.to_thread(_capture_account_pin)
    with active_account.pinned_account_scope(pin) as account_key:
        yield account_key


@router.get("/usage")
def get_resolve_usage(request: Request):
    _require_local_resolve(request)
    if _proxy.is_shared_team_server():
        raise HTTPException(403, "이 PC의 로컬 허브에서만 사용할 수 있습니다")
    with active_account.pinned_account_scope():
        epoch = db.pool_epoch()
        result = resolve_usage.snapshot(resolve_selection_monitor.quick_usage())
        if db.pool_epoch() != epoch:  # 읽는 사이 DB 가 바뀌었다 — 앞 DB 의 표시를 얹지 않는다
            result = resolve_usage.snapshot()
        if config.AUTH_ENABLED:
            key, _, projects, _ = resolve_selection_monitor._active_account_projects()
            if not key or key != (request.state.account or {}).get("email"):
                raise HTTPException(403, "연결한 계정이 다릅니다")
            for name in ("keys", "removed"):
                result[name] = [pair for pair in result[name] if pair[0] in projects]
        return result


class EditPreviewIn(BaseModel):
    project_id: str = Field(min_length=1)
    folder_path: str = ""
    timeline_id: str | None = None


class EditFinalIn(EditPreviewIn):
    resolve_project_id: str = Field(min_length=1)
    timeline_id: str = Field(min_length=1)
    keys: list[str]
    release: dict[str, str] = Field(default_factory=dict)
    preview: str
    proofs: dict[str, str]


_PREVIEW_SECRET = secrets.token_bytes(32)


def _proof(*values):
    # 계정·서버·버전과 직접/복합 구분을 미리보기에 묶되 원본 연결 정보는 브라우저에 보내지 않는다.
    return hmac.digest(_PREVIEW_SECRET, json.dumps(values).encode(), "sha256").hex()


@dataclass
class _EditUsage:
    used: set[str]
    protected: set[str]
    pool_keys: set[str]
    warning: str | None


def _edit_items(body, request, scan, connection, current):
    from . import library, manage

    projects = {p["id"] for p in repo.list_projects(include_archived=True)["projects"]}
    projects.add(body.project_id)
    items = scan["direct"] + scan["compound"] + scan["other"] + scan["pool_only"]
    try:
        pairs, rows, unresolved = identify_clips(items, projects, connection, _proxy.raw_request if _proxy.proxying() else None, current)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(503, "공유 서버나 렌더 폴더의 기록을 확인할 수 없습니다") from exc
    end = len(scan["direct"]) + len(scan["compound"])
    blocked = set(pairs[end:])
    found = {}
    other_project = 0
    for i, pair in enumerate(pairs[:end]):
        compound = i >= len(scan["direct"])
        if not pair or (compound and pair in blocked):
            continue
        if pair[0] != body.project_id:
            other_project += 1
        else:
            found.setdefault(pair[1], (compound, items[i]["file_path"]))
    keys = [key for key in found if key not in rows]
    for start in range(0, len(keys), 500):
        current()
        batch = library.GenerationBatchIn(gen_ids=keys[start:start + 500], authority="team")
        rows.update(library.get_generations_batch(batch, request)["items"])
    counts = {"unknown": 0, "excluded": 0, "outside": 0, "already": 0,
              "nested": scan["nested"], "other_project": other_project}
    eligible, existing = {}, {}
    for key, (compound, path) in found.items():
        row = rows.get(key)
        if (not row or row.get("deleted") or row.get("project_id") != body.project_id
                or (row.get("job_id") or row["id"]) != key):
            # 로컬에서 식별했지만 공유 전이거나 볼 수 없는 항목도 그 키 자체는 보호한다.
            counts["excluded"] += 1
            continue
        folder = (row.get("folder_path") or "").strip().strip("/")
        if body.folder_path and not manage._in_folder(folder, body.folder_path):
            counts["outside"] += 1
        elif not row.get("shared") or row.get("is_held") or row.get("status") != "done":
            counts["excluded"] += 1
        elif row.get("is_final"):
            counts["already"] += 1
            if not compound:
                existing[key] = {"folder_path": folder, "id": row["id"], "revision": row.get("share_revision")}
        elif type(row.get("share_revision")) is int:
            eligible[key] = {"key": key, "compound": compound, "folder_path": folder,
                             "filename": path.replace("\\", "/").split("/")[-1] or key,
                             "revision": row["share_revision"], "id": row["id"]}
        else:
            raise HTTPException(409, "공유 서버 업데이트가 필요합니다")
    used = {pair[1] for pair in pairs if pair and pair[0] == body.project_id}
    # 같은 원본의 서로 다른 별칭이 남아 있어도 사용 중인 최종은 보호한다.
    used.update(item[k] for item in items for k in ("job_id", "generation_id") if item.get(k))
    folders = {item["folder_path"] for item in (*eligible.values(), *existing.values()) if item["folder_path"]}
    protected = set()
    warning = None
    for clip in unresolved:
        cuts = unidentified_edit_cuts(clip, folders)
        if cuts is None:
            counts["unknown"] += 1
            protected.update(folders)
            warning = "허브 클립의 컷을 확인할 수 없어 이전 최종을 모두 유지합니다"
        elif cuts:
            counts["unknown"] += 1
            protected.update(cuts)
            warning = warning or "확인하지 못한 허브 클립이 있는 컷은 이전 최종을 유지합니다"
    if scan["incomplete"]:
        protected.update(folders)
        warning = "다빈치에서 편집 내용을 끝까지 읽지 못해 이전 최종을 모두 유지합니다"
    pool_pairs = pairs[len(scan["direct"]):end] + pairs[end + len(scan["other"]):]
    pool_keys = {pair[1] for pair in pool_pairs if pair and pair[0] == body.project_id}
    return counts, eligible, existing, _EditUsage(used, protected, pool_keys, warning)


def _edit_releases(request, pid, preview, eligible, existing, usage, caps):
    from . import share

    if caps.get("edit_release_v1") != 1:
        return {}, "공유 서버 업데이트가 필요합니다"
    # 같은 컷에서 실제로 읽은 대체 항목과 그 버전도 확인에 묶는다.
    warning = usage.warning
    replacements = {}
    for key, item in {**eligible, **existing}.items():
        if item["folder_path"] and item["folder_path"] not in usage.protected:
            replacements.setdefault(item["folder_path"], []).append((key, item["id"], item["revision"], key in existing))
    if not replacements:
        return {}, warning
    failure = "사용 기록을 확인할 수 없어 이전 최종은 그대로 둡니다"
    try:
        used = usage.used | {key for project, key in resolve_usage.snapshot()["keys"] if project == pid}
        response = share.edit_finals(pid, request)
        if response["incomplete"] is not False:
            return {}, failure
        candidates = {}
        for item in response["items"]:
            key, folder = item["key"], item["folder_path"]
            if folder not in replacements:
                continue
            if key in usage.pool_keys or item["id"] in usage.pool_keys:
                warning = warning or "복합 클립에 쓰였을 수 있는 미디어 풀의 최종은 유지합니다"
            if key in used or item["id"] in used:
                continue
            item["proof"] = _proof(preview, "release", key, item["id"], folder, item["revision"],
                                   sorted(replacements[folder]))
            candidates[key] = item
        return candidates, warning
    except (HTTPException, OSError, RuntimeError, KeyError, ValueError, TypeError, sqlite3.Error):
        return {}, failure


def _edit_final(body, request, background=None):
    from . import manage, share

    _require_local_resolve(request)
    if _proxy.is_shared_team_server():
        raise HTTPException(403, "이 PC의 로컬 허브에서만 사용할 수 있습니다")
    if body.folder_path != body.folder_path.strip().strip("/"):
        raise HTTPException(400, "프로젝트 폴더를 다시 선택해 주세요")
    epoch = active_account.account_epoch()
    with share._pinned_account_scope(), _proxy.pinned_connection(_proxy._connection_pair()):
        connection = _proxy._connection_pair()
        account = (getattr(request.state, "account", None) or {}).get("email")

        def current():
            if config.AUTH_ENABLED and (not account or resolve_selection_monitor._active_account_identity()[0] != account):
                raise HTTPException(403, "연결한 계정이 다릅니다")
            db.require_share_operation_epoch()
            if (active_account.account_epoch() != epoch or (_proxy.proxying() and
                    shared_connection.stored_connection() != connection)):
                raise HTTPException(409, "계정이나 공유 서버가 바뀌었습니다. 다시 확인해 주세요")
            return True

        current()
        if _proxy.is_worker_hub() and not _proxy.proxying():
            raise HTTPException(401, "공유 서버 로그인이 필요합니다")
        caps = share.share_capabilities()
        if not share_commands.supports_commands(caps, edit=True) or not caps.get("db_generation"):
            raise HTTPException(409, "공유 서버 업데이트가 필요합니다")
        permissions = manage.export_permissions(request, body.project_id)
        if not (permissions["edit"] and permissions["final"]):
            raise HTTPException(403, "이 프로젝트의 편집 저장 권한이 없습니다")
        current()
        scan = read_edit_timeline(body.timeline_id)
        current()
        if scan.get("error"):
            raise HTTPException(409, scan["error"])
        rid, tid = scan["resolve_project_id"], scan["timeline_id"]
        preview = _proof(epoch, db.capture_share_operation(), account, connection, caps["db_generation"],
                         rid, tid, body.project_id, body.folder_path)
        execute = isinstance(body, EditFinalIn)
        if execute and (body.resolve_project_id != rid or body.timeline_id != tid or body.preview != preview):
            raise HTTPException(409, "편집 대상이 바뀌었습니다. 다시 확인해 주세요")
        counts, eligible, existing, usage = _edit_items(body, request, scan, connection, current)
        releases, warning = _edit_releases(request, body.project_id, preview, eligible, existing, usage, caps)
        current()
        for item in eligible.values():
            item["proof"] = _proof(preview, item["key"], item["id"], item["folder_path"], item["revision"], item["compound"])
        if not execute:
            return {**counts, "preview": preview, "timeline_id": tid, "resolve_project_id": rid,
                    "timelines": scan["timelines"], "items": list(eligible.values()),
                    "releases": list(releases.values()), "release_warning": warning,
                    "final_folders": sorted({item["folder_path"] for item in existing.values()})}
        if not body.keys and not body.release:
            raise HTTPException(400, "저장할 항목을 선택해 주세요")
        manage._render_for_sync(body.project_id)
        worker_session = manage._worker_export_session()
        current()
        results = []
        changed_ids = {}
        stopped = False
        for key in dict.fromkeys(body.keys):
            if not stopped:
                try:
                    current()
                except (HTTPException, db.DatabaseEpochChanged, OSError):
                    stopped = True
            if stopped:
                results.append({"key": key, "status": "not_run"})
                continue
            item = eligible.get(key)
            if not item or item["proof"] != body.proofs.get(key):
                results.append({"key": key, "status": "skipped"})
                continue
            try:
                scope = {"project_id": body.project_id, "folder_path": item["folder_path"]}
                receipt = share.edit_finalize(request, background, key, scope, item["revision"], caps["db_generation"])
                if receipt["changed"]:
                    changed_ids[key] = receipt["id"]
                results.append({"key": key, "status": "changed" if receipt["changed"] else "skipped"})
            except HTTPException as exc:
                stopped = exc.status_code in (401, 403) or exc.status_code >= 500
                results.append({"key": key, "status": "unknown" if exc.status_code >= 500 else "failed"})
            except (OSError, sqlite3.Error, db.DatabaseEpochChanged):
                stopped = True
                results.append({"key": key, "status": "unknown"})
        replacements = {item["folder_path"]: item["id"] for item in existing.values()}
        for result in results:
            if result["status"] == "changed":
                item = eligible[result["key"]]
                replacements[item["folder_path"]] = item["id"]
        # 복귀만 할 때도 후보를 받는 사이 새로 쓰인 최종을 뺀다. 재검사로 후보를 추가하지 않는다.
        if not stopped and (body.release.keys() & releases.keys()):
            try:
                current()
                fresh = read_edit_timeline(tid)
                if fresh.get("resolve_project_id") != rid or fresh.get("timeline_id") != tid or fresh.get("error"):
                    releases = {}
                    warning = "다빈치에서 편집 내용을 끝까지 읽지 못해 이전 최종을 모두 유지합니다"
                elif fresh != scan:
                    _, _, still_final, latest = _edit_items(body, request, fresh, connection, current)
                    active = {item["id"] for item in still_final.values()}
                    releases = {key: item for key, item in releases.items()
                                if replacements.get(item["folder_path"]) in active
                                and item["folder_path"] not in latest.protected
                                and key not in latest.used and item["id"] not in latest.used}
                    warning = latest.warning or warning
                # 위임 때는 서버 쓰기 잠금으로 이 PC의 사용 기록까지 볼 수 없다.
                if releases and _proxy.proxying():
                    local = {key for pid, key in resolve_usage.snapshot()["keys"] if pid == body.project_id}
                    releases = {key: item for key, item in releases.items() if key not in local and item["id"] not in local}
            except (HTTPException, OSError, RuntimeError, sqlite3.Error, db.DatabaseEpochChanged):
                releases = {}
                warning = "사용 기록을 확인할 수 없어 이전 최종은 그대로 둡니다"
        for key, proof in body.release.items():
            item = releases.get(key)
            result = {"key": key, "release": True, "status": "not_run"}
            results.append(result)
            if stopped:
                continue
            if not item or item["proof"] != proof:
                result["status"] = "stale"
                continue
            folder = item["folder_path"]
            if folder not in replacements:
                continue
            try:
                current()
                scope = {"project_id": body.project_id, "folder_path": folder, "generation_id": item["id"],
                         "replacement_id": replacements[folder]}
                share.edit_release(request, key, scope, item["revision"], caps["db_generation"])
                result["status"] = "released"
            except HTTPException as exc:
                stopped = exc.status_code in (401, 403) or exc.status_code >= 500
                result["status"] = "unknown" if exc.status_code >= 500 else "stale" if exc.status_code == 409 else "failed"
                if exc.status_code == 422 or exc.detail == "공유 서버 업데이트가 필요합니다":
                    warning = "공유 서버 업데이트가 필요합니다"
            except (OSError, sqlite3.Error, db.DatabaseEpochChanged):
                stopped = True
                result["status"] = "unknown"
        session = manage._edit_export_session(request, body.project_id, worker_session, json.dumps(changed_ids))
        return {"results": results, "edit_session": session, "release_warning": warning if body.release else None}


@router.post("/edit-final/preview")
def preview_edit_final(body: EditPreviewIn, request: Request):
    return _edit_final(body, request)


@router.post("/edit-final")
def save_edit_final(body: EditFinalIn, request: Request, background: BackgroundTasks):
    return _edit_final(body, request, background)


@router.get("/script")
def get_resolve_script_status(request: Request):
    """현재 PC의 Resolve 사용자 스크립트 설치 상태."""
    _require_local_resolve(request)
    try:
        return resolve_script_status()
    except ResolveScriptInstallError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/script/install")
def post_resolve_script_install(request: Request):
    """MV Hub Resolve 가져오기·내보내기 메뉴를 공식 경로에 설치한다."""
    _require_local_resolve(request)
    try:
        return install_resolve_script()
    except ResolveScriptInstallError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/panel-plugin")
def get_resolve_panel_plugin(request: Request):
    _require_local_resolve(request)
    try:
        return resolve_panel_installer.resolve_panel_plugin_status()
    except resolve_panel_installer.ResolvePanelInstallError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/panel-plugin/install")
def post_resolve_panel_plugin_install(request: Request):
    _require_local_resolve(request)
    if resolve_panel_installer.release_disabled():
        return resolve_panel_installer.resolve_panel_plugin_status()
    try:
        origin = request.headers.get("origin", "")
        if resolve_panel_installer.hub_origin(origin) is None:
            origin = f"http://127.0.0.1:{config.PORT}"
        resolve_panel_installer.write_hub_json(origin)
        return resolve_panel_installer.install_resolve_panel_plugin()
    except (OSError, resolve_panel_installer.ResolvePanelInstallError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/status")
async def get_resolve_connection_status(request: Request):
    """현재 PC의 Resolve 연결과 열린 프로젝트를 확인한다."""
    _require_local_resolve(request)
    return await asyncio.to_thread(resolve_connection_status_bounded)


@router.get("/diagnostics")
async def get_resolve_environment_diagnostics(request: Request):
    """설치·Python·API·실제 연결을 분리해 현재 PC의 Resolve 환경을 진단한다."""
    _require_local_resolve(request)
    return await asyncio.to_thread(resolve_environment_diagnostics)


@router.post("/python-install")
async def post_resolve_python_install(request: Request):
    """호환 Python이 없는 PC에서 공식 Python 설치를 반자동으로 시작한다."""
    _require_local_resolve(request)
    try:
        return await asyncio.to_thread(start_python_installer)
    except ResolvePythonInstallError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/transfers")
async def create_resolve_transfer(body: ResolveTransferIn, request: Request):
    """완료본을 준비하고 현재 열린 Resolve로 직접 가져온 뒤 결과를 반환한다.

    서버 영구 큐는 사용하지 않는다. 브라우저의 짧은 직렬화만 남겨 Resolve API를
    동시에 호출하지 않으며, 이 요청 한 건 안에서 준비·가져오기·결과 저장을 끝낸다.
    """
    _require_local_resolve(request)
    _reject_while_launching()
    # 순서가 계약이다: 카운터 증가 → 업데이트 게이트. release_update.start_update 는 checking 을
    # 기록한 뒤 활동을 재확인하므로, 업데이트가 먼저 기록했으면 여기서 409, 이 요청이 먼저
    # 올라갔으면 업데이트 쪽이 busy 로 거부된다 — 어느 순서든 한쪽만 진행한다.
    async with _tracked_resolve_transfer():
        await asyncio.to_thread(_reject_if_update_in_progress)
        async with _pinned_account_scope():
            return await _create_resolve_transfer_pinned(body, request)


@router.post("/asset-transfers")
async def create_resolve_asset_transfer(body: ResolveAssetTransferIn, request: Request):
    """선택한 어셋 파일을 복사 없이 지금 열린 Resolve 프로젝트로 가져온다."""
    _require_local_resolve(request)
    _reject_while_launching()

    def project_dir(project: str):
        root = assets._safe_project_dir(project, request)
        if root is None:
            raise HTTPException(status_code=404, detail="어셋 프로젝트를 찾을 수 없습니다")
        return root

    async def prepare_and_import() -> dict | JSONResponse:
        target = {
            "project_id": body.resolve_project_id.strip(),
            "project_name": body.resolve_project_name.strip(),
        }
        if not any(target.values()):
            raise HTTPException(status_code=400, detail="대상 Resolve 프로젝트를 확인하세요")
        try:
            manifest = await asyncio.to_thread(
                build_asset_manifest, body.project, body.paths, target,
                project_dir=project_dir, resolve_path=assets._safe_project_resolve,
            )
        except repo.ProjectNameConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except AssetBinCollision as exc:
            return JSONResponse(status_code=400, content={"detail": str(exc), "error_code": exc.code})
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        async with resolve_selection_monitor.suspended():
            result = await asyncio.to_thread(run_resolve_import_isolated, manifest)
        if result.get("status") == "unavailable":
            code = result.get("error_code")
            if code == "update_in_progress":
                raise HTTPException(status_code=409, detail=result["error"])
            if code in {"resolve_busy", "launching", "transfer_guard_failed"}:
                raise HTTPException(status_code=503, detail=result["error"])
        return {**manifest, "resolve_import": result}

    async with _tracked_resolve_transfer():
        await asyncio.to_thread(_reject_if_update_in_progress)
        _assets_access.require_local_assets(request)
        async with _pinned_account_scope():
            return await resolve_queue.run_non_abandon(prepare_and_import())


def _clean_gen_ids(gen_ids: list[str]) -> list[str]:
    ids = list(dict.fromkeys(gen_id.strip() for gen_id in gen_ids if gen_id.strip()))
    if not ids:
        raise HTTPException(status_code=400, detail="전송할 생성물을 선택하세요")
    return ids


async def _authorized_generations(ids: list[str], request: Request, *, visible_only=False) -> tuple[str, list[dict]]:
    """보낼 생성물을 권한과 함께 읽어 (프로젝트 id, 입력 순서의 생성물)로 돌려준다 — 원본 전송과 타임라인 보내기가 같이 쓴다."""
    # 최대 500건 판정 배치화(R7 2-D) — 종전엔 ID 마다 로컬 단건 DB 조회(이벤트 루프 위)
    # 와 원격 단건 GET 을 순차 반복했다. 로컬 1회+멤버십 1회+원격 batch 1회로 줄이고
    # 입력 순서대로 재조립한다. ★로컬에 존재하지만 열람 불가(숨김)인 ID 는 원격 폴백
    # 금지 — 단건 경로와 동일하게 404(존재 은닉). 진짜 부재만 원격 batch 로 간다.
    def _local_lookup() -> tuple[dict, "object"]:
        local = repo.get_generations_batch(ids, account_uid=account_scope_uid(request))
        members = batch_view_member_projects(request, local.values())
        return local, members

    local_gens, member_projects = await asyncio.to_thread(_local_lookup)
    # 로컬 권한 판정을 원격 batch '전'에(코덱스 P2 — 오류 우선순위 동등성): 종전 단건
    # 순차는 [열람불가 로컬, 원격 missing] 에서 즉시 404 였다 — 원격 장애(401/502)가
    # 먼저 나지 않게 입력 순서로 로컬 실패를 먼저 확정한다.
    hidden = set()
    for gen_id in ids:
        gen = local_gens.get(gen_id)
        if gen and not can_view_generation_with_member_projects(
            request, gen, member_projects
        ):
            if visible_only:
                hidden.add(gen_id)
                continue
            raise HTTPException(status_code=404, detail="generation 없음")
    missing = [gen_id for gen_id in ids if gen_id not in local_gens]
    remote_cards: dict[str, dict] = {}
    if missing and _proxy.proxying():
        remote = await asyncio.to_thread(
            _proxy.proxy_json,
            "POST",
            "/api/generations/batch",
            body={"gen_ids": missing},
        )
        items = remote.get("items") if isinstance(remote, dict) else None
        if isinstance(items, dict):
            remote_cards = {
                requested: card
                for requested, card in items.items()
                if isinstance(requested, str) and isinstance(card, dict)
            }
    generations = []
    for gen_id in ids:  # 입력 순서 재조립 — 첫 실패가 단건 경로와 같은 404 를 낸다
        if gen_id in hidden:
            continue
        gen = local_gens.get(gen_id)
        if gen:
            generations.append(gen)  # 권한은 위에서 원격 호출 전에 이미 판정
            continue
        card = remote_cards.get(gen_id)
        if card is not None:
            generations.append(card)
            continue
        if visible_only:
            continue
        raise HTTPException(
            status_code=404, detail=f"생성물을 찾을 수 없습니다: {gen_id}"
        )
    if visible_only:  # inventory는 프로젝트를 섞어 읽고 항목별 권한·프로젝트를 거른다.
        return "", generations
    project_ids = {str(gen.get("project_id") or "") for gen in generations}
    if "" in project_ids:
        raise HTTPException(status_code=400, detail="프로젝트에 배정된 생성물만 전송할 수 있습니다")
    if len(project_ids) != 1:
        raise HTTPException(status_code=400, detail="한 번에 하나의 프로젝트만 전송할 수 있습니다")
    pending = [g["id"] for g in generations if kt_result.pending(g)]
    if pending:
        await asyncio.to_thread(kt_result.ensure_saved, request, pending)
        refreshed, _ = await asyncio.to_thread(_local_lookup)
        generations = [refreshed[g["id"]] if g["id"] in pending else g for g in generations]
    return next(iter(project_ids)), generations


async def _prepare_sources(project_id: str, generations: list[dict], body: ResolveTransferIn) -> dict:
    """원본 준비 + 가져올 대상 기록 — Resolve 를 건드리기 전 단계다. 전송 기록(NAS)을 쓰다 멈추면 'Internal Server Error'
    만 보였고, 타임라인 화면은 '만들어졌을 수 있습니다'로 읽었다(81회차 P2b 2-a). 4xx = 시작 전 거절이 화면 계약이다.

    이미 복사한 파일은 장부에 표식이 남아 다시 보내면 건너뛰므로(skipped) 그대로 다시 보내라고 알린다.
    """
    target = {"project_id": body.resolve_project_id.strip(), "project_name": body.resolve_project_name.strip()}
    try:
        return await transfer_generations(project_id, generations, resolve_target=target if any(target.values()) else None)
    except OSError as exc:
        raise ResolveTransferError(
            f"원본 준비 중 전송 기록을 쓰지 못해 멈췄습니다 — 다시 보내면 이미 복사한 파일은 건너뜁니다 ({exc})"
        ) from exc


async def _save_import_result(manifest: dict) -> None:
    """이미 실행한 반입은 기록 저장 실패와 구분해 그대로 돌려준다."""
    try:
        await save_manifest(manifest)
    except (ResolveTransferError, OSError) as exc:
        result = manifest["resolve_import"]
        result["warnings"] = [*(result.get("warnings") or []), f"전송 기록을 저장하지 못했습니다: {exc}"]


async def _create_resolve_transfer_pinned(body: ResolveTransferIn, request: Request):
    project_id, generations = await _authorized_generations(_clean_gen_ids(body.gen_ids), request)

    async def _transfer_and_import() -> dict:
        manifest = await _prepare_sources(project_id, generations, body)
        async with resolve_selection_monitor.suspended():
            manifest["resolve_import"] = await asyncio.to_thread(
                run_resolve_import_isolated, manifest
            )
        await _save_import_result(manifest)
        return manifest

    try:
        return await resolve_queue.run_non_abandon(_transfer_and_import())
    except ResolveTransferError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/timelines")
async def create_resolve_timeline(body: ResolveTimelineIn, request: Request):
    """편집 탭의 타임라인을 현재 열린 Resolve 프로젝트에 **새 타임라인**으로 보낸다(타임라인 Resolve 보내기).

    원본 전송(`/transfers`)과 같은 관문·같은 권한·같은 파일 준비를 지나고, 가져오기에 이어 같은 자식 프로세스가
    타임라인을 짓는다. 계획은 **파일을 준비하기 전에** 검사한다(잘못된 계획이 복사·Media Pool 정렬부터 일으키지 않게).
    계획은 전송 manifest 에 넣지 않는다 — manifest 는 보통의 원본 전송으로 남고(메뉴 스크립트 Importer·다시 가져오기가
    그대로 다룬다), 타임라인 결과는 이 응답으로만 돌려준다. 실패해도 만들던 타임라인을 지우거나 스스로 다시 만들지 않는다.
    """
    _require_local_resolve(request)
    _reject_while_launching()
    ids = _clean_gen_ids(body.gen_ids)
    try:
        plan = validate_plan(body.timeline, set(ids))
    except TimelinePlanError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    async with _tracked_resolve_transfer():
        await asyncio.to_thread(_reject_if_update_in_progress)
        async with _pinned_account_scope():
            project_id, generations = await _authorized_generations(ids, request)

            async def _transfer_and_build() -> dict:
                # ★준비·가져오기·타임라인·결과 저장은 한 단위다(run_non_abandon) — 요청이 끊겨도 선택 감시 멈춤과 전송 보호가
                #  작업보다 먼저 풀리지 않는다(Codex 설계 검토).
                manifest = await _prepare_sources(project_id, generations, body)
                async with resolve_selection_monitor.suspended():
                    result = await asyncio.to_thread(run_resolve_timeline_isolated, manifest, plan)
                manifest["resolve_import"] = result["import"]
                timeline = result["timeline"]
                try:
                    await save_manifest(manifest)
                except (ResolveTransferError, OSError) as exc:
                    # ★여기서부터는 Resolve 가 이미 바뀌었을 수 있다 — 기록 저장 실패를 400 으로 올리면 화면은 '시작 전에
                    #  거절됐다(만든 것이 없다)'로 읽고, 사용자는 다시 눌러 타임라인이 둘이 된다(Codex 코드 리뷰). 지은 결과는
                    #  그대로 돌려주고 저장 실패는 경고로 싣는다. 이 뒤로 4xx 를 내는 길을 더하지 말 것.
                    timeline = {**timeline, "warnings": [*(timeline.get("warnings") or []), f"전송 기록을 저장하지 못했습니다: {exc}"]}
                return {"transfer": manifest, "timeline": timeline}

            try:
                return await resolve_queue.run_non_abandon(_transfer_and_build())
            except ResolveTransferError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/transfers/retry")
async def retry_resolve_transfer(body: ResolveRetryIn, request: Request):
    """이미 준비된 v2 원본 manifest를 다시 읽어 Resolve 가져오기만 재실행한다."""
    _require_local_resolve(request)
    _reject_while_launching()
    async with _tracked_resolve_transfer():
        await asyncio.to_thread(_reject_if_update_in_progress)
        try:
            manifest = await load_manifest(body.project_id.strip(), body.transfer_id.strip())

            async def _import_and_save() -> dict:
                # ★가져오기 실행과 결과 저장은 한 단위다. 둘 사이가 끊기면 Resolve 는 바뀌었는데
                # manifest 에는 흔적이 남지 않아 다음 실행이 같은 작업을 또 한다.
                async with resolve_selection_monitor.suspended():
                    result = await asyncio.to_thread(run_resolve_import_isolated, manifest)
                manifest["resolve_import"] = result
                await _save_import_result(manifest)
                return result

            await resolve_queue.run_non_abandon(_import_and_save())
            return manifest
        except ResolveTransferError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/transfers/pending")
async def pending_resolve_transfers(request: Request):
    """Resolve 내부 메뉴 스크립트가 가져올 준비 완료 전송 목록."""
    _require_local_resolve(request)
    # 프로젝트 목록 조회도 스레드로(R7 2-D) — async 라우트 위 동기 DB 호출 제거.
    projects_payload = await asyncio.to_thread(repo.list_projects, include_archived=True)
    projects = projects_payload.get("projects") or []
    project_ids = [str(project.get("id") or "") for project in projects]
    manifests = await asyncio.to_thread(list_pending_manifests, project_ids)
    return {"items": manifests}


@router.get("/locks")
def get_resolve_lock_paths(request: Request):
    """메뉴 Importer 가 잡을 PC 공용 락 파일 경로를 알려 준다(허브 쪽 byte-range 락 구현은 2026-08-27 제거 —
    허브의 직접 반입은 프로세스 안 `_IMPORT_LOCK` 만 쓰고, 이 파일 락은 Importer 끼리의 상호 배제용이다).

    프로젝트 락은 manifest_root 에서 유도할 수 있지만 PC 공용 락은 허브의 데이터 폴더
    안이라 Resolve 안에서 알 수 없다. 이 경로 없이 프로젝트 락만 잡으면 서로 다른 프로젝트를 든
    Importer 두 개가 같은 Resolve 를 동시에 변형할 수 있다.
    """
    _require_local_resolve(request)
    return {
        "machine_lock_path": str(resolve_lock.machine_lock_path()),
        "project_lock_relative": ".mvhub/locks/project-import.lock",
    }


@router.post("/transfers/manual-result")
async def record_manual_resolve_result(body: ResolveManualResultIn, request: Request):
    """Resolve 내부 Importer의 완료 결과를 기록해 중복 가져오기를 막는다."""
    _require_local_resolve(request)
    if body.imported + body.skipped + body.error_count != body.total:
        raise HTTPException(status_code=400, detail="Resolve 가져오기 집계가 올바르지 않습니다")
    successful = body.imported + body.skipped
    expected_status = (
        "complete"
        if body.error_count == 0
        else ("partial" if successful else "failed")
    )
    if body.status != expected_status:
        raise HTTPException(status_code=400, detail="Resolve 가져오기 상태가 집계와 일치하지 않습니다")
    try:
        manifest = await load_manifest(body.project_id, body.transfer_id, for_result=True)
        manifest["resolve_import"] = {
            "status": body.status,
            "method": "resolve_menu_script",
            "project_name": "",
            "target_root": body.target_root,
            "total": body.total,
            "imported": body.imported,
            "skipped": body.skipped,
            "error_count": body.error_count,
            "error": body.error,
            "error_code": body.error_code,
            "warnings": body.warnings,
            "items": [],
            "completed_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        await save_manifest(manifest)
        return {"ok": True, "resolve_import": manifest["resolve_import"]}
    except ResolveTransferError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
