"""캔버스 씬 DB 백업 라우터 — 브라우저 localStorage(원본)의 미러·복구.

프록시 모드에서도 로컬 처리(_proxy._LOCAL_PREFIXES '/api/scenes') — 개인 편집물은 로컬 DB 원칙.
owner 는 항상 서버가 actor_id 로 결정한다(클라는 owner 를 보내지 않음 — 계정 혼선 방지).
"""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .. import active_account, config, repo
from ..deps import actor_id, current_account, expected_account_differs
from ..emailnorm import norm_email
from ..repo import scene_notebook
from ..db import get_connection
from ..repo.restore_generation import database_generation, RestoreGenerationConflict
from ..services.scene_writer import writer, enabled, WriterConflict

router = APIRouter(prefix="/api/scenes", tags=["scenes"])


@contextmanager
def _account_scope(request: Request):
    """요청 전체를 들어온 때의 계정 DB 로 고정하고, 화면이 실은 계정(X-MVHub-Expect-Account)과 다르면 409 — 아무것도 읽고 쓰지 않는다.

    다른 브라우저 프로필에서 계정을 바꾸면(storage 알림은 프로필을 넘지 않는다) 옛 화면의 자동 백업·복구·카드 소속이 새 계정 DB 를
    읽고 썼다(81회차 F-A-02). 비교 뒤 DB 를 다시 고르면 그 사이 전환이 끼므로, 고정한 키로 비교하고 그 범위에서 읽고 쓴다.
    헤더가 없는 옛 화면은 지금처럼 받는다(옛 화면까지 막을지는 Jay 결정 대기)."""
    locked = not config.AUTH_ENABLED
    if locked:
        active_account.transition_lock.acquire()
    try:
        with active_account.pinned_account_scope() as key:
            owner = norm_email((current_account(request) or {}).get("email")) if config.AUTH_ENABLED else key
            if expected_account_differs(request, owner):
                raise HTTPException(status_code=409, detail="그사이 이 PC 의 계정이 바뀌어 씬 백업을 하지 않았습니다 — 화면을 새로 고쳐 주세요")
            # Notebook leases depend on the global account epoch: pin + epoch check +
            # commit must exclude account switching. Legacy mode only needs the short
            # pin/check section; its fixed DB scope is safe without this global lock.
            if locked and not (enabled() or scene_notebook.is_started(actor_id(request))):
                active_account.transition_lock.release()
                locked = False
            yield
    finally:
        if locked:
            active_account.transition_lock.release()


class SceneUpsertIn(BaseModel):
    id: str = Field(max_length=200)
    name: Optional[str] = None
    data: str  # 씬 JSON 원문(프론트 직렬화 그대로 보관)
    # 이 창이 마지막으로 서버와 맞춘 지문(""=모름). 없으면(옛 앱) 지금처럼 덮는다 — 판이 다르면 사본으로(Jay 결정 1A).
    base_hash: Optional[str] = None
    base: Optional[dict] = None
    revive: bool = False
    intent_id: Optional[str] = Field(default=None, max_length=200)


class SceneDeleteIn(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    intent_id: str = Field(min_length=1, max_length=200)
    base: Optional[dict] = None


class SceneOrderIn(BaseModel):
    ids: list[str] = Field(max_length=10000)
    rev: int = Field(ge=0)
    history_id: str


class SceneSyncIn(BaseModel):
    restore_generation: Optional[str] = Field(default=None, min_length=1, max_length=200)
    token: Optional[str] = Field(default=None, max_length=200)
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    deletes: list[SceneDeleteIn] = Field(default_factory=list, max_length=500)
    order: Optional[SceneOrderIn] = None
    mcp_complete: list[str] = Field(default_factory=list, max_length=500)
    project_id: str = ""  # 현재 씬은 전역('') — 미래 프로젝트별 분리용 자리
    upserts: list[SceneUpsertIn] = []
    deleted_ids: list[str] = []
    # 지울 씬의 판 — 행 지문이 다르면 남긴다(옛 창이 새 내용을 지우지 않게). 칸을 보냈는데 빠진 id 는 '모름'이라 남긴다. 없음(옛 앱) = 지금처럼 지운다.
    delete_bases: Optional[dict[str, str]] = None
    # 사본 자리로 쓰지 않을 id — 그 브라우저에서 이미 별도 씬이 된 사본 행(bk_…). 두 씬이 한 행을 미러하지 않게(1A).
    fork_avoid: list[str] = Field(default_factory=list, max_length=2000)


class CardLinkIn(BaseModel):
    scene_id: str
    card_id: str
    generation_id: str


class CardLinkSyncIn(BaseModel):
    restore_generation: Optional[str] = Field(default=None, min_length=1, max_length=200)
    added: list[CardLinkIn] = []     # [구클라] 자동 백필 — backfill 로 해석(tombstone 해제 불가)
    backfill: list[CardLinkIn] = []  # 자동 스캔 — 새 행만, 제거 표시를 절대 해제하지 않음
    explicit: list[CardLinkIn] = []  # 사용자 의도(undo 부활 등) — 제거 표시 해제 허용
    removed: list[CardLinkIn] = []   # 카드에서 뺌(행 삭제가 아니라 표시 — repo 주석 참고)


@router.get("/backup")
def list_scene_backups(request: Request, project_id: str = "", include_data: bool = False):
    """내 백업 목록 — 기본 메타만(변경분 대조), include_data=1 은 복구용 전체."""
    with _account_scope(request):
        with get_connection() as conn:
            conn.execute('BEGIN')
            return {"items": repo.list_scene_backups(actor_id(request), project_id, include_data, conn=conn),
                    "restore_generation": database_generation(conn)}


@router.put("/backup")
def sync_scene_backups(body: SceneSyncIn, request: Request):
    """변경 씬 upsert + 삭제 미러(한 트랜잭션). 로컬이 정답 — 클라 계산 diff 를 그대로 반영."""
    with _account_scope(request):
        try:
            owner = actor_id(request)
            if body.token is not None:
                _notebook_available(owner, request)
                if body.deleted_ids or body.delete_bases is not None:
                    raise ValueError('new writes require delete intents')
                with writer.writing(owner, body.token):
                    return {"ok": True, **scene_notebook.sync(owner, body.project_id, body.model_dump())}
            if not config.AUTH_ENABLED and (enabled() or scene_notebook.is_started(owner)):
                raise WriterConflict('writer_required')
            res = repo.sync_scene_backups(
                actor_id(request),
                body.project_id,
                [u.model_dump(exclude_unset=True) for u in body.upserts],  # base_hash 를 안 보낸 옛 앱은 칸 자체가 없다
                body.deleted_ids,
                body.delete_bases,
                body.fork_avoid,
                restore_generation=body.restore_generation,
            )
        except (WriterConflict, RestoreGenerationConflict) as e:
            raise HTTPException(status_code=409, detail=e.code)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True, **res}


def _notebook_available(owner, request, *, legacy_release=False):
    if config.AUTH_ENABLED or not (enabled() or scene_notebook.is_started(owner)):
        raise HTTPException(404, 'scene_writer_disabled')
    if not legacy_release and request.headers.get('X-MVHub-Canvas-Protocol') != 'confirm-v1':
        raise HTTPException(409, 'canvas_client_update_required')


class WriterIn(BaseModel):
    action: str
    browser_id: str = Field(default='', max_length=200)
    tab_id: str = Field(default='', max_length=200)
    token: Optional[str] = Field(default=None, max_length=200)
    request_id: Optional[str] = Field(default=None, max_length=200)


@router.post('/writer')
def scene_writer(body: WriterIn, request: Request, response: Response):
    with _account_scope(request):
        owner = actor_id(request)
        _notebook_available(owner, request, legacy_release=body.action == 'release')
        try:
            result = writer.action(owner, **body.model_dump())
            if body.action in ('claim', 'release', 'request', 'force'):
                response.headers['X-MVHub-Scene-Writer-Changed'] = '1'
            if body.action == 'request':
                response.headers['X-MVHub-Scene-Writer-Want'] = '1'
            return result
        except WriterConflict as exc:
            raise HTTPException(409, exc.code)
        except ValueError as exc:
            raise HTTPException(400, str(exc))


@router.get('/notebook')
def get_notebook(request: Request, project_id: str = ''):
    with _account_scope(request):
        owner = actor_id(request)
        _notebook_available(owner, request)
        with writer.locked(owner):
            return scene_notebook.notebook(owner, project_id)


class SceneOrderBaseIn(BaseModel):
    history_id: str = Field(min_length=1, max_length=200)
    rev: int = Field(ge=0)


class SceneCloseIn(SceneSyncIn):
    pending_requests: list[SceneSyncIn] = Field(default_factory=list, max_length=200)
    pending_order_base: Optional[SceneOrderBaseIn] = None


@router.post('/notebook/close')
def close_notebook(body: SceneCloseIn, request: Request, response: Response):
    """Pagehide keepalive: persist the final delta and release in one lease lock."""
    with _account_scope(request):
        owner = actor_id(request)
        _notebook_available(owner, request)
        try:
            if body.deleted_ids or body.delete_bases is not None:
                raise ValueError('new writes require delete intents')
            with writer.closing(owner, body.token):
                result = scene_notebook.close_sync(owner, body.project_id,
                    body.model_dump(exclude={'pending_requests', 'pending_order_base'}),
                    [item.model_dump() for item in body.pending_requests],
                    body.pending_order_base.model_dump() if body.pending_order_base else None)
            response.headers['X-MVHub-Scene-Writer-Changed'] = '1'
            return {'ok': True, **result, 'released': True}
        except (WriterConflict, RestoreGenerationConflict) as exc:
            raise HTTPException(409, exc.code)
        except ValueError as exc:
            raise HTTPException(400, str(exc))


class StartIn(BaseModel):
    restore_generation: Optional[str] = Field(default=None, min_length=1, max_length=200)
    token: str = Field(min_length=1, max_length=200)
    attempt_id: str = Field(min_length=1, max_length=200)
    project_id: str = Field(default='', max_length=200)
    expected_count: int = Field(ge=0, le=10000)
    order: list[str] = Field(default_factory=list, max_length=10000)
    upserts: list[SceneUpsertIn] = Field(default_factory=list, max_length=200)
    commit: bool = False


@router.post('/notebook/start')
def start_notebook(body: StartIn, request: Request):
    with _account_scope(request):
        owner = actor_id(request)
        _notebook_available(owner, request)
        try:
            with writer.writing(owner, body.token) as lease:
                try:
                    return scene_notebook.start(owner, lease.generation, body.model_dump())
                except scene_notebook.StartTooBig:
                    writer.action(owner, 'release', token=body.token)
                    raise
        except scene_notebook.StartTooBig as exc:
            raise HTTPException(413, {'code': 'start_too_big', 'scene_ids': exc.ids, 'local_edit_only': True},
                                headers={'X-MVHub-Scene-Writer-Changed': '1'})
        except (WriterConflict, RestoreGenerationConflict) as exc:
            raise HTTPException(409, exc.code)
        except ValueError as exc:
            raise HTTPException(400, str(exc))


@router.get("/cards")
def list_scene_card_links(request: Request, scene_id: str = ""):
    """카드 소속 — scene_id 를 주면 그 씬만(씬 열 때), 없으면 전부(백필 대조용)."""
    with _account_scope(request):
        with get_connection() as conn:
            conn.execute('BEGIN')
            owner = actor_id(request)
            digest = hashlib.sha256(repo.scene_card_revision_payload(owner, scene_id or None, conn=conn))
            generation = database_generation(conn)
            digest.update(json.dumps(generation).encode("utf-8"))
            revision = digest.hexdigest()
            meta = {"revision": revision, "restore_generation": generation}
            if request.headers.get("X-MVHub-Card-Revision") == revision:
                return {**meta, "unchanged": True}
            return {**meta, "items": repo.list_scene_card_links(owner, scene_id or None, conn=conn)}


@router.put("/cards")
def sync_scene_card_links(body: CardLinkSyncIn, request: Request):
    """담김/뺌/부활 반영. 더하기 전용이라 이 요청이 남의 브라우저 기록을 지우는 일은 없다."""
    with _account_scope(request):
        try:
            res = repo.sync_scene_card_links(
                actor_id(request),
                [a.model_dump() for a in [*body.added, *body.backfill]],
                [r.model_dump() for r in body.removed],
                explicit=[e.model_dump() for e in body.explicit],
                restore_generation=body.restore_generation,
            )
        except RestoreGenerationConflict as e:
            raise HTTPException(status_code=409, detail=e.code)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True, **res}
