"""ComfyUI 통합 라우터 — 캔버스 Comfy 노드가 쓰는 연결 설정·파싱·실행.

로컬 우선 모델: ComfyUI 는 각 작업자 PC 의 로컬(또는 그 계정의 Cloud) 자원이라, 이 라우터는
공유 서버로 위임하지 않고 항상 로컬 허브에서 실행된다(_proxy._LOCAL_PREFIXES 에 /api/comfy 등록).

Phase 1: Comfy 노드 '단독 실행' — 워크플로우에 박힌 입력 + 노출 파라미터 override.
Phase 2a: 연결된 레퍼런스(이미지·영상)를 타입별로 LoadImage/LoadVideo 슬롯에 자동 주입 —
  연결 개수만큼 슬롯을 채우고 미사용 슬롯은 노드째 prune(원본 입력이 결과에 섞이는 것 방지).
"""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, replace
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .. import active_account, rbac, repo
from ..emailnorm import norm_email
from ..config import (
    AUTH_ENABLED,
    DEFAULT_WORKER_ID,
    EXTERNAL_RECOVERY_ENABLED,
    MANAGE_ENABLED,
    MEDIA_DIR,
)
from ..deps import (
    account_actor_uid,
    assert_account_current,
    batch_view_member_projects,
    can_view_generation_with_member_projects,
    expected_account_differs,
    require_agent_account,
    require_project_role,
)
from ..services import comfy_asset_provenance as provenance, comfy_client, comfy_run_journal as run_journal, comfy_run_keys, comfy_team_key, comfy_workflow, shared_connection, upload_limits, video_convert, worker_backup
from ..services.release_update import update_in_progress
from ..services.request_guards import require_loopback_request
from ..services.path_safety import path_comparison_key, safe_join
from ..services.media_types import asset_content_type
from ..services.auth import hub_id
from ..repo import comfy_canvas_runs as canvas_runs
from ..repo import comfy_run_records
from ..repo.asset_sync import storage_id
from ..db import get_connection
from ..db import get_db_path
from ..services import comfy_display_metadata
from ..models import WorkspaceContext
from ..workspace_context import normalize_workspace_context, validated_team_workspace, require_matching_project_workspace
from ..usecases import comfy_save, comfy_usage
from ..ws import manager

log = logging.getLogger("comfy")


def _require_local_comfy(request: Request) -> None:
    """Comfy 실행·설정·파싱은 로컬 허브(loopback) 전용. 공유 서버(AUTH on)에서 LAN/원격 사용자가
    서버를 시켜 임의 comfy_url 로 요청(SSRF)하거나, 서버 단일 DB 에 저장된 '남의 키'를 /run 으로
    대신 쓰는 것을 막는다. 로컬 허브는 AUTH off + 127.0.0.1 바인드라 그대로 통과한다
    (설계상 Comfy 는 각자 자기 로컬에서 자기 키로 사용 — 팀 서버엔 Comfy 를 공유하지 않는다)."""
    if AUTH_ENABLED:
        require_loopback_request(request, "Comfy 기능은 로컬 허브에서만 사용할 수 있습니다")


# 라우터 전체에 로컬 게이트 — 모든 /api/comfy/* 가 공유 서버 원격에서 차단된다(프록시는 로컬 위임).
router = APIRouter(prefix="/api/comfy", tags=["comfy"], dependencies=[Depends(_require_local_comfy)])

# app_setting 키 — 이 PC 로컬 DB 에만 저장되는 ComfyUI 연결 정보.
_K_URL = "comfy_url"
_K_TARGET = "comfy_target"          # "local" | "cloud"
_K_API_KEY = "comfy_api_key"
_K_CONCURRENCY = "comfy_concurrency"
_K_INPUT_DIR = "comfy_input_dir"
_K_SOURCE = "comfy_key_source"       # "team"(서버가 나눠 주는 팀 키) | "personal"(이 PC 의 comfy_api_key) — 없으면 개인 키 유무로
_TEAM_KEY_USABLE = ("available", "stale")
# 제출은 됐지만 아직 이 프로세스가 결과를 회수하지 못한 잡. app_setting 은 이 PC 로컬 DB라
# 별도 파일 경로·권한 문제 없이 재시작 흔적을 남길 수 있다(키·워크플로우는 저장하지 않는다).
_K_INFLIGHT_RUNS = "comfy_inflight_runs"

_DEFAULT_URL = (os.environ.get("CONTENT_HUB_COMFY_URL") or "http://127.0.0.1:8188").rstrip("/")
_MASK = "***"

# 단독 실행 폴링
def _env_int(name: str, default: int, minimum: int = 1) -> int:
    """env 정수 파싱 — 비숫자/빈값이면 기본값, 최소값 아래면 클램프(잘못된 env 로 import 크래시 방지)."""
    try:
        v = int(os.environ.get(name) or default)
    except (TypeError, ValueError):
        return default
    return max(minimum, v)


_JOB_TIMEOUT = _env_int("CONTENT_HUB_COMFY_TIMEOUT_SEC", 60 * 30, minimum=30)  # 기본 30분(env 로 조정)
_POLL_LOCAL = 2.0
_POLL_CLOUD = 4.0
_CLOUD_UNKNOWN_GRACE = 90  # 알 수 없는 Cloud 상태가 이 시간(초) 넘게 지속되면 실패(형식 어긋남 조기 진단)
# 일시적인 Comfy 재시작/프록시 연결 끊김이 30분 전체 실행 실패가 되지 않게 한다. N번째 연속
# 오류에서만 실패하며, 그 전에는 폴링 간격을 지수 백오프로 늘려 서버에 재접속 폭주도 막는다.
_POLL_ERROR_RETRY_LIMIT = _env_int("CONTENT_HUB_COMFY_POLL_ERROR_RETRIES", 5)
_POLL_ERROR_BACKOFF_MAX_SEC = 30.0

# ── 비동기 실행 잡 스토어 ─────────────────────────────────────────────────────
# /run 이 긴 HTTP 연결을 붙잡던 구조(제출→폴링→다운로드)를 백그라운드 스레드로 분리한다.
# 배치 병렬 시 긴 연결이 끊겨 프론트가 'Failed to fetch' 로 오판하던 문제를 없앤다.
# 프로세스 메모리 상주(재시작 시 소실) — 이 PC 로컬 허브 전용이라 허용.
_RUN_JOB_TTL_SEC = _env_int("CONTENT_HUB_COMFY_RUN_JOB_TTL_SEC", 60 * 60, minimum=300)
_RUN_ACTIVE_JOB_TTL_SEC = max(_JOB_TIMEOUT + 600, _RUN_JOB_TTL_SEC)

_RUN_PENDING = "pending"
_RUN_RUNNING = "running"
_RUN_DONE = "done"
_RUN_FAILED = "failed"

_RUN_JOBS_LOCK = threading.Lock()
_RUN_JOBS: dict[str, dict[str, Any]] = {}
_RUN_PERSIST_LOCK = run_journal.LOCK
_OUTPUT_REL = re.compile(r"^comfy/([0-9a-f]{16})-([0-9a-f]{32})-([0-9a-f]{16})\.([a-z0-9]{1,8})$")
_MEDIA_SEGMENT = re.compile(r"[0-9A-Za-z_-][0-9A-Za-z._-]*")
_NOT_FOUND = "작업을 찾을 수 없습니다(만료되었을 수 있습니다)"


@dataclass(frozen=True)
class _ComfyIdentity:
    pin: tuple[str, Optional[str]]
    owner: str
    creator_uid: Optional[str]
    device_id: str
    scope: str
    settings: dict
    auth_enabled: bool
    server_origin: str = ""


class CanvasRunDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attempt_id: uuid.UUID
    run_group_id: uuid.UUID
    group_seq: int = Field(ge=0, strict=True)
    copy_index: int = Field(ge=0, strict=True)
    scene_id: str = Field(min_length=1, max_length=200)
    card_id: str = Field(min_length=1, max_length=200)
    config_fp: str = Field(min_length=1, max_length=256)
    input_fp: str = Field(min_length=1, max_length=256)


class CanvasSaveMeta(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Optional[str] = Field(default=None, max_length=500)


def _set_destination(project_id, folder_path, tags) -> dict:
    # clean_folder_path는 잘못된 경로도 바꾸므로, 목적지가 바뀌기 전에 원문을 검사한다.
    if folder_path is not None:
        if (not isinstance(folder_path, str) or len(folder_path) > 255
                or any(ord(char) < 32 or ord(char) == 127 for char in folder_path)):
            raise HTTPException(400, "folder_path 형식이 아닙니다")
        folder_path = folder_path.strip()
        if (folder_path.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", folder_path)
                or any(part.strip() in (".", "..") for part in folder_path.replace("\\", "/").split("/"))):
            raise HTTPException(400, "folder_path는 상대 폴더여야 합니다")
        from ..repo._common import clean_folder_path
        normalized = re.sub(r"/+", "/", folder_path.replace("\\", "/")).rstrip("/") or None
        if clean_folder_path(folder_path) != normalized:
            raise HTTPException(400, "folder_path 정규화로 목적지가 바뀝니다")
        folder_path = normalized
    if not isinstance(tags, list) or len(tags) > 100 or any(
            not isinstance(tag, str) or len(tag) > 100
            or any(ord(char) < 32 or ord(char) == 127 for char in tag) for tag in tags):
        raise HTTPException(400, "tags는 100개 이하의 문자열 목록이어야 합니다(각 100자 이하)")
    unique, seen = [], set()
    for tag in tags:
        tag = tag.strip()
        if tag and tag.lower() not in seen:
            seen.add(tag.lower())
            unique.append(tag)
    return {"project_id": project_id, "folder_path": folder_path, "tags": unique}


def _require_set_destination(destination: dict, workspace, identity: _ComfyIdentity, request) -> None:
    pid = destination.get("project_id")
    if not pid:
        return
    if not repo.get_project(pid):
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    if identity.auth_enabled:
        if request is None:
            raise HTTPException(403, "프로젝트 저장 권한을 확인할 수 없습니다")
        require_project_role(request, pid, rbac.CREATOR, rbac.SUPERVISOR, rbac.PROJECT_MANAGER)
    if destination.get("project_from_set") is not False:
        require_matching_project_workspace(pid, workspace, get_project=repo.get_project, allow_unknown=True)


def _save_destination(record: dict, identity: _ComfyIdentity, request: Optional[Request],
                      fallback_project=None, *, canvas: bool = False):
    destination = record.get("set_destination")
    if isinstance(destination, dict):
        _require_set_destination(destination, record.get("workspace"), identity, request)
        return destination["project_id"]
    pid = record.get("asset_project_id") if canvas else record.get("asset_project_id") or fallback_project
    if (identity.auth_enabled if canvas else AUTH_ENABLED) and pid:
        if not repo.get_project(pid):
            raise HTTPException(400, "없는 프로젝트에는 저장할 수 없습니다")
        if request is None:
            raise HTTPException(403, "프로젝트 저장 권한을 확인할 수 없습니다")
        require_project_role(request, pid, rbac.CREATOR, rbac.SUPERVISOR, rbac.PROJECT_MANAGER, read_only=True)
    return pid


class CanvasResolveReq(BaseModel):
    attempt_ids: list[uuid.UUID] = Field(max_length=200)


class CanvasAckReq(BaseModel):
    attempt_id: uuid.UUID
    result_revision: int = Field(ge=0, strict=True)
    disposition: canvas_runs.Disposition


@contextmanager
def _comfy_request_scope(request: Request, *, fetch_team: bool = True):
    # 신원 조회도 반드시 먼저 캡처한 DB pin 아래에서. transition lock은 느린 I/O 전에 해제된다.
    pin = active_account.capture_account_pin()
    with active_account.pinned_account_scope(pin):
        account = require_agent_account(request)
        assert_account_current(account)
        owner = norm_email(account.get("email")) if AUTH_ENABLED else (norm_email(pin[0]) or "local")
        if not owner:
            raise HTTPException(409, "계정 신원을 확인할 수 없습니다")
        creator_uid = account_actor_uid(request) if AUTH_ENABLED else account.get("creator_uid")
        settings = _raw_settings() if fetch_team else _raw_settings(fetch_team=False)
        # public helper는 자체 기기 lock을 가진다. transition/PERSIST/DB 거래 밖에서만 호출.
        try:
            device = worker_backup.device_identity()["device_id"]
        except (OSError, ValueError, KeyError) as error:
            raise HTTPException(409, "이 PC의 식별정보를 저장할 수 없어 Comfy 작업을 진행할 수 없습니다") from error
        scope = hashlib.sha256(f"comfy-owner-v1|{owner}|{device}".encode()).hexdigest()[:16]
        identity = _ComfyIdentity(pin, owner, creator_uid, device, scope, settings, AUTH_ENABLED,
                                 shared_connection.base_url())
        try:
            run_journal.bootstrap(owner, AUTH_ENABLED)
        except Exception as error:
            raise HTTPException(409, "Comfy 실행 기록을 확인할 수 없어 작업을 진행할 수 없습니다") from error
        _reconcile_canvas_runs(identity)
        yield identity


def _fill_missing_context(current: dict, recovered: dict) -> dict:
    merged = dict(current)
    for key, value in recovered.items():
        if key == "set_destination" and key in merged:
            continue  # 명시적 미지정도 접수된 목적지의 일부다.
        if merged.get(key) is None:
            merged[key] = value
        elif isinstance(merged[key], dict) and isinstance(value, dict):
            if key == "comfy_run":
                summary = dict(merged[key])
                current_prompt, recovered_prompt = summary.get("prompt_id"), value.get("prompt_id")
                if (not summary.get("run_id") or summary["run_id"] != value.get("run_id")
                        or (current_prompt is not None and recovered_prompt is not None and current_prompt != recovered_prompt)):
                    continue
                # 시각·캐시는 한 관측의 증거 묶음이므로 빈 칸별로 이어 붙이지 않는다.
                for bundle in ("timing", "cache"):
                    old, recovered_bundle = summary.get(bundle) or {}, value.get(bundle) or {}
                    if bundle == "timing":
                        old_confirmed, recovered_confirmed = (
                            all(item.get(field) is not None for field in ("start", "end", "source", "checked_at"))
                            for item in (old, recovered_bundle))
                    else:
                        old_confirmed, recovered_confirmed = (item.get("state") == "confirmed" for item in (old, recovered_bundle))
                    if not old_confirmed and recovered_confirmed:
                        summary[bundle] = recovered_bundle
                merged[key] = _fill_missing_context(summary, {field: item for field, item in value.items()
                                                            if field not in ("timing", "cache")})
                continue
            merged[key] = _fill_missing_context(merged[key], value)
    return merged


def _reconcile_canvas_runs(identity: _ComfyIdentity) -> None:
    pending = canvas_runs.unsettled(identity.owner)
    if not pending:
        return
    jobs = _run_job_snapshot()
    rows = {row["job_id"]: row for row in run_journal.read(identity.owner, identity.auth_enabled)}
    origin = hub_id()
    for run in pending:
        if run["device_id"] != identity.device_id or run["hub_id"] != origin:
            continue
        journal = rows.get(run["job_id"], {})
        if any(jobs.get(key) in (_RUN_PENDING, _RUN_RUNNING)
               for key in (run["job_id"], journal.get("collect_job_id"))):
            continue
        # 빈 목록은 옮기지 않는다 — 글자를 기록하기 전에 멈춘 실행과 진짜 빈 결과를 저널만으로 가를 수 없고, 옮기면 failed 로 굳어 저널이 지워진다.
        #  글자 파일을 다 읽지 못한 실행도 옮기지 않는다 — 저널의 열거 완료는 미디어 목록만 뜻하고, 옮기면 글자 없이 saved 가 된다.
        media = _canvas_media_outputs(journal.get("outputs", []))
        if journal.get("outputs_enumerated") and media and not journal.get("text_files_unread"):
            canvas_runs.record_outputs(run["attempt_id"], media, enumerated=True)
            run = canvas_runs.get(run["attempt_id"])
        if journal.get("execution_snapshot"):
            context = _fill_missing_context(run["context"], comfy_save.durable_context(journal))
            if context != run["context"]:
                canvas_runs.record_context(run["attempt_id"], context)
        # Local reconciliation only: never submit again or guess remote completion.
        fallback = run["state"]
        if fallback in ("accepted", "running", "saving"):
            fallback = "needs_collect" if journal.get("prompt_id") or run["outputs"] else "unknown"
            if not run["outputs"] and (journal.get("terminal_kind") == "failure" or journal.get("phase") == "not_submitted"):
                fallback = "failed"
        settled = canvas_runs.settle(run["attempt_id"], fallback)
        if settled["state"] in ("saved", "failed"):
            _ack_canvas_journal(settled, identity)


def _ack_canvas_journal(run: dict, identity: _ComfyIdentity) -> None:
    """Generation/link commits precede journal ACK; a failed ACK is safely replayable."""
    linked = {out["output_key"] for out in run["outputs"] if out.get("generation_id")}
    try:
        with run_journal.edit(identity.owner, identity.auth_enabled) as rows:
            for row in rows:
                if row["job_id"] == run["job_id"] and row.get("owner") == identity.owner:
                    for item in row.get("outputs", []):
                        if item["rel"] in linked:
                            item["acked"] = True
            if (canvas_runs.isRunFullySaved(run["outputs_enumerated"], run["outputs"])
                    or (run["state"] in ("failed", "linked") and not run["outputs"])):
                rows[:] = [row for row in rows if not (row["job_id"] == run["job_id"] and row.get("owner") == identity.owner)]
    except Exception:
        log.warning("comfy 캔버스 저장 확인 기록 실패 (출력 연결 보존)")


def _save_canvas_run(run: dict, identity: _ComfyIdentity, request: Optional[Request]) -> dict:
    if run["state"] in ("linked", "dismissed"):
        return run
    if run["state"] == "saved":
        settled = canvas_runs.settle(run["attempt_id"])
        _ack_canvas_journal(settled, identity)
        return settled
    record = run["context"]
    pid = _save_destination(record, identity, request, canvas=True)
    sources = [item["source_gen_id"] for item in record.get("input_evidence", []) if item.get("source_gen_id")]
    source_gens = repo.get_generations_batch(sources) if sources else {}
    member_projects = batch_view_member_projects(request, source_gens.values()) if request else None

    def can_view_source(gid):
        gen = source_gens.get(gid)
        return bool(gen) and (not identity.auth_enabled or (request is not None and can_view_generation_with_member_projects(request, gen, member_projects)))

    canvas_runs.set_state(run["attempt_id"], "saving")
    newly_saved = 0
    try:
        try:
            for item in run["outputs"]:
                if item["kind"] == "text" or item.get("generation_id") or item["state"] != "ready":
                    continue
                output = item["metadata"]
                url = "/media/" + output["rel"]
                _preflight_local_output(url, identity.scope)
                saved = comfy_save.save_output(
                    url=url, kind=item["kind"], record=record, output=output,
                    creator_uid=identity.creator_uid, prompt="Comfy 출력", params={}, references=[],
                    project_id=pid, folder_path=None, can_view_source=can_view_source,
                    archive_output=lambda url, kind, project, expected: _archive_output(
                        url, kind, identity, project_id=project,
                        server_origin=record.get("asset_server_origin", ""), expected=expected),
                    canvas_attempt_id=run["attempt_id"], canvas_output_key=item["output_key"],
                )
                if not saved["existed"]:
                    newly_saved += 1
                elapsed = record.get("elapsed_seconds")
                if elapsed is not None and not saved["existed"]:
                    _pm(lambda _m, g=saved["generation_id"]: _m.record_elapsed(g, elapsed))
        finally:
            settled = canvas_runs.settle(run["attempt_id"])
            _ack_canvas_journal(settled, identity)
    finally:
        if newly_saved:
            # 뒤쪽 스레드 저장은 HTTP 알림이 없다 — 저장이 스스로 라이브러리 신호를 낸다(2026-11-07 2-15). 일부 저장 뒤
            # 예외로 끝나도, 정리(settle·ack)가 실패해도 알린다 — 다시 시도하면 이미 저장된 출력이라 신호를 낼 기회가 없다.
            # 범위는 realtime_scope 와 같은 규칙(AUTH on = 그 계정 이메일, off = 전체).
            manager.notify_mutation_threadsafe(f"acct:{identity.owner}" if identity.auth_enabled else None)
            _schedule_usage(record, identity)
    return settled


def _usage_context(identity: _ComfyIdentity) -> dict:
    settings = _raw_settings(fetch_team=False)
    return {"pin": identity.pin, "hub_id": hub_id(),
            "device_id": worker_backup.device_identity()["device_id"],
            "key": settings.get("comfy_api_key"),
            "key_source": settings.get("comfy_key_source", "personal" if settings.get("comfy_api_key") else "team")}


def _schedule_usage(record: dict, identity: _ComfyIdentity) -> None:
    summary = record.get("comfy_run")
    if not summary or summary["run_id"] in _RUN_WORKERS_LIVE:
        return
    try:
        origin = repo.get_comfy_run_origin(summary["run_id"])
        if origin and not origin.get("usage", {}).get("attempts"):
            comfy_usage.schedule_initial(summary["run_id"], identity.pin, lambda: _usage_context(identity), _JOB_TIMEOUT)
    except Exception:
        log.warning("Comfy 사용 내역 조회를 시작하지 못함")


def _usage_object_info(target: dict) -> dict:
    try:
        info = comfy_client.get_object_info(target)
        return {key: value for key, value in info.items() if isinstance(value, dict)} if isinstance(info, dict) else {}
    except Exception:
        return {}


def _note_canvas_context(attempt_id: str, **fields) -> None:
    """실행의 곁 정보(실패 사유·소요 시간) — 못 남겨도 실행과 정산은 그대로 간다."""
    try:
        canvas_runs.record_context(attempt_id, fields)
    except Exception:
        log.warning("comfy 캔버스 실행 정보를 남기지 못함 fields=%s", list(fields))


def _canvas_job(job_id: str):
    with _RUN_JOBS_LOCK:
        job = dict(_RUN_JOBS.get(job_id) or {})
    attempt_id = job.get("canvas_attempt_id") or (job.get("journal_record") or {}).get("canvas_attempt_id")
    return (canvas_runs.get(attempt_id), job) if attempt_id else (None, job)


def _record_canvas_outputs(job_id: str, manifest: list, texts: Optional[list[str]] = None, *, enumerated: bool) -> None:
    run, _ = _canvas_job(job_id)
    if run is None:
        return
    outputs = _canvas_media_outputs(manifest)
    outputs.extend({"output_key": "text:" + hashlib.sha256(text.encode()).hexdigest(), "kind": "text", "text": text, "state": "text"}
                   for text in texts or [])
    canvas_runs.record_outputs(run["attempt_id"], outputs, enumerated=enumerated)


def _canvas_media_outputs(manifest: list) -> list[dict]:
    return [{"output_key": item["rel"], "kind": item["kind"], "metadata": item,
             "state": "unavailable" if item.get("unavailable") else "ready" if item.get("downloaded") else "pending"}
            for item in manifest]


@router.post("/canvas-runs/resolve")
def resolve_canvas_runs(req: CanvasResolveReq, request: Request):
    with _comfy_request_scope(request) as identity:
        origin = {"hub_id": hub_id(), "device_id": identity.device_id}
        results = []
        for attempt_id in req.attempt_ids:
            run = canvas_runs.get(str(attempt_id))
            if run is None or run["owner"] != identity.owner:
                results.append({"attempt_id": str(attempt_id), "state": "not_found", "result_revision": 0, "outputs": [], "origin": origin})
            elif run["hub_id"] != origin["hub_id"] or run["device_id"] != identity.device_id:
                results.append({"attempt_id": str(attempt_id), "state": "origin_mismatch", "result_revision": run["result_revision"], "outputs": [],
                                "origin": {"hub_id": run["hub_id"], "device_id": run["device_id"]}})
            else:
                results.append(canvas_runs.resolution(run))
        return {"runs": results}


@router.post("/canvas-runs/ack")
def ack_canvas_run(req: CanvasAckReq, request: Request):
    with _comfy_request_scope(request) as identity:
        try:
            run = canvas_runs.acknowledge(str(req.attempt_id), owner=identity.owner, hub_id=hub_id(),
                                          device_id=identity.device_id, result_revision=req.result_revision, disposition=req.disposition)
        except canvas_runs.CanvasRunConflict as error:
            raise HTTPException(409, str(error)) from error
        _ack_canvas_journal(run, identity)
        return canvas_runs.resolution(run)


def _target_fingerprint_v1(settings: dict) -> str:
    """옛 지문 — 키 해시 포함. Cloud 는 지금도 이것(계정 식별 근거가 키뿐), 로컬 옛 기록의 대조에만 더 쓴다."""
    target = comfy_client.make_target(settings)
    key = str(settings.get("comfy_api_key") or "")
    key_hash = hashlib.sha256(key.encode()).hexdigest()[:16] if key else "none"
    kind = "cloud" if target["cloud"] else "local"
    return hashlib.sha256(f"comfy-target-v1|{kind}|{target['base']}|{key_hash}".encode()).hexdigest()[:16]


def _target_fingerprint(settings: dict) -> str:
    """새 기록의 지문. 로컬 = 종류 + 전체 기준 주소(키 해시 없음 — 로컬 /history·/view 는 키와 무관하고, 팀 키 교체가
    옛 실행의 회수를 막지 않게. docs/status/Comfy팀키_서버배포_2026-11-04.md). Cloud 는 v1 그대로."""
    target = comfy_client.make_target(settings)
    if target["cloud"]:
        return _target_fingerprint_v1(settings)
    return hashlib.sha256(f"comfy-target-v2|local|{target['base']}".encode()).hexdigest()[:16]


def _same_target(row: dict, settings: dict) -> bool:
    """기록이 지금 연결 대상의 것인가 — v2 가 같거나, 옛 로컬 v1 기록이 지금 키로 만든 v1 과 같을 때만(키 교체 전 v1 은 범위 밖)."""
    fp = row.get("target_fp")
    if fp == _target_fingerprint(settings):
        return True
    return not comfy_client.make_target(settings)["cloud"] and fp == _target_fingerprint_v1(settings)


def _new_run_record(job_id: str, identity: _ComfyIdentity) -> dict:
    target = comfy_client.make_target(identity.settings)
    url = urlsplit(target["base"])
    host = (url.hostname or "") + (f":{url.port}" if url.port else "")
    now = time.time()
    return {
        "v": 1, "job_id": job_id, "owner": identity.owner, "account_key": identity.pin[0],
        "account_uid": identity.pin[1], "device_id": identity.device_id,
        "target_kind": "cloud" if target["cloud"] else "local", "base_host": host[:100],
        "target_base": str(target["base"])[:300], "target_fp": _target_fingerprint(identity.settings), "phase": "submitting",
        "prompt_id": None, "terminal_kind": None, "created_at": now, "updated_at": now,
        "cancel_attempted": False, "evidence_incomplete": False, "legacy_imported": False,
        "collect_job_id": job_id, "collect_seq": 0, "outputs_enumerated": False,
        "media_output_count": 0, "text_only": False, "outputs": [],
    }


def _merge_manifest(current: list, incoming: list) -> list:
    merged = {item["rel"]: dict(item) for item in current}
    for item in incoming:
        old = merged.get(item["rel"], {})
        merged[item["rel"]] = {**old, **item,
            "downloaded": bool(old.get("downloaded") or item.get("downloaded")),
            "acked": bool(old.get("acked") or item.get("acked"))}
    return list(merged.values())


def _patch_run_record(job_id: str, **updates: Any) -> bool:
    """메모리를 먼저 보존하고 사후 원장은 best-effort. 낡은 collect 완료 쓰기는 버린다."""
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        if not job or not job.get("journal_record"):
            return False
        record = job["journal_record"]
        # 메모리 전용 CAS 기대값. 사후 디스크 쓰기가 실패하면 마지막 성공 phase를 그대로 둔다.
        expected_phase = job.setdefault("journal_persisted_phase", record.get("phase"))
        if "outputs" in updates:
            updates["outputs"] = _merge_manifest(record.get("outputs") or [], updates["outputs"])
        record.update(updates, updated_at=time.time())
        snapshot = copy.deepcopy(record)
        identity = job["identity"]
    try:
        with run_journal.edit(identity.owner, identity.auth_enabled) as runs:
            row = next((row for row in runs if row["job_id"] == snapshot["job_id"]), None)
            if (not row or row.get("owner") != identity.owner
                    or (row.get("collect_job_id"), row.get("collect_seq", 0))
                    != (snapshot.get("collect_job_id"), snapshot.get("collect_seq", 0))
                    or row.get("phase") != expected_phase):
                log.info("comfy 낡은 원장 쓰기 생략 job_id=%s", job_id)
                return False
            outputs = _merge_manifest(row.get("outputs") or [], snapshot.get("outputs") or [])
            row.update(snapshot, outputs=outputs)
        # 반드시 원장 lock을 해제한 뒤 실행 메모리를 갱신한다(역순 lock 없음).
        with _RUN_JOBS_LOCK:
            current_job = _RUN_JOBS.get(job_id)
            if current_job:
                current_job["journal_persisted_phase"] = snapshot.get("phase")
        return True
    except Exception:
        log.warning("comfy 사후 원장 저장 실패 job_id=%s (메모리 실행 유지)", job_id)
        return False


def _observe_terminal(job_id: Optional[str], kind: str) -> None:
    if not job_id:
        return
    _update_run_job(job_id, remote_terminal_observed=True, terminal_kind=kind)
    with _RUN_JOBS_LOCK:
        phase = ((_RUN_JOBS.get(job_id) or {}).get("journal_record") or {}).get("phase")
    _patch_run_record(job_id, terminal_kind=kind,
                      phase=("collecting" if phase == "collecting" else "result_pending") if kind == "success" else "failed")


def _retry_result(action, job_id: Optional[str], deadline: float):
    """같은 결과 조회/다운로드만 총 4번. blocking 내부의 hard 시간 상한은 아니다."""
    for attempt in range(4):
        if time.monotonic() >= deadline:
            raise comfy_client.ComfyError("결과 회수 시간 예산을 초과했습니다", cause_kind="timeout")
        if job_id:
            _update_run_job(job_id)
        try:
            return action()
        except comfy_client.ComfyError as error:
            status = error.status_code
            transient = (status in (408, 429) or (status is not None and status >= 500)
                         or (status is None and error.cause_kind in ("transport", "timeout", "dns", "connect_refused", "invalid_json")))
            if not transient or error.auth_error or attempt == 3:
                raise
            delay = 2.0 ** (attempt + 1)
            if time.monotonic() + delay >= deadline:
                raise
            time.sleep(delay)


def active_run_job_count() -> int:
    """업데이트 안전 게이트가 확인할 현재 Comfy 실행 수."""
    with _RUN_JOBS_LOCK:
        _sweep_run_jobs_locked()
        return sum(
            1
            for job in _RUN_JOBS.values()
            if job.get("state") in (_RUN_PENDING, _RUN_RUNNING)
        )

# ── 동시 실행 게이트 ──────────────────────────────────────────────────────────
# comfy_concurrency 설정만큼만 동시에 제출·폴링하도록 워커 스레드를 대기시킨다.
# (배치 병렬 시 클라우드 동시성 한도(5) 초과로 429 나는 것 방지. capacity 는 실행 시점 설정값.)
_RUN_GATE = threading.Condition()
_RUN_SLOTS_ACTIVE = 0
_RUN_WORKERS_LIVE: set[str] = set()  # 실행 스레드가 아직 도는 잡 — 시간 기준 정리에서 뺀다(_sweep_run_jobs_locked)


def _acquire_run_slot(capacity: int, job_id: Optional[str] = None) -> None:
    global _RUN_SLOTS_ACTIVE
    cap = max(1, capacity)
    with _RUN_GATE:
        while _RUN_SLOTS_ACTIVE >= cap:
            # 유한 대기 + 하트비트 — 큰 배치의 후순위 잡이 슬롯을 기다리는 동안에도
            # updated_at 이 갱신돼, 살아 있는 대기 잡이 스윕으로 증발하지 않는다.
            _RUN_GATE.wait(timeout=30.0)
            if job_id:
                _update_run_job(job_id)
        _RUN_SLOTS_ACTIVE += 1


def _release_run_slot() -> None:
    global _RUN_SLOTS_ACTIVE
    with _RUN_GATE:
        _RUN_SLOTS_ACTIVE = max(0, _RUN_SLOTS_ACTIVE - 1)
        # 설정별 cap 이 다른 대기자가 섞일 수 있다. 하나만 깨우면 아직 cap 미달인 대기자를
        # 깨워 다시 재우고, 이미 들어갈 수 있는 대기자는 30초 timeout 까지 놓칠 수 있다.
        _RUN_GATE.notify_all()


def _sweep_run_jobs_locked(now: Optional[float] = None) -> None:
    """접근 시 오래된 job 제거. 별도 timer thread 는 두지 않는다(락 안에서 호출)."""
    now = time.time() if now is None else now
    stale: list[str] = []
    for job_id, job in _RUN_JOBS.items():
        state = job.get("state")
        if state in (_RUN_DONE, _RUN_FAILED):
            base = job.get("finished_at") or job.get("updated_at") or job.get("created_at") or now
            ttl = _RUN_JOB_TTL_SEC
        else:
            # 활성 잡은 '마지막 하트비트' 기준. created_at 기준이면 큰 배치의 후순위 잡이
            # 큐 대기시간 때문에 실행 도중 스윕돼 결과가 증발했다(크레딧은 소모된 채 404).
            # 워커가 대기/폴링 중 주기적으로 updated_at 을 갱신하므로, 살아 있는 잡은 절대
            # 안 걸리고 죽은 스레드의 잔재만 TTL 뒤 정리된다.
            # 스레드가 도는 잡은 시각으로 판정하지 않는다 — PC 가 TTL 보다 오래 잠들었다 깨면 화면의 조회가
            # 워커의 하트비트보다 먼저 와서 살아 있는 잡을 지웠다(55회차).
            if job_id in _RUN_WORKERS_LIVE:
                continue
            base = job.get("updated_at") or job.get("created_at") or now
            ttl = _RUN_ACTIVE_JOB_TTL_SEC
        if now - float(base) > ttl:
            stale.append(job_id)
    for job_id in stale:
        _RUN_JOBS.pop(job_id, None)


def _create_run_job() -> str:
    now = time.time()
    job_id = uuid.uuid4().hex
    with _RUN_JOBS_LOCK:
        _sweep_run_jobs_locked(now)
        _RUN_JOBS[job_id] = {
            "state": _RUN_PENDING,
            "created_at": now,
            "updated_at": now,
            "finished_at": None,
            "result": None,
            "error": None,
            "code": None,
            "auth_error": False,
            "prompt_id": None,
            "cancel_attempted": False,
        }
    return job_id


def _discard_run_job(job_id: str) -> None:
    """실행 전 접수를 거부한 잡은 실패 기록 없이 회수한다."""
    with _RUN_JOBS_LOCK:
        _RUN_JOBS.pop(job_id, None)


def _update_run_job(job_id: str, **updates: Any) -> None:
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        if not job:
            return
        job.update(updates)
        job["updated_at"] = time.time()


def _finish_run_job(job_id: str, result: dict) -> None:
    now = time.time()
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        if not job:
            return
        job.update({
            "state": _RUN_DONE, "updated_at": now, "finished_at": now,
            "result": result, "prompt_id": result.get("prompt_id"),
        })
    _forget_inflight_run(job_id)


def _fail_run_job(job_id: str, code: int, detail: Any) -> None:
    now = time.time()
    error = detail if isinstance(detail, str) else str(detail)
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        if not job:
            return
        job.update({
            "state": _RUN_FAILED, "updated_at": now, "finished_at": now,
            "error": error, "code": code, "auth_error": code == 402,
        })
    _forget_inflight_run(job_id)


def _track_inflight_run(job_id: str, prompt_id: str, target_kind: str) -> None:
    """알려진 prompt를 메모리에 먼저 보존. 새 실행을 legacy 키에 쓰지 않는다."""
    _update_run_job(job_id, prompt_id=prompt_id)
    _patch_run_record(job_id, prompt_id=prompt_id, target_kind=target_kind, phase="running")
    with _RUN_JOBS_LOCK:
        record = copy.deepcopy((_RUN_JOBS.get(job_id) or {}).get("journal_record") or {})
    if record.get("comfy_run"):
        record["comfy_run"]["prompt_id"] = prompt_id
        _patch_run_record(job_id, comfy_run=record["comfy_run"])
        if record.get("canvas_attempt_id"):
            _note_canvas_context(record["canvas_attempt_id"], **comfy_save.durable_context(record))


def _forget_inflight_run(job_id: str) -> None:
    """미회수/ACK 대기는 실패 응답이어도 남긴다. 잃을 결과가 없는 확정 종결만 제거."""
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        if not job or not job.get("journal_record"):
            return
        record = copy.deepcopy(job["journal_record"])
        identity = job["identity"]
        expected_phase = job.get("journal_persisted_phase", record.get("phase"))
    if record.get("canvas_attempt_id"):
        return  # Durable output receipts, not terminal memory, decide canvas cleanup.
    disposable = (record.get("phase") == "not_submitted" or record.get("terminal_kind") == "failure"
                  or (record.get("text_only") and record.get("outputs_enumerated")
                      and record.get("media_output_count") == 0))
    if not disposable:
        return
    try:
        with run_journal.edit(identity.owner, identity.auth_enabled) as runs:
            runs[:] = [row for row in runs if not (
                row["job_id"] == record["job_id"] and row.get("owner") == identity.owner
                and row.get("phase") == expected_phase
                and (row.get("collect_job_id"), row.get("collect_seq", 0))
                == (record.get("collect_job_id"), record.get("collect_seq", 0)))]
    except Exception:
        log.warning("comfy 확정 종결 원장 정리 실패 job_id=%s", job_id)


def _key_source(local_key: str) -> str:
    """설정값이 없으면 개인 키가 있는 PC 는 personal(기존 사용자가 조용히 바뀌지 않게), 없는 PC 는 team."""
    source = repo.get_setting(_K_SOURCE)
    if source in ("team", "personal"):
        return source
    return "personal" if local_key else "team"


def _team_key_hint(settings: dict) -> str:
    """팀 키 모드인데 쓸 키 없이 제출한 실행이 인증 오류로 끝났을 때만 사유 앞에 붙는 안내(개인 키 모드엔 없음).
    키가 없어도 실행은 막지 않는다 — 키가 필요 없는 로컬 전용 워크플로는 관리자가 등록하기 전에도 돌아야 한다."""
    team = settings.get("team_key") or {}
    if settings.get("comfy_key_source") != "team" or team.get("state") in _TEAM_KEY_USABLE:
        return ""
    return f"팀 키 없음(상태: {team.get('state') or 'off'}) — 관리자가 서버에 등록했는지, 로그인·접근 권한이 맞는지 확인하거나 설정에서 '개인 키'를 고르세요"


def _raw_settings(*, fetch_team: bool = True) -> dict:
    """내부용 — 실제 api_key 포함. fetch_team=False 는 캐시 값만(부팅 복구·정보 보강)."""
    local_key = repo.get_setting(_K_API_KEY) or ""
    source = _key_source(local_key)
    settings = {
        "comfy_url": (repo.get_setting(_K_URL) or _DEFAULT_URL).rstrip("/"),
        "comfy_target": repo.get_setting(_K_TARGET) or "local",
        "comfy_api_key": local_key,
        "comfy_concurrency": _to_int(repo.get_setting(_K_CONCURRENCY), 3),
        "comfy_input_dir": repo.get_setting(_K_INPUT_DIR) or "",
        "comfy_key_source": source,
        "has_personal_key": bool(local_key),
        "team_key": None,
    }
    if source == "team":
        info = comfy_team_key.resolve(fetch=fetch_team)
        settings["comfy_api_key"] = info["api_key"] or ""
        settings["team_key"] = {"state": info["state"], "updated_at": info["updated_at"]}
    return settings


def _cancel_remote_run(target: dict, prompt_id: str, reason: str,
                       job_id: Optional[str] = None) -> None:
    """실패 뒤 원격 잡을 best-effort 로 멈춘다.

    Cloud·로컬 모두 **지정 prompt 를 대기열에서 삭제**(/queue delete)만 한다 — 로컬의
    blanket interrupt 는 '현재 실행 중'을 멈추는데 그게 우리 다른 배치 잡이거나 사용자가
    ComfyUI 로 직접 돌리는 작업일 수 있어 표적 없는 중단은 피해가 더 크다. 이미 실행에
    들어간 로컬 프롬프트는 끝까지 돌게 둔다(로컬은 크레딧 소모가 없다). 동일 잡의
    타임아웃→worker 실패 경로가 두 번 취소하지 않도록 메모리 잡에 시도 표식을 남긴다.
    취소 실패는 원래 실행 오류보다 우선하지 않는다.
    """
    if not prompt_id:
        return
    if job_id:
        with _RUN_JOBS_LOCK:
            job = _RUN_JOBS.get(job_id)
            if job:
                if job.get("cancel_attempted") or job.get("remote_terminal_observed"):
                    return
                job["cancel_attempted"] = True
                job["updated_at"] = time.time()
    try:
        if target.get("cloud"):
            comfy_client.cloud_cancel_pending(target, prompt_id)
        else:
            # ★로컬은 대기열에서 이 prompt 만 지운다(/queue delete 는 로컬도 지원).
            #  블랭킷 interrupt 는 '현재 실행 중'을 멈추는데, 배치에서는 그게 우리 다른
            #  잡이거나 사용자가 ComfyUI 로 직접 돌리는 작업일 수 있다 — 표적 없는 중단은
            #  피해가 더 크다(통합 검토에서 완화). 이미 실행에 들어간 프롬프트는 그냥
            #  끝까지 돌게 둔다(로컬은 크레딧 소모가 없어 낭비도 전기값뿐).
            comfy_client.cloud_cancel_pending(target, prompt_id)
    except Exception as e:  # noqa: BLE001 — 취소 실패가 원래 실패를 가리면 안 된다.
        log.warning(
            "comfy 원격 잡 취소 실패 target=%s prompt_id=%s reason=%s: %s",
            "cloud" if target.get("cloud") else "local", prompt_id, reason, e,
        )


def _cancel_failed_run(settings: dict, job_id: str, reason: str) -> None:
    """worker 에서 실패가 확정되기 전, 제출 완료된 prompt 만 취소한다."""
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        prompt_id = str(job.get("prompt_id") or "") if job else ""
    if not prompt_id:
        return
    try:
        _cancel_remote_run(comfy_client.make_target(settings), prompt_id, reason, job_id)
    except Exception as e:  # noqa: BLE001 — settings 손상 등도 실행 실패를 덮지 않게 한다.
        log.warning("comfy 원격 잡 취소 준비 실패 job_id=%s: %s", job_id, e)


def recover_interrupted_run_jobs() -> None:
    """명시 boot만 조건부 취소. lazy 첫 접근은 로컬 복원만 하며 근거를 삭제하지 않는다."""
    pin = active_account.capture_account_pin()
    owner = norm_email(pin[0]) or "local"
    try:
        with active_account.pinned_account_scope(pin):
            candidates = run_journal.bootstrap(owner, AUTH_ENABLED)
            device = worker_backup.device_identity()["device_id"]
            identity = _ComfyIdentity(pin, owner, pin[1], device, "", {}, AUTH_ENABLED)
            _reconcile_canvas_runs(identity)
            # AUTH on boot에는 요청 세션 owner가 없다. 다른 사용자 원격 자원에 접근하지 않는다.
            if AUTH_ENABLED or not EXTERNAL_RECOVERY_ENABLED or not candidates:
                return
            settings = _raw_settings(fetch_team=False)  # 부팅은 서버를 기다리지 않는다 — 팀 키 캐시가 비면 Cloud 취소는 건너뛴다
            target = comfy_client.make_target(settings)
            for row in candidates:
                if (row.get("owner") != owner or row.get("device_id") != device
                        or not _same_target(row, settings) or row.get("evidence_incomplete")
                        or row.get("terminal_kind") or row.get("cancel_attempted") or not row.get("prompt_id")):
                    continue
                with run_journal.edit(owner, AUTH_ENABLED) as runs:
                    current = next((item for item in runs if item["job_id"] == row["job_id"]), None)
                    if not current or current.get("phase") != "orphaned" or current.get("cancel_attempted"):
                        continue
                    current["cancel_attempted"] = True
                _cancel_remote_run(target, row["prompt_id"], "server restart")  # 원장/DB 락 밖
    except Exception:
        log.warning("comfy 재시작 원장 복원을 완료하지 못했습니다 (원본 보존)")


def _to_int(v, default: int) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _public_settings(*, fetch_team: bool = True) -> dict:
    """GET 응답 — api_key 는 마스킹, 저장 여부만 노출. 팀 키는 상태만(키 조각 없음). 갱신은 GET 에서만(PUT 은 캐시 값)."""
    s = _raw_settings(fetch_team=fetch_team)
    return {
        "comfy_url": s["comfy_url"],
        "comfy_target": s["comfy_target"],
        "comfy_api_key": _MASK if s["has_personal_key"] else "",
        "has_api_key": s["has_personal_key"],
        "comfy_concurrency": s["comfy_concurrency"],
        "comfy_input_dir": s["comfy_input_dir"],
        "comfy_key_source": s["comfy_key_source"],
        "team_key": s["team_key"] or {"state": "off", "updated_at": None},
    }


class SettingsPatch(BaseModel):
    comfy_url: Optional[str] = None
    comfy_target: Optional[str] = None
    comfy_api_key: Optional[str] = None
    comfy_concurrency: Optional[int] = None
    comfy_input_dir: Optional[str] = None
    comfy_key_source: Optional[str] = None


@router.get("/settings")
def get_settings():
    return _public_settings()


@router.put("/settings")
def put_settings(patch: SettingsPatch):
    if patch.comfy_url is not None:
        url = patch.comfy_url.strip().rstrip("/")
        # 스킴은 http/https 만 허용 — file://·gopher:// 등으로 서버가 임의 자원을 읽는 것 차단(SSRF 방어).
        # (로컬/LAN ComfyUI 는 http 라 정상 통과. 사설 IP 자체는 막지 않는다 — 로컬이 정상 사용처.)
        if url and urlsplit(url).scheme.lower() not in ("http", "https"):
            raise HTTPException(400, "ComfyUI 주소는 http:// 또는 https:// 만 허용됩니다")
        repo.set_setting(_K_URL, url)
    if patch.comfy_target is not None:
        tgt = patch.comfy_target if patch.comfy_target in ("local", "cloud") else "local"
        repo.set_setting(_K_TARGET, tgt)
    # api_key 는 마스킹 에코("***")면 저장하지 않는다(마스크를 실제 값으로 덮어쓰기 방지).
    if patch.comfy_api_key is not None and patch.comfy_api_key != _MASK:
        repo.set_setting(_K_API_KEY, patch.comfy_api_key.strip())
        if patch.comfy_key_source is None and patch.comfy_api_key.strip():
            # 출처를 모르는 옛 화면(공개판 설정 탭)이 새 개인 키를 보냈다 — 그 키를 쓰려는 뜻이니 personal 로.
            # 안 바꾸면 새 화면에서 고른 team 이 남아 사용자는 개인 키로 바꿨다고 믿는데 팀 키로 돈다(마감 대조 3차 ①).
            repo.set_setting(_K_SOURCE, "personal")
    if patch.comfy_concurrency is not None:
        n = max(1, min(comfy_client.CLOUD_MAX_CONCURRENCY, _to_int(patch.comfy_concurrency, 3)))
        repo.set_setting(_K_CONCURRENCY, str(n))
    if patch.comfy_input_dir is not None:
        repo.set_setting(_K_INPUT_DIR, patch.comfy_input_dir.strip())
    if patch.comfy_key_source is not None:
        if patch.comfy_key_source not in ("team", "personal"):
            raise HTTPException(400, "키 출처는 team 또는 personal 입니다")
        repo.set_setting(_K_SOURCE, patch.comfy_key_source)
    return _public_settings(fetch_team=False)


@router.get("/health")
def health():
    target = comfy_client.make_target(_raw_settings())
    return {"alive": comfy_client.check_alive(target), "target": target["base"]}


@router.get("/subscription")
def subscription():
    """Comfy 실행 대상의 크레딧 표시용 정보. Cloud 는 구독 등급(예 'PRO'), 로컬은 tier 없음.
    Comfy Cloud 는 건별 크레딧을 API 로 노출하지 않아(정액 구독제) 등급만 보여준다. best-effort."""
    s = _raw_settings()
    is_cloud = (s.get("comfy_target") or "local") == "cloud"
    tier = None
    if is_cloud:
        try:
            tier = comfy_client.get_subscription_tier(comfy_client.make_target(s))
        except Exception:  # noqa: BLE001 — 조회 실패해도 target 만 반환
            tier = None
    return {"target": "cloud" if is_cloud else "local", "tier": tier}


# ── 파싱: 노출 후보/슬롯 조회 ────────────────────────────────────────────────

class ParseReq(BaseModel):
    content: str                       # API 포맷 워크플로우 JSON 원문
    exposed: Optional[list[str]] = None  # 현재 노출된 "node|field" 목록(체크 표시용)
    force_refresh: bool = False


class ExportReq(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    content: str
    param_values: dict[str, str | int | float | bool] = Field(default_factory=dict)
    bound: bool = False


async def _export_request(request: Request) -> ExportReq:
    try:
        return ExportReq.model_validate(await request.json())
    except (ValueError, TypeError):
        # 기본 422 응답은 잘못된 입력 원문을 그대로 담는다.
        raise HTTPException(400, "저장할 입력이 올바르지 않습니다 — 다시 저장하세요") from None


def _export_content(source: str, workflow: dict) -> str:
    # 수정하지 않은 숫자는 Python float 왕복 대신 JSON에 적힌 원문을 돌려준다.
    pattern = r'"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?'
    prefix = "\x00mvhub-export-number:"
    strings = [json.loads(token) for token in re.findall(pattern, source + json.dumps(workflow, allow_nan=False)) if token.startswith('"')]
    while any(value.startswith(prefix) for value in strings):
        prefix += ":"
    numbers = []

    def mask(match):
        token = match.group()
        if token.startswith('"'):
            return token
        numbers.append(token)
        return json.dumps(prefix + str(len(numbers) - 1))

    original = json.loads(re.sub(pattern, mask, source))

    def keep(old, new):
        if isinstance(old, str) and old.startswith(prefix):
            number = json.loads(numbers[int(old[len(prefix):])])
            if type(new) is type(number) and new == number and (type(new) is not float or math.copysign(1, new) == math.copysign(1, number)):
                return old
        if isinstance(old, dict) and isinstance(new, dict):
            return {key: keep(old.get(key), value) for key, value in new.items()}
        if isinstance(old, list) and isinstance(new, list):
            return [keep(old[index] if index < len(old) else None, value) for index, value in enumerate(new)]
        return new

    result = json.dumps(keep(original, workflow), ensure_ascii=False, allow_nan=False)
    return re.sub(r'"(?:\\.|[^"\\])*"', lambda match: numbers[int(json.loads(match.group())[len(prefix):])]
                  if json.loads(match.group()).startswith(prefix) else match.group(), result)


@router.post("/export")
def export_workflow(req: ExportReq = Depends(_export_request)):
    """실행의 값 보정만 재사용한다. 미디어·실행·DB 쓰기는 하지 않는다."""
    try:
        with active_account.transition_lock:
            pin = active_account.capture_account_pin()
            epoch = active_account.account_epoch()
        connection = (shared_connection.base_url(), shared_connection.token())
        with active_account.pinned_account_scope(pin):
            wf = json.loads(req.content)
            comfy_workflow.detect_slots(wf, set())
            if any(not isinstance(node.get("inputs"), dict) for node in wf.values()):
                raise ValueError("invalid inputs")
            settings = _raw_settings(fetch_team=False)
            if (settings.get('comfy_target') == 'cloud' and settings.get('comfy_key_source') == 'team'
                    and (settings.get('team_key') or {}).get('state') not in _TEAM_KEY_USABLE):
                settings = _raw_settings(fetch_team=True)
            target = comfy_client.make_target(settings)
            if req.bound:
                _prepare_bound_workflow(wf, req.param_values, [], target)
            else:
                _inject_params(wf, req.param_values, lambda: comfy_client.get_object_info(target))
            candidates = comfy_workflow.param_candidates(wf, set())
            observation = {}
            metadata = _enrich_choices(candidates, {node['class_type'] for node in wf.values()},
                                       target=target, observation=observation)
            if observation.get('reason') != 'ok':
                raise HTTPException(502, "노드 정보를 확인하지 못했습니다 — 연결을 확인하고 다시 저장하세요")
            if (epoch != active_account.account_epoch()
                    or connection != (shared_connection.base_url(), shared_connection.token())
                    or comfy_client.make_target(_raw_settings(fetch_team=False)) != target):
                raise HTTPException(409, "저장 대상이 변경되었습니다 — 다시 저장하세요")
            return {"content": _export_content(req.content, wf), "node_metadata": metadata}
    except HTTPException as error:
        message = ("저장 대상이 변경되었습니다 — 다시 저장하세요" if error.status_code == 409
                   else "파일을 만들지 못했습니다 — 입력 값과 ComfyUI 연결을 확인하세요")
        raise HTTPException(error.status_code, message) from None
    except Exception:  # noqa: BLE001 — 예외에 키·경로·응답 본문이 들어갈 수 있다.
        raise HTTPException(400, "파일을 만들지 못했습니다 — 입력 값과 ComfyUI 연결을 확인하세요") from None


def _enrich_choices(candidates: list[dict], class_types=(), *, target=None, force_refresh=False, observation=None) -> dict:
    """ComfyUI /object_info 의 COMBO 위젯 후보를 candidates 에 채워 dropdown 으로 만든다(best-effort).
    이미 CURATED choices 가 있으면 유지. 서버 꺼짐·미지원이면 조용히 넘어간다(텍스트 폴백).
    class_type 당 1회만 조회(같은 노드종류 여러 필드 공유)."""
    need = {c["class_type"] for c in candidates if not c.get("choices")}
    if not need and not class_types:
        return {}
    try:
        if target is None:
            target = comfy_client.make_target(_raw_settings(fetch_team=False))
        full = comfy_client.get_object_info(target, use_cache=False) if force_refresh else comfy_client.get_object_info(target)
        if not isinstance(full, dict):
            raise comfy_client.ComfyError('노드 정보 모양 오류', cause_kind='body_shape')
        if observation is not None:
            observation['checked_at'] = comfy_client.object_info_checked_at(target, full)
            observation['reason'] = 'invalid_response' if any(name in full and not isinstance(full[name], dict) for name in need | set(class_types)) else 'ok'
    except Exception as error:  # noqa: BLE001 — 예외 내용·본문·대상은 응답과 로그에 남기지 않는다.
        if observation is not None:
            if isinstance(error, comfy_client.ComfyError):
                if error.cause_kind in ('invalid_json', 'body_shape'):
                    observation['reason'] = 'invalid_response'
                elif error.status_code is not None:
                    observation['reason'] = 'key_rejected' if error.status_code in (401, 403) else 'http_error'
                elif error.cause_kind in ('transport', 'timeout', 'dns', 'connect_refused', 'tls_cert'):
                    observation['reason'] = 'unreachable'
                else:
                    observation['reason'] = 'error'
            elif isinstance(error, OSError):
                observation['reason'] = 'unreachable'
            else:
                observation['reason'] = 'error'
        return {}
    combos: dict[str, dict] = {}
    for c in candidates:
        if c.get("choices"):
            continue
        ct = c["class_type"]
        if ct not in combos:
            combos[ct] = comfy_workflow.extract_combo_choices(full, ct)
        ch = combos[ct].get(c["field"])
        if ch:
            c["choices"] = ch
    metadata = comfy_workflow.extract_node_metadata(full, class_types)
    if observation is not None:
        for class_type, meta in metadata.items():
            if not meta.get('incomplete'):
                continue
            try:
                comfy_workflow._input_definitions(full[class_type], class_type)  # 표시 바이트 상한은 응답 오류가 아니다.
            except (ValueError, TypeError, RecursionError):
                observation['reason'] = 'invalid_response'
                break
    return metadata


def _metadata_status(settings: dict, observation: dict) -> dict:
    cloud = settings.get('comfy_target') == 'cloud'
    target = 'cloud' if cloud else 'local'
    reason = observation.get('reason', 'error')
    if cloud and not settings.get('comfy_api_key'):
        state = (settings.get('team_key') or {}).get('state')
        if settings.get('comfy_key_source') == 'team':
            reason = 'team_key_' + state if state in ('unreachable', 'none', 'undecryptable', 'off') else 'error'
        else:
            reason = 'personal_key_missing'
    elif reason == 'key_rejected':
        reason = 'cloud_key_rejected' if cloud else 'local_error'
    elif reason in ('unreachable', 'http_error'):
        reason = target + ('_unreachable' if reason == 'unreachable' else '_error')
    status = {'reason': reason, 'target': target}
    if not cloud:
        try:
            url = urlsplit(settings.get('comfy_url') or '')
            host, port = url.hostname, url.port
            if url.scheme in ('http', 'https') and host and not any(char.isspace() for char in host):
                status['address'] = (f'[{host}]' if ':' in host else host) + (f':{port}' if port is not None else '')
        except ValueError:
            pass
    return status


@router.post("/parse")
def parse(req: ParseReq):
    try:
        wf = json.loads(req.content)
        exposed = set(req.exposed or [])
        slots = comfy_workflow.detect_slots(wf, exposed)
        candidates = comfy_workflow.param_candidates(wf, exposed)
    except (json.JSONDecodeError, ValueError) as e:
        raise HTTPException(400, f"워크플로우 파싱 실패: {e}")
    with active_account.transition_lock:
        pin = active_account.capture_account_pin()
        account_epoch = active_account.account_epoch()
    with active_account.pinned_account_scope(pin):
        path = get_db_path()
        scope, target, settings = None, None, {}
        connection = None
        try:
            settings = _raw_settings(fetch_team=False)
            if (settings.get('comfy_target') == 'cloud' and settings.get('comfy_key_source') == 'team'
                    and (settings.get('team_key') or {}).get('state') not in _TEAM_KEY_USABLE):
                connection = (shared_connection.base_url(), shared_connection.token())
                settings = _raw_settings(fetch_team=True)
            target = comfy_client.make_target(settings)
            if not shared_connection.is_shared_team_server():
                scope = comfy_display_metadata.scope_key(path, pin, settings, target, hub_id())
        except Exception:  # noqa: BLE001 — 연결 설정·허브 신원 실패는 기존처럼 목록 없이 진행한다.
            pass
        sequence = comfy_display_metadata.begin_request(scope) if scope else 0
        observation = {}
        metadata = _enrich_choices(candidates, {node['class_type'] for node in wf.values()}, target=target,
                                   force_refresh=req.force_refresh, observation=observation)
        if (account_epoch != active_account.account_epoch()
                or connection is not None and connection != (shared_connection.base_url(), shared_connection.token())):
            raise HTTPException(409, '노드 정보 대상이 변경되었습니다 — 다시 받아 주세요')
        if scope:
            try:
                latest_settings = _raw_settings(fetch_team=False)
                latest_scope = comfy_display_metadata.scope_key(path, pin, latest_settings,
                                comfy_client.make_target(latest_settings), hub_id())
            except Exception:  # noqa: BLE001 — 기억 범위를 재확인할 수 없으면 기억만 생략한다.
                scope = None
            else:
                if latest_scope != scope:
                    raise HTTPException(409, '노드 정보 대상이 변경되었습니다 — 다시 받아 주세요')
        checked_at = observation.get('checked_at')
        try:
            memory = {}
            if scope:
                if any(not meta.get('incomplete') and 'input_definitions' in meta for meta in metadata.values()):
                    memory = comfy_display_metadata.remember(path, scope, sequence, metadata, checked_at)
                else:
                    memory = comfy_display_metadata.recall(path, scope)
        except (OSError, ValueError, sqlite3.DatabaseError):
            memory = {}  # 표시 기억 실패가 파싱·실행 검사를 중단하지 않는다.
    display, sources = {}, {}
    display_bytes = 0
    for class_type in {node['class_type'] for node in wf.values()}:
        meta = metadata.get(class_type)
        if meta and not meta.get('incomplete'):
            display[class_type] = comfy_display_metadata.display_schema(meta)
            sources[class_type] = {'source': 'cache', 'checked_at': checked_at}
        elif class_type in memory:
            display[class_type] = memory[class_type]['metadata']
            sources[class_type] = {'source': 'memory', 'checked_at': memory[class_type]['checked_at']}
        if class_type in display:
            size = len(json.dumps(display[class_type], ensure_ascii=True).encode())
            if size > comfy_workflow._CLASS_BYTES or display_bytes + size > comfy_workflow._TOTAL_BYTES:
                del display[class_type]
                del sources[class_type]
            else:
                display_bytes += size
    return {"slots": slots, "candidates": candidates, "node_count": slots["node_count"],
            "node_metadata": metadata, 'metadata_checked_at': checked_at,
            'metadata_status': _metadata_status(settings, observation),
            'display_metadata': {'scope': scope or '', 'metadata': display, 'sources': sources}}


# ── 실행 ─────────────────────────────────────────────────────────────────────

_MEDIA_EXT_KIND = {
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".gif": "image",
    ".mp4": "video", ".webm": "video", ".mov": "video", ".mkv": "video",
}


def _media_kind(filename: str) -> Optional[str]:
    """파일명 확장자로 미디어 종류 판정. 이미지/영상 확장자만 인정 — 그 외(.txt 등)는 None.
    (SaveText 가 낸 .txt 같은 비미디어 파일을 image 로 잘못 저장하던 문제 방지 — 텍스트는 별도 경로.)"""
    ext = os.path.splitext(filename or "")[1].lower()
    return _MEDIA_EXT_KIND.get(ext)


def _fractional(val) -> bool:
    try:
        f = float(val)
    except (TypeError, ValueError, OverflowError):  # 10**400 같은 큰 정수는 float 가 못 담는다
        return False
    return math.isfinite(f) and not f.is_integer()


def _inject_params(wf: dict, param_values: dict[str, Any], object_info=None) -> None:
    """플랫 {"node|field": value} 를 워크플로우 inputs 에 주입. 원래 값 타입으로 강제.
    object_info: 정수로 적힌 칸에 소수가 올 때만 부르는 지연 조회 — ComfyUI 가 FLOAT 로 선언한 칸이면
    (API 내보내기가 denoise: 1 처럼 적어도) 소수를 그대로 넣는다. 못 받으면 예전 규칙(원값 유지)."""
    info = None
    for key, val in (param_values or {}).items():
        nid, sep, field = str(key).partition("|")
        if not sep:
            continue
        node = wf.get(nid)
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict) or field not in inputs:
            continue  # 존재하지 않는 필드는 새로 만들지 않는다(오래된/잘못된 override 방어)
        cur = inputs[field]
        if isinstance(cur, (list, dict)):
            continue  # wire([id,slot])/구조 입력은 덮어쓰지 않는다(그래프 연결 파손 방지)
        if object_info and type(cur) is int and _fractional(val):
            if info is None:
                try:
                    info = object_info() or {}
                except Exception:  # noqa: BLE001 — 서버 꺼짐 등: 예전 규칙으로
                    info = {}
            ct = node.get("class_type")
            meta = comfy_workflow.extract_node_metadata(info, [ct]).get(ct, {}) if isinstance(ct, str) else {}
            if meta.get("input_types", {}).get(field) == "FLOAT":
                inputs[field] = float(val)
                continue
        inputs[field] = _coerce(val, cur)


def _coerce(val, like):
    """override 값을 원래 입력값 타입으로 맞춘다(문자열로 온 숫자/불리언 방어)."""
    if isinstance(like, bool):
        return bool(val) if not isinstance(val, str) else val.strip().lower() in ("1", "true", "yes", "on")
    if isinstance(like, int) and not isinstance(like, bool):
        try:
            f = float(val)
            return int(f) if f.is_integer() else like  # 정수칸에 소수가 오면 원값 유지(조용한 절삭 방지)
        except (TypeError, ValueError, OverflowError):
            return like
    if isinstance(like, float):
        try:
            return float(val)
        except (TypeError, ValueError, OverflowError):
            return like
    return val


def _wait(target: dict, prompt_id: str, job_id: Optional[str] = None) -> dict:
    def _heartbeat() -> None:
        # 폴링이 살아 있다는 표식 — 활성 잡 스윕(updated_at 기준)에서 안 걸리게.
        if job_id:
            _update_run_job(job_id)

    def _retry_delay(poll_interval: float, failures: int) -> float:
        return min(poll_interval * (2 ** (failures - 1)), _POLL_ERROR_BACKOFF_MAX_SEC)

    deadline = time.monotonic() + _JOB_TIMEOUT
    if target["cloud"]:
        last = None
        unknown_since = None  # 알 수 없는 상태를 처음 본 시각(grace 초과 시 실패)
        poll_errors = 0
        while True:
            now = time.monotonic()
            if now >= deadline:
                _cancel_remote_run(target, prompt_id, "poll timeout", job_id)
                raise comfy_client.ComfyError(
                    f"타임아웃 ({_JOB_TIMEOUT // 60}분) — 잡이 끝나지 않았습니다 "
                    f"(마지막 상태={last or '(empty)'})")
            try:
                st = comfy_client.cloud_job_status(target, prompt_id)
            except comfy_client.ComfyError as e:
                poll_errors += 1
                if poll_errors >= _POLL_ERROR_RETRY_LIMIT:
                    raise comfy_client.ComfyError(
                        f"Cloud 상태 조회가 {poll_errors}회 연속 실패했습니다: {e}",
                        auth_error=getattr(e, "auth_error", False),
                    ) from e
                delay = _retry_delay(_POLL_CLOUD, poll_errors)
                log.warning(
                    "comfy cloud 상태 조회 일시 오류(%s/%s), %.1f초 뒤 재시도 prompt_id=%s: %s",
                    poll_errors, _POLL_ERROR_RETRY_LIMIT, delay, prompt_id, e,
                )
                _heartbeat()
                time.sleep(delay)
                continue
            poll_errors = 0
            if st != last:
                log.info("comfy cloud job %s status=%s", prompt_id, st or "(empty)")
                last = st
            if st in comfy_client.CLOUD_DONE:
                _observe_terminal(job_id, "success")
                result_deadline = time.monotonic() + _JOB_TIMEOUT
                if job_id:
                    _update_run_job(job_id, result_deadline=result_deadline)
                return _retry_result(lambda: comfy_client.cloud_job_detail(target, prompt_id), job_id, result_deadline)
            if st in comfy_client.CLOUD_FAIL:
                _observe_terminal(job_id, "failure")
                detail = {}
                try:
                    detail = comfy_client.cloud_job_detail(target, prompt_id)
                except comfy_client.ComfyError:
                    pass
                msg = (comfy_client.cloud_error_message(detail)
                       or f"Cloud 실행 실패 (status={st})")[:400]
                raise comfy_client.ComfyError(
                    f"워크플로우 실행 오류: {msg}",
                    auth_error=comfy_client.looks_like_auth_error(msg))
            # 정상 pending 은 풀 타임아웃까지 대기. 미지/빈 상태가 grace 넘게 지속되면 조기 실패(형식 어긋남 진단).
            if st in comfy_client.CLOUD_PENDING:
                unknown_since = None
            elif unknown_since is None:
                unknown_since = now
            elif now - unknown_since >= _CLOUD_UNKNOWN_GRACE:
                raise comfy_client.ComfyError(
                    f"Cloud 상태를 해석할 수 없습니다 (status={st or '(empty)'}) — "
                    "잡이 제출됐지만 응답 형식/엔드포인트를 확인해야 할 수 있습니다")
            _heartbeat()
            time.sleep(_POLL_CLOUD)

    entry = None
    poll_errors = 0
    while time.monotonic() < deadline:
        try:
            entry = comfy_client.get_history(target, prompt_id)
        except comfy_client.ComfyError as e:
            poll_errors += 1
            if poll_errors >= _POLL_ERROR_RETRY_LIMIT:
                raise comfy_client.ComfyError(
                    f"로컬 ComfyUI 상태 조회가 {poll_errors}회 연속 실패했습니다: {e}",
                    auth_error=getattr(e, "auth_error", False),
                ) from e
            delay = _retry_delay(_POLL_LOCAL, poll_errors)
            log.warning(
                "comfy local 상태 조회 일시 오류(%s/%s), %.1f초 뒤 재시도 prompt_id=%s: %s",
                poll_errors, _POLL_ERROR_RETRY_LIMIT, delay, prompt_id, e,
            )
            _heartbeat()
            time.sleep(delay)
            continue
        poll_errors = 0
        if entry is not None:
            status = entry.get("status") or {}
            if (comfy_client.history_error(entry) or status.get("completed") is True
                    or status.get("status_str") == "success"
                    or (not status and entry.get("outputs"))):
                break
        _heartbeat()
        time.sleep(_POLL_LOCAL)
    else:
        _cancel_remote_run(target, prompt_id, "poll timeout", job_id)
        raise comfy_client.ComfyError(f"타임아웃 ({_JOB_TIMEOUT // 60}분) — 잡이 끝나지 않았습니다")
    err = comfy_client.history_error(entry)
    _observe_terminal(job_id, "failure" if err else "success")
    if job_id:
        _update_run_job(job_id, result_deadline=time.monotonic() + _JOB_TIMEOUT)
    if err:
        raise comfy_client.ComfyError(
            f"워크플로우 실행 오류: {err}",
            auth_error=comfy_client.looks_like_auth_error(err))
    return entry


def _prune_node(wf: dict, node_id: str) -> None:
    """노드를 제거하고, 그 노드 출력을 참조하던 입력(배선)도 함께 지운다.
    (레퍼런스 소켓은 선택 입력 — 연결을 끊어야 원본 입력이 결과에 안 섞인다.)"""
    wf.pop(node_id, None)
    for node in wf.values():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") or {}
        for key in [k for k, v in inputs.items()
                    if isinstance(v, list) and len(v) == 2 and str(v[0]) == node_id]:
            del inputs[key]


@dataclass(frozen=True)
class _MediaUpload:
    filename: str
    path: Path
    size: int
    position: int = 0
    metadata: Optional[dict] = None


def _cleanup_media_uploads(uploads: list[_MediaUpload]) -> None:
    for upload in uploads:
        try:
            upload.path.unlink(missing_ok=True)
        except OSError as exc:
            log.warning("Comfy 입력 임시파일 정리 실패: %s", exc)


def _archive_input(job_id: str, upload: _MediaUpload, kind: str, slot: dict,
                   source: Optional[Path] = None, filename: Optional[str] = None) -> Path:
    if source is None and upload.metadata and upload.metadata.get("_archived_source"):
        return upload.metadata["_archived_source"]
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id)
        identity = job.get("identity") if job else None
        project_id = job.get("asset_project_id") if job else None
        server_origin = job.get("asset_server_origin", "") if job else ""
    if identity is None:
        return source or upload.path  # 기존 직접 helper 호출은 실행 신원/저널이 없다.
    owner_uid = identity.creator_uid or identity.pin[1] or repo.get_my_uid() or (
        "acct:" + identity.owner if identity.owner != "local" else "local")
    original_sha = provenance.asset_io.sha256_file(upload.path)
    if not original_sha:
        raise ValueError("Comfy 입력 원본을 확인할 수 없습니다")
    metadata = upload.metadata or {}
    from ..repo._common import require_saved_media
    require_saved_media(metadata)
    for key in ("asset_content_id", "source_gen_id", "source_url", "role"):
        value = metadata.get(key)
        if value is not None and (not isinstance(value, str) or len(value) > 8192):
            raise ValueError("Comfy 입력의 출처 형식을 확인할 수 없습니다")
    expected_content = metadata.get("asset_content_id")
    if expected_content and expected_content != "sha256:" + original_sha:
        raise ValueError("Comfy 입력이 선택한 자료의 바이트와 다릅니다")
    original = None
    original_name = Path(metadata.get("original_name") or upload.filename).name
    if source is not None and source != upload.path:
        archived_source = metadata.get("_archived_source")
        if archived_source:
            original_url = f"/api/comfy/inputs/{identity.scope}/{archived_source.name}"
            original_path = provenance.local_input_path(original_url, MEDIA_DIR, identity.scope)
            if (original_path is None
                    or path_comparison_key(original_path) != path_comparison_key(archived_source.resolve())
                    or provenance.asset_io.sha256_file(archived_source) != original_sha):
                raise ValueError("Comfy 입력 보관본이 원본 바이트와 다릅니다")
            original = {"file_path": original_url}
        else:
            original = provenance.archive(
                upload.path, name=original_name, kind=kind, media_dir=MEDIA_DIR, scope=identity.scope,
                owner_uid=owner_uid, project_id=project_id, server_origin=server_origin, expected_sha=original_sha,
            )
    evidence = provenance.archive(
        source or upload.path, name=Path(original_name).stem + Path(filename or upload.filename).suffix, kind=kind,
        media_dir=MEDIA_DIR, scope=identity.scope, owner_uid=owner_uid,
        project_id=project_id, server_origin=server_origin,
    )
    evidence.update(position=upload.position, role=metadata.get("role"),
                    slot={"node_id": slot["node_id"], "field": slot["field"]},
                    source_asset_content_id="sha256:" + original_sha,
                    source_gen_id=metadata.get("source_gen_id"),
                    source_url=provenance._metadata_value(metadata.get("source_url"), "source_url"))
    if original:
        evidence["source_file_path"] = original["file_path"]
    if slot.get("destination"):
        evidence["destination"] = slot["destination"]
    with _RUN_JOBS_LOCK:
        evidence_list = _RUN_JOBS[job_id].setdefault("input_evidence", [])
        evidence_list[:] = [item for item in evidence_list if not (item.get("position") == upload.position and item.get("slot") == evidence["slot"])]
        evidence_list.append(evidence)
    if source is None and upload.metadata is not None:
        upload.metadata["_archived_source"] = Path(evidence["path"])
    return Path(evidence["path"])


def _archive_output(url: str, kind: str, identity: _ComfyIdentity, *, project_id: Optional[str],
                    server_origin: str, expected: Optional[dict] = None) -> Optional[dict]:
    path = safe_join(MEDIA_DIR, url.removeprefix("/media/"))
    if path is None:
        raise HTTPException(400, "출력 경로를 확인할 수 없습니다")
    if not path.is_file():
        if expected and expected.get("sha256"):
            raise HTTPException(409, "실행 결과 파일이 없어 저장하지 않았습니다")
        return None  # 옛 경로만 남은 기록에는 내용 ID를 추정하지 않는다.
    owner_uid = identity.creator_uid or identity.pin[1] or repo.get_my_uid() or (
        "acct:" + identity.owner if identity.owner != "local" else "local")
    expected = expected or {}
    journal_bytes = (expected.get("rel") == url.removeprefix("/media/")
                     and expected.get("downloaded") is True
                     and isinstance(expected.get("sha256"), str)
                     and re.fullmatch("[a-f0-9]{64}", expected["sha256"])
                     and type(expected.get("bytes")) is int and expected["bytes"] > 0)
    require_owned = not _OUTPUT_REL.fullmatch(url.removeprefix("/media/")) and not journal_bytes
    try:
        return provenance.archive(
            path, name=path.name, kind=kind, media_dir=MEDIA_DIR, scope=identity.scope,
            owner_uid=owner_uid, project_id=project_id, server_origin=server_origin, file_path=url,
            expected_sha=expected.get("sha256"), expected_bytes=expected.get("bytes"),
            require_owned=require_owned,
        )
    except PermissionError as error:
        raise HTTPException(403, str(error)) from error
    except ValueError as error:
        raise HTTPException(409, str(error)) from error


@router.get("/inputs/{scope}/{filename}")
def input_file(scope: str, filename: str, request: Request):
    with _comfy_request_scope(request) as identity:
        path = provenance.local_input_path(f"/api/comfy/inputs/{scope}/{filename}", MEDIA_DIR, identity.scope)
        if path is None or not path.is_file():
            raise HTTPException(404, "Comfy 입력 보관본을 찾을 수 없습니다")
        if provenance.asset_io.sha256_file(path) != path.stem:
            raise HTTPException(409, "Comfy 입력 보관본의 바이트가 다릅니다")
        return FileResponse(path, media_type=asset_content_type(path.name),
                            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


def _fill_images(target: dict, wf: dict, slots: list, uploads: list[_MediaUpload], job_id: str = "") -> int:
    """이미지 uploads 를 image_slots 에 순서대로 업로드·주입하고, 미사용 슬롯은 prune. 채운 개수 반환."""
    if not uploads:
        return 0
    used = 0
    for slot, upload in zip(slots, uploads):
        source = _archive_input(job_id, upload, "image", slot)
        name = comfy_client.upload_file(target, upload.filename, source)
        node = wf.get(slot["node_id"])
        if isinstance(node, dict):
            node.setdefault("inputs", {})[slot["field"]] = name
        used += 1
    for slot in slots[used:]:  # 연결 안 된 나머지 슬롯은 노드째 제거(원본이 결과에 섞이는 것 방지)
        _prune_node(wf, slot["node_id"])
    return used


def _fill_videos(
    target: dict,
    wf: dict,
    slots: list,
    uploads: list[_MediaUpload],
    input_dir: str,
    job_id: str = "",
) -> int:
    """영상 uploads 를 video_slots 에 채우고 미사용 슬롯 prune.
    파일 선택형(VHS_LoadVideo 등)은 /upload/image 로 올려 그 이름을 주입.
    경로 입력형(VHS_LoadVideoPath)은 절대경로를 요구 → comfy_input_dir 에 저장해 그 경로를 주입.
    (Cloud 는 로컬 경로를 못 봐 경로형 미지원 → 400.)"""
    if not uploads:
        return 0
    used = 0
    for slot, upload in zip(slots, uploads):
        fname = upload.filename
        node = wf.get(slot["node_id"])
        if not isinstance(node, dict):
            used += 1
            continue
        if slot.get("mode") == "path":
            if target["cloud"] or not input_dir:
                raise HTTPException(
                    400,
                    f"영상 노드({slot['class_type']})가 경로 입력형입니다. "
                    "설정에서 ComfyUI input 폴더를 지정하거나 파일 선택형(VHS_LoadVideo) 노드를 쓰세요.",
                )
            source = _archive_input(job_id, upload, "video", slot)
            snapshot_sha = source.stem if re.fullmatch("[a-f0-9]{64}", source.stem) else None
            dest = provenance.materialize_path_input(source, input_dir, expected_sha=snapshot_sha)
            node.setdefault("inputs", {})[slot["field"]] = str(dest)
        else:
            source = upload.path
            converted: Path | None = None
            if target["cloud"]:
                # Cloud 는 표준 코덱·정상 프레임레이트만 받는다 → 업로드 전에 H.264 MP4 로 자동 변환한다.
                # (ffmpeg 없으면 원본 그대로 — 최선 노력. 변환 실패면 명확한 사유로 502.)
                try:
                    converted = video_convert.to_cloud_mp4_path(source)
                except video_convert.VideoConvertError as e:
                    raise HTTPException(
                        502,
                        f"입력 영상을 클라우드용(H.264 MP4)으로 변환하지 못했습니다: {e}. "
                        "영상을 표준 MP4로 다시 내보내거나 설정에서 Local 을 쓰세요.",
                    )
                if converted != source:  # 실제로 변환됐으면 이름도 .mp4 로(클라우드 인식용)
                    source = converted
                    fname = os.path.splitext(fname)[0] + ".mp4"
            try:
                snapshot = _archive_input(job_id, upload, "video", slot, source, fname)
                name = comfy_client.upload_file(target, fname, snapshot)
            finally:
                if converted is not None and converted != upload.path:
                    try:
                        converted.unlink(missing_ok=True)
                    except OSError as exc:
                        # 업로드는 이미 끝났으므로 임시파일 정리 실패가 정상 잡을 실패로 바꾸면 안 된다.
                        # 24시간 이상 남은 앱 접두 파일은 temp_sweeper가 다시 회수한다.
                        log.warning("Comfy 변환 임시파일 정리 실패: %s", exc)
            node.setdefault("inputs", {})[slot["field"]] = name
        used += 1
    for slot in slots[used:]:
        _prune_node(wf, slot["node_id"])
    return used


def _raise_comfy_upload_limit(exc: upload_limits.UploadLimitExceeded) -> None:
    if exc.kind == "file_count":
        raise HTTPException(
            400,
            f"Comfy 입력은 한 번에 최대 {upload_limits.COMFY_UPLOAD_MAX_FILES}개입니다",
        ) from exc
    if exc.kind == "file_size":
        raise HTTPException(
            413,
            f"{(exc.index or 0) + 1}번째 Comfy 입력이 너무 큽니다"
            f"(최대 {upload_limits.format_byte_limit(upload_limits.COMFY_UPLOAD_FILE_MAX_BYTES)})",
            headers=upload_limits.limit_headers(upload_limits.COMFY_UPLOAD_FILE_MAX_BYTES),
        ) from exc
    raise HTTPException(
        413,
        "Comfy 입력 파일 합계가 너무 큽니다"
        f"(최대 {upload_limits.format_byte_limit(upload_limits.COMFY_UPLOAD_TOTAL_MAX_BYTES)})",
        headers=upload_limits.limit_headers(upload_limits.COMFY_UPLOAD_TOTAL_MAX_BYTES),
    ) from exc


def _stage_media_uploads(files: list[UploadFile]) -> list[_MediaUpload]:
    """요청 spool을 앱 소유 임시파일로 제한 복사해 백그라운드 스레드에 넘긴다.

    FastAPI는 응답 뒤 UploadFile을 닫으므로 그대로 넘길 수 없다. 전체 bytes로 고정하지 않고 1MiB
    청크로 복사해 작업 스레드는 경로만 소유한다. 정상·오류·스레드 시작 실패는 즉시 지우고, 프로세스
    비정상 종료 잔재는 temp_sweeper의 앱 접두 계약이 회수한다.
    """
    try:
        upload_limits.validate_upload_batch(
            files,
            max_files=upload_limits.COMFY_UPLOAD_MAX_FILES,
            max_file_bytes=upload_limits.COMFY_UPLOAD_FILE_MAX_BYTES,
            max_total_bytes=upload_limits.COMFY_UPLOAD_TOTAL_MAX_BYTES,
        )
    except upload_limits.UploadLimitExceeded as exc:
        _raise_comfy_upload_limit(exc)

    uploads: list[_MediaUpload] = []
    total = 0
    try:
        for i, upload in enumerate(files):
            upload.file.seek(0)
            handle = tempfile.NamedTemporaryFile(
                prefix="mvhub-comfy-input-", suffix=".part", delete=False
            )
            path = Path(handle.name)
            try:
                with handle:
                    size = upload_limits.copy_stream_limited(
                        upload.file,
                        handle,
                        max_bytes=upload_limits.COMFY_UPLOAD_FILE_MAX_BYTES,
                    )
            except upload_limits.UploadLimitExceeded as exc:
                path.unlink(missing_ok=True)
                _raise_comfy_upload_limit(replace(exc, index=i))
            except Exception:
                path.unlink(missing_ok=True)
                raise
            total += size
            uploads.append(_MediaUpload(upload.filename or f"input_{i}.bin", path, size))
            if total > upload_limits.COMFY_UPLOAD_TOTAL_MAX_BYTES:
                _raise_comfy_upload_limit(
                    upload_limits.UploadLimitExceeded(
                        "total_size", upload_limits.COMFY_UPLOAD_TOTAL_MAX_BYTES, total
                    )
                )
        return uploads
    except Exception:
        _cleanup_media_uploads(uploads)
        raise


def _workflow_reserved_ids(wf):
    reserved = set(wf)
    for node in wf.values():
        for value in comfy_workflow._dict(comfy_workflow._dict(node).get("inputs")).values():
            if isinstance(value, list) and len(value) == 2:
                reserved.add(str(value[0]))
    return reserved


def _injection_object_info(target):
    try:
        return comfy_client.get_object_info(target)
    except comfy_client.ComfyError as error:
        raise HTTPException(402 if error.auth_error else 502, f"입력 노드 정보 조회 실패: {error}") from error


def _validate_media_targets(wf: dict, meta: list, count: int, target: dict, input_dir: str, reserved_ids=()) -> list[dict]:
    """파일을 올리기 전에 전체 목적지를 검사한다. 한 항목도 빠뜨린 채 실행하지 않는다."""
    if len(meta) != count:
        raise HTTPException(400, "media 파일 수와 media_meta 수가 일치하지 않습니다")
    try:
        slots = comfy_workflow.detect_slots(wf, set())
    except (ValueError, TypeError) as error:
        raise HTTPException(400, f"워크플로우 파싱 실패: {error}") from error
    known = {(slot["node_id"], slot["field"]): (kind, slot)
             for kind, group in (("image", slots["image_slots"]), ("video", slots["video_slots"]), ("audio", slots["audio_slots"])) for slot in group}
    selected, seen, destinations = [], set(), set()
    metadata = None
    active_by_node = {}
    reserved = _workflow_reserved_ids(wf) | set(reserved_ids)
    next_id = 1
    for entry in meta:
        destination = entry.get("target") if isinstance(entry, dict) else None
        if (not isinstance(destination, dict) or set(destination) not in ({"node_id", "field"}, {"node_id", "group"})
                or not all(isinstance(value, str) and value for value in destination.values())):
            raise HTTPException(400, "미디어 목적 칸(target) 형식이 아닙니다")
        if entry.get("type") == "audio" and target["cloud"]:
            raise HTTPException(400, "Comfy Cloud 소리 업로드 지원을 확인하지 못했습니다 — 로컬 ComfyUI를 사용하세요")
        group = destination.get("group")
        key = (destination["node_id"], destination.get("field") or group)
        node = wf.get(key[0])
        if not isinstance(node, dict):
            raise HTTPException(400, "미디어 목적 노드가 없습니다")
        inputs = comfy_workflow._dict(node.get("inputs"))
        found = known.get(key)
        if not found or group:
            if ":" in key[0]:
                raise HTTPException(400, "서브그래프의 새 입력은 지원하지 않습니다")
            if node.get("class_type") in comfy_workflow.IMAGE_CLASSES | comfy_workflow.VIDEO_PATH_CLASSES | comfy_workflow.VIDEO_FILE_CLASSES | {"LoadAudio"}:
                raise HTTPException(400, "로더의 파일 입력 칸이 아닙니다")
            if metadata is None:
                info = _injection_object_info(target)
                metadata = comfy_workflow.extract_node_metadata(info, {n["class_type"] for n in wf.values()})
            if key[0] not in active_by_node:
                try:
                    active_by_node[key[0]] = comfy_workflow.active_inputs(metadata.get(node["class_type"]), inputs)[0]
                except ValueError as error:
                    raise HTTPException(400, str(error)) from error
            definition = active_by_node[key[0]].get(key[1])
            physical_group = None
            if not definition and not group:
                matches = [(path, item) for path, item in active_by_node[key[0]].items()
                           if item.get("autogrow") and key[1] in {path + "." + name for name in item["autogrow"]["names"]}]
                if len(matches) == 1:
                    physical_group, definition = matches[0]
            if not definition:
                raise HTTPException(400, "현재 옵션에 없는 입력")
            grow = definition.get("autogrow")
            kind = grow["type"] if grow else definition["type"]
            if ((bool(group) or physical_group is not None) != bool(grow) or kind not in {"IMAGE", "VIDEO", "AUDIO"}
                    or (grow and not grow["injectable"]) or kind.lower() != entry.get("type")
                    or (physical_group is not None and key[1] in inputs)
                    or (not grow and (definition["widget"] or key[1] in inputs))):
                raise HTTPException(400, "빈 미디어 입력 칸이 아니거나 지원하지 않는 묶음입니다")
            if grow and group:
                names = grow["names"]
                used = [i for i, name in enumerate(names) if key[1] + "." + name in inputs
                        or (key[0], key[1] + "." + name) in destinations]
                start = max(used, default=-1) + 1
                if start >= len(names):
                    raise HTTPException(400, "늘어나는 입력 칸의 용량을 넘었습니다")
                field = key[1] + "." + names[start]
            else:
                field = key[1]
            if (key[0], field) in destinations:
                raise HTTPException(400, "같은 미디어 목적 칸에 입력이 둘 이상 있습니다")
            destinations.add((key[0], field))
            loader, loader_field = {"IMAGE": ("LoadImage", "image"), "VIDEO": ("LoadVideo", "file"), "AUDIO": ("LoadAudio", "audio")}[kind]
            loader_info = comfy_workflow._dict(info.get(loader))
            loader_inputs = {**comfy_workflow._dict(comfy_workflow._dict(loader_info.get("input")).get("required")),
                             **comfy_workflow._dict(comfy_workflow._dict(loader_info.get("input")).get("optional"))}
            file_spec = loader_inputs.get(loader_field)
            if (not loader_info or not isinstance(loader_info.get("output"), list) or not loader_info["output"]
                    or loader_info["output"][0] != kind or not isinstance(file_spec, (list, tuple)) or not file_spec
                    or not (isinstance(file_spec[0], list) or file_spec[0] in ("STRING", "COMBO"))):
                raise HTTPException(400, "대상의 미디어 로더 지원을 확인할 수 없습니다")
            while str(next_id) in reserved:
                next_id += 1
            new_id = str(next_id)
            reserved.add(new_id)
            slot = {"node_id": new_id, "field": loader_field, "class_type": loader, "mode": "file",
                    "destination": {"node_id": key[0], "field": field}, "group_key": key if group else None}
            found = (kind.lower(), slot)
        if not found or found[0] != entry.get("type"):
            raise HTTPException(400, "미디어 목적 칸이 없거나 지원하는 입력 종류가 아닙니다")
        if key in seen and not group:
            raise HTTPException(400, "같은 미디어 목적 칸에 입력이 둘 이상 있습니다")
        if "destination" not in found[1] and (not isinstance(inputs, dict) or not isinstance(inputs.get(key[1]), str)):
            raise HTTPException(400, "미디어 목적 칸은 파일 문자열이어야 합니다")
        if "source_index" in entry and (type(entry["source_index"]) is not int or entry["source_index"] < 0):
            raise HTTPException(400, "미디어 항목 번호 형식이 아닙니다")
        slot = found[1]
        if found[0] == "audio" and target["cloud"]:
            raise HTTPException(400, "Comfy Cloud 소리 업로드 지원을 확인하지 못했습니다 — 로컬 ComfyUI를 사용하세요")
        if slot.get("mode") == "path" and (target["cloud"] or not input_dir):
            raise HTTPException(400, "경로형 영상 입력은 로컬 ComfyUI input 폴더 설정이 필요합니다")
        seen.add(key)
        selected.append(slot)
    return selected


def _prepare_bound_workflow(wf: dict, pvals: dict, meta: list, target: dict) -> None:
    """Resolve values once before both admission validation and worker validation."""
    try:
        slots = comfy_workflow.detect_slots(wf, set())
    except (ValueError, TypeError) as error:
        raise HTTPException(400, f"워크플로우 파싱 실패: {error}") from error
    media_keys = {f"{s['node_id']}|{s['field']}" for s in slots["image_slots"] + slots["video_slots"] + slots["audio_slots"]}
    values = {key: value for key, value in pvals.items() if key not in media_keys}
    needs_schema = any("." in field or field == "model" and isinstance(value, str)
                       for node in wf.values() for field, value in comfy_workflow._dict(node.get("inputs")).items())
    needs_schema |= any(isinstance(e, dict) and isinstance(e.get("target"), dict)
                        and ("group" in e["target"] or f"{e['target'].get('node_id')}|{e['target'].get('field')}" not in media_keys) for e in meta)
    needs_schema |= any("|" in key and key.split("|", 1)[0] in wf and key.split("|", 1)[1] not in comfy_workflow._dict(wf[key.split("|", 1)[0]].get("inputs")) for key in values)
    if not needs_schema:
        _inject_params(wf, values, lambda: comfy_client.get_object_info(target))
        return
    info = _injection_object_info(target)
    metadata = comfy_workflow.extract_node_metadata(info, {node["class_type"] for node in wf.values()})
    removed_sources = set()
    remaining = dict(values)
    for node_id, node in wf.items():
        node_meta = metadata.get(node["class_type"])
        if not node_meta or node_meta.get("incomplete"):
            if any("." in field for field in comfy_workflow._dict(node.get("inputs"))):
                raise HTTPException(400, "노드 정보 불완전 — 활성 입력을 확인할 수 없습니다")
            continue  # unknown unrelated nodes are left to provider validation
        inputs = node.setdefault("inputs", {})
        if not isinstance(inputs, dict):
            raise HTTPException(400, "입력 값은 객체여야 합니다")
        overrides = {key.split("|", 1)[1]: value for key, value in values.items() if key.startswith(node_id + "|")}
        effective = {**inputs, **{key: value for key, value in overrides.items() if not isinstance(inputs.get(key), (list, dict))}}
        try:
            active, inactive = comfy_workflow.active_inputs(node_meta, effective)
            for field, value in overrides.items():
                definition = active.get(field)
                if definition and (definition["widget"] or definition["type"] in {"INT", "FLOAT", "STRING", "BOOLEAN"}) and not definition.get("upload") and not isinstance(inputs.get(field), (list, dict)):
                    comfy_workflow.validate_scalar(value, definition)
                    inputs[field] = value
                    remaining.pop(f"{node_id}|{field}", None)
            for field in inactive:
                remaining.pop(f"{node_id}|{field}", None)  # saved values in inactive branches must not restore them
                old = inputs.pop(field, None)
                if isinstance(old, list) and len(old) == 2:
                    removed_sources.add(str(old[0]))
            for field, definition in active.items():
                if definition["required"] and definition["widget"] and field not in inputs:
                    raise ValueError(f"값 입력 필요: {node_id}|{field}")
        except ValueError as error:
            raise HTTPException(400, str(error)) from error
    # Incomplete/unlisted/upload definitions still use the original API scalar rules.
    for key in remaining:
        node_id, sep, field = key.partition("|")
        inputs = comfy_workflow._dict(comfy_workflow._dict(wf.get(node_id)).get("inputs"))
        if not sep or field not in inputs or isinstance(inputs[field], (list, dict)) or isinstance(remaining[key], (list, dict)):
            raise HTTPException(400, f"입력 값을 적용할 수 없습니다: {key}")
        try:
            value = remaining[key]
            if type(value) is float and not math.isfinite(value):
                raise ValueError("non-finite")
            if type(inputs[field]) in (int, float):
                number = float(value)
                kind = metadata.get(wf[node_id]["class_type"], {}).get("input_types", {}).get(field)
                if not math.isfinite(number) or (type(inputs[field]) is int and not number.is_integer() and kind != "FLOAT"):
                    raise ValueError("invalid number")
        except (TypeError, ValueError, OverflowError) as error:
            raise HTTPException(400, f"입력 숫자 값을 적용할 수 없습니다: {key}") from error
    _inject_params(wf, remaining, lambda: info)
    consumers, upstream = {}, {}
    for node_id, node in wf.items():
        for value in comfy_workflow._dict(node.get("inputs")).values():
            if isinstance(value, list) and len(value) == 2:
                consumers.setdefault(str(value[0]), set()).add(node_id)
                upstream.setdefault(node_id, []).append(str(value[0]))
    pending, inactive_only = list(removed_sources), set()
    while pending:
        node_id = pending.pop()
        if node_id in inactive_only or consumers.get(node_id, set()) - inactive_only:
            continue
        inactive_only.add(node_id)
        pending.extend(upstream.get(node_id, []))
    if any(isinstance(entry, dict) and comfy_workflow._dict(entry.get("target")).get("node_id") in inactive_only for entry in meta):
        raise HTTPException(400, "현재 옵션에 없는 입력 로더입니다")


def _inject_media_files(
    target: dict,
    wf: dict,
    meta: list,
    uploads: list[_MediaUpload],
    input_dir: str,
    job_id: str = "",
    input_binding_version: Optional[int] = None,
    reserved_ids=(),
) -> dict:
    """meta[i] 는 uploads[i] 와 순서 대응({type}). 타입별로 분리해 이미지→image_slots,
    영상→video_slots 에 순서대로 채우고 미사용 슬롯 prune. 실제 채운 개수를 반환(표시용).
    잘못된 요청(타입 누락/불일치, 슬롯 초과)은 업로드 전에 400 으로 거부한다."""
    if len(meta) != len(uploads):
        raise HTTPException(400, "media 파일 수와 media_meta 수가 일치하지 않습니다")
    bound = input_binding_version == 1 or any(isinstance(entry, dict) and "target" in entry for entry in meta)
    selected = _validate_media_targets(wf, meta, len(uploads), target, input_dir, reserved_ids) if bound else []
    # ★잡별 유일 파일명: 프론트가 주는 이름은 image1.png 식이라 병렬 배치에서 잡 B 의
    #  업로드(overwrite=true)가 잡 A 의 input/mvhub/image1.png 를 덮어써, A 가 B 의
    #  이미지를 입력으로 실행되는 무오류 오답이 났다. 잡 uuid + **업로드 순번** 접두로
    #  잡 간·잡 내(같은 원본 이름 2개 업로드) 충돌을 모두 차단한다
    #  (반환된 이름이 그대로 노드에 주입되므로 이 한 곳이 유일한 관문이다).
    prefix = job_id
    uploads = [replace(upload, position=i, metadata={**(meta[i] if isinstance(meta[i], dict) else {}), "_archived_source": None, "original_name": upload.filename},
                       filename=f"{prefix}-{i}-{Path(upload.filename).name or 'input.bin'}" if job_id else upload.filename)
               for i, upload in enumerate(uploads)]
    slots = comfy_workflow.detect_slots(wf, set())
    if bound:
        # Validate every source before the first remote upload, including later items.
        for upload in uploads:
            for key in ("asset_content_id", "source_gen_id", "source_url", "role"):
                value = upload.metadata.get(key)
                if value is not None and (not isinstance(value, str) or len(value) > 8192):
                    raise HTTPException(400, "Comfy 입력의 출처 형식을 확인할 수 없습니다")
            expected = upload.metadata.get("asset_content_id")
            actual = provenance.asset_io.sha256_file(upload.path)
            if not actual:
                raise HTTPException(400, "Comfy 입력 원본을 확인할 수 없습니다")
            if expected and expected != "sha256:" + actual:
                raise HTTPException(400, "Comfy 입력이 선택한 자료의 바이트와 다릅니다")
        for slot in selected:
            if "destination" in slot:
                wf[slot["node_id"]] = {"class_type": slot["class_type"], "inputs": {slot["field"]: ""},
                                       "_meta": {"title": "MV 입력 · " + slot["destination"]["field"]}}
                destination = slot["destination"]
                wf[destination["node_id"]].setdefault("inputs", {})[destination["field"]] = [slot["node_id"], 0]
        for entry, slot in zip(uploads, selected):
            _archive_input(job_id, entry, entry.metadata["type"], slot)
        for entry, slot in zip(uploads, selected):
            if entry.metadata["type"] == "image":
                _fill_images(target, wf, [slot], [entry], job_id)
            elif entry.metadata["type"] == "audio":
                # ComfyUI /upload/image는 파일 바이트를 그대로 저장하고 LoadAudio는 그 경로를 읽는다.
                source = _archive_input(job_id, entry, "audio", slot)
                name = comfy_client.upload_file(target, entry.filename, source)
                wf[slot["node_id"]]["inputs"][slot["field"]] = name
            else:
                _fill_videos(target, wf, [slot], [entry], input_dir, job_id)
        slots = comfy_workflow.detect_slots(wf, set())
        return {"images": sum(entry["type"] == "image" for entry in meta),
                "videos": sum(entry["type"] == "video" for entry in meta),
                "audios": sum(entry["type"] == "audio" for entry in meta),
                "image_slots": len(slots["image_slots"]), "video_slots": len(slots["video_slots"]), "audio_slots": len(slots["audio_slots"])}
    images: list[_MediaUpload] = []
    videos: list[_MediaUpload] = []
    for i, entry in enumerate(uploads):
        m = meta[i] if isinstance(meta[i], dict) else {}
        t = m.get("type")
        if t not in ("image", "video"):
            raise HTTPException(400, f"미디어 {i} 의 type 이 image/video 가 아닙니다: {t!r}")
        (videos if t == "video" else images).append(entry)
    if len(images) > len(slots["image_slots"]):
        raise HTTPException(
            400, f"연결된 이미지 {len(images)}개가 워크플로우 이미지 슬롯 "
            f"{len(slots['image_slots'])}개보다 많습니다")
    if len(videos) > len(slots["video_slots"]):
        raise HTTPException(
            400, f"연결된 영상 {len(videos)}개가 워크플로우 영상 슬롯 "
            f"{len(slots['video_slots'])}개보다 많습니다")
    ni = _fill_images(target, wf, slots["image_slots"], images, job_id)
    nv = _fill_videos(target, wf, slots["video_slots"], videos, input_dir, job_id)
    return {"images": ni, "videos": nv,
            "image_slots": len(slots["image_slots"]), "video_slots": len(slots["video_slots"])}


def _text_file_missing(error: comfy_client.ComfyError) -> bool:
    """파일이 없다는 응답인가 — 상태 코드가 있는 4xx 만(인증·408·429 제외). 그 밖은 나중에 읽힐 수 있다."""
    status = error.status_code
    return status is not None and 400 <= status < 500 and status not in (408, 429) and not error.auth_error


def _saved_text_params(wf: dict) -> list[dict]:
    """SaveText 계열 노드가 쓴 파일의 /view 인자(ShowText 가 히스토리에 안 실리는 경우 보완).
    append(누적) 모드 파일은 과거 실행분이 쌓여 이번 실행만 못 뽑으므로 건너뛴다 — overwrite 로 쓰게 유도."""
    found: list[dict] = []
    for node in wf.values():
        if not isinstance(node, dict):
            continue
        ct = str(node.get("class_type", "")).lower()
        if "savetext" not in ct and "text save" not in ct and "save text" not in ct:
            continue
        inputs = node.get("inputs") or {}
        if str(inputs.get("append", "")).strip().lower() == "append":
            continue  # 누적 모드 — 중복 방지 위해 파일 읽기 생략
        fname = inputs.get("file")
        if not isinstance(fname, str) or not fname:
            continue
        root = inputs.get("root_dir")
        typ = root if root in ("input", "output", "temp") else "output"
        rel = fname.replace("\\", "/")
        sub, _, base = rel.rpartition("/")
        found.append({"filename": base or rel, "subfolder": sub, "type": typ})
    return found


def _read_saved_texts(target: dict, wf: dict, retry=None, finished: Optional[float] = None) -> tuple[list[str], bool, bool]:
    """파일 글자를 /view 로 읽어 내용 반환. 둘째 값 = 나중에 읽힐 수 있는데 못 읽은 파일이 있다.
    셋째 값 = 실행이 끝난 뒤에 바뀐 파일을 버렸다 — 파일 이름이 고정이라 다른 실행이 덮어쓴 것이다. 다시 읽어도 이 실행의 글자는 없다.
    retry = 캔버스 실행만 준다(비캔버스는 한 번만 읽는다). finished = 실행이 끝난 시각(초), 모르면 판정하지 않는다."""
    out: list[str] = []
    missed = False
    overwritten = False
    for params in _saved_text_params(wf):
        try:
            data = retry(lambda: comfy_client.view_bytes(target, params)) if retry else comfy_client.view_bytes(target, params)
            txt = data.decode("utf-8", "replace").strip()
        except comfy_client.ComfyError as error:
            missed = missed or not _text_file_missing(error)
            continue
        stamp = getattr(data, "modified_at", None)
        if finished is not None and stamp is not None and stamp > finished + data.margin:
            overwritten = True
            log.warning("comfy 글자 파일이 실행 뒤에 바뀌어 읽지 않음 file=%s", params["filename"])
            continue
        if txt:
            out.append(txt)
    return out, missed, overwritten


def _collect_run_outputs(job_id: str, target: dict, entry: dict, wf: Optional[dict] = None) -> dict:
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS[job_id]
        record = copy.deepcopy(job["journal_record"])
        identity = job["identity"]
        deadline = job.get("result_deadline") or (time.monotonic() + _JOB_TIMEOUT)
    prompt_id = record["prompt_id"]
    if record.get("comfy_run"):
        origin = repo.get_comfy_run_origin(record["comfy_run"]["run_id"])
        saved = (origin or {}).get("comfy_run")
        public = saved or record["comfy_run"]
        record["comfy_run"] = public
        details = comfy_client.execution_details(entry, prompt_id, cloud=target["cloud"])
        # Sparse recovery never replaces evidence already confirmed before a partial save.
        for key in ("timing", "cache"):
            confirmed = public[key].get("start") is not None if key == "timing" else public[key].get("state") == "confirmed"
            incoming_confirmed = details[key].get("start") is not None if key == "timing" else details[key].get("state") == "confirmed"
            if not saved and not confirmed and incoming_confirmed:
                public[key] = details[key]
        _patch_run_record(job_id, comfy_run=public)
        if record.get("canvas_attempt_id"):
            canvas_runs.record_context(record["canvas_attempt_id"], comfy_save.durable_context(record))
    previous = {item["rel"]: item for item in record.get("outputs") or []}
    remote = {}
    planned = []
    for item in comfy_client.collect_outputs(entry):
        filename = str(item.get("filename") or "")
        kind = _media_kind(filename)
        if kind is None:
            continue
        ext = os.path.splitext(filename)[1].lower()
        digest = hashlib.sha256(
            f"comfy-out-v1|{prompt_id}|{item.get('type', '')}|{item.get('subfolder', '')}|{filename}".encode()
        ).hexdigest()[:16]
        rel = f"comfy/{identity.scope}-{record['job_id']}-{digest}{ext}"
        if not _OUTPUT_REL.fullmatch(rel):
            raise comfy_client.ComfyError("출력 파일 형식을 확인할 수 없습니다", cause_kind="body_shape")
        if rel in remote:
            continue
        remote[rel] = item
        planned.append({"rel": rel, "kind": kind, "name": filename.replace("\\", "/").rsplit("/", 1)[-1][:80],
                        "downloaded": False, "acked": False, "unavailable": None})
    manifest = _merge_manifest(list(previous.values()), planned)
    for item in manifest:
        if item["rel"] not in remote and not item.get("downloaded"):
            item["unavailable"] = "detail_missing"
    # 전체 출력 집합을 먼저 기록한다. 전체 manifest를 보존하며 개수/바이트 임의 절단은 없다.
    canvas_run, _ = _canvas_job(job_id)
    unread = bool(canvas_run and (record.get("text_files_unread") or (wf and _saved_text_params(wf))))
    _patch_run_record(job_id, outputs=manifest, outputs_enumerated=True,
                      media_output_count=len(manifest), text_only=False, text_files_unread=unread)
    early_texts = []
    missed = unread and wf is None  # 워크플로를 잃은 재회수는 글자를 읽을 길이 없다 — 끝났다고 보지 않는다
    finished = comfy_client.finished_at(entry)
    overwritten = False
    if canvas_run:
        early_texts = list(dict.fromkeys(text.strip() for text in comfy_client.collect_texts(entry) if text.strip()))
        known = bool(manifest or early_texts)
        if known:  # 파일을 읽고 내려받기 전에 남긴다. 아는 것이 없으면 남기지 않는다 — 빈 목록은 곧 '빈 결과 확정'이다
            _record_canvas_outputs(job_id, manifest, early_texts, enumerated=not unread)
        if wf is not None:
            saved, missed, overwritten = _read_saved_texts(target, wf, lambda action: _retry_result(action, job_id, deadline), finished)
            early_texts = list(dict.fromkeys([*early_texts, *(text.strip() for text in saved if text.strip())]))
        if wf is not None or not known:
            _record_canvas_outputs(job_id, manifest, early_texts, enumerated=not missed)
        if unread and not missed:  # 글자를 기록한 뒤에 끈다 — 먼저 끄면 그 사이 중단이 글자 없는 saved 가 된다
            _patch_run_record(job_id, text_files_unread=False)
    linked_keys = {out["output_key"] for out in canvas_run["outputs"] if out.get("generation_id")} if canvas_run else set()
    for item in manifest:
        if time.monotonic() >= deadline:
            raise comfy_client.ComfyError("결과 회수 시간 예산을 초과했습니다", cause_kind="timeout")
        rel = item["rel"]
        if item.get("unavailable") or rel in linked_keys:
            continue
        dst = MEDIA_DIR / rel
        # 전체 파일 스캔/출력 추측은 하지 않는다. 이미 계획된 정확한 경로의 replace→flag 창만 회수.
        if (item.get("downloaded") or rel in previous) and dst.is_file() and dst.stat().st_size > 0:
            item["downloaded"] = True
        else:
            try:
                _retry_result(lambda: comfy_client.download_view(target, remote[rel], dst, deadline=deadline), job_id, deadline)
                item["downloaded"] = True
            except comfy_client.ComfyError as error:
                if error.status_code in (404, 410):
                    item["unavailable"] = "provider_gone"
                else:
                    _patch_run_record(job_id, outputs=manifest, last_status_code=error.status_code,
                                      last_error_class="download_failed")
                    _record_canvas_outputs(job_id, manifest, enumerated=not missed)
                    raise
        if item.get("downloaded"):
            evidence = _archive_output(
                f"/media/{rel}", item["kind"], identity, project_id=record.get("asset_project_id"),
                server_origin=record.get("asset_server_origin", ""), expected=item,
            )
            if evidence:
                item.update(asset_content_id=evidence["asset_content_id"], sha256=evidence["sha256"],
                            bytes=evidence["bytes"], snapshot_url=evidence["file_path"])
        _patch_run_record(job_id, outputs=manifest)
        _record_canvas_outputs(job_id, manifest, enumerated=not missed)
    if missed:  # 받은 미디어는 끝까지 받아 두고 실패로 끝낸다 — 정상 응답이면 뒤 노드가 빠진 글자로 조용히 돈다
        raise comfy_client.ComfyError("저장된 글자 파일을 읽지 못했습니다", cause_kind="detail_failed")
    results = [{"kind": item["kind"], "url": f"/media/{item['rel']}"}
               for item in manifest if item.get("downloaded")]
    texts = early_texts if canvas_run else list(comfy_client.collect_texts(entry))
    if wf is not None and not canvas_run:
        saved, _, overwritten = _read_saved_texts(target, wf, finished=finished)
        texts.extend(saved)
    seen = set()
    for text in texts:
        text = text.strip()
        if text and text not in seen:
            seen.add(text)
            results.append({"kind": "text", "text": text})
    complete = bool(manifest) and all(item.get("downloaded") for item in manifest)
    _patch_run_record(job_id, outputs=manifest, phase="collected" if complete else "result_pending",
                      text_only=not manifest and bool(seen))
    if not results:
        raise comfy_client.ComfyError("같은 글자 파일을 다른 실행이 덮어써 이 실행의 글자를 읽지 못했습니다" if overwritten
                                      else "실행은 끝났지만 아직 회수할 출력물이 없습니다", cause_kind="detail_failed")
    return {"outputs": results, "prompt_id": prompt_id}


def _run_comfy_job_impl(job_id: str, wf: dict, pvals: Any, meta: list,
                        uploads: list[_MediaUpload], settings: dict) -> dict:
    """실제 무거운 실행 — 미디어 주입 → 제출 → 폴링 → 출력 수집. 백그라운드 스레드에서 돈다.
    (예전 /run 동기 핸들러 본문을 그대로 옮긴 것. 에러는 HTTPException 으로 던져 worker 가 잡는다.)"""
    target = comfy_client.make_target(settings)
    # Bound requests already carry the post-injection copy admitted by _start_run.
    if settings.get("_input_binding_version") != 1:
        _inject_params(wf, pvals if isinstance(pvals, dict) else {}, lambda: comfy_client.get_object_info(target))

    # 연결된 레퍼런스를 타입별 슬롯에 자동 주입(+미사용 슬롯 prune)
    try:
        _inject_media_files(target, wf, meta, uploads, settings["comfy_input_dir"], job_id,
                            settings.get("_input_binding_version"), settings.get("_reserved_node_ids", ()))
    except comfy_client.ComfyError as e:
        code = 402 if getattr(e, "auth_error", False) else 502
        raise HTTPException(code, f"입력 미디어 업로드 실패: {e}")
    except ValueError as e:
        raise HTTPException(400, f"워크플로우 파싱 실패: {e}")
    finally:
        # Comfy 업로드 또는 로컬 input 복사가 끝나면 원격 실행을 기다리는 동안 원본 임시파일을
        # 붙잡아 둘 이유가 없다. worker의 finally에서도 멱등 정리해 이 앞 단계 예외까지 덮는다.
        _cleanup_media_uploads(uploads)

    tgt_kind = "cloud" if target["cloud"] else "local"
    prompt_id: Optional[str] = None
    with get_connection() as conn:
        database_id = storage_id(conn)
    origin_hub_id = hub_id()
    object_info = _usage_object_info(target)
    api_nodes = {str(node_id): {"api_node": (object_info.get(node.get("class_type"), {}).get("api_node")
                                           if type(object_info.get(node.get("class_type"), {}).get("api_node")) is bool else None),
                                "models": [value for field, value in node.get("inputs", {}).items()
                                           if field.lower().split(".")[-1] in ("model", "model_name") and isinstance(value, str)]}
                 for node_id, node in wf.items() if isinstance(node, dict)}
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS[job_id]
        identity = job["identity"]
        record = _new_run_record(job_id, identity)
        record.update(input_evidence=copy.deepcopy(job.get("input_evidence", [])),
                      execution_snapshot=provenance.execution_snapshot(copy.deepcopy(wf)),
                      asset_project_id=job.get("asset_project_id"),
                      asset_server_origin=job.get("asset_server_origin", ""))
        record["workspace"] = copy.deepcopy(job.get("workspace", normalize_workspace_context()))
        if job.get("set_destination") is not None:
            record["set_destination"] = copy.deepcopy(job["set_destination"])
        record["comfy_run"] = comfy_run_records.public_comfy_run({
            "run_id": job_id, "target": tgt_kind, "prompt_id": None,
            "key_source": settings.get("comfy_key_source", "personal" if settings.get("comfy_api_key") else "team"),
            "edited_keys": job.get("comfy_edited_keys", []),
            **comfy_client.execution_details({}, "", cloud=target["cloud"]),
        })
        key = settings.get("comfy_api_key") or ""
        record["run_origin"] = {
            "run_id": job_id, "database_id": database_id, "owner": identity.owner,
            "account_key": identity.pin[0], "account_uid": identity.pin[1],
            "hub_id": origin_hub_id, "device_id": identity.device_id,
            "key_source": record["comfy_run"]["key_source"],
            "credential_fp": hashlib.sha256(("mvhub-comfy-credential-v1\0" + key).encode()).hexdigest() if key else None,
            "submitted_at": time.time(), "api_nodes": api_nodes,
        }
        if job.get("canvas_attempt_id"):
            record.update(canvas_attempt_id=job["canvas_attempt_id"], save_meta=job.get("save_meta", {}))
    known_slots = {(item["slot"]["node_id"], item["slot"]["field"]) for item in record["input_evidence"]}
    slots = comfy_workflow.detect_slots(wf, set())
    record["comfy_unverified_input_slots"] = [
        {"node_id": slot["node_id"], "field": slot["field"], "type": kind}
        for kind, group in (("image", slots["image_slots"]), ("video", slots["video_slots"]),
                            ("audio", slots["audio_slots"] if settings.get("_input_binding_version") == 1 else [])) for slot in group
        if (slot["node_id"], slot["field"]) not in known_slots
    ]
    if record.get("canvas_attempt_id"):
        canvas_runs.record_context(record["canvas_attempt_id"], comfy_save.durable_context(record))
        canvas_runs.set_state(record["canvas_attempt_id"], "running")
    try:
        run_journal.admit(record, identity.auth_enabled)  # cap 최종 판정도 실제 제출 직전 같은 원자 구간.
    except run_journal.JournalFull as error:
        raise HTTPException(409, str(error)) from error
    except Exception as error:
        raise HTTPException(409, "Comfy 실행 기록을 저장하지 못해 제출하지 않았습니다") from error
    _update_run_job(job_id, journal_record=record)
    try:
        prompt_id = comfy_client.submit(target, wf, settings["comfy_api_key"])
        _track_inflight_run(job_id, prompt_id, tgt_kind)
        log.info("comfy submit ok target=%s prompt_id=%s", tgt_kind, prompt_id)  # api_key 는 절대 안 찍음
        entry = _wait(target, prompt_id, job_id)
        run, _ = _canvas_job(job_id)
        if run:
            _note_canvas_context(run["attempt_id"], elapsed_seconds=time.time() - run["created_at"])
    except comfy_client.ComfyError as e:
        if not prompt_id:
            # 4xx = Comfy 가 받기를 거절했다(없는 노드 등). 408·5xx·전송 오류는 받았을 수 있어 모른다고 둔다
            refused = e.status_code is not None and 400 <= e.status_code < 500 and e.status_code != 408
            _patch_run_record(job_id, phase="not_submitted" if refused or e.cause_kind in ("scheme", "dns", "connect_refused", "tls_cert") else "unknown",
                              last_status_code=e.status_code, last_error_class=e.cause_kind)
        if prompt_id:
            _cancel_remote_run(target, prompt_id, "run failure", job_id)
        log.warning("comfy run 실패 target=%s: %s", tgt_kind, e)
        code = 402 if getattr(e, "auth_error", False) else 502
        raise HTTPException(code, str(e))
    except Exception:
        if not prompt_id:
            _patch_run_record(job_id, phase="unknown", last_error_class="transport")
        if prompt_id:
            _cancel_remote_run(target, prompt_id, "run failure", job_id)
        raise

    return _collect_run_outputs(job_id, target, entry, wf)


def _run_comfy_job_worker(job_id: str, wf: dict, pvals: Any, meta: list,
                          uploads: list[_MediaUpload], settings: dict, identity: _ComfyIdentity) -> None:
    with active_account.pinned_account_scope(identity.pin):
        _execute_run_worker(job_id, settings,
                            lambda: _run_comfy_job_impl(job_id, wf, pvals, meta, uploads, settings), uploads)


def _mark_run_failure(job_id: str, code: int, detail: Any) -> None:
    with _RUN_JOBS_LOCK:
        job = _RUN_JOBS.get(job_id) or {}
        record = copy.deepcopy(job.get("journal_record") or {})
        identity = job.get("identity")
    if code == 402 and identity is not None:
        hint = _team_key_hint(identity.settings)
        if hint:
            detail = f"{hint} · {detail}"  # 402 의 두 길(HTTPException·ComfyError)이 모두 여기로 모인다
    if record and record.get("phase") not in ("unknown", "not_submitted", "failed"):
        phase = "orphaned"
        if record.get("terminal_kind") == "success":
            phase = "collected" if run_journal.all_downloaded(record) else "result_pending"
        _patch_run_record(job_id, phase=phase)
    run, job = _canvas_job(job_id)
    if run:
        _note_canvas_context(run["attempt_id"], failure_message=str(detail)[:500])
        fallback = "needs_collect" if record.get("prompt_id") or run["outputs"] else "unknown"
        if not record or record.get("phase") == "not_submitted" or record.get("terminal_kind") == "failure":
            fallback = "needs_collect" if run["outputs"] else "failed"
        try:
            if run["outputs"]:
                _save_canvas_run(run, job["identity"], job.get("save_request"))
            settled = canvas_runs.settle(run["attempt_id"], fallback)
        except Exception:
            settled = canvas_runs.settle(run["attempt_id"], fallback)
            log.warning("comfy 캔버스 부분 저장 보류 job_id=%s", job_id)
        _ack_canvas_journal(settled, job["identity"])
    _fail_run_job(job_id, code, detail)


def _execute_run_worker(job_id: str, settings: dict, action, uploads: list[_MediaUpload], *, cancel_on_failure: bool = True) -> None:
    """스레드 진입점 — 실행 결과/에러를 잡 레코드에 기록. HTTPException.status_code 로 402/502 보존.
    설정한 동시 실행 수만큼만 실제 제출하도록 슬롯을 획득한 뒤 실행한다(초과분은 슬롯 날 때까지 PENDING 대기)."""
    _RUN_WORKERS_LIVE.add(job_id)
    _acquire_run_slot(_to_int(settings.get("comfy_concurrency"), 3), job_id)
    try:
        _update_run_job(job_id, state=_RUN_RUNNING)
        try:
            result = action()
            run, job = _canvas_job(job_id)
            if run:
                settled = _save_canvas_run(run, job["identity"], job.get("save_request"))
                # outputs 는 다음 노드가 입력으로 읽는 {kind,url,text} 그대로 둔다. 저장 영수증은 /canvas-runs/resolve 로 받는다
                result.update({**canvas_runs.resolution(settled), "outputs": result["outputs"]})
        except HTTPException as e:
            if cancel_on_failure:
                _cancel_failed_run(settings, job_id, "worker failure")
            _mark_run_failure(job_id, int(e.status_code or 500), e.detail)
        except comfy_client.ComfyError as e:
            if cancel_on_failure:
                _cancel_failed_run(settings, job_id, "worker failure")
            _mark_run_failure(job_id, 402 if e.auth_error else 502, str(e))
        except Exception as e:  # noqa: BLE001
            log.exception("comfy async run 예외 job_id=%s", job_id)
            if cancel_on_failure:
                _cancel_failed_run(settings, job_id, "worker unexpected failure")
            _mark_run_failure(job_id, 500, f"Comfy 실행 중 알 수 없는 오류가 발생했습니다: {e}")
        else:
            _finish_run_job(job_id, result)
    finally:
        _cleanup_media_uploads(uploads)
        _release_run_slot()
        _RUN_WORKERS_LIVE.discard(job_id)
        with _RUN_JOBS_LOCK:
            job = _RUN_JOBS.get(job_id)
        if job and job.get("identity"):
            _schedule_usage(job.get("journal_record") or {}, job["identity"])


@router.post("/run")
def run(
    request: Request,
    content: str = Form(...),
    param_values: str = Form("{}"),
    media_meta: str = Form("[]"),
    media: list[UploadFile] = File(default=[]),
    run_key: Annotated[str, Form()] = "",  # 함수를 직접 부르는 호출(시험)에서도 기본값이 빈 글이 되게 Annotated 로
    project_id: Annotated[str, Form()] = "",
    canvas_run: Annotated[str, Form()] = "",
    save_meta: Annotated[str, Form()] = "",
    input_binding_version: Annotated[str, Form()] = "",
    workspace: Annotated[str, Form()] = "",
    comfy_edited_keys: Annotated[str, Form()] = "[]",
    folder_path: Annotated[Optional[str], Form()] = None,
    tags: Annotated[Optional[str], Form()] = None,
    project_from_set: Annotated[str, Form()] = "true",
):
    """Comfy 노드 실행 '시작' — 실제 제출/폴링/다운로드는 백그라운드 스레드에서 처리하고 즉시 job_id 반환.
    (긴 HTTP 연결을 붙잡지 않아 배치 병렬 시 연결 끊김='Failed to fetch' 오판을 없앤다.)
    프론트는 /run_status?job_id= 를 폴링해 완료 시 기존과 동일한 {outputs, prompt_id} 를 받는다.
    멀티파트: content(워크플로우), param_values(JSON 플랫), media_meta(JSON [{type}]), media(파일들)),
    run_key(요청표 UUID — 응답을 잃고 다시 보내도 한 번만 실행, Jay 결정 2A. 없으면 옛 동작)."""
    if request.headers.get("X-MVHub-Comfy-Protocol") != "2":
        raise HTTPException(409, "모든 MV Hub 앱 창을 새로 고친 뒤 다시 실행해 주세요")
    if run_key:
        try:
            uuid.UUID(run_key)
        except ValueError:
            raise HTTPException(422, "run_key 형식이 아닙니다") from None
    if update_in_progress():
        raise HTTPException(409, "업데이트 중이거나 상태를 확인할 수 없어 새 Comfy 작업을 시작할 수 없습니다. 프로그램을 다시 실행한 뒤에도 계속되면 관리자에게 문의하세요")
    with _comfy_request_scope(request) as identity:
        if expected_account_differs(request, identity.owner):
            raise HTTPException(409, "그사이 이 PC 의 계정이 바뀌어 실행하지 않았습니다 — 화면을 새로 고친 뒤 다시 눌러 주세요")
        pid = (project_id or "").strip() or None
        destination = None
        if folder_path is not None or tags is not None:
            if project_from_set not in ("true", "false"):
                raise HTTPException(400, "project_from_set 형식이 아닙니다")
            try:
                parsed_tags = json.loads(tags) if tags is not None else []
            except (ValueError, TypeError):
                raise HTTPException(400, "tags 형식이 아닙니다") from None
            destination = _set_destination(pid, folder_path, parsed_tags)
            if project_from_set == "false":
                destination["project_from_set"] = False
        if destination is None and pid and AUTH_ENABLED:
            require_project_role(request, pid, rbac.CREATOR, rbac.SUPERVISOR, rbac.PROJECT_MANAGER)
        try:
            raw_workspace = json.loads(workspace) if workspace else {}
            if not isinstance(raw_workspace, dict) or set(raw_workspace) - {"scope", "id", "name"}:
                raise ValueError()
            captured = WorkspaceContext.model_validate(raw_workspace, strict=True)
        except (ValueError, ValidationError):
            raise HTTPException(400, "workspace 형식이 아닙니다") from None
        captured = validated_team_workspace(captured, identity.owner, auth_enabled=identity.auth_enabled,
                                            list_workspace_registry=repo.list_workspace_registry,
                                            get_registry_workspace=repo.get_registry_workspace)
        if destination is not None:
            _require_set_destination(destination, captured, identity, request)
        descriptor = metadata = None
        if canvas_run:
            try:
                descriptor = CanvasRunDescriptor.model_validate_json(canvas_run).model_dump(mode="json")
                metadata = CanvasSaveMeta.model_validate_json(save_meta or "{}").model_dump(mode="json")
            except ValidationError:
                raise HTTPException(422, "canvas_run 또는 save_meta 형식이 아닙니다") from None
        return _start_run(content, param_values, media_meta, media, identity, run_key, pid,
                          descriptor, metadata, request, input_binding_version,
                          normalize_workspace_context(captured), comfy_edited_keys, destination)


def _run_fingerprint(content: str, param_values: str, media_meta: str, uploads: list[_MediaUpload]) -> str:
    """같은 요청인가 — 워크플로·값·미디어 순서·이름·실제 바이트(크기만으로는 다른 그림을 같은 실행으로 본다, Codex C8)."""
    digest = hashlib.sha256()
    for part in (content, param_values, media_meta):
        digest.update(part.encode("utf-8") + b"\0")
    for upload in uploads:
        digest.update(upload.filename.encode("utf-8") + b"\0")
        with upload.path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        digest.update(b"\0")
    return digest.hexdigest()


def _start_run(content: str, param_values: str, media_meta: str, media: list[UploadFile], identity: _ComfyIdentity, run_key: str = "", project_id: Optional[str] = None,
               canvas_run: Optional[dict] = None, save_meta: Optional[dict] = None, request: Optional[Request] = None,
               input_binding_version: str = "", workspace: Optional[dict] = None, comfy_edited_keys: str = "[]",
               set_destination: Optional[dict] = None):
    try:
        wf = json.loads(content)
        pvals = json.loads(param_values or "{}")
        meta = json.loads(media_meta or "[]")
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"요청 파싱 실패: {e}")
    if not isinstance(wf, dict) or not wf:
        raise HTTPException(400, "빈 워크플로우입니다")
    try:
        edited_keys = json.loads(comfy_edited_keys)
        if not isinstance(edited_keys, list) or len(edited_keys) > 200:
            raise ValueError()
        for key in edited_keys:
            if not isinstance(key, str) or key.count("|") != 1:
                raise ValueError()
            node_id, field = key.split("|")
            node = wf.get(node_id)
            inputs = node.get("inputs") if isinstance(node, dict) else None
            if (not field or not isinstance(node, dict)
                    or not (isinstance(pvals, dict) and key in pvals
                            or isinstance(inputs, dict) and field in inputs)):
                raise ValueError()
        edited_keys = sorted(set(edited_keys))
    except (ValueError, TypeError):
        raise HTTPException(400, "comfy_edited_keys 형식 또는 편집 칸을 확인할 수 없습니다") from None
    workspace = normalize_workspace_context(workspace)
    request_context = json.dumps([workspace["scope"], workspace["id"], edited_keys], ensure_ascii=False)
    if set_destination is not None:
        request_context += "\0" + json.dumps(set_destination, sort_keys=True, ensure_ascii=False)
    if not isinstance(meta, list):
        if input_binding_version:
            raise HTTPException(400, "media_meta 는 목록이어야 합니다")
        meta = []

    media_files = media or []
    if len(meta) != len(media_files):
        raise HTTPException(400, "media 파일 수와 media_meta 수가 일치하지 않습니다")
    if input_binding_version not in ("", "1"):
        raise HTTPException(400, "지원하지 않는 Comfy 입력 버전입니다")

    # 준비 중인 잡도 업데이트의 활동 집계에 먼저 등록한다. checking 기록과 경합하면
    # 준비 뒤 재검사에서 거부하고, 등록이 먼저 보이면 업데이트 쪽이 busy로 중단한다.
    settings = identity.settings
    bound = input_binding_version == "1" or any(isinstance(entry, dict) and "target" in entry for entry in meta)
    if bound:
        reserved_ids = _workflow_reserved_ids(wf)
        # Do not resolve a schema for a malformed/missing destination.
        for entry in meta:
            dest = entry.get("target") if isinstance(entry, dict) else None
            if (not isinstance(dest, dict) or set(dest) not in ({"node_id", "field"}, {"node_id", "group"})
                    or not all(isinstance(value, str) and value for value in dest.values()) or dest["node_id"] not in wf):
                raise HTTPException(400, "미디어 목적 칸이 없습니다")
        _prepare_bound_workflow(wf, pvals if isinstance(pvals, dict) else {}, meta, comfy_client.make_target(settings))
        _validate_media_targets(wf, meta, len(media_files), comfy_client.make_target(settings), settings["comfy_input_dir"], reserved_ids)
        settings = {**settings, "_input_binding_version": 1, "_reserved_node_ids": reserved_ids}
        # 입력이 0개인 버전 1 요청도 옛 순서 주입 요청과 같은 요청표로 취급하지 않는다.
        media_meta += "\0comfy_input_binding_v1"
    if not canvas_run and len(run_journal.read(identity.owner, identity.auth_enabled)) >= run_journal.CAP:
        raise HTTPException(409, "미해결 Comfy 실행 기록이 가득 찼습니다. 설정에서 확인·정리한 뒤 실행하세요")
    job_id = _create_run_job()
    _update_run_job(job_id, identity=identity, owner=identity.owner,
                    asset_project_id=project_id, asset_server_origin=identity.server_origin,
                    canvas_attempt_id=canvas_run["attempt_id"] if canvas_run else None,
                    save_meta=save_meta or {},
                    workspace=copy.deepcopy(workspace), comfy_edited_keys=edited_keys,
                    set_destination=copy.deepcopy(set_destination),
                    save_request=Request({**request.scope, "state": copy.deepcopy(request.scope.get("state", {}))}) if request else None)
    uploads: list[_MediaUpload] = []
    try:
        # UploadFile은 응답 후 닫히므로 제한 복사하고 스레드에는 경로만 넘긴다.
        uploads = _stage_media_uploads(media_files)
        if update_in_progress():
            raise HTTPException(409, "업데이트 중이거나 상태를 확인할 수 없어 새 Comfy 작업을 시작할 수 없습니다. 프로그램을 다시 실행한 뒤에도 계속되면 관리자에게 문의하세요")
        if canvas_run:
            fingerprint = _run_fingerprint(content, param_values, media_meta + "\0" + (project_id or "") + "\0" + json.dumps(save_meta or {}, sort_keys=True) + "\0" + request_context, uploads)
            verdict, known = canvas_runs.claim(
                canvas_run, owner=identity.owner, hub_id=hub_id(), device_id=identity.device_id,
                job_id=job_id, request_fp=fingerprint,
                context={"save_meta": save_meta or {}, "asset_project_id": project_id, "asset_server_origin": identity.server_origin, "workspace": workspace,
                         **({"set_destination": set_destination} if set_destination is not None else {})},
            )
            if verdict == "conflict":
                raise HTTPException(409, "같은 attempt에 다른 내용 또는 소유자가 왔습니다")
            if verdict == "same":
                _cleanup_media_uploads(uploads)
                _discard_run_job(job_id)
                return {"job_id": known}
        elif run_key:
            # 준비 중 잡을 먼저 등록한 뒤(업데이트가 유휴로 오판하지 않게) 접수 장부에 적는다 — 장부를 못 적으면 실행하지 않는다(Codex D7).
            try:
                verdict, known = comfy_run_keys.claim(identity.owner, run_key, _run_fingerprint(content, param_values, media_meta + "\0" + (project_id or "") + "\0" + request_context, uploads), job_id)
            except comfy_run_keys.RunKeyError as error:
                raise HTTPException(409, f"{error} — 실행하지 않았습니다") from error
            if verdict == "conflict":
                raise HTTPException(409, "같은 요청표에 다른 내용이 왔습니다 — 다시 눌러 새로 실행하세요")
            if verdict == "same":
                _cleanup_media_uploads(uploads)
                _discard_run_job(job_id)
                with _RUN_JOBS_LOCK:
                    alive = known in _RUN_JOBS
                if alive:
                    return {"job_id": known}  # 응답을 잃고 다시 보낸 같은 요청 — 처음 잡을 그대로
                # 허브가 그사이 다시 켜져 잡이 메모리에 없다 — 끝났을 수도 있으니 '미해결 실행'이라고 하지 않는다(Codex C7)
                raise HTTPException(409, "같은 실행이 이미 접수돼 다시 실행하지 않았습니다")
    except Exception:
        _cleanup_media_uploads(uploads)
        _discard_run_job(job_id)
        raise
    try:
        thread = threading.Thread(
            target=_run_comfy_job_worker,
            args=(job_id, wf, pvals, meta, uploads, settings, identity),
            name=f"comfy-run-{job_id[:8]}",
            daemon=True,
        )
        thread.start()
    except Exception as e:  # noqa: BLE001 - 스레드 생성의 OS 오류도 같은 정리 경계를 적용한다.
        _cleanup_media_uploads(uploads)
        if canvas_run:
            canvas_runs.set_state(canvas_run["attempt_id"], "failed")
        _fail_run_job(job_id, 500, f"Comfy 작업 스레드를 시작하지 못했습니다: {e}")
        raise HTTPException(500, f"Comfy 작업 스레드를 시작하지 못했습니다: {e}")
    return {"job_id": job_id}


@router.get("/run_status")
def run_status(job_id: str, request: Request):
    with _comfy_request_scope(request) as identity:
        return _run_status_pinned(job_id, identity)


def _run_status_pinned(job_id: str, identity: _ComfyIdentity):
    """실행 잡 상태 조회. 완료면 기존 /run 과 동일한 {outputs, prompt_id} 를, 실패면 원래 코드(402/502)로 던진다."""
    with _RUN_JOBS_LOCK:
        _sweep_run_jobs_locked()
        job = _RUN_JOBS.get(job_id)
        snapshot = dict(job) if job else None
    if not snapshot or snapshot.get("owner") != identity.owner:
        raise HTTPException(404, _NOT_FOUND)

    state = snapshot.get("state")
    if state in (_RUN_PENDING, _RUN_RUNNING):
        resp = {"job_id": job_id, "state": state}
        if snapshot.get("prompt_id"):
            resp["prompt_id"] = snapshot["prompt_id"]
        return resp
    if state == _RUN_DONE:
        result = snapshot.get("result")
        if isinstance(result, dict):
            return result
        raise HTTPException(500, "작업 결과가 올바르지 않습니다")
    if state == _RUN_FAILED:
        record = snapshot.get("journal_record") or {}
        unresolved = record.get("phase") in ("unknown", "orphaned", "result_pending", "collecting", "collected")
        raise HTTPException(int(snapshot.get("code") or 500), snapshot.get("error") or "Comfy 실행 실패",
                            headers={"X-Comfy-Unresolved": "1"} if unresolved else None)
    raise HTTPException(500, "작업 상태가 올바르지 않습니다")


def _run_job_snapshot() -> dict[str, str]:
    with _RUN_JOBS_LOCK:
        _sweep_run_jobs_locked()
        return {key: value.get("state") for key, value in _RUN_JOBS.items()}


def _collect_available(row: dict, jobs: dict) -> bool:
    owner_job = row.get("collect_job_id")
    if row.get("phase") == "collecting":
        return owner_job not in jobs
    return (row.get("phase") in ("result_pending", "orphaned")
            or row.get("phase") == "collected" and bool(row.get("canvas_attempt_id"))) and jobs.get(owner_job) not in (_RUN_PENDING, _RUN_RUNNING)


@router.get("/unresolved-runs")
def list_unresolved_runs(request: Request):
    with _comfy_request_scope(request) as identity:
        jobs = _run_job_snapshot()  # 원장 lock을 잡은 상태에서 실행 lock을 획득하지 않는다.
        rows = [row for row in run_journal.read(identity.owner, identity.auth_enabled) if row.get("owner") == identity.owner]
        known = {row["job_id"] for row in rows}
        for run in canvas_runs.unsettled(identity.owner):
            if run["job_id"] not in known and run["state"] not in ("saved",):
                rows.append({"job_id": run["job_id"], "owner": run["owner"], "device_id": run["device_id"],
                             "phase": run["state"], "canvas_attempt_id": run["attempt_id"],
                             "outputs_enumerated": run["outputs_enumerated"],
                             "outputs": [out["metadata"] for out in run["outputs"] if out["kind"] != "text"],
                             "created_at": run["created_at"], "updated_at": run["updated_at"]})
        public = []
        for row in rows:
            device_matches = row.get("device_id") == identity.device_id
            target_matches = _same_target(row, identity.settings)
            incomplete = bool(row.get("evidence_incomplete"))
            item = {key: row.get(key) for key in (
                "job_id", "phase", "terminal_kind", "target_kind", "base_host", "created_at", "updated_at",
                "last_status_code", "last_error_class", "legacy_imported", "outputs_enumerated", "media_output_count")}
            item.update(
                prompt_id=None if incomplete else row.get("prompt_id"),
                outputs=[{"url": f"/media/{out['rel']}", **{key: out.get(key) for key in ("kind", "name", "downloaded", "acked", "unavailable")}}
                         for out in row.get("outputs") or []],
                device_matches_current=device_matches, target_matches_current=target_matches,
                can_collect=bool(not incomplete and device_matches and target_matches and row.get("prompt_id") and _collect_available(row, jobs)),
                can_resave=bool(not incomplete and device_matches and any(out.get("downloaded") and not out.get("acked") for out in row.get("outputs") or [])),
                can_dismiss=jobs.get(row.get("collect_job_id")) not in (_RUN_PENDING, _RUN_RUNNING),
            )
            if row.get("canvas_attempt_id"):
                item["attempt_id"] = row["canvas_attempt_id"]
                item["can_dismiss"] = item["can_dismiss"] and jobs.get(row["job_id"]) not in (_RUN_PENDING, _RUN_RUNNING)
            public.append(item)
        return {"cap": run_journal.CAP, "used": len(rows), "runs": public}


def _owned_record(rows: list[dict], job_id: str, owner: str) -> dict:
    row = next((row for row in rows if row["job_id"] == job_id and row.get("owner") == owner), None)
    if row is None:
        raise HTTPException(404, _NOT_FOUND)
    return row


def _claim_token(row: dict) -> tuple:
    return (row.get("collect_job_id"), int(row.get("collect_seq") or 0), row.get("phase"))


def _collect_existing_run(job_id: str, identity: _ComfyIdentity) -> dict:
    with _RUN_JOBS_LOCK:
        row = copy.deepcopy(_RUN_JOBS[job_id]["journal_record"])
    target = comfy_client.make_target(identity.settings)
    prompt_id = row["prompt_id"]
    deadline = time.monotonic() + _JOB_TIMEOUT
    _update_run_job(job_id, result_deadline=deadline)
    entry = None
    if row.get("terminal_kind") != "success":
        if target["cloud"]:
            status = comfy_client.cloud_job_status(target, prompt_id)
            if status in comfy_client.CLOUD_FAIL:
                _observe_terminal(job_id, "failure")
                raise comfy_client.ComfyError("원격 작업이 실패 또는 취소로 종료됐습니다", cause_kind="provider_failed")
            if status not in comfy_client.CLOUD_DONE:
                raise comfy_client.ComfyError("원격 작업이 아직 완료되지 않았습니다", cause_kind="not_ready")
        else:
            entry = comfy_client.get_history(target, prompt_id)
            status = (entry or {}).get("status") or {}
            error = comfy_client.history_error(entry) if entry else None
            if error:
                _observe_terminal(job_id, "failure")
                raise comfy_client.ComfyError(f"워크플로우 실행 오류: {error}", cause_kind="provider_failed")
            if not entry or not (status.get("completed") is True or status.get("status_str") == "success" or (not status and entry.get("outputs"))):
                raise comfy_client.ComfyError("원격 작업이 아직 완료되지 않았습니다", cause_kind="not_ready")
        _observe_terminal(job_id, "success")
    if entry is None:
        try:
            entry = _retry_result(
                lambda: comfy_client.cloud_job_detail(target, prompt_id) if target["cloud"] else comfy_client.get_history(target, prompt_id),
                job_id, deadline,
            )
        except comfy_client.ComfyError as error:
            if error.status_code not in (404, 410):
                raise
            _patch_run_record(job_id, last_status_code=error.status_code)
    if not isinstance(entry, dict) or not isinstance(entry.get("outputs"), dict):
        _patch_run_record(job_id, last_error_class="detail_failed")
        if not row.get("outputs"):
            # 상세를 못 읽은 것은 '출력 없음'이 아니다 — 빈 결과로 확정하면 prompt_id 가 든 저널이 지워져 회수 길이 끊긴다.
            raise comfy_client.ComfyError("원격 결과 상세를 읽지 못했습니다", cause_kind="detail_missing")
        entry = {"outputs": {}}  # manifest에 이미 받은 항목/미수신 근거를 보존한다.
    return _collect_run_outputs(job_id, target, entry, (row.get("execution_snapshot") or {}).get("workflow"))


def _collect_run_worker(job_id: str, identity: _ComfyIdentity) -> None:
    with active_account.pinned_account_scope(identity.pin):
        _execute_run_worker(job_id, identity.settings, lambda: _collect_existing_run(job_id, identity), [], cancel_on_failure=False)


@router.post("/unresolved-runs/{job_id}/collect")
def collect_unresolved_run(job_id: str, request: Request):
    if update_in_progress():
        raise HTTPException(409, "업데이트 중이거나 상태를 확인할 수 없어 결과 회수를 시작할 수 없습니다")
    with _comfy_request_scope(request) as identity:
        rows = run_journal.read(identity.owner, identity.auth_enabled)
        row = _owned_record(rows, job_id, identity.owner)
        canvas = canvas_runs.by_job(job_id, identity.owner)
        if canvas and (canvas["state"] in ("linked", "dismissed") or canvas["hub_id"] != hub_id()):
            raise HTTPException(409, "이미 정리됐거나 다른 허브의 실행입니다")
        expected = _claim_token(row)
        if row.get("evidence_incomplete") or not row.get("prompt_id"):
            raise HTTPException(409, "이 기록은 자동으로 회수할 수 없습니다. 원격 기록을 직접 확인하세요")
        if row.get("device_id") != identity.device_id:
            raise HTTPException(403, "다른 PC에서 실행된 결과는 이 PC에서 회수할 수 없습니다")
        if not _same_target(row, identity.settings):
            raise HTTPException(403, "연결 대상 또는 자격정보가 바뀌어 결과를 회수할 수 없습니다")
        collect_id = _create_run_job()
        _update_run_job(collect_id, identity=identity, owner=identity.owner,
                        canvas_attempt_id=canvas["attempt_id"] if canvas else None,
                        save_request=Request({**request.scope, "state": copy.deepcopy(request.scope.get("state", {}))}))
        try:
            if update_in_progress():
                raise HTTPException(409, "업데이트 중이거나 상태를 확인할 수 없어 결과 회수를 시작할 수 없습니다")
            jobs = _run_job_snapshot()
            with run_journal.edit(identity.owner, identity.auth_enabled) as runs:
                current = _owned_record(runs, job_id, identity.owner)
                # snapshot 뒤 새 claim/phase 변경을 missing memory job으로 오인하지 않는다.
                if _claim_token(current) != expected or not _collect_available(current, jobs):
                    raise HTTPException(409, "이 결과는 이미 회수 중이거나 지금 회수할 수 없습니다")
                previous_phase = current.get("phase")
                if previous_phase == "collecting":
                    previous_phase = "result_pending" if current.get("terminal_kind") == "success" else "orphaned"
                current.update(phase="collecting", prev_phase=previous_phase, collect_job_id=collect_id,
                               collect_seq=int(current.get("collect_seq") or 0) + 1,
                               collect_started_at=time.time(), updated_at=time.time())
                claimed = copy.deepcopy(current)
            _update_run_job(collect_id, journal_record=claimed, prompt_id=claimed["prompt_id"],
                            remote_terminal_observed=bool(claimed.get("terminal_kind")), terminal_kind=claimed.get("terminal_kind"))
        except Exception:
            _discard_run_job(collect_id)
            raise
        try:
            threading.Thread(target=_collect_run_worker, args=(collect_id, identity),
                             name=f"comfy-collect-{collect_id[:8]}", daemon=True).start()
        except Exception as error:
            _mark_run_failure(collect_id, 500, "결과 회수 스레드를 시작하지 못했습니다")
            raise HTTPException(500, "결과 회수 스레드를 시작하지 못했습니다") from error
        return {"job_id": collect_id}


class DismissRunsReq(BaseModel):
    job_ids: list[str]
    acknowledged: bool = False


@router.post("/unresolved-runs/dismiss")
def dismiss_unresolved_runs(req: DismissRunsReq, request: Request):
    if not req.acknowledged or not req.job_ids:
        raise HTTPException(400, "확인한 실행 기록을 명시적으로 선택하세요")
    with _comfy_request_scope(request) as identity:
        selected = list(dict.fromkeys(req.job_ids))
        rows = run_journal.read(identity.owner, identity.auth_enabled)
        expected = {job_id: next((_claim_token(row) for row in rows
                                 if row["job_id"] == job_id and row.get("owner") == identity.owner), None)
                    for job_id in selected}
        jobs = _run_job_snapshot()
        with run_journal.edit(identity.owner, identity.auth_enabled) as rows:
            canvas_selected = {job_id: canvas_runs.by_job(job_id, identity.owner) for job_id in selected}
            for job_id in selected:
                canvas = canvas_selected[job_id]
                if canvas and (canvas["device_id"] != identity.device_id or canvas["hub_id"] != hub_id()):
                    raise HTTPException(403, "다른 허브 또는 PC의 실행은 정리할 수 없습니다")
                if canvas and jobs.get(job_id) in (_RUN_PENDING, _RUN_RUNNING):
                    raise HTTPException(409, "진행 중인 실행 기록은 정리할 수 없습니다")
                if canvas and expected[job_id] is None:
                    continue
                row = _owned_record(rows, job_id, identity.owner)
                if (_claim_token(row) != expected[job_id]
                        or jobs.get(row.get("collect_job_id")) in (_RUN_PENDING, _RUN_RUNNING)):
                    raise HTTPException(409, "진행 중인 실행 기록은 정리할 수 없습니다")
            for canvas in canvas_selected.values():
                if canvas:
                    canvas_runs.set_state(canvas["attempt_id"], "dismissed")
            rows[:] = [row for row in rows if row["job_id"] not in selected]
        return {"dismissed": len(selected)}


# ── Comfy 출력 → "내 작업" 라이브러리 저장 ────────────────────────────────────

class ComfyOutputItem(BaseModel):
    url: str                       # /media/comfy/... (또는 원격 URL)
    kind: str                      # 'image' | 'video' | 'text'(저장 제외)


class ComfyRefItem(BaseModel):
    url: str
    type: str = "image"            # 'image' | 'video'
    source_gen_id: Optional[str] = None  # 입력이 생성물에서 왔으면 계보 엣지 기록
    name: Optional[str] = None           # @소스명(칩)
    source_url: Optional[str] = None
    role: Optional[str] = None


class SaveToLibraryReq(BaseModel):
    outputs: list[ComfyOutputItem]
    name: Optional[str] = None      # 워크플로 이름
    prompt: Optional[str] = None    # 프롬프트(text 파라미터 값)
    params: Optional[dict[str, Any]] = None
    inputs: Optional[list[ComfyRefItem]] = None  # 연결된 입력 레퍼런스
    project_id: Optional[str] = None
    folder_path: Optional[str] = None
    tags: Optional[list[Annotated[str, Field(strict=True, max_length=100)]]] = Field(default=None, max_length=100)
    elapsed_seconds: Optional[float] = None  # 실행 누른→결과 나온 소요시간(프론트 측정). PM 메트릭용.


@router.get("/generations/{generation_id}/workflow")
def generation_workflow(generation_id: str, request: Request):
    with _comfy_request_scope(request):
        generation, _local_id, _server_id = repo.resolve_and_get(generation_id)
        members = batch_view_member_projects(request, [generation]) if generation else None
        if not generation or not can_view_generation_with_member_projects(request, generation, members):
            raise HTTPException(404, "generation 없음")
        params = generation.get("params") or {}
        if isinstance(params, str):
            params = json.loads(params)
        workflow = params.get("comfy_workflow")
        return {"workflow": json.dumps(workflow, ensure_ascii=False) if isinstance(workflow, dict) else workflow if isinstance(workflow, str) else None,
                **({"comfy_public": params["comfy_public"]} if "comfy_public" in params else {})}


@router.post("/generations/{generation_id}/usage-refresh")
def usage_refresh(generation_id: str, request: Request):
    with _comfy_request_scope(request, fetch_team=False) as identity:
        generation, _local_id, _server_id = repo.resolve_and_get(generation_id)
        members = batch_view_member_projects(request, [generation]) if generation else None
        if not generation or not can_view_generation_with_member_projects(request, generation, members):
            raise HTTPException(404, "generation 없음")
        params = generation.get("params") or {}
        if isinstance(params, str):
            params = json.loads(params)
        return comfy_usage.refresh(params.get("comfy_run"), lambda: _usage_context(identity), job_timeout=_JOB_TIMEOUT)


def _pm(action) -> None:
    """PM 메트릭 best-effort — MANAGE off 거나 실패해도 저장 흐름에 영향 0(gen_requests 와 동일 패턴)."""
    if not MANAGE_ENABLED:
        return
    try:
        from ..repo import manage as _m

        action(_m)
    except Exception:  # noqa: BLE001 — 메트릭 실패가 저장을 막지 않게
        pass


@router.post("/save-to-library")
def save_to_library(req: SaveToLibraryReq, request: Request):
    with _comfy_request_scope(request) as identity:
        return _save_to_library_pinned(req, request, identity)


def _ack_saved_outputs(identity: _ComfyIdentity, saved: list[dict], expected: dict) -> None:
    urls = {item["url"] for item in saved}
    if not urls:
        return
    try:
        with run_journal.edit(identity.owner, identity.auth_enabled) as rows:
            kept = []
            for row in rows:
                if row.get("canvas_attempt_id"):
                    kept.append(row)
                    continue
                token = expected.get(row["job_id"])
                current_token = (row.get("collect_job_id"), row.get("collect_seq", 0), row.get("phase"))
                if row.get("owner") != identity.owner or token != current_token:
                    kept.append(row)
                    continue
                for item in row.get("outputs") or []:
                    if f"/media/{item['rel']}" in urls and item.get("downloaded"):
                        item["acked"] = True
                outputs = row.get("outputs") or []
                complete = (row.get("outputs_enumerated") and len(outputs) == row.get("media_output_count")
                            and bool(outputs) and all(item.get("acked") and not item.get("unavailable") for item in outputs))
                if not complete:
                    kept.append(row)
            rows[:] = kept
    except Exception:
        # generation 커밋은 이미 끝났다. ACK 실패가 원래 저장 예외/응답을 가리지 않는다.
        log.warning("comfy 저장 확인 기록 실패 (출력 및 실행 기록 보존)")


def _preflight_local_output(url: str, scope: str) -> None:
    """원문만 검사. Windows/URL 별칭을 legacy로 우회시키지 않고 rewrite·파일 조회는 하지 않는다."""
    if not url.startswith("/media/"):
        raise HTTPException(400, "저장 가능한 출력은 로컬 미디어(/media/…)만 지원합니다")
    rel = url[len("/media/"):]
    # 기존 공식 legacy(uuid/해시) 경로는 유지한다. 비정규 legacy 입력도 이제 400이다.
    plain = bool(rel) and all(_MEDIA_SEGMENT.fullmatch(part) and not part.endswith(".") for part in rel.split("/"))
    match = _OUTPUT_REL.fullmatch(rel)
    if not plain or (not match and _OUTPUT_REL.fullmatch(rel.lower())):
        raise HTTPException(400, "출력 주소 표기를 확인할 수 없습니다. 실행 결과에 표시된 주소로 저장하세요")
    if match and match.group(1) != scope:
        raise HTTPException(403, "다른 계정 또는 PC에서 실행한 결과입니다. 실행한 계정과 PC에서 저장하세요")


def _save_to_library_pinned(req: SaveToLibraryReq, request: Request, identity: _ComfyIdentity):
    """Comfy 노드 출력(이미지/영상)을 라이브러리 generation 으로 물질화 → '내 작업'에 편입.
    힉스필드 생성물과 구분(generator='comfy', job_id 없음). 텍스트 출력은 제외.
    멱등: 같은 출력 파일(asset.file_path)이 이미 저장돼 있으면 그 gen 을 재사용(중복 방지)."""
    creator_uid = identity.creator_uid
    tags = _set_destination(None, None, req.tags or [])["tags"]
    # 전체 배치를 먼저 대조한다. scope는 신규 파일의 계정/기기 소유 경계일 뿐 파일 존재 증명이 아니다.
    for output in req.outputs:
        if output.kind not in ("image", "video"):
            continue
        _preflight_local_output(output.url, identity.scope)
    journal_rows = [row for row in run_journal.read(identity.owner, identity.auth_enabled)
                    if row.get("owner") == identity.owner]
    expected = {row["job_id"]: (row.get("collect_job_id"), row.get("collect_seq", 0), row.get("phase"))
                for row in journal_rows}
    by_output = {f"/media/{item['rel']}": (row, item) for row in journal_rows
                 for item in row.get("outputs", []) if item.get("downloaded")}

    # project_id 검증(생성요청과 동일) — 존재 + 역할까지. 남의 프로젝트에 주입 방지. AUTH off 로컬은 통과.
    pid = (req.project_id or "").strip()
    if pid in ("", "none"):
        pid = None

    # 뒤 출력의 알려진 거절로 앞 출력만 저장되지 않게 실제 목적지를 먼저 전부 검사한다.
    for output in req.outputs:
        if output.kind not in ("image", "video"):
            continue
        match = _OUTPUT_REL.fullmatch(output.url.removeprefix("/media/"))
        canvas = canvas_runs.by_job(match.group(2), identity.owner) if match else None
        if canvas:
            if canvas["device_id"] != identity.device_id or canvas["hub_id"] != hub_id():
                raise HTTPException(403, "다른 허브 또는 PC의 실행입니다")
            if canvas["state"] in ("linked", "dismissed", "saved"):
                continue
            record = canvas["context"]
        else:
            record, _ = by_output.get(output.url, ({}, {}))
        _save_destination(record, identity, request, pid, canvas=bool(canvas))

    prompt = (req.prompt or "").strip() or (req.name or "Comfy 출력")
    params = dict(req.params or {})
    if req.name:
        params.setdefault("workflow_name", req.name)
    # 입력 계보(source_gen_id)는 열람 권한이 있는 것만 엣지로 남긴다 — 남의 비공개 생성물 id 를
    # 알고 넘겨 계보로 노출시키는 것을 막는다(엣지만 드롭, ref URL 자체는 그대로 보존).
    # 레퍼런스마다 get_generation+멤버십 재조회(N+1)를 배치 1+1회로(R7 1-E) —
    # 열람 불가·미존재=None 이라는 단건 의미는 그대로다.
    source_ids = list(
        dict.fromkeys([r.source_gen_id for r in (req.inputs or []) if r.source_gen_id]
                      + [item["source_gen_id"] for row in journal_rows
                         for item in row.get("input_evidence", []) if item.get("source_gen_id")])
    )
    source_gens = repo.get_generations_batch(source_ids) if source_ids else {}
    member_projects = batch_view_member_projects(request, source_gens.values())
    from ..repo._common import require_saved_media
    require_saved_media([ref.model_dump() for ref in req.inputs or []])
    ref_dicts: list[dict[str, Any]] = []
    for r in (req.inputs or []):
        sgid = r.source_gen_id
        if sgid:
            g = source_gens.get(sgid)
            if not g or not can_view_generation_with_member_projects(
                request, g, member_projects
            ):
                sgid = None
        ref_dicts.append(
            {"file_path": r.url, "type": r.type, "source_gen_id": sgid,
             "name": r.name, "source_url": r.source_url, "role": r.role}
        )

    saved: list[dict[str, Any]] = []
    handled_canvas: dict[str, dict] = {}
    try:
        for o in req.outputs:
            if o.kind not in ("image", "video"):
                continue
            match = _OUTPUT_REL.fullmatch(o.url.removeprefix("/media/"))
            canvas = canvas_runs.by_job(match.group(2), identity.owner) if match else None
            if canvas:
                if canvas["device_id"] != identity.device_id or canvas["hub_id"] != hub_id():
                    raise HTTPException(403, "다른 허브 또는 PC의 실행입니다")
                if canvas["attempt_id"] not in handled_canvas:
                    handled_canvas[canvas["attempt_id"]] = _save_canvas_run(canvas, identity, request)
                settled = handled_canvas[canvas["attempt_id"]]
                output = next((item for item in settled["outputs"] if item["output_key"] == o.url.removeprefix("/media/")), None)
                if output and output.get("generation_id"):
                    saved.append({"url": o.url, "generation_id": output["generation_id"], "existed": True})
                continue
            row, output = by_output.get(o.url, ({}, {}))
            actual_kind = output.get("kind") or _media_kind(o.url) or o.kind
            actual_project = _save_destination(row, identity, request, pid)
            item = comfy_save.save_output(
                url=o.url, kind=actual_kind, record=row, output=output,
                creator_uid=creator_uid, prompt=prompt, params=params, references=ref_dicts,
                project_id=actual_project, folder_path=req.folder_path,
                tags=tags,
                can_view_source=lambda sgid: bool(source_gens.get(sgid)) and can_view_generation_with_member_projects(request, source_gens[sgid], member_projects),
                archive_output=lambda url, kind, project, expected: _archive_output(
                    url, kind, identity, project_id=project,
                    server_origin=row.get("asset_server_origin") or shared_connection.base_url(), expected=expected),
            )
            saved.append(item)
            if not item["existed"] and req.elapsed_seconds is not None:
                _pm(lambda _m, g=item["generation_id"]: _m.record_elapsed(g, req.elapsed_seconds))
    finally:
        _ack_saved_outputs(identity, saved, expected)
        try:
            for item in saved:
                generation = repo.get_generation(item["generation_id"])
                if generation:
                    params = generation.get("params") or {}
                    if isinstance(params, str):
                        params = json.loads(params)
                    _schedule_usage(params, identity)
        except Exception:
            log.warning("Comfy 사용 내역 조회를 시작하지 못함")
    return {"saved": saved}
