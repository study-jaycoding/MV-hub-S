"""PM 대시보드(매니징먼트) 라우터 — 분리형 사이드카 모듈.

설계: PM_DASHBOARD_DESIGN.md. 요청 모델도 여기 인라인으로 둔다(공용 models.py 무수정 → 격리).
★main.py 는 CONTENT_HUB_MANAGE 가 켜져 있을 때만 이 라우터를 등록한다 — 기본 on(config.MANAGE_ENABLED,
CONTENT_HUB_MANAGE=0 으로만 끔). off 면 엔드포인트·사이드카 테이블 자체가 없어 운영 동작에 영향 0.
"""

from __future__ import annotations

import asyncio
import contextlib
import gzip
import hashlib
import hmac
import itertools
import json
import logging
import os
import shutil
import threading
import time
import uuid
import weakref
from datetime import date
from pathlib import Path
from typing import Annotated, Any, Literal, NoReturn, Optional

from fastapi import APIRouter, Body, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import _proxy, manage_quota, workspace_console
from ..services.async_tools import to_thread_non_abandon
from .. import active_account, rbac, repo
from ..repo._common import clean_folder_path
from ..config import AUTH_ENABLED, MEDIA_DIR
from ..emailnorm import norm_email
from ..deps import (
    account_actor_uid,
    account_global_roles,
    account_scope_uid,
    actor_id,
    assert_account_current,
    batch_view_member_projects,
    can_view_generation_with_member_projects,
    current_account,
    project_roles_of,
    require_agent_account,
    require_global_cap,
    require_project_role,
)
from ..repo import manage as repo_manage
from ..repo import manage_credit_plan as repo_credit
from ..repo.manage_credit_receipt import BalanceSchemaError
from ..repo.manage_credit_topup import TopupConflict
from ..repo import manage_member_table as repo_member_table
from ..repo import manage_tasks as repo_manage_tasks
from ..repo import workspace_console as repo_console
from ..services import cli_bridge, export_names, file_stamp, final_export, media_cache, project_folders
from ..services.telemetry_drain import drain_isolated_telemetry
from ..services.net_guard import BlockedURLError, assert_public_http_url, guarded_opener
from ..services.path_safety import safe_join
from ..services.request_guards import require_loopback_browser_request
from ..services.operational_logging import log_event

router = APIRouter(prefix="/api/manage", tags=["manage"])
router.include_router(manage_quota.router)
router.include_router(workspace_console.router)
_manage_log = logging.getLogger("mvhub.manage")


_PROJECT_READ_ROLES = (rbac.PROJECT_MANAGER, rbac.SUPERVISOR, rbac.CREATOR)
_TASK_RESPONSE_TTL = max(
    0.0, float(os.environ.get("CONTENT_HUB_TASK_READ_CACHE_TTL", "0.75"))
)
_TASK_RESPONSE_GUARD = threading.Lock()
_TASK_RESPONSE_CACHE: dict[tuple, tuple[float, tuple, bytes]] = {}
_TASK_RESPONSE_FLIGHTS: weakref.WeakValueDictionary[tuple, threading.Lock] = (
    weakref.WeakValueDictionary()
)


def _task_response_lock(key: tuple) -> threading.Lock:
    with _TASK_RESPONSE_GUARD:
        # 실행·대기 중인 인코딩은 같은 잠금을 공유하고, 마지막 사용 뒤에는 약한 참조가
        # 자동 정리한다. 잠금의 순간 상태만 보고 지우는 경쟁 조건을 만들지 않는다.
        return _TASK_RESPONSE_FLIGHTS.setdefault(key, threading.Lock())


def _accepts_gzip(value: str | None) -> bool:
    """``Accept-Encoding``에서 gzip 허용 여부를 보수적으로 판정한다."""
    explicit: float | None = None
    wildcard: float | None = None
    for part in str(value or "").split(","):
        fields = [field.strip() for field in part.split(";")]
        token = fields[0].lower()
        if not token:
            continue
        quality = 1.0
        for parameter in fields[1:]:
            name, separator, raw_quality = parameter.partition("=")
            if separator and name.strip().lower() == "q":
                try:
                    quality = max(0.0, min(1.0, float(raw_quality.strip())))
                except ValueError:
                    quality = 0.0
        if token == "gzip":
            explicit = quality
        elif token == "*":
            wildcard = quality
    quality = explicit if explicit is not None else wildcard
    return quality is not None and quality > 0


def _task_response_etag(key: tuple, stamp: tuple | None) -> str | None:
    if stamp is None:
        return None
    digest = hashlib.sha256(repr((key, stamp)).encode("utf-8")).hexdigest()
    return f'"{digest}"'


def _etag_matches(value: str | None, etag: str | None) -> bool:
    if not value or not etag:
        return False

    def weak_value(token: str) -> str:
        token = token.strip()
        return token[2:].strip() if token.lower().startswith("w/") else token

    expected = weak_value(etag)
    return any(
        token.strip() == "*" or weak_value(token) == expected
        for token in str(value).split(",")
    )


def _task_response_headers(*, gzip_encoded: bool, etag: str | None) -> dict[str, str]:
    headers = {
        # 브라우저 개인 캐시에만 저장하고 매번 ETag를 확인한다. 변경 신호 직후에도 오래된
        # 본문을 임의로 쓰지 않으면서, 불변인 대형 작업표를 다시 전송·파싱하지 않는다.
        "Cache-Control": "private, no-cache",
        "Vary": "Accept-Encoding",
    }
    if gzip_encoded:
        headers["Content-Encoding"] = "gzip"
    if etag:
        headers["ETag"] = etag
    return headers


def _encoded_task_response(
    encoded: bytes, *, gzip_encoded: bool, etag: str | None
) -> Response:
    headers = _task_response_headers(gzip_encoded=gzip_encoded, etag=etag)
    return Response(content=encoded, media_type="application/json", headers=headers)


def _task_json_response(
    key: tuple,
    payload: dict,
    *,
    expected_stamp: tuple | None,
    gzip_encoded: bool = False,
    etag: str | None = None,
) -> Response:
    """동일 권한 범위의 최종 JSON 인코딩도 동시 요청끼리 한 번만 수행한다.

    ``expected_stamp``는 작업 조회를 시작하기 직전의 DB 표식이다. 조회 뒤 현재 표식과 다르면
    결과 자체는 해당 요청의 일관된 스냅샷으로 반환하되 캐시에는 넣지 않는다. 그렇지 않으면
    조회가 끝난 직후 쓰기가 완료된 경우 이전 payload를 새 DB 표식으로 잘못 저장할 수 있다.
    """
    current_stamp = repo_manage_tasks._task_cache_stamp()
    stamp = expected_stamp if expected_stamp == current_stamp else None
    now = time.monotonic()
    if stamp is not None and _TASK_RESPONSE_TTL > 0:
        with _TASK_RESPONSE_GUARD:
            cached = _TASK_RESPONSE_CACHE.get(key)
            if cached and cached[0] >= now and cached[1] == stamp:
                return _encoded_task_response(
                    cached[2], gzip_encoded=gzip_encoded, etag=etag
                )
            if cached:
                _TASK_RESPONSE_CACHE.pop(key, None)

    lock = _task_response_lock(key)
    with lock:
        current_stamp = repo_manage_tasks._task_cache_stamp()
        stamp = expected_stamp if expected_stamp == current_stamp else None
        now = time.monotonic()
        if stamp is not None and _TASK_RESPONSE_TTL > 0:
            with _TASK_RESPONSE_GUARD:
                cached = _TASK_RESPONSE_CACHE.get(key)
                if cached and cached[0] >= now and cached[1] == stamp:
                    return _encoded_task_response(
                        cached[2], gzip_encoded=gzip_encoded, etag=etag
                    )
        encoded = json.dumps(
            payload,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        ).encode("utf-8")
        if gzip_encoded:
            # 대형 작업 목록은 짧은 TTL 동안 같은 결과를 여러 사용자가 반복해서 읽는다.
            # 압축 결과 자체를 캐시해 요청마다 JSON 인코딩·gzip CPU를 다시 쓰지 않는다.
            encoded = gzip.compress(encoded, compresslevel=1, mtime=0)
        if (
            stamp is not None
            and _TASK_RESPONSE_TTL > 0
            and repo_manage_tasks._task_cache_stamp() == stamp
        ):
            with _TASK_RESPONSE_GUARD:
                now = time.monotonic()
                # 수명 지난 칸은 같은 키로 다시 읽힐 때만 지워져, 죽은 응답 바이트가 128칸까지 메모리에 남았다
                for stale in [item for item, entry in _TASK_RESPONSE_CACHE.items() if entry[0] <= now]:
                    _TASK_RESPONSE_CACHE.pop(stale, None)
                _TASK_RESPONSE_CACHE[key] = (
                    now + _TASK_RESPONSE_TTL,
                    stamp,
                    encoded,
                )
                if len(_TASK_RESPONSE_CACHE) > 128:
                    oldest = min(
                        _TASK_RESPONSE_CACHE,
                        key=lambda item: _TASK_RESPONSE_CACHE[item][0],
                    )
                    if oldest != key:
                        _TASK_RESPONSE_CACHE.pop(oldest, None)
        return _encoded_task_response(
            encoded, gzip_encoded=gzip_encoded, etag=etag
        )


def _require_manage_read(request: Request) -> None:
    """전사 PM 집계 열람. admin/PM/PD 같은 read_all 보유자만."""
    require_global_cap(request, "read_all")


def _usage_viewer(request: Request) -> Optional[tuple[str, str]]:
    """사용량(팩트) 열람 범위. None=전체(AUTH off 또는 read_all 매니저). 그 외 일반 멤버는 **(본인 uid,
    본인 이메일) 쌍으로 강제**한다 — Jay 결정 2026-09-10: 멤버=내 사용량만(팀원 공유분도 제외), 매니저=팀 전체.
    uid 는 account_scope_uid 규약(미링크=acct:이메일, 계정 없음=\\x00 — 어느 쪽도 팩트와 안 맞아 빈 결과),
    이메일은 팩트 account_email 과 같은 정규형. 둘을 함께 대조하는 이유는 manage_db._viewer_clause 참조.
    None 으로 폴백하면 전체가 열리므로 금지."""
    if not AUTH_ENABLED or rbac.has_global_cap(account_global_roles(request), "read_all"):
        return None
    acc = current_account(request) or {}
    email = norm_email(acc.get("email")) if acc.get("email") else ""
    return (account_scope_uid(request) or "\x00", email or "\x00")


def _task_activity_access(request: Request) -> dict:
    """팀 서버만 활동을 투영한다. 로컬·격리 dev의 기존 개인 미디어는 보존한다."""
    if not _proxy.is_shared_team_server():
        require_loopback_browser_request(request, "로컬 작업 기록은 본인 PC에서만 조회할 수 있습니다")
        return {"include_activity": False, "activity_viewer": None,
                "activity_read_all": False, "preview_owner": None}
    # 팀 서버에서는 None이 항상 deny. 관리자도 확인된 조회자 쌍이 필요하다.
    acc = current_account(request) or {}
    if not isinstance(acc, dict):
        acc = {}
    with active_account.transition_lock:
        uid = account_scope_uid(request) if AUTH_ENABLED else active_account.active_uid() or repo.get_my_uid()
        email = norm_email(acc.get("email")) if acc.get("email") else ""
        if not AUTH_ENABLED:
            email = norm_email(active_account.account_key() or "local")
    viewer = (uid, email) if uid and uid != "\x00" and email else None
    return {
        "include_activity": True,
        "activity_viewer": viewer,
        "activity_read_all": bool(not AUTH_ENABLED or rbac.has_global_cap(account_global_roles(request), "read_all")),
        "preview_owner": viewer,
    }


def _task_comment_viewer(request: Request) -> Optional[str]:
    account = current_account(request)
    if not isinstance(account, dict) or not (
        (account.get("creator_uid") or "").strip() or norm_email(account.get("email"))
    ):
        return None
    return account_actor_uid(request)


def _refresh_isolated_telemetry() -> None:
    """격리 스냅샷의 과거 미전송 outbox를 대시보드 조회 직전에 복구한다."""
    try:
        drain_isolated_telemetry()
    except Exception:  # noqa: BLE001 - 복구 실패가 기존 통계 조회까지 막지 않게
        pass


def _require_workspace_read(request: Request, workspace_id: Optional[str]) -> None:
    """선택한 워크스페이스 자체의 열람 권한을 먼저 확인한다.

    프로젝트가 다른 공간으로 이동한 뒤에도 과거 작업은 남으므로 프로젝트의 *현재*
    workspace_id만으로는 멤버십을 검사할 수 없다. 전사 read_all 보유자는 예외다.
    """
    workspace_id = str(workspace_id or "").strip() or None
    if not workspace_id or not AUTH_ENABLED:
        return
    if rbac.has_global_cap(account_global_roles(request), "read_all"):
        return
    account = current_account(request)
    if not account:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다")
    try:
        repo.resolve_workspace_id(workspace_id, account_email=account.get("email"))
    except repo.WorkspaceAssignmentError as exc:
        # 접근할 수 없는 UUID와 존재하지 않는 UUID를 같은 404로 다뤄 정보 노출을 막는다.
        raise HTTPException(status_code=404, detail="접근 가능한 워크스페이스가 아닙니다") from exc


def _require_project_read(
    request: Request,
    pid: str,
    workspace_id: Optional[str] = None,
    *,
    allow_historical: bool = False,
    workspace_checked: bool = False,
) -> None:
    if not workspace_checked:
        _require_workspace_read(request, workspace_id)
    project = repo.get_project(pid)
    if not project:
        raise HTTPException(status_code=404, detail="없는 프로젝트")
    if workspace_id and not allow_historical and not (
        project.get("workspace_scope") == "team"
        and project.get("workspace_id") == workspace_id
    ):
        # 다른 워크스페이스 프로젝트의 존재 자체를 노출하지 않는다.
        raise HTTPException(status_code=404, detail="선택한 워크스페이스에 없는 프로젝트")
    require_project_role(request, pid, *_PROJECT_READ_ROLES, read_only=True)


def _can_manage_project(roles, project_roles):
    return (bool(rbac.global_caps(roles) & {"system", "create_project", "grant_project_role"})
            or rbac.has_project_cap(project_roles, "schedule")
            or rbac.has_project_cap(project_roles, "manage_members"))


def _require_project_manage(request: Request, pid: str) -> None:
    if not repo.get_project(pid):
        raise HTTPException(status_code=404, detail="없는 프로젝트")
    if not AUTH_ENABLED:
        return
    if _can_manage_project(account_global_roles(request), []) or _can_manage_project([], project_roles_of(request, pid)):
        return
    raise HTTPException(status_code=403, detail="프로젝트 관리 권한이 없습니다")


def _task_project_or_404(tid: str) -> str:
    pid = repo_manage.task_project_id(tid)
    if not pid:
        raise HTTPException(status_code=404, detail="없는 작업")
    return pid


def _require_task_current(tid: str) -> dict:
    """쓰기 전에 작업 스냅샷이 현재 프로젝트 위치와 같은지 강제한다."""
    context = repo_manage.task_context(tid)
    if not context:
        raise HTTPException(status_code=404, detail="없는 작업")
    if context.get("workspace_unresolved"):
        raise HTTPException(
            status_code=409,
            detail="작업의 워크스페이스 귀속을 확인해야 수정할 수 있습니다",
        )
    if not context.get("is_current"):
        raise HTTPException(
            status_code=409,
            detail="과거 워크스페이스 작업은 읽기 전용입니다",
        )
    return context


def _require_task_manage_current(tid: str, request: Request) -> dict:
    """작업 상태를 노출하기 전에 프로젝트 관리 권한부터 확인한다.

    과거/귀속 미확정 작업은 409로 구분되므로 권한 검사보다 먼저 확인하면, 작업 ID를
    아는 비멤버가 그 상태를 추측할 수 있다. 프로젝트를 찾고 manage 권한을 통과한 뒤에만
    현재성 검사를 수행한다. 실제 쓰기 함수의 트랜잭션 재검사는 별도로 계속 적용된다.
    """
    project_id = _task_project_or_404(tid)
    _require_project_manage(request, project_id)
    return _require_task_current(tid)


def _task_write_conflict(exc: repo_manage.TaskWorkspaceConflictError) -> NoReturn:
    """라우터 검사 뒤 발생한 프로젝트 이동도 사용자에게 읽기 전용 충돌로 알린다."""
    raise HTTPException(status_code=409, detail=str(exc)) from exc


def _task_write_missing(exc: repo_manage.TaskMissingError) -> NoReturn:
    """라우터 검사 뒤 삭제된 작업을 거짓 성공으로 응답하지 않는다."""
    raise HTTPException(status_code=404, detail=str(exc)) from exc


def _visible_tasks(request: Request, tasks: list[dict]) -> list[dict]:
    """귀속 미확정 행은 전사 관리 화면에서만 노출한다.

    미상 작업의 과거 수동 링크에는 여러 워크스페이스 생성물이 섞였을 수 있어 일반 프로젝트
    멤버에게 보여주면 다른 공간의 썸네일/생성자 정보가 새어 나갈 수 있다.
    """
    if not AUTH_ENABLED or rbac.has_global_cap(account_global_roles(request), "read_all"):
        return tasks
    return [task for task in tasks if not task.get("workspace_unresolved")]


# ── 팀 매니징 텔레메트리(manage-T2) — 요청 모델 인라인(models.py 무수정 → 격리) ──────
class TelemetryFactIn(BaseModel):
    """작업자 로컬 생성물 1건의 매니징 메타(미디어·프롬프트 없음). 로컬이 만들어 서버로 push.
    account_email·creator_uid 는 서버가 인증 세션값으로 강제/검증한다(payload 값 불신)."""

    local_gen_id: str
    job_id: Optional[str] = None
    creator_uid: Optional[str] = None  # 서버가 세션 uid 와 대조(다르면 스킵)
    creator_name: Optional[str] = None
    workspace_scope: str = Field(default="unknown", pattern="^(team|personal|unknown)$")
    workspace_id: Optional[str] = None
    workspace_name: Optional[str] = None
    project_id: Optional[str] = None
    project_name: Optional[str] = None
    folder_path: Optional[str] = None
    model: Optional[str] = None
    output_type: Optional[str] = None
    status: Optional[str] = None
    real_credits: Optional[float] = None
    est_credits: Optional[float] = None
    credit_source: Optional[str] = None
    elapsed_seconds: Optional[float] = None
    duration_seconds: Optional[Any] = None
    result_count: Optional[Any] = None
    created_at: Optional[str] = None
    task_activity_at: Optional[str] = None
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    sort_ts: Optional[float] = None
    is_final: bool = False
    is_shared: bool = False
    is_deleted: bool = False
    deleted_at: Optional[str] = None
    # 결과 파일 부분 지문 쌍(docs/RESULT_FINGERPRINT.md). 타입을 여기서 강제하면 잘못된 값 하나가
    # 배치 전체를 422 로 떨어뜨린다 — 검증은 manage_db.fingerprint_pair 한 곳에서 하고, 어긋나면 둘 다 버린다.
    result_bytes: Optional[Any] = None
    result_head_sha: Optional[Any] = None


class TelemetryPushIn(BaseModel):
    items: list[TelemetryFactIn] = Field(default_factory=list)


def _telemetry_activity_summary(
    items: list[dict], upserted: int, skipped: list[str]
) -> dict[str, int]:
    statuses = [str(item.get("status") or "").strip().lower() for item in items]
    return {
        "received_items": len(items),
        "upserted_items": int(upserted),
        "skipped_items": len(skipped),
        "active_items": sum(
            status in {
                "pending", "claimed", "submitting", "running", "tracking", "verifying",
                "blocked", "recovery_required",
            }
            for status in statuses
        ),
        "completed_items": sum(status in {"done", "completed", "success"} for status in statuses),
        "failed_items": sum(status in {"failed", "error"} for status in statuses),
    }


def _push_acc(request: Request) -> dict:
    """텔레메트리 push 신원. 공용 require_agent_account 로 단일화(신원 규칙 분산 방지)."""
    acc = require_agent_account(request)
    assert_account_current(acc)  # 부르는 핸들러는 전부 def(작업 스레드)다
    return acc


@router.post("/telemetry/push")
def telemetry_push(body: TelemetryPushIn, request: Request):
    """작업자 로컬 → 팀 매니징 저장소(manage_hub.db) 메타 upsert. 순수 수신자(재프록시 안 함) —
    보낼 곳 결정은 클라이언트(로컬 드레이너)가 한다. 작성자=세션 신원으로 강제/검증."""
    acc = _push_acc(request)
    from ..manage_db import upsert_facts

    items = [it.model_dump() for it in body.items]
    n, skipped = upsert_facts(acc.get("email") or "local", acc.get("creator_uid"), items)
    if items:
        worker_name = str(acc.get("name") or "").strip() or "이름 미설정"
        log_event(
            _manage_log,
            "worker_telemetry_received",
            worker_name=worker_name,
            **_telemetry_activity_summary(items, n, skipped),
        )
    # skipped = 서버가 반영 안 한 항목(미링크 전체·남의 것). 클라가 이것만 재시도로 남기고 나머지는 정리.
    # result_fingerprint = 이 서버는 결과 파일 지문 칸을 저장한다 — 로컬은 이 표식이 있는 응답에서만
    # '지문 전달 완료'로 친다(옛 서버는 필드를 버리고도 성공을 돌려주기 때문).
    return {"upserted": n, "skipped": skipped, "result_fingerprint": 1, "fact_duration": 1}


def _usage_emails(
    viewer, workspace_id: Optional[str], group_id: Optional[str], account_email: Optional[str]
) -> Optional[list[str]]:
    """사용량 조회의 **사람 필터** — 그룹 드릴(그룹 → 이메일 집합)과 사람 드릴을 한 규칙으로 만든다.

    · 일반 멤버(viewer 있음)는 서버가 이미 본인으로 강제한다 → 받은 필터는 **버린다**(남의 사용량 차단).
    · 그룹 드릴은 `workspace_id` 와 함께여야 한다 — 그래야 그 그룹이 이 워크스페이스 것인지 확인할 수 있다.
    · 아무도 안 걸리면 **빈 목록**을 돌려 '결과 없음'이 되게 한다(전체로 폴백하면 값이 샌다).
    · None 은 '사람 필터 없음'이다."""
    if viewer is not None or (not group_id and not account_email):
        return None
    emails: Optional[set[str]] = None
    if group_id:
        if not workspace_id:
            raise HTTPException(status_code=400, detail="그룹으로 보려면 워크스페이스를 먼저 고르세요")
        # 가벼운 조회(두 SELECT)를 쓴다 — 설정 전체는 팩트 사용량까지 집계해서 드릴마다 부르기엔 무겁다.
        found = repo_credit.group_emails(workspace_id, group_id)
        if found is None:
            raise HTTPException(status_code=404, detail="이 워크스페이스의 그룹이 아닙니다")
        emails = set(found)
    if account_email:
        one = {norm_email(account_email)}
        emails = one if emails is None else (emails & one)
    return sorted(emails or [])


def _usage_spaces(viewer):
    if not AUTH_ENABLED:
        return set()
    if viewer is None:
        return None
    if "\x00" in viewer:
        return set()
    return {w["id"] for w in repo.list_workspace_options(member_email=viewer[1])}


@router.get("/team-overview")
def team_overview(
    request: Request,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    project_id: Optional[str] = None,
    creator_uid: Optional[str] = None,
    workspace_id: Optional[str] = None,
    model: Optional[str] = None,
    time_from: Optional[str] = None,
    time_to: Optional[str] = None,
    group_id: Optional[str] = None,
    account_email: Optional[str] = None,
):
    """팀 전체 집계(합계+작업자별+프로젝트별+매트릭스). 집계는 서버 manage_hub.db 에 있으므로
    로컬 허브는 서버로 위임(프록시), 서버 본체는 로컬 manage_hub.db 를 읽는다.
    권한: read_all(매니저)=팀 전체, 일반 멤버=본인 기록만(creator_uid 를 본인으로 강제, 쿼리 인자 무시).
    응답 usage_scope = all | mine 으로 화면이 문구·카드를 바꾼다."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/team-overview", request)
    viewer = _usage_viewer(request)
    if viewer is not None:
        creator_uid = None  # 일반 멤버 — 쿼리 인자(작업자 드릴)는 버리고 본인 범위만
    _refresh_isolated_telemetry()
    from ..manage_db import team_overview as _ov
    from ..repo.hf_org_usage import dashboard_usage

    out, basis = dashboard_usage(
        _ov, repo_credit, allowed_spaces=_usage_spaces(viewer),
        date_from=date_from, date_to=date_to, project_id=project_id, creator_uid=creator_uid,
        workspace_id=workspace_id, model=model, viewer=viewer, time_from=time_from, time_to=time_to,
        account_emails=_usage_emails(viewer, workspace_id, group_id, account_email),
    )
    out["credit_basis"] = basis
    out["usage_scope"] = "all" if viewer is None else "mine"
    # 거래 원장(사용·환불·순사용) — 팩트와 **별도 필드**로 붙인다. 둘을 더하면 이중 집계다
    # 원장은 프로젝트·작업자·모델을 모르므로 그 드릴에서는 **주지 않는다** — 전체 합계를 그대로
    # 내려보내면 화면에서 '이 프로젝트의 순사용'으로 오독된다.
    from ..repo.manage_transactions import ledger_totals

    out["ledger"] = (
        None
        if (project_id or creator_uid or model or group_id or account_email)
        else ledger_totals(
            workspace_id=workspace_id,
            date_from=date_from,
            date_to=date_to,
            time_from=time_from,
            time_to=time_to,
            # 일반 멤버는 본인 계정 거래만. viewer 이메일은 서버가 정한 값이고, 계정이 없으면
            # "\x00" 이라 아무것도 안 잡힌다(전체로 폴백하지 않는다).
            account_email=viewer[1] if viewer else None,
        )
    )
    return out


@router.get("/workspaces")
def manage_workspaces(request: Request):
    """관리 대시보드에서 선택할 검증된 팀 워크스페이스 목록. read_all 은 전체, 일반 멤버는 본인 계정이
    (에이전트 보고로) 속한 워크스페이스만 — 남의 팀 이름·크레딧 풀은 안 보인다."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/workspaces", request)
    viewer = _usage_viewer(request)
    _refresh_isolated_telemetry()
    if viewer is None:
        return {"workspaces": repo.list_workspace_options()}
    email = viewer[1]
    return {"workspaces": repo.list_workspace_options(member_email=email) if email != "\x00" else []}


@router.get("/team-timeseries")
def team_timeseries(
    request: Request,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    project_id: Optional[str] = None,
    creator_uid: Optional[str] = None,
    workspace_id: Optional[str] = None,
    model: Optional[str] = None,
    bucket: str = "day",
    time_from: Optional[str] = None,
    time_to: Optional[str] = None,
    group_id: Optional[str] = None,
    account_email: Optional[str] = None,
    credit_period: Optional[Literal["day", "week", "month"]] = None,
):
    """팀 전체 기간별 추이(시간/일/주/월 버킷). 프록시/권한 규칙은 team-overview 와 동일(멤버=본인 강제)."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/team-timeseries", request)
    viewer = _usage_viewer(request)
    if viewer is not None:
        creator_uid = None
    _refresh_isolated_telemetry()
    from ..manage_db import team_timeseries as _ts
    from ..repo.hf_org_usage import dashboard_usage

    out, basis = dashboard_usage(
        _ts, repo_credit, allowed_spaces=_usage_spaces(viewer), bucket=bucket, credit_period=credit_period,
        date_from=date_from, date_to=date_to, project_id=project_id, creator_uid=creator_uid,
        workspace_id=workspace_id, model=model, viewer=viewer, time_from=time_from, time_to=time_to,
        account_emails=_usage_emails(viewer, workspace_id, group_id, account_email),
    )
    return {"buckets": out, "credit_basis": basis}


@router.get("/usage-export")
def usage_export(
    request: Request,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    project_id: Optional[str] = None,
    creator_uid: Optional[str] = None,
    workspace_id: Optional[str] = None,
    model: Optional[str] = None,
    time_from: Optional[str] = None,
    time_to: Optional[str] = None,
    group_id: Optional[str] = None,
    account_email: Optional[str] = None,
):
    """HF 보고서와 호환되는 날짜·사용자·모델 단위 사용량 행. 권한 규칙은 team-overview 와 동일(멤버=본인 강제)."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/usage-export", request)
    viewer = _usage_viewer(request)
    if viewer is not None:
        creator_uid = None
    _refresh_isolated_telemetry()
    from ..manage_db import team_usage_export as _export
    from ..repo.hf_org_usage import dashboard_usage

    out, basis = dashboard_usage(
        _export, repo_credit, allowed_spaces=_usage_spaces(viewer),
        date_from=date_from, date_to=date_to, project_id=project_id, creator_uid=creator_uid,
        workspace_id=workspace_id, model=model, viewer=viewer, time_from=time_from, time_to=time_to,
        account_emails=_usage_emails(viewer, workspace_id, group_id, account_email),
    )
    return {"rows": out, "credit_basis": basis}


@router.get("/usage-detail-export")
def usage_detail_export(
    request: Request,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    project_id: Optional[str] = None,
    creator_uid: Optional[str] = None,
    workspace_id: Optional[str] = None,
    model: Optional[str] = None,
    time_from: Optional[str] = None,
    time_to: Optional[str] = None,
    group_id: Optional[str] = None,
    account_email: Optional[str] = None,
    include_hf: bool = False,
):
    """'프로젝트 상세 보고서' — 생성물 1건 = 1행(프로젝트·폴더·작성자·크레딧·소요시간). HF 호환 usage-export 와
    별도 단추(Jay 결정 2026-09-10, 2안). 권한 규칙은 usage-export 와 동일(멤버=본인 강제)."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/usage-detail-export", request)
    viewer = _usage_viewer(request)
    if viewer is not None:
        creator_uid = None
    if not include_hf or not AUTH_ENABLED:
        _refresh_isolated_telemetry()
    filters = dict(
        date_from=date_from, date_to=date_to, project_id=project_id, creator_uid=creator_uid,
        workspace_id=workspace_id, model=model, viewer=viewer,
        account_emails=_usage_emails(viewer, workspace_id, group_id, account_email),
        time_from=time_from, time_to=time_to,
    )
    if not include_hf:
        from ..manage_db import team_usage_detail_export
        return {"rows": team_usage_detail_export(**filters)}

    from ..repo.hf_org_usage import usage_detail_export_with_hf
    # AUTH-off도 viewer=None이다. 조직 전체 열람은 인증된 read_all에만 허용한다.
    spaces = set()
    if AUTH_ENABLED:
        if viewer is None:
            spaces = None
        elif viewer[1] != "\x00":
            spaces = {w["id"] for w in repo.list_workspace_options(member_email=viewer[1])}
    return {"rows": usage_detail_export_with_hf(allowed_spaces=spaces, **filters)}


# ── 서버 공유본 HF 삭제 검토(서버가 CLI 없이, 로컬이 검증 결과를 올린다) ──────────────
class HfCheckResult(BaseModel):
    gen_id: str
    job_id: str
    exists: bool  # 로컬 CLI 판정(True=존재, False=HF 삭제됨). None(확인불가)은 로컬이 안 보냄.


class HfMissingApplyIn(BaseModel):
    results: list[HfCheckResult] = Field(default_factory=list)


@router.get("/hf-missing-candidates")
def hf_missing_candidates(request: Request):
    """내 서버 공유본 중 job_id 있는 것(HF 삭제 검증 후보). 서버는 CLI 가 없으므로 목록만 주고,
    로컬 허브(원 작성자 CLI 보유)가 각 job_id 를 검증한다. 내 creator_uid 것만 반환(남의 잡 오판 방지).
    /api/manage/* 는 미들웨어가 로컬→서버로 프록시하므로, 이 핸들러는 서버에서 실행된다."""
    acc = _push_acc(request)
    uid = acc.get("creator_uid")
    if not uid:
        return {"candidates": []}
    return {
        "candidates": [
            {"gen_id": gid, "job_id": jid} for gid, jid in repo.gens_with_job_id(account_uid=uid)
        ]
    }


@router.post("/hf-missing-apply")
def hf_missing_apply(body: HfMissingApplyIn, request: Request):
    """로컬 CLI 검증 결과 반영 — exists=False(HF 삭제 확정)만 서버 휴지통으로. 작성자·job_id 를 서버가
    재검증해 남의 것/불일치는 건드리지 않는다. exists=True 면 흐림(hf_missing) 해제. 반환 {trashed}."""
    acc = _push_acc(request)
    my_uid = acc.get("creator_uid")
    if not my_uid:
        return {"trashed": 0}
    identities = repo.get_generation_identities_batch(
        [result.gen_id for result in body.results]
    )
    trashed = 0
    reappeared: list[tuple[str, bool]] = []
    for r in body.results:
        # ★재검증: 내 것이고 job_id 가 일치할 때만(로컬이 보낸 값을 그대로 믿지 않음).
        # get_generation 공개 dict 엔 job_id 가 없어 identity 를 직접 조회한다(코덱스).
        creator_uid, job_id = identities.get(r.gen_id, (None, None))
        if creator_uid != my_uid or (job_id or "") != r.job_id:
            continue
        if r.exists:
            reappeared.append((r.gen_id, False))  # 재등장 → 흐림 해제
        elif repo.delete_generation(r.gen_id):  # HF 삭제 확정 → 서버 휴지통(soft delete)
            trashed += 1
    repo.set_hf_missing_batch(reappeared)
    return {"trashed": trashed}


@router.get("/summary")
async def summary(request: Request, workspace_id: Optional[str] = None):
    """프로젝트별·작업자별 생성수·크레딧·시간 + 출력타입·영상길이·환불·워크스페이스 요약.
    출력타입 정확화를 위해 CLI model list 로 (job_set_type→type) 맵을 만들어 넘긴다 —
    CLI 없으면(공유 서버) 빈 맵 → asset.type 추측으로 폴백(graceful)."""
    _require_manage_read(request)
    type_map: dict = {}
    try:
        for m in await cli_bridge.list_models():
            jt, t = m.get("job_set_type"), m.get("type")
            if jt and t:
                type_map[jt] = t
    except Exception:  # noqa: BLE001 — 모델목록 실패해도 요약은 폴백으로 동작
        type_map = {}
    # async 라우트라 SQLite 집계를 이벤트 루프에서 직접 돌리면 busy 대기(최대 5초)가
    # 서버 전체 응답을 막는다 — 집계는 스레드로 격리한다.
    # 사용량은 팩트(manage_hub) 원천 — 격리 test_dev 는 조회 직전 미전송 outbox 를 반영(team-overview 와
    # 동일). 드레인은 락·DB 쓰기를 동반하므로 반드시 스레드에서(코덱스 P1 — 이벤트 루프 차단 금지).
    await asyncio.to_thread(_refresh_isolated_telemetry)
    return await asyncio.to_thread(repo_manage.dashboard_summary, type_map, workspace_id)


@router.get("/project-summary")
def project_summary(request: Request, workspace_id: Optional[str] = None):
    """프로젝트 작업 현황용 요약.

    read_all 보유자는 전체 프로젝트, 일반 멤버는 project_member에 들어간 프로젝트만 반환한다.
    워크스페이스·작업자 전체 통계는 포함하지 않아 대시보드 전체 권한과 분리한다.
    """
    read_all = not AUTH_ENABLED or rbac.has_global_cap(
        account_global_roles(request), "read_all"
    )
    member_uid = None if read_all else (account_scope_uid(request) or "\x00")
    visible = repo.list_projects(
        include_archived=False, member_uid=member_uid, workspace_id=workspace_id
    )
    project_ids = [
        project.get("id")
        for project in visible.get("projects") or []
        if isinstance(project, dict) and project.get("id")
    ]
    if not read_all:
        readable_ids = set(
            repo.projects_where_role(member_uid, list(_PROJECT_READ_ROLES))
        )
        project_ids = [pid for pid in project_ids if pid in readable_ids]
    _refresh_isolated_telemetry()  # 사용량은 팩트 원천 — 격리 test_dev 최신 반영(summary 와 동일, 동기 라우트)
    # 일반 멤버(member_uid 있음)는 **내 작업만** — 팀원 것은 공유 여부와 무관하게 read_all 만(Jay 2026-09-10).
    return repo_manage.project_dashboard_summary(project_ids, workspace_id, viewer=_usage_viewer(request))


# ── 크레딧 풀 · 그룹 한도(워크스페이스 단위) ─────────────────────────────────
class CreditGroupIn(BaseModel):
    id: Optional[str] = None
    name: str
    monthly_limit: Optional[int] = Field(default=None, ge=0, le=999_999_999)
    limit_mode: Optional[Literal["person", "group"]] = None
    limit_period: Literal["day", "week", "month"] = "month"  # 기간마다 몫이 새로 시작한다(이월 없음, 2026-09-29)
    # 옛 '추정 → 힉스필드 값 맞추기'. 그룹 이월 폐기(2026-09-29)로 **받아서 무시**한다 —
    # 400 을 내면 이 키를 보내는 구버전 앱의 그룹 저장이 깨진다.
    remaining_override: Optional[int] = None
    # 그룹이 쓸 수 있는 모델(job_type 목록, **허용 목록** — 빈 목록=제한 없음). None(키 없음)=기존값 유지 —
    # 이 필드를 모르는 구버전 앱·'추정' 맞추기 저장이 제한을 지우지 않게. 명시 [] 만 해제.
    allowed_models: Optional[list[str]] = None
    color: Optional[str] = None  # #rrggbb · None(키 없음)=기존값 유지, 빈 문자열=기본색


class CreditMemberIn(BaseModel):
    email: str
    group_id: Optional[str] = None  # 키 없음=소속 유지 · None=배정 해제 · 값=그 그룹으로
    # 사람별 몫(크레딧). 키 없음=기존 몫 유지 · None=자동(그룹 인당 한도)으로 되돌림 · 숫자=덮어쓰기.
    # ★생략과 명시적 null 을 갈라야 하므로 아래 저장 경로는 `model_dump(exclude_unset=True)` 로 보낸다
    #  — 기본 model_dump() 는 둘 다 None 이라, 몫을 모르는 구버전 앱 저장이 모두의 몫을 지운다.
    quota: Optional[float] = Field(default=None, ge=0)


class CreditTopupIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: Optional[str] = None
    day: str  # YYYY-MM-DD
    credits: int = Field(gt=0)
    note: Optional[str] = None


class StrictTopupIn(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class WorkspaceUse(StrictTopupIn):
    kind: Literal["workspace"]


class GroupUse(StrictTopupIn):
    kind: Literal["group"]
    group_id: str = Field(min_length=1)


class MemberUse(StrictTopupIn):
    kind: Literal["member"]
    email: str = Field(min_length=1)


TopupUse = WorkspaceUse | GroupUse | MemberUse


class TopupTarget(StrictTopupIn):
    revision: int = Field(ge=0, le=2**63 - 1)
    id: str = Field(min_length=1)  # 옛 기록은 UUID 이전의 id도 수정·삭제할 수 있다.


class TopupDelete(TopupTarget):
    action: Literal["delete"]


class TopupValues(TopupTarget):
    day: str = Field(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    credits: int = Field(gt=0, le=999_999_999)
    note: str | None

    @field_validator("day")
    @classmethod
    def valid_day(cls, value):
        return date.fromisoformat(value).isoformat()


class TopupAdd(TopupValues):
    action: Literal["add"]
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    use: TopupUse
    expect_record_only: bool = False


class TopupUpdate(TopupValues):
    action: Literal["update"]
    use: TopupUse | None = None
    expect_record_only: bool = False

    @field_validator("use")
    @classmethod
    def non_null_use(cls, value):
        if value is None:
            raise ValueError("용도를 지울 수 없습니다")
        return value


class ReceiptTarget(TopupTarget):
    id: str = Field(pattern=r"^[0-9a-f]{32}$")


class ReceiptDelete(ReceiptTarget):
    action: Literal["delete"]


class ReceiptInterval(ReceiptTarget):
    start_ms: int = Field(ge=0, le=2**53 - 1)
    end_ms: int = Field(gt=0, le=2**53 - 1)
    found_credits: int = Field(gt=0, le=2**53 - 1)

    @model_validator(mode="after")
    def valid_interval(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("끝 시각은 시작 시각보다 늦어야 합니다")
        return self


class ReceiptDismiss(ReceiptInterval):
    action: Literal["dismiss"]


class ReceiptConfirm(ReceiptInterval, TopupValues):
    action: Literal["confirm"]


class ReceiptRegular(ReceiptConfirm):
    kind: Literal["regular"]


class ReceiptTopup(ReceiptConfirm):
    kind: Literal["topup"]
    use: TopupUse
    expect_record_only: bool = False


ReceiptChoice = Annotated[ReceiptRegular | ReceiptTopup, Field(discriminator="kind")]


class CreditPlanIn(BaseModel):
    # 월 충전액은 안 받는다 — 프로젝트 '예산 한도(매월)' 합에서 파생(Jay: 같은 값이라 칸 하나만).
    revision: int = 0
    note: Optional[str] = None
    topup_day: Optional[int] = Field(default=None, ge=1, le=31)  # 매월 충전 기준일 · 없는 날짜는 월말 · None=그대로
    # 정기 충전 손 입력. 키 없음=그대로 · null=프로젝트 '매월 예산' 합에서 파생으로 되돌림 · 숫자=손 입력(Jay 2026-09-23).
    recurring_topup: Optional[float] = Field(default=None, ge=0)
    recurring_auto: Optional[bool] = None  # 충전 방식 · 키 없음(또는 null)=그대로 · true=자동 · false=수동
    recurring_period: Optional[Literal["day", "week", "month"]] = None  # 자동 충전 주기 · 키 없음(또는 null)=그대로
    recurring_anchor: Optional[str] = Field(default=None, max_length=10)  # 'YYYY-MM-DD' · 키 없음=그대로 · null=지움
    groups: Optional[list[CreditGroupIn]] = None  # None=그룹·배정 그대로(충전 기록만 저장)
    members: Optional[list[CreditMemberIn]] = None
    topups: Optional[list[CreditTopupIn]] = None  # 긴급 충전 기록 전체 교체 · None=그대로


def _require_known_workspace(workspace_id: str) -> None:
    if not workspace_id or not any(item["id"] == workspace_id for item in repo.list_workspace_options()):
        raise HTTPException(status_code=404, detail="확인되지 않은 워크스페이스")


@router.get("/credit-plan")
def credit_plan(request: Request, workspace_id: str = ""):
    """대시보드 크레딧 풀·그룹 카드. 매니저(read_all)=풀·그룹 전체·미배정·잔액 이력, 일반 멤버=자기 그룹 하나만
    (소속 워크스페이스가 아니면 403). 힉스필드가 한도를 강제하므로 여기서는 보여주기·경고만."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/credit-plan", request)
    if not workspace_id:
        raise HTTPException(status_code=400, detail="workspace_id 가 필요합니다")
    viewer = _usage_viewer(request)
    if viewer is not None:
        email = viewer[1]
        mine = repo.list_workspace_options(member_email=email) if email != "\x00" else []
        if not any(item["id"] == workspace_id for item in mine):
            raise HTTPException(status_code=403, detail="이 워크스페이스의 멤버가 아닙니다")
    _refresh_isolated_telemetry()
    return repo_credit.plan_view(workspace_id, viewer)


@contextlib.contextmanager
def _balance_errors():
    try:
        yield
    except BalanceSchemaError as exc:
        raise HTTPException(503, dict(code="balance_schema_mismatch", retryable=True)) from exc


@router.get("/member-table")
def member_table(request: Request, workspace_id: Optional[str] = Query(None, max_length=128), receipts: int = 0):
    """관리 표 — 계정 한 줄에 등급·크레딧 그룹·프로젝트 참여·보고된 사실(설계: docs/MEMBER_TABLE_DESIGN.md).
    계정 상세(이메일·가입 상태·등급)가 나가므로 `/api/members` 가 상세를 주는 조건과 같게 연다 — grant_global 또는
    grant_project_role. read_all 만으로는 안 된다(감독 등급까지 넓어진다 — 코덱스 P1). 쓰기는 칸마다 기존 API."""
    roles = account_global_roles(request) if AUTH_ENABLED else None
    can = (lambda cap: True) if roles is None else (lambda cap: rbac.has_global_cap(roles, cap))
    if not (can("grant_global") or can("grant_project_role")):
        raise HTTPException(status_code=403, detail="권한이 없습니다")
    workspace_id = (workspace_id or "").strip() or None
    with_credit = can("create_project")
    try:
        out = repo_member_table.member_table(workspace_id, with_credit=with_credit, include_receipts=receipts == 1)
    except BalanceSchemaError:
        if receipts != 1 or not with_credit:
            raise
        out = repo_member_table.member_table(workspace_id, with_credit=with_credit)
        out["receipts_unavailable"] = True
    out["caps"] = {
        "account": can("grant_global"),
        "credit": with_credit,
        "project_roles": can("grant_project_role"),
        "planning": can("system") or can("create_project") or can("grant_project_role"),
    }
    return out


@router.get("/credit-plan/my-models")
def credit_plan_my_models(request: Request, workspace_id: str = ""):
    """본인 그룹이 쓸 수 있는 모델(생성 창·캔버스 모델 노드가 모델 목록을 거를 때). 매니저도 **본인 이메일**로 자기 그룹을
    찾는다(_usage_viewer 의 read_all=전체 규칙과 다름). 워크스페이스 멤버가 아니면 403, 배정 없으면 빈 목록.
    프록시 판정을 먼저 한다 — 로컬 허브의 AUTH off 를 '공유 서버 정책 없음'으로 오해하지 않게(코덱스)."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/manage/credit-plan/my-models", request)
    if not workspace_id:
        raise HTTPException(status_code=400, detail="workspace_id 가 필요합니다")
    if not AUTH_ENABLED:  # 서버 직결이 아닌 개발 로컬 — 정책 없음
        return {"workspace_id": workspace_id, "group_id": None, "group_name": None, "allowed_models": [], "revision": 0}
    acc = current_account(request) or {}
    email = norm_email(acc.get("email")) if acc.get("email") else ""
    if not email or not any(item["id"] == workspace_id for item in repo.list_workspace_options(member_email=email)):
        raise HTTPException(status_code=403, detail="이 워크스페이스의 멤버가 아닙니다")
    return repo_credit.my_models(workspace_id, email)


@router.get("/credit-plan/{workspace_id}/settings")
def credit_plan_settings(workspace_id: str, request: Request, receipts: int = 0):
    """프로젝트 설정 창의 '크레딧 풀 · 그룹' 절 — 전역 PM 권한(create_project). 워크스페이스 단위 설정이라
    프로젝트 PM 권한으로는 부족하다(코덱스 P1: 다른 프로젝트와 공유하는 풀을 바꾸거나 자신을 재배정할 수 있음)."""
    if _proxy.proxying():
        return _proxy.proxy_get(f"/api/manage/credit-plan/{workspace_id}/settings", request)
    require_global_cap(request, "create_project")
    _require_known_workspace(workspace_id)
    _refresh_isolated_telemetry()
    with _balance_errors():
        return repo_credit.get_settings(workspace_id, include_receipts=receipts == 1)


@router.post("/credit-plan/{workspace_id}/receipts")
def post_credit_receipt(workspace_id: str, request: Request,
                        body: ReceiptChoice | ReceiptDismiss | ReceiptDelete = Body(discriminator="action")):
    values = body.model_dump(exclude_unset=True)
    if _proxy.proxying():
        return _proxy.proxy_json("POST", f"/api/manage/credit-plan/{workspace_id}/receipts", body=values)
    require_global_cap(request, "create_project")
    _require_known_workspace(workspace_id)
    with _balance_errors():
        return _save_credit_entry(workspace_id, request, values, repo_credit.save_receipt)


@router.post("/credit-plan/{workspace_id}/topups")
def post_credit_topup(workspace_id: str, request: Request,
                      body: TopupAdd | TopupUpdate | TopupDelete = Body(discriminator="action")):
    values = body.model_dump(exclude_unset=True)
    if _proxy.proxying():
        return _proxy.proxy_json("POST", f"/api/manage/credit-plan/{workspace_id}/topups", body=values)
    require_global_cap(request, "create_project")
    _require_known_workspace(workspace_id)
    return _save_credit_entry(workspace_id, request, values, repo_credit.save_topup)


def _save_credit_entry(workspace_id, request, values, save):
    try:
        return save(workspace_id, values, actor_id(request))
    except repo_credit.CreditPlanConflict as exc:
        require_global_cap(request, "create_project")
        _require_known_workspace(workspace_id)
        raise HTTPException(
            status_code=409, detail=repo_credit.settings_conflict_detail(workspace_id, exc.expected_revision)
        ) from exc
    except TopupConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.put("/credit-plan/{workspace_id}")
def put_credit_plan(workspace_id: str, body: CreditPlanIn, request: Request):
    """전체 저장. revision(설정 조회 때 받은 값)이 현재와 다르면 409 — 다른 창·다른 프로젝트에서 먼저 저장된 것."""
    require_global_cap(request, "create_project")
    _require_known_workspace(workspace_id)
    try:
        return repo_credit.save_settings(
            workspace_id,
            revision=body.revision,
            actor_uid=actor_id(request),
            note=body.note,
            topup_day=body.topup_day,
            groups=None if body.groups is None else [g.model_dump() for g in body.groups],
            # exclude_unset: 안 보낸 칸(몫·소속)은 키 자체가 없어야 저장소가 '유지'로 읽는다.
            members=None if body.members is None else [m.model_dump(exclude_unset=True) for m in body.members],
            topups=None if body.topups is None else [t.model_dump() for t in body.topups],
            recurring_topup=(
                body.recurring_topup if "recurring_topup" in body.model_fields_set else repo_credit.KEEP
            ),
            recurring_auto=repo_credit.KEEP if body.recurring_auto is None else body.recurring_auto,
            recurring_period=repo_credit.KEEP if body.recurring_period is None else body.recurring_period,
            recurring_anchor=body.recurring_anchor if "recurring_anchor" in body.model_fields_set else repo_credit.KEEP,
        )
    except TopupConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except repo_credit.CreditPlanConflict as exc:
        require_global_cap(request, "create_project")
        _require_known_workspace(workspace_id)
        raise HTTPException(
            status_code=409, detail=repo_credit.settings_conflict_detail(workspace_id, exc.expected_revision)
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# ── 프로젝트 일정/예산 ────────────────────────────────────────────────────────
class PlanningIn(BaseModel):
    revision: Optional[int] = Field(default=None, ge=0)
    status: Optional[str] = None        # active | done | hold
    start_date: Optional[str] = None
    due_date: Optional[str] = None
    budget_credits: Optional[int] = None
    budget_period: Optional[Literal["day", "week", "month"]] = None
    archive_after_days: Optional[int] = Field(default=None, ge=1, le=3650)
    note: Optional[str] = None


class ProjectFolderIn(BaseModel):
    root_path: Optional[str] = None
    selected_path: Optional[str] = None


class ProjectFolderSelectionIn(BaseModel):
    selected_path: str = ""


class ProjectFolderRevealIn(BaseModel):
    project_id: str = Field(min_length=1, max_length=200)
    folder_path: str = Field(min_length=1, max_length=2000)


@contextlib.contextmanager
def _local_reveal(request: Request, project_id: str):
    require_loopback_browser_request(request, "원본 위치는 본인 PC의 로컬 앱에서만 열 수 있습니다")
    if _proxy.is_shared_team_server():
        raise HTTPException(403, "공유 서버에서는 폴더를 열 수 없습니다. 본인 PC의 로컬 앱을 사용해 주세요")
    with active_account.transition_lock:
        key = active_account.account_key() or ""
        uid = active_account.active_uid()
    key_token = active_account.set_override(key)
    uid_token = active_account.set_uid_override(uid)
    try:
        _require_project_read(request, project_id)
        try:
            yield
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except OSError as exc:
            raise HTTPException(500, "폴더를 열지 못했습니다. 드라이브 연결과 탐색기 실행 권한을 확인해 주세요") from exc
    finally:
        active_account.reset_uid_override(uid_token)
        active_account.reset_override(key_token)


@router.post("/project-folders/reveal")
def reveal_project_folder(body: ProjectFolderRevealIn, request: Request):
    with _local_reveal(request, body.project_id):
        project_folders.open_project_folder(body.project_id, body.folder_path)
    return {"ok": True}


@router.get("/project-folders")
def project_folder_links(request: Request):
    links = repo_manage.list_project_folders()  # 로컬 링크(selected_path·레거시 root)
    read_all = not AUTH_ENABLED or rbac.has_global_cap(account_global_roles(request), "read_all")
    if read_all:
        projects = repo.list_projects(include_archived=True).get("projects") or []
    else:
        uid = account_scope_uid(request)
        if not uid:
            return {"links": {}}
        projects = repo.list_projects(include_archived=True, member_uid=uid).get("projects") or []
    # 팀 공유 렌더 루트(project.render_root_path)를 병합 — 로컬 링크가 없어도 '연결됨'으로 노출해
    # 다른 PC(로컬 링크 없음)에서도 폴더가 보이게 한다. selected_path 는 로컬 것(개인) 유지.
    for p in projects:
        if not isinstance(p, dict):
            continue
        pid = p.get("id")
        shared = (p.get("render_root_path") or "").strip()
        if pid and shared:
            cur = links.get(pid) or {
                "project_id": pid, "root_path": "", "selected_path": "", "updated_at": None,
            }
            links[pid] = {**cur, "root_path": shared}  # 공유 루트 우선
    if read_all:
        return {"links": links}
    visible_ids = {p.get("id") for p in projects if isinstance(p, dict)}
    return {"links": {pid: link for pid, link in links.items() if pid in visible_ids}}


@router.get("/project-folders/{pid}")
def get_project_folder(pid: str, request: Request, tree: bool = True):
    _require_project_read(request, pid)
    return project_folders.project_folder_state(pid, tree=tree)


@router.put("/project-folders/{pid}")
def put_project_folder(pid: str, body: ProjectFolderIn, request: Request):
    with active_account.pinned_account_scope():
        _require_project_manage(request, pid)
        # 렌더 루트 경로는 팀 공유(서버 프로젝트 정의). selected_path(내가 보는 하위폴더)는 개인 로컬.
        # ★루트가 '실제로 바뀔 때만' 서버에 저장한다 — 하위폴더만 클릭(selected 변경)해도 프론트가 같은
        # root_path 를 함께 보내는데, 매번 서버 PATCH 를 쏘면 (1) 불필요한 쓰기 (2) create_project 없는
        # 매니저가 폴더 탐색만 해도 403 이 난다. 값이 같으면 서버를 건드리지 않는다.
        current_root = project_folders.effective_root_path(pid)
        root_changed = False
        if body.root_path is not None:
            new_root = body.root_path.strip()
            root_changed = new_root != current_root
            if root_changed:  # 루트가 실제 변경됨
                # 위임 모드: 공유 서버에 먼저 저장(실패 시 예외 전파 → 로컬 미변경으로 불일치 방지) → 로컬 미러.
                if _proxy.proxying():
                    _proxy.proxy_json(
                        "PATCH", f"/api/projects/{pid}", body={"render_root_path": new_root}
                    )
                repo.set_render_root(pid, new_root)  # 로컬 미러(즉시 반영) / 서버 본체면 이게 진실
        # root_path 를 생략한 구형 호출도 기존 루트를 지우지 않도록 보존한다.
        root_for_local = body.root_path if body.root_path is not None else current_root
        repo_manage.set_project_folder(pid, root_for_local, body.selected_path)
        if root_changed:
            project_folders.invalidate_project_folder(pid)
        return project_folders.project_folder_state(pid, fresh=root_changed)


@router.patch("/project-folders/{pid}/selection")
def patch_project_folder_selection(pid: str, body: ProjectFolderSelectionIn, request: Request):
    """개인 선택 경로만 저장한다. 디스크 트리를 읽거나 큰 트리 JSON을 되돌려주지 않는다."""
    _require_project_read(request, pid)
    root = project_folders.effective_root_path(pid)
    meta = repo_manage.set_project_folder(pid, root, body.selected_path)
    return {**meta, "root_path": root}


@router.get("/planning/{pid}")
def get_planning(pid: str, request: Request):
    _require_project_read(request, pid)
    return repo_manage.get_planning(pid) or {"revision": 0}


@router.put("/planning/{pid}")
def put_planning(pid: str, body: PlanningIn, request: Request):
    _require_project_manage(request, pid)
    try:
        return repo_manage.set_planning(pid, **body.model_dump(), actor_uid=actor_id(request))
    except repo_console.ConsoleManaged as exc:  # 서브스페이스 서브 프로젝트의 예산·상태(설계 §13)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except repo_manage.PlanningConflict as exc:
        _require_project_manage(request, pid)
        raise HTTPException(
            status_code=409, detail=repo_manage.planning_conflict_detail(pid, exc.expected_revision)
        ) from exc


# ── 작업(Task) ────────────────────────────────────────────────────────────────
class TaskIn(BaseModel):
    project_id: str
    name: str
    status: Optional[str] = None
    start_date: Optional[str] = None
    due_date: Optional[str] = None
    sort_order: Optional[int] = None
    note: Optional[str] = None
    sequence: Optional[str] = None  # 전역 태그명(Notion 시퀀스)
    description: Optional[str] = None


class TaskPatch(BaseModel):
    # 담당(assignee)은 여기서 다루지 않는다 — 대시보드의 /tasks/{tid}/assignees 로 배정한다.
    name: Optional[str] = None
    status: Optional[str] = None
    start_date: Optional[str] = None
    due_date: Optional[str] = None
    sort_order: Optional[int] = None
    note: Optional[str] = None
    sequence: Optional[str] = None
    description: Optional[str] = None
    # 설명 편집을 시작할 때의 값 — 주면 지금 값과 같을 때만 바꾼다(다르면 409 task_edit_conflict + 최신 값). 50회차:
    #  두 사람이 같은 설명을 고치면 나중에 확정한 옛 초안이 먼저 저장된 글을 덮었다. 옛 앱은 보내지 않는다(전처럼 덮는다).
    expected_description: Optional[str] = None


class TaskLinkIn(BaseModel):
    gen_ids: list[str]


class TaskOrderItem(BaseModel):
    task_id: str
    sort_order: int


class TaskOrderBatchIn(BaseModel):
    # 신형 계약: 보드 전체 순서 스냅샷(ordered_task_ids — 위치가 곧 순서). delta(items)는
    # 대기 중 합침(latest-merge)과 조합 시 중간 드래그가 유실돼 전체 상태 전송으로 전환했다.
    # 구형 프론트 호환을 위해 items 도 계속 받는다(스냅샷이 있으면 우선).
    items: list[TaskOrderItem] = Field(default_factory=list)
    ordered_task_ids: Optional[list[str]] = None


class TaskIdsIn(BaseModel):
    task_ids: list[str] = Field(default_factory=list)


def _require_tasks_manage(
    task_ids: list[str], request: Request, *, reject_duplicates: bool = True, limit: int = 500
) -> list[str]:
    """배치 쓰기 전에 모든 작업 존재와 프로젝트별 manage 권한을 확인한다."""
    unique_ids = list(dict.fromkeys(task_ids))
    if reject_duplicates and len(unique_ids) != len(task_ids):
        raise HTTPException(status_code=400, detail="중복 작업 id가 있습니다")
    if len(unique_ids) > limit:
        raise HTTPException(status_code=400, detail=f"한 번에 최대 {limit}개 작업까지 변경할 수 있습니다")
    contexts = repo_manage.task_contexts(unique_ids)
    # 찾은 작업의 권한부터 확인한다. 아래 409 상태를 먼저 반환하면 비멤버가 과거/미확정
    # 여부를 구분할 수 있다. 모두 없는 입력은 확인할 프로젝트가 없으므로 그대로 404다.
    for project_id in dict.fromkeys(context["project_id"] for context in contexts.values()):
        _require_project_manage(request, project_id)
    missing = [task_id for task_id in unique_ids if task_id not in contexts]
    if missing:
        raise HTTPException(status_code=404, detail=f"없는 작업: {missing[0]}")
    unresolved = [task_id for task_id in unique_ids if contexts[task_id].get("workspace_unresolved")]
    if unresolved:
        raise HTTPException(
            status_code=409,
            detail=f"워크스페이스 귀속 확인이 필요한 작업: {unresolved[0]}",
        )
    historical = [task_id for task_id in unique_ids if not contexts[task_id].get("is_current")]
    if historical:
        raise HTTPException(
            status_code=409,
            detail=f"과거 워크스페이스의 읽기 전용 작업: {historical[0]}",
        )
    return unique_ids


@router.get("/task-projects")
def list_task_projects(
    request: Request,
    workspace_id: str,
    include_historical: bool = False,
):
    """작업 화면용 프로젝트 목록. 과거 모드에서는 다른 공간으로 이동한 프로젝트도 반환한다."""
    _require_workspace_read(request, workspace_id)
    _refresh_isolated_telemetry()
    projects = repo_manage.task_projects_for_workspace(
        workspace_id, include_historical=include_historical, **_task_activity_access(request)
    )
    allowed: list[dict] = []
    for project in projects:
        try:
            _require_project_read(
                request,
                project["id"],
                workspace_id,
                allow_historical=True,
                workspace_checked=True,
            )
            allowed.append(project)
        except HTTPException as exc:
            # 프로젝트 단위의 비가시성만 목록에서 제외한다. 로그인 만료나 서버 오류까지
            # 빈 목록으로 숨기면 사용자는 데이터가 사라진 것으로 오인하고 운영 로그도 원인을
            # 추적하기 어렵다. tasks-batch와 같은 경계를 유지한다.
            if exc.status_code not in (403, 404):
                raise
            continue
    return {"projects": allowed}


@router.get("/tasks")
def list_tasks(
    project_id: str,
    request: Request,
    workspace_id: Optional[str] = None,
    include_archived: bool = False,
    response: Response = None,
):
    _require_project_read(
        request, project_id, workspace_id, allow_historical=include_archived
    )
    _refresh_isolated_telemetry()
    comment_viewer = _task_comment_viewer(request)
    if comment_viewer and response is not None:
        response.headers["Cache-Control"] = "private, no-store"
    return _visible_tasks(
        request,
        repo_manage.list_tasks(
            project_id, include_archived=include_archived, workspace_id=workspace_id,
            **_task_activity_access(request),
            **({"comment_viewer_uid": comment_viewer} if comment_viewer else {}),
        ),
    )


@router.get("/tasks-batch")
def list_tasks_batch(
    request: Request,
    project_id: list[str] = Query(default_factory=list),
    workspace_id: Optional[str] = None,
    include_archived: bool = False,
):
    """여러 프로젝트의 작업을 한 번에 반환 — WorkBoard 가 프로젝트 수만큼 GET /tasks 하던 fan-out 을
    1요청으로. ★GET(읽기)이라 mutation 알림을 유발하지 않는다(POST 였으면 폴링마다 라이브러리 reload).
    pid 별로 기존 read 게이트(_require_project_read)를 그대로 적용해 **접근 가능한 프로젝트만**
    {pid:[tasks]} 로 반환한다. 내부 DB 오류는 빈 목록으로 숨기지 않고 500으로 드러내 재시도와
    운영 로그 추적이 가능하게 한다."""
    unique_ids = list(dict.fromkeys(project_id))
    if len(unique_ids) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 프로젝트까지 조회할 수 있습니다")
    # 같은 workspace 멤버십을 프로젝트마다 반복 조회하지 않는다. 로그인 만료나 접근할 수 없는
    # workspace 오류도 빈 작업표로 삼키지 않고 여기서 한 번 정확히 반환한다.
    _require_workspace_read(request, workspace_id)
    allowed: list[str] = []
    for pid in unique_ids:
        try:
            _require_project_read(
                request,
                pid,
                workspace_id,
                allow_historical=include_archived,
                workspace_checked=True,
            )
        except HTTPException as exc:
            if exc.status_code not in (403, 404):
                raise
            continue
        allowed.append(pid)
    if not allowed:
        return {}
    _refresh_isolated_telemetry()
    activity_access = _task_activity_access(request)
    comment_viewer = _task_comment_viewer(request)
    # 이 표식을 결과 조립보다 먼저 잡아야 이전 결과를 쓰기 완료 뒤의 새 표식으로 캐시하지 않는다.
    response_stamp = repo_manage_tasks._task_cache_stamp()
    can_read_unresolved = not AUTH_ENABLED or rbac.has_global_cap(
        account_global_roles(request), "read_all"
    )
    gzip_encoded = _accepts_gzip(request.headers.get("accept-encoding"))
    response_key = (
        str(repo_manage_tasks.get_db_path()),
        # 자동보관은 SQLite의 UTC now에 따라 바뀐다. DB 변경이 없어도 분마다
        # 조건부 조회를 재평가하되, 저장소의 파일 표식과 짧은 읽기 캐시는 유지한다.
        int(time.time() // 60),
        tuple(allowed),
        bool(include_archived),
        str(workspace_id or ""),
        can_read_unresolved,
        gzip_encoded,
        comment_viewer,
        bool(activity_access["include_activity"]),
        repo_manage_tasks.task_activity_cache_key(
            activity_viewer=activity_access["activity_viewer"],
            activity_read_all=activity_access["activity_read_all"],
            preview_owner=activity_access["preview_owner"],
        ),
    )
    response_etag = _task_response_etag(response_key, response_stamp)
    if _etag_matches(request.headers.get("if-none-match"), response_etag):
        return Response(
            status_code=304,
            headers=_task_response_headers(
                gzip_encoded=False,
                etag=response_etag,
            ),
        )
    result = repo_manage.list_tasks_batch(
        allowed, include_archived=include_archived, workspace_id=workspace_id, **activity_access,
        **({"comment_viewer_uid": comment_viewer} if comment_viewer else {}),
    )
    visible = {
        project_id: _visible_tasks(request, tasks) for project_id, tasks in result.items()
    }
    return _task_json_response(
        response_key,
        visible,
        expected_stamp=response_stamp,
        gzip_encoded=gzip_encoded,
        etag=response_etag,
    )


class LocalTaskPreviewItem(BaseModel):
    id: str = Field(min_length=1, max_length=250)
    local_gen_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    job_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    project_id: str = Field(min_length=1, max_length=200)
    folder_path: str = Field(min_length=1, max_length=2048)
    workspace_id: str = Field(min_length=1, max_length=200)


class LocalTaskPreviewsIn(BaseModel):
    viewer_uid: str = Field(min_length=1, max_length=200)
    items: list[LocalTaskPreviewItem] = Field(default_factory=list, max_length=500)


@router.post("/local-task-previews")
def local_task_previews(body: LocalTaskPreviewsIn, request: Request):
    require_loopback_browser_request(request, "본인 PC에서만 작업 미리보기를 조회할 수 있습니다")
    if _proxy.is_shared_team_server():
        raise HTTPException(403, "공유 서버에서는 로컬 작업 미리보기를 제공하지 않습니다")
    if len({item.id for item in body.items}) != len(body.items) or any(
        not item.local_gen_id and not item.job_id for item in body.items
    ):
        raise HTTPException(422, "중복 없는 작업 ID와 로컬 생성물 식별자가 필요합니다")
    with active_account.transition_lock:
        key = active_account.account_key() or ""
        uid = account_scope_uid(request) if AUTH_ENABLED else active_account.active_uid() or repo.get_my_uid()
    if not uid or uid == "\x00" or uid != body.viewer_uid:
        raise HTTPException(409, "로그인 계정이 변경되었습니다. 작업 목록을 다시 확인해 주세요")
    key_token = active_account.set_override(key)
    uid_token = active_account.set_uid_override(uid)
    try:
        return {
            "viewer_uid": uid,
            "items": repo.local_task_previews([item.model_dump() for item in body.items], uid),
        }
    finally:
        active_account.reset_uid_override(uid_token)
        active_account.reset_override(key_token)


@router.post("/tasks", status_code=201)
def create_task(body: TaskIn, request: Request):
    _require_project_manage(request, body.project_id)
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="빈 작업 이름")
    data = body.model_dump()
    data.pop("project_id")
    data.pop("name")
    try:
        return repo_manage.create_task(body.project_id, name, **data)
    except repo_manage.TaskProjectMissingError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.patch("/tasks/{tid}")
def patch_task(tid: str, body: TaskPatch, request: Request):
    pid = _task_project_or_404(tid)
    fields = body.model_dump(exclude_unset=True)
    # 비교 기준은 바꿀 칸이 아니다 — 권한 판정(아래 칸 목록)에 섞이지 않게 먼저 뺀다
    expected = {"description": fields.pop("expected_description") or ""} if "expected_description" in fields else None
    # 배정된 작업자는 자기 배분 작업을 '진행'(상태·설명·메모)할 수 있다. 그 외 관리 필드는 관리 권한(전역 역할).
    actor = account_actor_uid(request) or actor_id(request)
    if fields and set(fields) <= {"status", "note", "description"} and repo_manage.is_assignee(tid, actor):
        _require_project_read(request, pid)
    else:
        _require_project_manage(request, pid)
    _require_task_current(tid)
    try:
        r = repo_manage.update_task(tid, fields, expected)
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)
    except repo_manage.TaskEditConflictError as exc:
        raise HTTPException(
            status_code=409, detail={"kind": "task_edit_conflict", "field": exc.field, "latest": exc.latest}
        ) from exc
    if not r:
        raise HTTPException(status_code=404, detail="없는 작업(또는 변경 필드 없음)")
    return r


@router.delete("/tasks/{tid}")
def remove_task(tid: str, request: Request):
    _require_task_manage_current(tid, request)
    try:
        return {"ok": repo_manage.delete_task(tid)}
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)


@router.patch("/tasks-batch/order")
def update_task_order_batch(body: TaskOrderBatchIn, request: Request):
    if body.ordered_task_ids is not None:
        # 전체 스냅샷 모드 — 리스트 위치로 순번(i*10)을 서버가 한 트랜잭션에 부여한다.
        # 보드 전체가 오므로 상한은 delta(500)보다 넉넉히 2000(권한 조회는 단일 IN 쿼리).
        ids = _require_tasks_manage(body.ordered_task_ids, request, limit=2000)
        try:
            count = repo_manage.bulk_update_task_orders(
                [(task_id, index * 10) for index, task_id in enumerate(ids)]
            )
        except repo_manage.TaskMissingError as exc:
            _task_write_missing(exc)
        except repo_manage.TaskWorkspaceConflictError as exc:
            _task_write_conflict(exc)
        return {"ok": True, "count": count}
    task_ids = [item.task_id for item in body.items]
    _require_tasks_manage(task_ids, request)
    try:
        count = repo_manage.bulk_update_task_orders(
            [(item.task_id, item.sort_order) for item in body.items]
        )
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)
    return {"ok": True, "count": count}


@router.post("/tasks-batch/delete")
def delete_tasks_batch(body: TaskIdsIn, request: Request):
    task_ids = _require_tasks_manage(body.task_ids, request)
    try:
        count = repo_manage.bulk_delete_tasks(task_ids)
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)
    return {"ok": True, "count": count}


@router.post("/tasks/{tid}/generations")
def link_generations(tid: str, body: TaskLinkIn, request: Request):
    _require_task_manage_current(tid, request)
    if len(body.gen_ids) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 생성물까지 연결할 수 있습니다")
    # 종전과 같은 PK 전용 조회·입력 순서 판정을 유지하되, 항목별 단건 직렬화+멤버십
    # 재조회(N+1) 대신 배치 1회 조회 + 멤버십 1회 고정으로 바꾼다. 실패 계약 불변:
    # 숨김 생성물=404(존재 은닉), 부재·휴지통은 아래 연결 단계에서 종전대로 처리.
    gens = repo.get_generations_batch(body.gen_ids)
    member_projects = batch_view_member_projects(request, gens.values())
    for gid in body.gen_ids:
        gen = gens.get(gid)
        if gen and not can_view_generation_with_member_projects(request, gen, member_projects):
            raise HTTPException(status_code=404, detail="generation 없음")
    try:
        return {"linked": repo_manage.link_generations(tid, body.gen_ids)}
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/tasks/{tid}/assignees/{uid}")
def add_assignee(tid: str, uid: str, request: Request):
    """작업에 담당(배정) 추가 — 관리 권한이 있는 사람이 대시보드에서 작업자를 배정(=컷 분배). manage 권한."""
    _require_task_manage_current(tid, request)
    try:
        repo_manage.add_assignment(tid, uid, actor_id(request))
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)
    return {"ok": True}


@router.delete("/tasks/{tid}/assignees/{uid}")
def remove_assignee(tid: str, uid: str, request: Request):
    """작업 담당(배정)에서 특정 작업자 제거 — manage 권한."""
    _require_task_manage_current(tid, request)
    try:
        return {"removed": repo_manage.remove_assignment(tid, uid)}
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)


class BulkAssignItem(BaseModel):
    task_id: str
    assignee_uids: list[str] = Field(default_factory=list)


class BulkAssignIn(BaseModel):
    mode: str = "replace"  # replace | add | remove
    items: list[BulkAssignItem] = Field(default_factory=list)


@router.patch("/tasks/assignees/bulk")
def bulk_set_assignments(body: BulkAssignIn, request: Request):
    """여러 작업의 담당(배정)을 한 번에 설정 — 전부 관리(manage) 권한."""
    if body.mode not in ("replace", "add", "remove"):
        raise HTTPException(status_code=400, detail="mode 는 replace, add 또는 remove")
    # 상한 초과는 무음 절단([:500]) 대신 명시 거절 — 잘린 뒤쪽 작업의 배정이 조용히
    # 유실되는 것을 막는다. 프론트가 500 단위로 나눠 보낸다(batching.ts).
    if len(body.items) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 작업까지 배정할 수 있습니다")
    items = [item.model_dump() for item in body.items]
    if not items:
        return {"ok": True, "count": 0}
    actor = actor_id(request)
    # 작업당 담당 상한(20명)은 무음 절단([:20]) 대신 명시 거절(R7 1-C) — 뒤쪽 담당자가
    # 조용히 유실된 채 {ok:true} 로 전체 성공처럼 보이던 것을 막는다(위 500 상한과 동일 정책).
    for it in items:
        assignees = [u for u in (it.get("assignee_uids") or [])]
        if len(assignees) > 20:
            raise HTTPException(
                status_code=400, detail="작업당 담당자는 최대 20명까지 지정할 수 있습니다"
            )
        it["assignee_uids"] = assignees
    # task→project도 한 번에 조회한다. 예전에는 저장만 배치고 여기서 작업 수만큼 DB를 다시 열었다.
    # 같은 task를 여러 줄로 보낸 기존 입력 순서 의미는 유지하므로 이 경로만 중복을 허용한다.
    task_ids = [it["task_id"] for it in items]
    _require_tasks_manage(task_ids, request, reject_duplicates=False)
    try:
        n = repo_manage.bulk_set_assignments(items, body.mode, actor)
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)
    return {"ok": True, "count": n}


@router.delete("/tasks/{tid}/generations/{gen_id}")
def unlink_generation(tid: str, gen_id: str, request: Request):
    """컷(생성물) 연결 해제 — 드래그로 뺀 컷 제거."""
    _require_task_manage_current(tid, request)
    try:
        return {"ok": repo_manage.unlink_generation(tid, gen_id)}
    except repo_manage.TaskMissingError as exc:
        _task_write_missing(exc)
    except repo_manage.TaskWorkspaceConflictError as exc:
        _task_write_conflict(exc)


# ── 완료본 렌더폴더 저장(Phase 3 + 위임 모드) ────────────────────────────────
# 역할 분리(코덱스 합의): 서버 = 저장 '대상 판정' 권위(팀원 최종본·folder_path·task done 은 서버
# DB 에만 있음) / 로컬 허브 = NAS 저장 권위(렌더 폴더는 이 PC 디스크). 위임 모드의 로컬 GET/POST
# 는 서버 targets 를 받아 로컬 디스크 판정(saved·render 연결)과 조합한다.


def _is_http(url: Optional[str]) -> bool:
    return bool(url) and str(url).startswith(("http://", "https://"))


def _export_source(file_path: Optional[str], source_url: Optional[str]) -> Optional[str]:
    """저장에 쓸 원본 — 로컬 `/media/…` 파일이 있으면 그것, 없으면 남아 있는 원본 주소(source_url). 둘 다 없으면 None.
    미디어 파일이 정리·누락돼도(DB 만 옮긴 PC, 캐시 정리) 힉스필드 원본 주소가 살아 있으면 다시 받아 저장한다."""
    if _is_http(file_path):
        return file_path
    if file_path and file_path.startswith("/media/"):
        local = safe_join(MEDIA_DIR, file_path.removeprefix("/media/"))
        if local is not None and local.exists():
            return file_path
    return source_url if _is_http(source_url) else None


def _save_finals_targets_facts(project_id: str, kind: str = "final") -> list[dict]:
    """저장 대상 '사실'만 — render_path/saved 등 디스크 판정 절대 미포함(그건 저장하는 PC 의 몫).
    filename 은 원본 확장자가 필요해 여기(사실 보유측)서 계산한다."""
    out: list[dict] = []
    for f in final_export.finals_to_export(project_id, kind):
        fp = f.get("folder_path")
        file_path = f.get("file_path")
        reason: Optional[str] = None
        filename = ""
        if not fp:
            reason = "폴더 경로 없음"
        elif not file_path:
            reason = "원본 파일 없음"
        else:
            filename = project_folders.export_filename(
                fp, f["gen_id"], file_path, f.get("media_type")
            )
            if not _export_source(file_path, f.get("source_url")):
                # 누르기 전에 알린다(종전엔 저장을 눌러야 "로컬 원본 없음"이 나왔다). 이름은 그대로 준다 — 이미 저장돼 있던 파일을 미러가 지키려면 목적지를 알아야 한다.
                reason = "원본 파일 없음(다시 받을 주소도 없음)"
        out.append(
            {
                "gen_id": f["gen_id"],
                "kind": kind,  # final | shared — 저장 폴더가 갈린다(project_folders.export_folder)
                "folder_path": fp,
                "media_type": f.get("media_type"),
                "filename": filename,
                "reason": reason,  # None=저장 가능(사실 측면), 값 있으면 불가 사유
                # 파일 이름 v2(§7)의 재료 — 이 세 키가 응답에 **있어야** 허브가 v2 이름으로 저장한다(없는 옛 서버면 §6 이름 그대로).
                "job_id": f.get("job_id"),
                "creator_name": f.get("creator_name"),
                "project_name": f.get("project_name"),
            }
        )
    return out


def _ident_of(project_id: str, t: dict) -> export_names.Ident:
    """v2 이름(§7)에 쓸 신원. 이름 재료(세 키)는 사실에 **있을 때만** 쓴다 — 옛 서버의 응답에는 없다 → named=False:
    이미 있는 v2 배정·파일은 알아보되(안 그러면 서버를 되돌린 날 v2 저장본을 잊고 §6 이름으로 또 저장한다, Codex 코드 리뷰)
    새 번호는 §6 규칙으로 받는다(추측으로 이름을 채우지 않는다)."""
    named = all(key in t for key in ("job_id", "creator_name", "project_name"))
    return export_names.Ident(project_id, t.get("project_name"), t.get("job_id"), t["gen_id"], t.get("creator_name"), named=named)


class _BoundBook2:
    """v2 장부를 한 생성물·한 종류에 묶어 §6 장부(NameBook)와 같은 모양으로 쓴다 — _numbered_state·_commit_export 가 그대로 쓴다."""

    def __init__(self, book: export_names.NameBook2, ident: export_names.Ident, token: str) -> None:
        self.book, self.ident, self.token = book, ident, token

    def name_of(self, _gen_id: str) -> Optional[str]:
        return self.book.name_of(self.ident, self.token)

    def is_done(self, _gen_id: str) -> bool:
        return self.book.is_done(self.ident, self.token)

    def mark_done(self, _gen_id: str) -> None:
        self.book.mark_done(self.ident, self.token)

    def reload(self) -> None:
        self.book.reload()

    def older_names(self) -> list[str]:
        return self.book.older_names(self.ident, self.token)


def _legacy_export_permissions(pid):
    # 옛 서버도 /me와 프로젝트 역할은 알고 있다. 로컬 AUTH off를 관리 권한으로 쓰지 않는다.
    from urllib.parse import quote
    account = _proxy.proxy_json("GET", "/api/auth/me")
    roles = account.get("global_roles") or account.get("global_role")
    if _can_manage_project(roles, []):
        return {"manage": True, "final": True, "edit": False}
    uid = account.get("creator_uid") or "acct:" + norm_email(account.get("email"))
    members = _proxy.proxy_json("GET", f"/api/projects/{quote(pid, safe='')}/members")
    # 옛 서버는 PM 의 저장을 받아 준다 — 최종 파일 저장만 종전대로 두고 관리 저장은 새 규칙대로 막는다.
    final = isinstance(members, list) and any(
        m.get("uid") == uid and rbac.has_any_project_role(m.get("roles"), rbac.PROJECT_MANAGER) for m in members
    )
    return {"manage": False, "final": final, "edit": False}


def export_permissions(request, pid):
    if _proxy.is_worker_hub() and not _proxy.proxying():
        raise HTTPException(401, "공유 서버 로그인이 필요합니다")
    if _proxy.proxying():
        response = _proxy.proxy_json("GET", "/api/manage/save-finals/targets",
                                     params={"project_id": pid, "kind": "final", "permissions_only": True})
        if not isinstance(response, dict):
            raise HTTPException(502, "공유 서버의 저장 권한을 확인할 수 없습니다")
        if "permissions" in response:
            perms = response["permissions"]
            keys = ("manage", "final", "edit")
            if not isinstance(perms, dict) or any(key in perms and not isinstance(perms[key], bool) for key in keys):
                raise HTTPException(502, "공유 서버의 저장 권한을 확인할 수 없습니다")
            return {key: perms.get(key) is True for key in keys}
        targets = response.get("targets")
        if not isinstance(targets, list) or any(
            not isinstance(item, dict) or not isinstance(item.get("gen_id"), str) or not item["gen_id"] for item in targets
        ):
            raise HTTPException(502, "공유 서버의 저장 권한을 확인할 수 없습니다")
        return _legacy_export_permissions(pid)
    try:
        _require_project_manage(request, pid)
        manage = True
    except HTTPException as exc:
        if exc.status_code != 403:
            raise
        manage = False
    roles = rbac.parse_project_roles(project_roles_of(request, pid)) if AUTH_ENABLED else []
    edit = not AUTH_ENABLED or rbac.can_edit_finalize(account_global_roles(request), roles)
    return {"manage": manage, "final": manage or edit or bool(roles), "edit": edit}


def _require_export(perms, kind):
    if kind in {"compare", "update", "all"} and perms["edit"]:
        return
    if not perms["final" if kind == "final" else "manage"]:
        raise HTTPException(403, "이 프로젝트의 저장 권한이 없습니다")


@router.get("/save-finals/targets")
def save_finals_targets(project_id: str, request: Request, kind: str = "final", permissions_only: bool = False):
    """위임 모드의 판정 권위 API — 로컬 허브가 프록시 미들웨어로 이 경로를 서버에 위임한다
    서버 DB 기준 사실만 반환한다."""
    _require_project_read(request, project_id)
    if kind not in final_export.KINDS:
        raise HTTPException(status_code=400, detail=f"알 수 없는 저장 종류: {kind}")
    # 응답의 kind 는 계약이다 — 이 값을 되돌려 주지 않는 구서버의 응답(최종 목록)을 로컬 허브가 공유 목록으로 오인하지 않게.
    return {"kind": kind, "permissions": export_permissions(request, project_id),
            "targets": [] if permissions_only else _save_finals_targets_facts(project_id, kind)}


@router.get("/save-finals/content/{gen_id}")
def save_finals_content(gen_id: str, request: Request):
    """저장 대상 1건의 원본 바이트 스트리밍(위임 다운로드용) — 저장 권한과 종류 재검증 후
    '그 프로젝트의 저장 대상'인 생성물만. 서버 /media 파일 또는 원격(CDN) URL 만 중계하고
    임의 절대경로는 다루지 않는다(파일시스템 노출 금지)."""
    from fastapi.responses import FileResponse, StreamingResponse

    gen = repo.get_generation(gen_id)
    if not gen or not gen.get("project_id"):
        raise HTTPException(status_code=404, detail="없는 생성물(또는 프로젝트 미배정)")
    permissions = export_permissions(request, gen["project_id"])
    _require_export(permissions, "final")
    # 단건 판정 — 종전엔 content 요청마다 프로젝트 전수 판정(finals_to_export)을 다시
    # 계산했다(위임 저장 N건 × 전수 판정). 같은 정책 함수의 단건 경로로 대체(성능-08).
    fin = final_export.final_to_export(gen["project_id"], gen_id, kind=None if permissions["manage"] else "final")
    if not fin:
        raise HTTPException(status_code=404, detail="저장 대상이 아닙니다")
    file_path = _export_source(fin.get("file_path"), fin.get("source_url")) or ""
    if file_path.startswith("/media/"):
        src = safe_join(MEDIA_DIR, file_path.removeprefix("/media/"))
        if src is None or not src.exists():
            raise HTTPException(status_code=404, detail="서버에 원본이 없습니다")
        return FileResponse(src)
    if file_path.startswith(("http://", "https://")):
        import urllib.error
        import urllib.request

        try:
            # 발행 번들의 file_path 는 외부 입력이다. 문자열이 http(s)라는 이유만으로 신뢰하면
            # 프로젝트 관리자가 이 중계 API를 통해 127.0.0.1·사설망·클라우드 메타데이터를 읽는
            # SSRF 경로가 된다. 공용 미디어 캐시와 같은 공개 IP+리다이렉트 차단 규칙을 적용한다.
            assert_public_http_url(file_path)
            req = urllib.request.Request(
                file_path, headers={"User-Agent": "content-hub/0.1"}
            )
            upstream = guarded_opener().open(req, timeout=60)
        except BlockedURLError as e:
            raise HTTPException(status_code=400, detail=f"허용되지 않는 원본 URL: {e}")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise HTTPException(status_code=502, detail=f"원본(CDN) 조회 실패: {e}")

        def _iter():
            try:
                while True:
                    chunk = upstream.read(1024 * 1024)
                    if not chunk:
                        break
                    yield chunk
            finally:
                upstream.close()

        headers = {}
        cl = upstream.headers.get("Content-Length")
        if cl:
            headers["Content-Length"] = cl  # 로컬 허브가 크기 대조(불완전 다운로드 검출)에 쓴다
        media_type = upstream.headers.get("Content-Type") or "application/octet-stream"
        return StreamingResponse(_iter(), media_type=media_type, headers=headers)
    raise HTTPException(status_code=404, detail="원본 파일 없음")


def _save_finals_facts(project_id: str, kind: str = "final") -> tuple[list[dict], bool]:
    """저장 대상 사실 목록 — 위임 모드면 서버 targets(판정 권위), 아니면 로컬 DB.
    반환: (facts, server_outdated). 구서버(라우트 없음 404)는 0건으로 숨기지 않고 표식을 올린다.
    kind=shared 는 서버가 응답에 kind 를 되돌려 줄 때만 믿는다 — 구서버는 kind 를 모르고 **최종 목록**을 주므로
    그대로 쓰면 최종본이 shared/ 폴더로 들어간다. 되돌아온 kind 가 다르면 구서버로 본다."""
    if _proxy.proxying():
        try:
            r = _proxy.proxy_json(
                "GET", "/api/manage/save-finals/targets", params={"project_id": project_id, "kind": kind}
            )
            echoed = (r or {}).get("kind")
            if kind != "final" and echoed != kind:
                return [], True
            if kind == "final" and echoed not in (None, "final"):  # 최종 요청에 다른 종류가 오면 믿지 않는다(구서버는 kind 가 없다)
                raise HTTPException(status_code=502, detail=f"공유 서버가 다른 종류의 저장 대상을 돌려줬습니다: {echoed}")
            return [{**t, "kind": kind} for t in ((r or {}).get("targets") or [])], False
        except HTTPException as e:
            # 구서버 판별은 '라우트 없음'의 표준 본문("Not Found")만 — 프로젝트 404("없는 프로젝트"
            # 등 상세 사유)까지 구서버로 오인하면 진짜 오류가 "서버 업데이트 필요"로 가려진다(코덱스 P2).
            if e.status_code == 404 and str(e.detail).strip() == "Not Found":
                return [], True  # 구서버 — UI 가 "서버 업데이트 필요"로 표시(완료조건 ①)
            raise
    return _save_finals_targets_facts(project_id, kind), False


def _shared_path(folder: Path) -> bool:
    return any(part.casefold() == project_folders.SHARED_SUBFOLDER.casefold() for part in folder.parts)


def _save_finals_scan(project_id: str, render: Path) -> dict:
    """프로그램이 원하는 집합(최종)과 이 PC 에서 보이는 렌더 폴더를 견준다 — **읽기만** 한다(비교·미러 공용).
    · to_add  프로그램에는 있는데 폴더에 없다
    · extra   폴더에만 남은 **우리 파일** — 이름이 저장본 꼴(번호 이름 `…_fin_<번호>` 또는 옛 이름 `<컷>_<gen 앞 12자>`)이고, 각인이 우리 것(hub 표식)이며
              옛 이름이면 각인의 gen_id 가 그 이름과 맞고,
              **이 PC 의 대장이 그 생성물을 이 프로젝트로 바로 그 경로에 저장했다고 기억한다**(다른 PC 가 저장한 파일은 그 PC 에서 정리한다)
    · unknown 그 밖의 파일(사람이 넣은 것·각인 없는 것) — 세기만 하고 절대 건드리지 않는다
    훑는 범위는 대상 목적지의 폴더와 이 PC 대장에 남은 옛 저장 자리뿐이다(렌더 루트 전체를 재귀로 훑지 않는다 —
    격리 폴더 `_mvhub_removed`·잠금 폴더 `_mvhub_sync` 는 그래서 절대 잡히지 않는다).
    공유 폴더는 옛 저장 대장에 남아 있어도 열거하지 않는다."""
    root = render.resolve()  # safe_dest 가 돌려주는 경로와 같은 꼴(매핑 드라이브는 UNC 로 풀린다)
    facts, server_outdated = _save_finals_facts(project_id)
    if server_outdated:
        raise HTTPException(status_code=400, detail="공유 서버 업데이트가 필요합니다(완료본 저장 API 없음)")
    ledger = repo_manage.export_dest_paths([t["gen_id"] for t in facts])
    # 같은 파일을 가리키더라도 프로젝트가 바뀌었으면 대장의 소속을 맞춘다.
    attributed = repo_manage.export_records(list(ledger), project_id=project_id)
    to_add: list[dict] = []
    blocked: list[dict] = []
    wanted: set[Path] = set()
    # protected = 지금 대상인 모든 파일의 자리(저장할 수 있든 없든) + 그 생성물 id. 원본을 잃어 '저장 불가'가 된 대상의
    # **이미 저장돼 있던 파일**을 extra 로 오인해 치우지 않게(코덱스 P0) — wanted(저장·같음 계산용)와 따로 둔다.
    protected: set[Path] = set()
    blocked_ids: set[str] = set()
    found: list[tuple[str, str]] = []
    lost: list[str] = []
    same = 0
    books = export_names.Books(root)  # 번호 이름 장부(NAS) — 비교 한 번 동안 폴더별로 한 번만 읽는다
    for t in facts:
        kind = t.get("kind") or "final"
        if _shared_path(Path(t.get("folder_path") or "")):
            blocked_ids.add(t["gen_id"])
            blocked.append({"gen_id": t["gen_id"], "kind": kind, "folder_path": t["folder_path"],
                            "media_type": t.get("media_type"), "filename": t.get("filename") or "",
                            "reason": "shared 폴더 안의 최종 파일은 비교에서 제외합니다"})
            continue
        try:
            dest_state, dest, legacy, numbered, others = _locate_export(
                render, kind, t.get("folder_path") or "", t.get("filename") or "", t["gen_id"], ledger, books, _ident_of(project_id, t)
            )
        except export_names.RegistryError as exc:
            # 장부를 못 읽은 채로는 어느 파일이 대상의 것인지 모른다 — '남은 파일'을 잘못 가리느니 비교 전체를 멈춘다(미러도 여기서 멈춘다).
            raise HTTPException(status_code=503, detail=f"파일 이름 장부를 확인하지 못해 비교하지 않습니다: {exc}")
        # 보이는 이름 = 실제로 있는 파일 → 장부에 잡힌 번호 이름 → 아직 없음(""— 번호는 저장할 때 정해진다)
        shown = dest or numbered
        item = {"gen_id": t["gen_id"], "kind": kind, "folder_path": project_folders.export_folder(t.get("folder_path") or "", kind),
                "media_type": t.get("media_type"), "filename": shown.name if shown is not None else ""}
        protected.update(place for place in (legacy, numbered, *others) if place is not None)  # 옛 이름 · §6 번호 이름 · v2 이름 자리 모두
        if dest_state == "unsafe" or t.get("reason"):
            blocked_ids.add(t["gen_id"])
            blocked.append({**item, "reason": t.get("reason") or "경로 안전성 위반"})
            continue
        wanted.add(dest or numbered or legacy)
        recorded = ledger.get(t["gen_id"])
        if dest_state == "saved" and (t["gen_id"] not in attributed or not recorded or Path(recorded) != dest):
            found.append((t["gen_id"], str(dest)))  # 폴더에는 있는데 대장에 없다(다른 PC 가 저장)
        elif dest_state == "missing" and recorded and not _shared_path(Path(recorded).parent):
            lost.append(t["gen_id"])  # 대장에는 있는데 폴더에 없다(손으로 지웠거나 옮겨짐)
        if dest_state == "missing":
            to_add.append(item)
        elif dest_state == "conflict":
            blocked_ids.add(t["gen_id"])
            blocked.append({**item, "reason": _DEST_CONFLICT})
        else:
            same += 1
    # 저장 대장을 실제 폴더에 맞춘다 — 탭을 열 때의 빠른 표시(대장만 봄)가 비교 한 번으로 정확해진다.
    for gen_id, dest_path in found:
        repo_manage.record_export(gen_id, dest_path, project_id, observed=True)
    repo_manage.forget_exports(lost, project_id)  # 경로는 옛 저장 자리로 남는다 — 컷 폴더가 바뀐 것이면 파일이 거기 그대로 있다
    # 이 PC 가 **이 프로젝트를 위해 바로 그 자리에 저장했다고 적어 둔** 파일만 '우리 파일(extra)'이 될 수 있다 — 각인에는 프로젝트가 없어서,
    # 각인·이름만 보면 같은 폴더에 있는 다른 프로젝트의 파일까지 옮긴다(2026-09-21 실측 A6). 증거 = (gen_id, 정확한 경로):
    #  · 지금 자리 = 대장 final_export(대상에서 빠진 생성물의 파일)  · 옛 자리 = final_export_old(컷 폴더가 바뀐 생성물 — 대장은 생성물당
    #    한 줄이라 다시 저장하면 경로가 덮어써진다). 렌더 폴더 밖 경로는 훑지도 확인하지도 지우지도 않는다(폴더를 되돌릴 수 있다).
    # 같은 렌더 폴더를 다른 프로젝트도 쓰면 정리 후보를 아예 내지 않는다 — 그 프로젝트로 옮겨 간 생성물의 **지금 파일**이
    # 이 프로젝트의 대장 증거(같은 gen_id·같은 경로)를 그대로 통과한다(코덱스 P1, 2026-09-21). 저장(to_add)은 그대로 된다.
    sharing = project_folders.projects_sharing_root(project_id)
    now_places, old_rows = repo_manage.export_places(project_id)
    old_places = [(raw, old) for raw, old in ((raw, Path(raw)) for _, raw in old_rows) if old.is_relative_to(root)]
    ours: dict[Path, set[str]] = {}
    for gen_id, raw in [*now_places, *old_rows]:
        place = Path(raw)
        if place.is_relative_to(root):
            ours.setdefault(place, set()).add(gen_id)
    folders = {dest.parent for dest in protected} | {place.parent for place in ours}
    extra: list[dict] = []
    unknown = 0
    listed: dict[Path, set[str]] = {}  # 실제로 열거에 성공한 폴더 → 그 안의 이름(소문자)
    for folder in sorted(folders):
        if (not folder.is_relative_to(root) or _shared_path(folder.relative_to(root))
                or not folder.is_dir() or folder.resolve() != folder):
            continue
        names = listed.setdefault(folder, set())
        for child in folder.iterdir():
            names.add(child.name.casefold())
            if not child.is_file() or child in protected or child.name.endswith(".part"):
                continue
            # 저장본의 이름은 세 꼴이다: v2 `…<컷 경로>_<share|fin>_<작업자>_<번호>` · §6 번호 이름 `<컷 경로>_<share|fin>_<번호>`(둘 다 이름에
            # gen 이 없다) · 옛 이름 `<컷>_<gen 12자>`. 다빈치 파일(`…_davinci_…`)·작업물(`…_work_…`)은 저장본이 아니다 — 여기서
            # '우리 파일'이 될 수 없다(대장에도 없다). 꼴 판정은 export_names.saved_shape 한 곳(v2 로 읽히면 그 종류가 정한다).
            parsed = export_names.parse_numbered(child.name)
            cut_rel = folder.relative_to(root).as_posix()
            token = export_names.parse_v2(child.name, cut_rel)
            numbered = export_names.saved_shape(child.name, cut_rel) and (
                token[0] == "fin" if token else parsed is not None and parsed[1] == "fin")
            prefix = child.stem.rsplit("_", 1)[-1] if parsed is None and "_" in child.stem else ""
            # 각인은 이 PC 의 대장이 그 자리를 기억하는 파일만 읽는다 — 대장에 없는 파일은 어차피 '우리 파일'이 될 수 없다.
            stamp = file_stamp.read_stamp(child) if (numbered or len(prefix) == 12) and child in ours else {}
            stamped = file_stamp.gen_id_of(stamp)
            named = numbered or bool(stamped and stamped[:12] == prefix)
            if not sharing and stamped and named and stamp.get(file_stamp.KEY_HUB) == file_stamp.HUB_TAG and stamped not in blocked_ids and stamped in ours.get(child, ()):
                extra.append({"gen_id": stamped, "kind": "final",
                              "folder_path": folder.relative_to(root).as_posix(), "filename": child.name, "_path": child})
            else:
                unknown += 1
    # 옛 저장 자리를 잊는 조건 = **그 폴더를 열거했는데 그 이름이 없었다**. is_file() 의 False 는 NAS 순간 단절·권한 오류일 수도 있어
    # 근거로 쓰지 않는다(코덱스 P1 — 파이썬 3.14 는 모든 OSError 를 False 로 삼킨다). 폴더가 안 보이면 단서를 그대로 둔다.
    repo_manage.drop_old_exports([raw for raw, old in old_places if old.parent in listed and old.name.casefold() not in listed[old.parent]])
    # 이름은 넣지 않는다 — 이 사용자에게 안 보이는 프로젝트일 수 있다(코덱스 P2). 어느 프로젝트인지는 관리자가 렌더 폴더 설정에서 본다.
    cleanup_blocked = f"같은 렌더 폴더를 쓰는 다른 프로젝트가 {len(sharing)}개 있어 폴더에 남은 파일은 정리하지 않습니다(어느 파일이 어느 프로젝트의 것인지 가릴 수 없습니다)" if sharing else None
    return {"shared_supported": True, "final_only": True, "to_add": to_add, "extra": extra, "blocked": blocked, "same": same, "unknown": unknown,
            "cleanup_blocked": cleanup_blocked, "_root": root}


def _render_for_sync(project_id: str) -> Path:
    state = project_folders.render_root_state(project_id)
    if state.get("error"):
        raise HTTPException(status_code=400, detail=state["error"])
    if not state.get("render_path"):
        raise HTTPException(status_code=400, detail="렌더 폴더가 연결되지 않았습니다")
    return Path(state["render_path"])


def _public_scan(scan: dict) -> dict:
    return {**{k: v for k, v in scan.items() if not k.startswith("_")}, "extra": [{k: v for k, v in e.items() if not k.startswith("_")} for e in scan["extra"]]}


@router.get("/save-finals/compare")
def save_finals_compare(project_id: str, request: Request):
    """비교 — 읽기만 한다(설계: docs/EXPORT_SYNC_DESIGN.md). 로컬 전용(_LOCAL_EXACT) — 디스크는 이 PC 의 것.
    최종 비교는 편집 저장 또는 관리 권한."""
    _require_export(export_permissions(request, project_id), "compare")
    return _public_scan(_save_finals_scan(project_id, _render_for_sync(project_id)))


# ── 미러 — 폴더를 프로그램과 똑같이 맞춘다(이 앱에서 NAS 의 파일을 없애는 유일한 동작) ─────────────
_MIRROR_QUARANTINE = "_mvhub_removed"   # 정리된 파일이 가는 곳 — 지우지 않는다. 되돌리기 = 제자리로 옮기기
_MIRROR_LOCK_DIR = "_mvhub_sync"
_MIRROR_MIN_AGE_SEC = 10 * 60            # 방금 쓰인 파일은 옮기지 않는다 — 다른 PC 가 막 저장한 파일을 낡은 판단으로 치우지 않게


class MirrorIn(BaseModel):
    # 사용자가 확인 창에서 본 '정리될 파일' 그대로 — 서버는 이것과 지금 다시 훑은 결과의 **교집합**만 옮긴다(안 보여 준 파일은 절대 안 옮긴다).
    confirm: list[dict] = Field(default_factory=list, max_length=5000)
    allow_many: bool = False  # 정리 비율이 비정상적으로 클 때 한 번 더 받은 확인


def _nas_lock_path(root: Path, project_id: str) -> Path:
    return root / _MIRROR_LOCK_DIR / (hashlib.sha1(project_id.encode("utf-8")).hexdigest()[:16] + ".lock")


def _nas_lock_acquire(root: Path, project_id: str) -> tuple[Path, str]:
    """여러 PC 가 같은 렌더 폴더를 동시에 미러하지 못하게 NAS 에 잠금 파일을 둔다(O_EXCL — 먼저 만든 쪽이 이긴다).
    프로세스 안의 `_save_finals_lock` 은 다른 PC 를 못 막는다. 저장(업데이트)은 아무것도 없애지 않으므로 이 잠금을 잡지 않는다.
    ★오래된 잠금을 **자동으로 넘겨받지 않는다** — 큰 프로젝트의 미러(다운로드·각인·NAS 지연)는 얼마든지 오래 걸리고,
    살아 있는 미러의 잠금을 죽은 것으로 보고 지우면 두 PC 가 동시에 정리한다(코덱스 P0). 죽은 잠금은 사람이 지운다."""
    lock = _nas_lock_path(root, project_id)
    token = uuid.uuid4().hex
    try:
        lock.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        age_min = int(max(0, time.time() - lock.stat().st_mtime) // 60) if lock.exists() else 0
        hint = f" {age_min}분째 잡혀 있습니다 — 정리 중인 PC 가 없는 게 확실하면 렌더 폴더의 {_MIRROR_LOCK_DIR}/{lock.name} 을 지우세요." if age_min >= 15 else ""
        raise HTTPException(status_code=409, detail="다른 PC 가 이 프로젝트의 렌더 폴더를 정리하는 중입니다. 잠시 뒤 다시 시도하세요." + hint)
    except OSError as exc:
        raise HTTPException(status_code=503, detail=f"렌더 폴더에 잠금 파일을 만들지 못했습니다: {exc}")
    with os.fdopen(fd, "w", encoding="ascii") as handle:
        handle.write(token)
    return lock, token


def _nas_lock_release(lock: Path, token: str) -> None:
    """내가 만든 잠금일 때만 지운다 — 누가 손으로 지우고 다른 PC 가 새로 잡았다면 그 잠금을 건드리지 않는다."""
    try:
        if lock.read_text(encoding="ascii").strip() == token:
            lock.unlink(missing_ok=True)
    except OSError:
        pass


def _mirror_move(scan: dict, confirm: list[dict], allow_many: bool) -> dict:
    """확인받은 것 ∩ 지금도 남은 것 ∩ 충분히 오래된 것만 격리 폴더로 옮긴다."""
    root: Path = scan["_root"]
    confirmed = {(str(c.get("folder_path") or ""), str(c.get("filename") or "")) for c in confirm}
    now = time.time()
    chosen, recent = [], 0
    for e in scan["extra"]:
        if e.get("kind", "final") != "final" or _shared_path(Path(e["folder_path"])):
            continue
        if (e["folder_path"], e["filename"]) not in confirmed:
            continue
        if now - e["_path"].stat().st_mtime < _MIRROR_MIN_AGE_SEC:
            recent += 1
            continue
        chosen.append(e)
    # 원하는 집합이 비어 보여서 전부 치우는 것이 최악의 사고다 — 남는 것보다 치우는 게 많으면 한 번 더 확인받는다.
    if len(chosen) > 5 and len(chosen) > scan["same"] and not allow_many:
        raise HTTPException(status_code=409, detail=f"정리할 파일({len(chosen)}개)이 남는 파일({scan['same']}개)보다 많습니다. 비교 결과를 다시 확인한 뒤 진행하세요")
    moved: list[dict] = []
    errors: list[dict] = []
    bucket = None
    for e in chosen:
        try:
            if bucket is None:
                bucket = root / _MIRROR_QUARANTINE / (time.strftime("%Y-%m-%d_%H%M%S") + "_" + uuid.uuid4().hex[:8])  # 실행마다 고유 — 덮어쓰지 않는다
            target = safe_join(bucket, str(Path(e["folder_path"]) / e["filename"]))
            if target is None:
                raise OSError("격리 경로 안전성 위반")
            # 훑은 뒤 그 자리의 파일이 바뀌었을 수 있다(잠금을 모르는 구버전 앱·mtime 을 보존하는 복사) — 옮기기 직전에 각인 전체를 다시 확인한다(코덱스 P0).
            stamp = file_stamp.read_stamp(e["_path"])
            if file_stamp.gen_id_of(stamp) != e["gen_id"] or stamp.get(file_stamp.KEY_HUB) != file_stamp.HUB_TAG:
                errors.append({"gen_id": e["gen_id"], "reason": "옮기지 않음: 비교한 뒤 파일이 바뀌었습니다"})
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(e["_path"], target)  # 같은 볼륨 안의 이름 바꾸기 — 중간 상태가 없다(볼륨이 다르면 실패하고 원본은 그대로)
            # 위 확인과 이름 바꾸기 사이에도 틈이 있다(잠금을 모르는 구버전 앱) — **실제로 옮겨진 파일**을 한 번 더 읽어,
            # 다른 파일이 딸려 왔으면 제자리로 돌려놓는다. 그 사이 제자리에 새 파일이 생겼으면 덮지 않고 격리 폴더에 둔 채 알린다.
            after = file_stamp.read_stamp(target)
            if file_stamp.gen_id_of(after) != e["gen_id"]:
                if not e["_path"].exists():
                    os.replace(target, e["_path"])
                    errors.append({"gen_id": e["gen_id"], "reason": "옮기지 않음: 옮기는 순간 파일이 바뀌어 제자리로 돌려놓았습니다"})
                else:
                    errors.append({"gen_id": e["gen_id"], "reason": f"확인 필요: 옮기는 순간 파일이 바뀌었습니다 — 격리 폴더의 {e['filename']} 을 확인하세요"})
                    moved.append({"folder_path": e["folder_path"], "filename": e["filename"]})
                continue
            moved.append({"folder_path": e["folder_path"], "filename": e["filename"]})
        except OSError as exc:
            errors.append({"gen_id": e["gen_id"], "reason": f"옮기지 못함: {exc}"})
    return {"moved": moved, "skipped_recent": recent, "errors": errors, "quarantine": bucket.relative_to(root).as_posix() if bucket and moved else None}


@router.post("/save-finals/mirror")
async def save_finals_mirror(project_id: str, body: MirrorIn, request: Request):
    """미러 — ①없는 최종만 저장 ②폴더에만 남은 우리 파일을 격리 폴더로 옮긴다. 로컬 전용(_LOCAL_EXACT).
    낡은 비교로 실행하지 않는다: 저장이 끝난 뒤 **다시 훑고**, 그 결과와 사용자가 확인한 목록의 교집합만 옮긴다."""
    async with _save_finals_lock(project_id):
        access = await asyncio.to_thread(_export_access, request, project_id, "mirror")
        render = await asyncio.to_thread(_render_for_sync, project_id)
        # render.resolve() 는 NAS 왕복 — 인자로 두면 이벤트 루프에서 먼저 돈다(L2-3)
        lock, token = await to_thread_non_abandon(lambda: _nas_lock_acquire(render.resolve(), project_id))
        try:
            first = await to_thread_non_abandon(_save_finals_scan, project_id, render)
            # 정리가 남는 것보다 많으면 **저장하기 전에** 되묻는다(저장 뒤에 물으면 결과가 반쪽이 된다).
            confirmed = {(str(c.get("folder_path") or ""), str(c.get("filename") or "")) for c in body.confirm}
            asked = sum((e["folder_path"], e["filename"]) in confirmed for e in first["extra"])
            if asked > 5 and asked > first["same"] + len(first["to_add"]) and not body.allow_many:
                raise HTTPException(status_code=409, detail=f"정리할 파일({asked}개)이 남는 파일({first['same'] + len(first['to_add'])}개)보다 많습니다. 비교 결과를 다시 확인한 뒤 진행하세요")
            run = _progress_start(project_id, "mirror", access)
            try:
                saved = await _save_finals_locked(project_id, request, render, None, "final", run)
                _progress_tally(run, saved)
            finally:
                _progress_end(run)
            if _cancelled(run):
                # 취소 — 저장한 것까지만 두고 **정리는 시작하지 않는다**(파일을 옮기기 시작하면 중간에 멈출 수 없다).
                result = {"moved": [], "skipped_recent": 0, "quarantine": None,
                          "errors": [{"gen_id": "(미러)", "reason": "취소되어 정리하지 않았습니다 — 다시 비교하세요"}]}
                log_event(_manage_log, "save_finals_mirror_cancelled", project_id=project_id, saved=saved["saved"])
                return {**saved, "errors": [*saved["errors"], *result["errors"]], "moved": [],
                        "skipped_recent": 0, "quarantine": None, "cancelled": True}
            try:
                scan = await to_thread_non_abandon(_save_finals_scan, project_id, render)
                result = await to_thread_non_abandon(_mirror_move, scan, body.confirm, body.allow_many)
            except (HTTPException, OSError) as exc:  # OSError = NAS 가 훑는 도중 끊김 등
                if isinstance(exc, HTTPException) and exc.status_code == 409 and saved["saved"] == 0:
                    raise  # 아직 아무것도 안 바꿨다 — 재확인 요청(정리가 너무 많음)을 그대로 돌려준다
                # 저장은 이미 끝났다 — 결과를 잃지 않고 정리만 하지 않는다(코덱스 P1)
                why = exc.detail if isinstance(exc, HTTPException) else exc
                result = {"moved": [], "skipped_recent": 0, "quarantine": None, "errors": [{"gen_id": "(미러)", "reason": f"정리하지 않음: {why} — 다시 비교하세요"}]}
        finally:
            await to_thread_non_abandon(_nas_lock_release, lock, token)
    log_event(_manage_log, "save_finals_mirror", project_id=project_id, saved=saved["saved"], moved=len(result["moved"]), errors=len(saved["errors"]) + len(result["errors"]))
    return {**saved, "errors": [*saved["errors"], *result["errors"]], "moved": result["moved"], "skipped_recent": result["skipped_recent"], "quarantine": result["quarantine"]}


class SaveFinalsCancelIn(BaseModel):
    run: int  # 진행률 조회가 준 실행 세대 — 끝난 저장에 늦게 도착한 취소가 다음 저장을 죽이지 않게(코덱스 P1)


def _worker_export_session():
    with active_account.transition_lock:
        identity = (active_account.account_key(), _proxy._connection_pair())
        return {"epoch": active_account.account_epoch(), "identity": hashlib.sha256(repr(identity).encode()).digest()}


_EDIT_EXPORT_SECRET = os.urandom(32)


def _edit_export_session(request: Request, project_id: str, worker_session: dict, targets: str) -> str:
    # 성공한 키와 생성물 ID만 본문에 넣고 계정·연결은 서명에만 쓴다.
    account = (getattr(request.state, "account", None) or {}).get("email")
    identity = (project_id, account, worker_session, targets)
    return hmac.digest(_EDIT_EXPORT_SECRET, repr(identity).encode(), "sha256").hex() + "." + targets


def _export_access(request, pid, kind, edit_session=None):
    def session_or_none():
        # 편집 직후에는 직접 모드도 파일 확정 직전까지 계정 전환을 검사한다.
        return _worker_export_session() if edit_session is not None or (not AUTH_ENABLED and _proxy.proxying()) else None

    session = session_or_none()
    permissions = export_permissions(request, pid)
    _require_export(permissions, kind)
    edit_ids = None
    if edit_session is not None:
        targets = edit_session.partition(".")[2]
        expected = _edit_export_session(request, pid, session, targets)
        if not hmac.compare_digest(edit_session.encode(), expected.encode()):
            raise HTTPException(409, "계정이나 공유 서버가 바뀌었습니다. 다시 확인해 주세요")
        edit_ids = json.loads(targets)
    if session != session_or_none():
        raise HTTPException(403, "계정이나 공유 서버가 바뀌었습니다. 다시 확인해 주세요")
    return {"session": session, "permissions": permissions, "edit_ids": edit_ids} if session else None


async def _progress_permissions(request, pid):
    run = _SAVE_PROGRESS.get(pid)
    if not AUTH_ENABLED and run and run.get("_access"):
        permissions = run["_access"]["permissions"]
        if run["_access"]["session"] != await asyncio.to_thread(_worker_export_session):
            raise HTTPException(403, "계정이나 공유 서버가 바뀌었습니다. 다시 확인해 주세요")
    else:
        permissions = await asyncio.to_thread(export_permissions, request, pid)
    if run is not _SAVE_PROGRESS.get(pid):
        raise HTTPException(409, "저장 작업이 바뀌었습니다")
    return permissions


@router.get("/save-finals/progress")
async def save_finals_progress(project_id: str, request: Request):
    """지금 이 프로젝트의 저장이 어디까지 갔나 — 로컬 전용(저장이 이 PC 에서 돈다).
    저장은 프로젝트당 한 번만 돌아서(`_save_finals_lock`) 작업 id 없이 기록 하나면 된다.
    ★async 로 둔다 — 동기 라우트는 워커 스레드에서 돌아 카운터 갱신과 겹쳐 읽을 수 있다(코덱스)."""
    permissions = await _progress_permissions(request, project_id)
    progress = _progress_view(project_id)
    _require_export(permissions, progress["kind"] if progress else "final")
    return {"progress": progress}


@router.post("/save-finals/cancel")
async def save_finals_cancel(project_id: str, body: SaveFinalsCancelIn, request: Request):
    """지금 도는 저장을 멈춘다 — 받던 파일 하나는 끝내고 그다음을 시작하지 않는다.
    이미 저장된 것은 그대로 둔다(저장은 더하기만 한다 — 다시 누르면 이어서 한다)."""
    permissions = await _progress_permissions(request, project_id)
    run = _SAVE_PROGRESS.get(project_id)
    _require_export(permissions, run["kind"] if run else "final")
    if run is None or run["run"] != body.run or not run["running"]:
        return {"ok": False, "reason": "이미 끝났거나 다른 저장입니다"}
    run["cancelled"] = True
    log_event(_manage_log, "save_finals_cancel", project_id=project_id, run=body.run, done=run["done"])
    return {"ok": True}


class SaveFinalsRevealIn(BaseModel):
    model_config = {"extra": "forbid"}
    project_id: str = Field(min_length=1, max_length=200)
    gen_id: str = Field(min_length=1, max_length=200)


@router.post("/save-finals/reveal")
def reveal_saved_final(body: SaveFinalsRevealIn, request: Request):
    with _local_reveal(request, body.project_id):
        _require_export(export_permissions(request, body.project_id), "final")
        ids = [body.gen_id]
        record = repo_manage.export_records(ids, project_id=body.project_id).get(body.gen_id)
        if record is None:
            legacy = repo_manage.export_records(ids, project_id=body.project_id, allow_unattributed=True).get(body.gen_id)
            if legacy and any(
                item["gen_id"] == body.gen_id
                for kind in ("final", "shared") for item in _save_finals_facts(body.project_id, kind)[0]
            ):
                record = legacy
        if record is None:
            raise HTTPException(404, "저장 기록을 찾을 수 없습니다")
        root = project_folders.render_root_state(body.project_id).get("render_path")
        if not root:
            raise HTTPException(404, "저장했던 폴더가 없습니다")
        render = Path(root)
        dest = Path(record[0])
        if not dest.is_relative_to(render) or dest == render or ".." in dest.parts:
            raise HTTPException(400, "연결된 Render 폴더 밖의 위치는 열 수 없습니다")
        target = safe_join(render, dest.relative_to(render))
        if target is None or target == render:
            raise HTTPException(400, "연결된 Render 폴더 밖의 위치는 열 수 없습니다")
        if not target.parent.is_dir():
            raise HTTPException(404, "저장했던 폴더가 없습니다")
        try:
            project_folders.reveal_in_explorer(target if target.is_file() else target.parent)
        except FileNotFoundError as exc:
            raise OSError("탐색기를 실행할 수 없습니다") from exc
    return {"ok": True}


def _export_presence(render: Optional[Path], paths: list[Path]) -> dict[Path, bool]:
    if render is None:
        return {}
    folders: dict[Path, list[Path]] = {}
    for path in paths:
        if path.is_relative_to(render) and ".." not in path.parts and path != render:
            folders.setdefault(path.parent, []).append(path)
    presence = {}
    for folder, files in folders.items():
        root_was_online = False
        for retry in (False, True):
            try:
                if not folder.resolve().is_relative_to(render):
                    break
                with os.scandir(folder) as entries:
                    names = {entry.name.casefold() for entry in entries if entry.is_file(follow_symlinks=False)}
            except FileNotFoundError:
                # NAS 연결이 끊기면 하위 폴더도 없는 것처럼 보인다.
                try:
                    root_online = render.is_dir()
                except OSError:
                    root_online = False
                if not retry:
                    root_was_online = root_online
                    continue
                if root_was_online and root_online:
                    presence.update(dict.fromkeys(files, False))
            except OSError:
                pass
            else:
                for path in files:
                    found = path.name.casefold() in names
                    if found or not retry:
                        presence[path] = found
            break
    return presence


@router.get("/save-finals")
def save_finals_status(project_id: str, request: Request):
    """저장 대상(최종·공유) 미리보기 + 저장 이력(대장). 읽기 전용 — 다운로드/복사 없음.
    saved는 이 PC 대장의 저장 기록, missing은 폴더 목록에서 확인한 누락이다. 비교만 대장을 보정한다."""
    _require_project_read(request, project_id)
    try:
        state = project_folders.render_root_state(project_id)
    except OSError:
        state = {"render_path": "", "error": "렌더 폴더에 접근할 수 없습니다"}
    render_path = state.get("render_path") or ""
    render = Path(render_path) if render_path else None  # render_root_state가 이미 해석한 경로
    facts, server_outdated, login_required = [], False, False
    try:
        facts, server_outdated = _save_finals_facts(project_id)
        permissions = export_permissions(request, project_id) if not server_outdated else None
    except HTTPException as exc:
        if exc.status_code != 401 or AUTH_ENABLED:
            raise
        login_required = True
        permissions = None
    shared_supported, shared_error = not (server_outdated or login_required), None
    if not server_outdated and not login_required:
        # 공유 쪽 조회가 실패해도 최종 저장 화면은 그대로 떠야 한다(새 기능의 장애가 기존 기능을 막지 않게 — 코덱스 P1).
        try:
            shared_facts, shared_outdated = _save_finals_facts(project_id, "shared")
            shared_supported = not shared_outdated  # 구서버면 공유 저장만 끈다(최종 저장은 그대로)
            facts = [*facts, *shared_facts]
        except HTTPException as e:
            shared_supported, shared_error = False, str(e.detail)
            login_required = e.status_code == 401
    from ..services import share_commands
    try:
        edit_supported = not (login_required or server_outdated) and (
            not _proxy.proxying() or share_commands.supported(_proxy, edit=True))
        edit_error = None
    except HTTPException as exc:
        login_required = exc.status_code == 401
        edit_supported, edit_error = False, "공유 서버 연결을 확인해 주세요"
    if login_required:
        permissions = {"manage": False, "final": False, "edit": False}
        edit_error = "공유 서버 로그인이 필요합니다"
    target_ids = {t["gen_id"] for t in facts}
    ledger = repo_manage.export_records(target_ids, project_id=project_id, allow_unattributed=True)
    past = []
    if shared_supported and not login_required:
        past = [e for e in repo_manage.list_exports(project_id, limit=-1) if e["gen_id"] not in target_ids]
    history = past[:20]
    check = [Path(e["dest_path"]) for e in history]
    targets: list[dict] = []
    for t in facts:
        reason = t.get("reason")
        filename = t.get("filename") or ""  # 옛 이름(`<컷>_<gen 12자>`) — 옛 저장본을 알아보는 데만 쓴다
        saved, saved_at, shown = False, None, ""
        # 저장 불가 사유를 미리 알려 헛클릭 방지(POST 와 같은 판정 순서).
        if not reason:
            if render is None:
                if state.get("error") and t["gen_id"] in ledger:
                    recorded, saved_at = ledger[t["gen_id"]]
                    saved, shown = True, Path(recorded).name
                else:
                    reason = "렌더 폴더 미연결"
            else:
                dest = project_folders.ledger_dest(
                    render, project_folders.export_folder(t.get("folder_path") or "", t.get("kind")), filename
                )
                if dest is None:
                    reason = "경로 안전성 위반"
                else:
                    # 대장이 적어 둔 자리가 이 대상의 목적지 폴더이고, 이름이 옛 이름이거나 이 컷·종류의 번호 이름이면 저장된 것이다.
                    # 번호 이름은 저장할 때 정해지므로(장부는 NAS 에 있다 — 여기서는 읽지 않는다) 대장의 이름으로만 안다.
                    recorded, recorded_at = ledger.get(t["gen_id"], ("", None))
                    kept = Path(recorded) if recorded else None
                    numbered = export_names.parse_numbered(kept.name) if kept is not None and kept.parent == dest.parent else None
                    token = export_names.TOKENS.get(t.get("kind") or "final")
                    newer = export_names.parse_v2_saved(kept.name, t.get("folder_path") or "") if kept is not None and kept.parent == dest.parent else None
                    saved = kept is not None and (kept == dest or (
                        numbered is not None and numbered[1] == token
                        and numbered[0].casefold() == export_names.name_base(t.get("folder_path") or "").casefold()
                    ) or (newer is not None and newer[0] == token))  # v2 이름(§7)도 이 컷·종류의 것이면 저장된 것
                    saved_at = recorded_at if saved else None
                    if saved and kept is not None:
                        shown = kept.name
                        check.append(kept)
        targets.append(
            {
                "gen_id": t["gen_id"],
                "job_id": t.get("job_id"),
                "kind": t.get("kind") or "final",
                "folder_path": t.get("folder_path"),
                "media_type": t.get("media_type"),  # 이름이 아직 없는 대상의 종류(영상·이미지) 표시용
                "filename": shown,  # 실제로 저장된 이름. 아직 저장 전이면 "" — 번호 이름은 저장할 때 정해진다
                "saved": saved,
                "saved_at": saved_at,  # 대장의 저장 시각(UTC) — 표의 '저장한 때'
                "reason": reason,  # None=저장 가능, 값 있으면 저장 불가 사유
            }
        )
    presence = _export_presence(render, check)
    for t in targets:
        exists = presence.get(Path(ledger[t["gen_id"]][0])) if t["saved"] else None
        if t["saved"]:
            t["exists"] = exists
        t["missing"] = exists is False
    for entry in history:
        entry["exists"] = presence.get(Path(entry["dest_path"]))
    return {
        "edit_supported": edit_supported,
        "edit_error": edit_error,
        "render_path": render_path,
        "error": state.get("error"),
        "server_outdated": server_outdated,
        "login_required": login_required,
        "permissions": permissions,
        "shared_supported": shared_supported,
        "shared_error": shared_error,  # 구서버가 아닌 이유로 공유 목록을 못 읽었을 때의 사유
        "targets": targets,
        "history": history,
        "history_remaining": len(past) - len(history),
    }


_DEST_CONFLICT = "같은 이름의 다른 파일이 있습니다(덮어쓰지 않음)"


def _dest_state(dest: Path, gen_id: str, ledger: dict[str, str]) -> str:
    """목적지 파일의 상태 — missing | saved | conflict.

    파일 이름에는 gen_id 앞 12자만 들어가므로 이름이 같다고 같은 생성물은 아니다(코덱스 P0). 그래서:
    · 이 PC 의 대장이 같은 경로를 기억하면 saved(가장 싸다 — NAS 의 영상에 ffmpeg 를 돌리지 않는다).
    · 아니면 각인을 읽는다. 각인의 gen_id 가 **다른 생성물**이면 conflict — 건너뛰지도 덮어쓰지도 않고 알린다.
    · 각인이 없거나 못 읽으면 종전처럼 saved 로 본다(각인 이전에 저장된 파일·다른 PC 가 저장한 파일이 전부
      '충돌'로 뒤집히지 않게). 미러처럼 파일을 옮기는 동작은 이 느슨한 판정을 쓰지 않는다."""
    if not dest.exists():
        return "missing"
    recorded = ledger.get(gen_id)
    if recorded and Path(recorded) == dest:
        return "saved"
    stamped = file_stamp.gen_id_of(file_stamp.read_stamp(dest))
    return "conflict" if stamped and stamped != gen_id else "saved"


# ── 번호 이름(2026-10-08) — <폴더 마디>_<share|fin>_<번호>. 번호의 권위는 렌더 폴더의 장부(services/export_names.py) ──
def _numbered_state(dest: Path, gen_id: str, ledger: dict[str, str], book: export_names.NameBook) -> str:
    """번호 이름 파일의 상태 — missing | saved | conflict.

    번호 이름에는 생성물이 들어 있지 않다. 그래서 '그 이름의 파일이 있다'만으로는 인정하지 않고 증거를 본다:
    이 PC 의 대장이 같은 경로를 기억한다 · 장부가 이 생성물의 이름이라 하고 확정 표식도 있다 · 각인이 우리 것이고 이 생성물이다.
    증거가 없으면 conflict — 옛 이름(_dest_state)의 '각인이 없으면 저장된 것으로 본다'를 번호 이름에 넓히지 않는다(코덱스 P0)."""
    if not dest.exists():
        return "missing"
    try:
        if not dest.is_file() or dest.stat().st_size == 0:
            return "conflict"
    except OSError:
        return "conflict"
    recorded = ledger.get(gen_id)
    if recorded and Path(recorded) == dest:
        return "saved"
    if book.name_of(gen_id) == dest.name and book.is_done(gen_id):
        return "saved"
    stamp = file_stamp.read_stamp(dest)
    if file_stamp.gen_id_of(stamp) == gen_id and stamp.get(file_stamp.KEY_HUB) == file_stamp.HUB_TAG:
        return "saved"
    return "conflict"


def _has_bytes(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _locate_export(
    render: Path, kind: str, folder_path: str, legacy_name: str, gen_id: str, ledger: dict[str, str], books: export_names.Books,
    ident: Optional[export_names.Ident] = None,
) -> tuple[str, Optional[Path], Optional[Path], Optional[Path], tuple[Path, ...]]:
    """대상 1건이 이미 저장돼 있나 — (missing|saved|conflict|unsafe, 그 파일, 옛 이름 자리, 새로 저장할 번호 이름 자리, 지킬 자리들).
    저장과 비교가 같이 쓴다. 어느 장부든 조회만 하고 번호를 만들지 않는다.

    이미 저장된 파일이 있을 수 있는 자리 — **모두의 '저장됨'을 먼저 본다**(하나라도 저장돼 있으면 그것이고 새로 배정하지
    않는다. 옛 이름으로 저장된 파일은 그대로 둔다, Jay 2026-10-08·10-13):
      ① v2 이름(§7 — 장부 v2 에 이 생성물의 배정이 있을 때)  ② §6 번호 이름(옛 장부에 이 생성물의 이름이 있을 때)
      ③ **이 PC 의 대장이 이 생성물을 이 종류의 목적지 폴더에 저장했다고 기억하는 자리** — 이름 꼴을 따지지 않는다. 장부를 잃었거나
         서버가 옛 판이라 v2 재료를 못 받았어도 지금 대상의 파일이다. 이 자리를 놓치면 그 파일이 '새로 저장할 것'이자 '폴더에만
         남은 것'으로 넘어가 미러가 치운다(Codex 코드 리뷰 P1 — 10-08·10-13)
      ④ 같은 생성물이 **예전 번호**로 확정해 둔 v2 파일(장부 v2 의 `r` 로 지금 번호에 이어진 번호 — 그 번호의 확정 표식이 증거)
      ⑤ 옛 이름 `<컷>_<gen 12자>`
    어느 것도 아닌데 새로 저장할 자리(이름 재료가 있거나 v2 배정이 이미 있으면 v2, 아니면 §6)에 다른 파일이 있으면 conflict.
    옛 자리의 남의 파일은 막지 않는다(새 저장은 번호 이름으로 간다)."""
    folder = project_folders.export_folder(folder_path, kind)
    legacy = project_folders.safe_dest(render, folder, legacy_name)
    if legacy is None:
        return "unsafe", None, None, None, ()
    token = export_names.TOKENS.get(kind, "fin")
    bound = _BoundBook2(books.v2(folder_path), ident, token) if ident is not None else None
    name = bound.name_of(gen_id) if bound is not None else None
    newer = project_folders.safe_dest(render, folder, name) if name else None
    book = books.get(folder_path, token)
    name = book.name_of(gen_id)
    numbered = project_folders.safe_dest(render, folder, name) if name else None
    kept = Path(ledger[gen_id]) if ledger.get(gen_id) else None
    held = kept if kept is not None and kept.parent == legacy.parent else None
    target = newer if ident is not None and (ident.named or newer is not None) else numbered
    older = [project_folders.safe_dest(render, folder, old) for old in (bound.older_names() if bound is not None else ())]
    places = tuple(place for place in (newer, numbered, held, *older) if place is not None)
    states: dict[Path, str] = {}
    for place, registry in ((newer, bound), (numbered, book), (held, book)):
        if place is not None and place not in states:
            states[place] = _numbered_state(place, gen_id, ledger, registry)
            if states[place] == "saved":
                return "saved", place, legacy, target, places
    for place in older:
        if place is not None and _has_bytes(place):
            return "saved", place, legacy, target, places
    if _dest_state(legacy, gen_id, ledger) == "saved":
        return "saved", legacy, legacy, target, places
    return ("conflict" if target is not None and states[target] == "conflict" else "missing"), None, legacy, target, places


def _claim_export_name(
    render: Path, kind: str, folder_path: str, legacy_name: str, gen_id: str, books: export_names.Books,
    ident: Optional[export_names.Ident] = None,
) -> tuple[Optional[Path], "export_names.NameBook | _BoundBook2"]:
    """이 생성물의 번호 이름을 장부에서 확보하고 그 목적지를 돌려준다 — **저장 직전에만** 부른다(번호가 여기서 생긴다).
    이름 재료가 있거나 v2 배정이 이미 있으면 v2 이름(§7 — 작업자 줄의 번호), 아니면(옛 서버·첫 배정) §6 이름."""
    folder = project_folders.export_folder(folder_path, kind)
    token = export_names.TOKENS.get(kind, "fin")
    probe = project_folders.safe_dest(render, folder, legacy_name)
    if ident is not None and not ident.named:
        books.v2(folder_path).refresh()  # §6 으로 갈지 정하기 전에 — 읽어 둔 뒤 다른 PC 가 v2 로 배정했을 수 있다(Codex 코드 리뷰)
    if ident is None or not (ident.named or books.v2(folder_path).stem_of(ident)):
        book = books.get(folder_path, token)
        if probe is None:
            return None, book
        name = book.allocate(gen_id, Path(legacy_name).suffix, probe.parent)
        return project_folders.safe_dest(render, folder, name), book
    bound = _BoundBook2(books.v2(folder_path), ident, token)
    if probe is None:
        return None, bound
    # 번호는 종류와 무관한 한 줄이다 — 이 컷의 파일이 놓이는 두 폴더(컷 폴더·shared/)에 이미 있는 번호를 모두 건너뛴다.
    cut = probe.parent.parent if kind == "shared" else probe.parent  # shared/ 는 컷 폴더 바로 아래다(export_folder)
    name = bound.book.allocate(ident, token, Path(legacy_name).suffix, [cut, cut / project_folders.SHARED_SUBFOLDER])
    return project_folders.safe_dest(render, folder, name), bound


def _commit_export(tmp: Path, dest: Path, gen_id: str, ledger: dict[str, str], book: export_names.NameBook) -> str:
    """다 만든 임시 파일을 목적지 이름으로 확정한다(**덮어쓰지 않는다**) — written | saved | conflict.
    그 사이 같은 이름의 파일이 생겼으면 다시 판정한다: 같은 생성물을 다른 PC 가 방금 저장한 것이면 saved, 아니면 conflict."""
    try:
        export_names.commit_new(tmp, dest)
    except FileExistsError:
        for _attempt in range(4):  # 그 PC 의 확정 표식이 곧 따라온다 — 잠깐 기다린다
            book.reload()
            if _numbered_state(dest, gen_id, ledger, book) == "saved":
                return "saved"
            time.sleep(0.5)
        return "conflict"
    try:
        book.mark_done(gen_id)
    except export_names.RegistryError as exc:
        # 파일은 확정됐고 이 PC 는 대장으로 알아본다. 표식이 없으면, 각인을 못 읽는 다른 PC 에서는 '확인할 수 없는 파일'로 보인다.
        _manage_log.warning("번호 이름 확정 표식을 적지 못했습니다: %s (%s)", dest.name, exc)
    return "written"


def _link_export_keys(books: export_names.Books, folder_path: str, ident: export_names.Ident) -> None:
    """이미 저장된 파일을 다시 만났을 때 — 이 PC 가 새로 알게 된 열쇠(나중에 채워진 `job_id` 등)도 같은 v2 배정을 가리키게 적는다.
    안 적으면 그 열쇠만 아는 다른 PC 가 같은 생성물에 새 번호를 준다(Codex 코드 리뷰). 이미 다 적혀 있으면 NAS 에 가지 않고,
    적지 못해도 저장 결과는 그대로다."""
    try:
        books.v2(folder_path).link(ident)
    except export_names.RegistryError as exc:
        _manage_log.warning("이름 장부에 열쇠를 잇지 못했습니다: %s", exc)


def _heal_done_mark(
    books: export_names.Books, kind: str, folder_path: str, gen_id: str, ident: Optional[export_names.Ident], path: Path,
) -> None:
    """'이미 저장됨'으로 다시 만난 번호 이름 파일의 확정 표식이 빠졌으면 채운다(47회차) — 처음 저장 때 표식 쓰기가 실패했을 수
    있다(_commit_export 는 경고만 남긴다). 표식이 없으면 각인을 못 읽는 다른 PC 에서 '같은 이름의 다른 파일'로 막힌다.
    여기 오는 파일은 이미 증거(이 PC 의 대장·각인)로 이 생성물의 것이 확인됐다. 장부가 이 생성물에 준 지금 이름일 때만 적는다."""
    token = export_names.TOKENS.get(kind, "fin")
    registries: list = [_BoundBook2(books.v2(folder_path), ident, token)] if ident is not None else []
    registries.append(books.get(folder_path, token))
    try:
        for registry in registries:
            if registry.name_of(gen_id) == path.name and not registry.is_done(gen_id):
                registry.mark_done(gen_id)
    except export_names.RegistryError as exc:
        _manage_log.warning("번호 이름 확정 표식을 다시 적지 못했습니다: %s (%s)", path.name, exc)


def _unlink_quiet(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


async def _place_export(
    render: Path, project_id: str, kind: str, folder_path: str, legacy_name: str, gen_id: str,
    ledger: dict[str, str], books: export_names.Books, run: Optional[dict], fill, precheck=None,
    ident: Optional[export_names.Ident] = None,
) -> tuple[str, Optional[str]]:
    """대상 1건을 렌더 폴더에 둔다 — ("saved"|"skipped", None) 또는 ("error", 사유). 위임·단독 저장이 같이 쓴다.
    fill(tmp) = 임시 파일을 원본으로 채운다(위임=서버에서 받기, 단독=이 PC 의 원본 복사). precheck() 가 사유를 돌려주면
    번호를 잡기 전에 그만둔다(저장할 수 없는 것이 번호를 차지하지 않게). ident 가 있으면 v2 이름(§7)으로 저장한다."""
    state, path, _legacy, _numbered, _others = await to_thread_non_abandon(  # NAS stat·장부·각인 읽기는 스레드로
        _locate_export, render, kind, folder_path, legacy_name, gen_id, ledger, books, ident
    )
    if state == "unsafe":
        return "error", "경로 안전성 위반(트래버설)"
    if state == "conflict":
        return "error", _DEST_CONFLICT
    if state == "saved":  # 멱등 — 이미 저장됨(사용자가 지웠으면 다시 저장한다 — 자기치유)
        await to_thread_non_abandon(repo_manage.record_export, gen_id, str(path), project_id, observed=True)
        if ident is not None:
            await to_thread_non_abandon(_link_export_keys, books, folder_path, ident)
        await to_thread_non_abandon(_heal_done_mark, books, kind, folder_path, gen_id, ident, path)
        return "skipped", None
    if precheck is not None:
        reason = await precheck()
        if reason:
            return "error", reason
    dest, book = await to_thread_non_abandon(_claim_export_name, render, kind, folder_path, legacy_name, gen_id, books, ident)
    if dest is None:
        return "error", "경로 안전성 위반(트래버설)"
    # 번호를 잡는 사이 다른 PC 가 같은 생성물을 저장했을 수 있다 — 쓰기 전에 한 번 더 본다. 번호를 잡으며 장부를 다시 읽었을 수도
    # 있으므로(다른 PC 가 번호를 이었다) 방금 잡은 자리만이 아니라 모든 자리를 다시 본다(Codex 코드 리뷰).
    again, path, _legacy, _numbered, _others = await to_thread_non_abandon(
        _locate_export, render, kind, folder_path, legacy_name, gen_id, ledger, books, ident
    )
    if again == "conflict":
        return "error", _DEST_CONFLICT
    if again == "saved":
        dest = path
    if again == "missing":
        await to_thread_non_abandon(dest.parent.mkdir, parents=True, exist_ok=True)
        # NAS '같은 폴더'에 .part 로 만들고 이름 바꾸기로 확정 — 중간에 끊겨도 반쪽 파일이 목적지 이름으로 남지 않는다.
        tmp = dest.with_name(dest.name + f".{uuid.uuid4().hex}.part")
        try:
            await fill(tmp)
            await to_thread_non_abandon(
                file_stamp.stamp_file, tmp, file_stamp.tags_for_generation(gen_id), dest.suffix,
                lambda: _cancelled(run),  # [취소]가 영상 각인(ffmpeg) 도중에도 먹게 — 각인만 빠지고 저장은 끝난다
            )
            # 받는 동안(길면 몇 분) 다른 PC 가 이 번호를 다른 번호로 이었거나 같은 생성물을 저장했을 수 있다 — 확정 직전에 이름을
            # 한 번 더 받고 모든 자리를 다시 본다(Codex 코드 리뷰). 이름이 달라졌으면 그 이름으로 확정하고(같은 폴더다), 어느
            # 자리에든 이미 저장돼 있으면(옛 번호 이름의 파일 포함) 받은 것은 버린다.
            latest, book = await to_thread_non_abandon(_claim_export_name, render, kind, folder_path, legacy_name, gen_id, books, ident)
            dest = latest or dest
            again, path, _legacy, _numbered, _others = await to_thread_non_abandon(
                _locate_export, render, kind, folder_path, legacy_name, gen_id, ledger, books, ident
            )
            if again == "saved":
                dest = path
            elif again == "missing":
                if run and run.get("_access") and run["_access"]["session"] != await asyncio.to_thread(_worker_export_session):
                    run["cancelled"] = True
                    return "error", "계정이나 공유 서버가 바뀌었습니다. 다시 확인해 주세요"
                again = await to_thread_non_abandon(_commit_export, tmp, dest, gen_id, ledger, book)
        finally:
            await to_thread_non_abandon(_unlink_quiet, tmp)
        if again == "conflict":
            return "error", _DEST_CONFLICT
    if again == "written":
        await to_thread_non_abandon(repo_manage.record_export, gen_id, str(dest), project_id)
    else:
        await to_thread_non_abandon(repo_manage.record_export, gen_id, str(dest), project_id, observed=True)
    return ("saved" if again == "written" else "skipped"), None


# 프로젝트별 완료본 저장 직렬화(R7 2-E) — 같은 프로젝트 동시 요청이 둘 다 '목적지 없음'을
# 보고 같은 원본을 중복 다운로드·복사한 뒤 둘 다 saved 로 보고하던 경합 제거(후발=skipped).
# refcount 수거(R6 목적지 lock 동일): 대기 취소=refcount 만 감소, 보유 취소=release 후 감소,
# 마지막 사용자가 레지스트리에서 제거. 레지스트리 갱신은 await 없는 동기 구간(단일 루프)만.
# ★단일 프로세스·단일 이벤트 루프 계약 — 다중 워커/타 PC 의 NAS 경합까지는 못 막는다
# (그건 종전처럼 고유 .part+원자 교체+멱등 skip 이 방어선).
# ── 저장 진행률·취소 ────────────────────────────────────────────────────────
# 저장은 프로젝트당 한 번만 돈다(`_save_finals_lock`) → '지금 이 프로젝트의 저장'은 언제나 하나다.
# 그래서 작업 id·시작/조회/취소 수명주기를 만들지 않고 프로젝트별 기록 하나만 둔다.
# `run` 은 실행 세대 — 끝난 저장에 늦게 도착한 취소가 **다음** 저장을 죽이지 않게 한다(코덱스 P1).
# 기록은 메모리에만 있다: 서버를 다시 켜면 사라지고, 프로세스가 여럿이면(지금은 하나) 잠금과
# 마찬가지로 프로세스마다 따로라 지원하지 않는다.
_SAVE_PROGRESS: dict[str, dict] = {}
_SAVE_RUN_SEQ = itertools.count(1)
_SAVE_PROGRESS_KEEP_SEC = 600  # 끝난 기록을 남겨 두는 시간 — 창을 닫았다 열어도 마지막 결과를 보여 준다


def _progress_start(project_id: str, kind: str, access=None) -> dict:
    """★잠금을 잡은 **뒤에** 부른다 — 잠금을 기다리던 다음 요청이 먼저 기록을 덮으면
    앞 실행의 진행 수와 취소가 섞인다(코덱스 P1)."""
    now = time.time()
    # 조회되지 않은 프로젝트의 끝난 기록이 프로세스 수명 동안 쌓이지 않게, 시작할 때 한 번 쓸어낸다(코덱스 P2).
    for other, old in [(k, v) for k, v in _SAVE_PROGRESS.items() if k != project_id]:
        if not old["running"] and now - (old["ended_at"] or 0) > _SAVE_PROGRESS_KEEP_SEC:
            _SAVE_PROGRESS.pop(other, None)
    run = {
        "run": next(_SAVE_RUN_SEQ), "kind": kind, "total": 0, "done": 0,
        "saved": 0, "skipped": 0, "failed": 0, "running": True, "cancelled": False,
        "started_at": now, "ended_at": None,
    }
    if access:
        run["_access"] = access
    _SAVE_PROGRESS[project_id] = run
    return run


def _progress_end(run: dict) -> None:
    run["running"] = False
    run["ended_at"] = time.time()


def _progress_add_total(run: Optional[dict], count: int) -> None:
    """이 종류의 대상 수를 더한다. kind='all' 이면 최종 → 공유 순으로 두 번 더해져 도중에 총수가 는다."""
    if run is not None:
        run["total"] += count


def _progress_begin_item(run: Optional[dict]) -> None:
    """한 건을 **시작할 때** 센다 — `done` 은 '끝난 수'가 아니라 '손댄 수'다(계약).
    순차 처리라 한 번에 하나뿐이라 끝난 수와 최대 1 차이이고, 루프 본문이 `continue` 로 여러 군데서
    빠져나가도 세는 자리가 하나로 남는다(끝난 뒤에 세려면 본문 전체를 감싸 크게 들여써야 한다)."""
    if run is not None:
        run["done"] += 1


def _progress_tally(run: Optional[dict], totals: dict) -> None:
    """한 종류가 끝날 때 합계를 옮긴다(건마다 옮기면 루프 본문 열 군데를 고쳐야 한다)."""
    if run is not None:
        run.update(saved=totals["saved"], skipped=totals["skipped"], failed=len(totals["errors"]))


def _cancelled(run: Optional[dict]) -> bool:
    if run and run.get("_access") and run["_access"]["session"]["epoch"] != active_account.account_epoch():
        run["cancelled"] = True
    return bool(run and run["cancelled"])


def _progress_view(project_id: str) -> Optional[dict]:
    """조회용 사본 — 끝난 지 오래된 기록은 그때 버린다(타이머 없이)."""
    run = _SAVE_PROGRESS.get(project_id)
    if run is None:
        return None
    if not run["running"] and time.time() - (run["ended_at"] or 0) > _SAVE_PROGRESS_KEEP_SEC:
        _SAVE_PROGRESS.pop(project_id, None)
        return None
    return {k: v for k, v in run.items() if k != "_access"}


_SAVE_FINALS_LOCKS: dict[str, tuple[asyncio.Lock, int]] = {}


@contextlib.asynccontextmanager
async def _save_finals_lock(project_id: str):
    entry = _SAVE_FINALS_LOCKS.get(project_id)
    lock = entry[0] if entry else asyncio.Lock()
    users = entry[1] if entry else 0
    _SAVE_FINALS_LOCKS[project_id] = (lock, users + 1)
    acquired = False
    try:
        await lock.acquire()
        acquired = True
        yield
    finally:
        if acquired:
            lock.release()
        current, remaining = _SAVE_FINALS_LOCKS[project_id]
        if remaining <= 1:
            _SAVE_FINALS_LOCKS.pop(project_id, None)
        else:
            _SAVE_FINALS_LOCKS[project_id] = (current, remaining - 1)


def _in_folder(path: Optional[str], folder_path: str) -> bool:
    """path 가 folder_path 자신이거나 그 아래인가(접두 규칙 — generations_query 의 폴더 필터와 동일 의미)."""
    p = clean_folder_path(path) or ""
    return p == folder_path or p.startswith(folder_path + "/")


def _only_in_folder(items: list[dict], folder_path: Optional[str]) -> list[dict]:
    """폴더 우클릭 '최종 경로로 저장'(2026-09-09) — 저장 대상(final_export 판정 그대로)을 그 폴더(하위 포함)로만 좁힌다.
    folder_path 가 없으면 종전대로 프로젝트 전체. 대상 판정·경로·멱등·잠금은 바뀌지 않는다."""
    fp = clean_folder_path(folder_path)
    if not fp and (folder_path or "").strip():
        return []
    if not fp:
        return items
    return [it for it in items if _in_folder(it.get("folder_path"), fp)]


class SaveFinalsSelection(BaseModel):
    model_config = {"extra": "forbid"}
    keys: list[str]
    edit_session: Optional[str] = None


def _export_selection(items: list[dict], folder_path: Optional[str], keys: Optional[set[str]],
                      edit_ids: Optional[dict[str, str]] = None) -> list[dict]:
    items = _only_in_folder(items, folder_path)
    if keys is None:
        return items
    # 같은 키가 서로 다른 최종 두 건을 가리키면 손으로 고른 다른 최종까지 저장하지 않는다.
    matches = {}
    for item in items:
        for key in {item["gen_id"], item.get("job_id")}:
            if key and key in keys:
                if key in matches:
                    raise HTTPException(409, "저장할 생성물 번호가 겹칩니다")
                matches[key] = item["gen_id"]
    selected = {gid for key, gid in matches.items() if edit_ids is None or edit_ids.get(key) == gid}
    return [item for item in items if item["gen_id"] in selected]


@router.post("/save-finals")
async def save_finals(
    project_id: str, request: Request, folder_path: Optional[str] = None,
    kind: Literal["final", "shared", "all", "update"] = "final",
    body: Optional[SaveFinalsSelection] = None,
):
    """완료 작업의 최종본만 렌더 폴더 경로 구조 그대로 물리 저장(멱등).
    로컬 전용(_proxy 로컬 목록) — render_root 는 이 PC 의 디스크(Z:\\…).
    위임 모드: 대상은 서버 targets(판정 권위), 바이트는 content 스트림으로 받아 이 PC 가 저장."""
    if body is not None and kind != "final":
        raise HTTPException(400, "생성물 목록은 최종 저장에만 사용할 수 있습니다")
    async with _save_finals_lock(project_id):
        access = await asyncio.to_thread(_export_access, request, project_id, kind, body.edit_session if body else None)
        edit_ids = access.pop("edit_ids") if access else None
        # 렌더 루트 판정(디스크·DB 접근)도 스레드로 — async 라우트 preflight 오프로드(R7 2-E).
        render = await asyncio.to_thread(_render_for_sync, project_id)

        run = _progress_start(project_id, kind, access)  # ★잠금을 잡은 뒤에 — 기다리던 다음 요청이 앞 실행의 기록을 덮지 않게
        try:
            # all은 옛 완료 탭의 업데이트 요청이다. 공유 저장은 명시적인 shared로만 허용한다.
            target_kind = "shared" if kind == "shared" else "final"
            selection = {"keys": set(body.keys), "edit_ids": edit_ids} if body is not None else {}
            total = await _save_finals_locked(project_id, request, render, folder_path, target_kind, run,
                                              export_names.Books(render), **selection)
            _progress_tally(run, total)
            return {**total, "cancelled": _cancelled(run)}
        finally:
            _progress_end(run)  # 요청이 끊겨도(탭 닫기) 기록이 '진행 중'으로 남지 않게


async def _save_finals_locked(
    project_id: str, request: Request, render: Path, folder_path: Optional[str] = None, kind: str = "final",
    run: Optional[dict] = None, books: Optional[export_names.Books] = None,
    *, keys: Optional[set[str]] = None, edit_ids: Optional[dict[str, str]] = None,
):
    # 번호 이름 장부는 저장 한 번 동안 폴더별로 한 번만 읽는다.
    books = books or export_names.Books(render)

    def selected(items):
        if run and run.get("kind") in {"mirror", "all", "update"}:
            items = [item for item in items if not _shared_path(Path(item.get("folder_path") or ""))]
        return _export_selection(items, folder_path, keys, edit_ids)

    if _proxy.proxying():
        facts, server_outdated = await to_thread_non_abandon(_save_finals_facts, project_id, kind)
        facts = selected(facts)
        if server_outdated:
            raise HTTPException(
                status_code=400,
                detail="공유 서버 업데이트가 필요합니다(완료본 저장 API 없음) — 서버를 먼저 배포하세요",
            )
        saved, skipped = 0, 0
        errors: list[dict[str, str]] = []
        ledger = await to_thread_non_abandon(repo_manage.export_dest_paths, [t["gen_id"] for t in facts])
        _progress_add_total(run, len(facts))
        # 순차 처리 — NAS 대역폭·서버 부하를 한 줄로(동시 다운로드 폭주 방지).
        for t in facts:
            if _cancelled(run):  # 취소는 **건 사이**에만 본다 — 받던 파일 하나는 끝낸다(반쪽을 남기지 않는다)
                break
            _progress_begin_item(run)
            gen_id = t["gen_id"]
            try:
                if t.get("reason"):
                    errors.append({"gen_id": gen_id, "reason": t["reason"]})
                    continue

                async def fill(tmp: Path, gen_id: str = gen_id) -> None:
                    await to_thread_non_abandon(_proxy.stream_download, f"/api/manage/save-finals/content/{gen_id}", tmp)

                outcome, why = await _place_export(
                    render, project_id, kind, t.get("folder_path") or "", t.get("filename") or "", gen_id, ledger, books, run, fill,
                    ident=_ident_of(project_id, t),
                )
                if outcome == "error":
                    errors.append({"gen_id": gen_id, "reason": why or ""})
                elif outcome == "saved":
                    saved += 1
                else:
                    skipped += 1
            except HTTPException as e:  # stream_download 의 상태별 사유를 그대로 노출
                errors.append({"gen_id": gen_id, "reason": str(e.detail)})
            except Exception as e:  # noqa: BLE001 — 파일 1건 실패 격리
                errors.append({"gen_id": gen_id, "reason": str(e)})
        return {"saved": saved, "skipped": skipped, "errors": errors}

    finals = await to_thread_non_abandon(final_export.finals_to_export, project_id, kind)
    finals = selected(finals)
    saved, skipped = 0, 0
    errors: list[dict[str, str]] = []
    ledger = await to_thread_non_abandon(repo_manage.export_dest_paths, [f["gen_id"] for f in finals])
    _progress_add_total(run, len(finals))
    for f in finals:
        if _cancelled(run):  # 취소 — 받던 파일 하나는 끝내고 그다음을 시작하지 않는다
            break
        _progress_begin_item(run)
        gen_id = f["gen_id"]
        # 파일 1건 처리 전체를 격리 — 한 건 실패(경로/DB/OS)가 나머지 저장을 막지 않게(코덱스 #7).
        try:
            folder_path = f.get("folder_path")
            file_path = f.get("file_path")
            if not folder_path:
                errors.append({"gen_id": gen_id, "reason": "폴더 경로 없음(저장 위치 불명)"})
                continue
            if not file_path:
                errors.append({"gen_id": gen_id, "reason": "원본 파일 없음"})
                continue
            filename = project_folders.export_filename(folder_path, gen_id, file_path, f.get("media_type"))
            source_box: dict[str, Path] = {}

            async def precheck(f: dict = f, file_path: str = file_path, box: dict = source_box) -> Optional[str]:
                source = await to_thread_non_abandon(_export_source, file_path, f.get("source_url"))
                if not source:
                    return "원본 파일 없음(다시 받을 주소도 없음)"
                rel = await media_cache.cache_url(source)  # 원격이면 이 PC 미디어 캐시로 내려받는다
                if not rel:
                    return "원본 다운로드 실패"
                # 원본도 MEDIA_DIR 밖으로 나가지 못하게 검증(코덱스 #3 — /media/../.. 방어).
                src = safe_join(MEDIA_DIR, rel.removeprefix("/media/"))
                if src is None:
                    return "원본 경로 안전성 위반"
                if not src.exists():
                    return "로컬 원본 없음"
                box["src"] = src
                return None

            async def fill(tmp: Path, box: dict = source_box) -> None:
                # 대용량·NAS 복사는 스레드로 — 이벤트 루프(백엔드 응답성)를 막지 않는다.
                await to_thread_non_abandon(shutil.copy2, box["src"], tmp)

            outcome, why = await _place_export(
                render, project_id, kind, folder_path, filename, gen_id, ledger, books, run, fill, precheck,
                ident=_ident_of(project_id, f),
            )
            if outcome == "error":
                errors.append({"gen_id": gen_id, "reason": why or ""})
            elif outcome == "saved":
                saved += 1
            else:
                skipped += 1
        except Exception as e:  # noqa: BLE001 — 파일 1건 실패 격리(위 주석)
            errors.append({"gen_id": gen_id, "reason": str(e)})
    return {"saved": saved, "skipped": skipped, "errors": errors}


# ── 분석(시각화) ──────────────────────────────────────────────────────────────
@router.get("/timeseries")
def timeseries(
    request: Request,
    bucket: str = "day",
    project_id: str | None = None,
    creator_uid: str | None = None,
):
    """일/주별 생성수·크레딧 추이(추이 차트용). project_id/creator_uid 주면 그 범위만."""
    _require_manage_read(request)
    return repo_manage.timeseries(
        "week" if bucket == "week" else "day",
        project_id=project_id or None,
        creator_uid=creator_uid or None,
    )


@router.get("/matrix")
def matrix(request: Request):
    """작업자 × 프로젝트 매트릭스(건수·크레딧)."""
    _require_manage_read(request)
    return repo_manage.matrix()


@router.get("/breakdown")
def breakdown(request: Request, project_id: str):
    """프로젝트 세부 분석 — (folder_path × 작업자)별 생성/게시/완료/크레딧 플랫 행."""
    _require_manage_read(request)
    return repo_manage.breakdown(project_id)
