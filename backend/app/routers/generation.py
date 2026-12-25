"""생성 메타데이터·재활용 라우터.

⚠️ 생성/재생성 '실행'은 더는 서버가 하지 않는다(push 모델 — project_content_hub_push_model).
   허브 버튼은 `POST /api/gen-requests`(routers/gen_requests.py)로 로컬 실행을 요청하고,
   요청자 PC의 에이전트가 자기 CLI로 실행한다. 이 라우터에 남은 CLI 호출은 **계정 무관
   공유 메타데이터**(모델 목록·params·비용)와 동기화·검증·워크스페이스 등 보조 기능뿐.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
import json
import logging
from dataclasses import dataclass
from typing import Any, Literal, Optional
from urllib.parse import parse_qsl, quote, urlencode

from ..services import kt_result
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from . import _proxy, _telemetry
from ._delivery import delivery_notice, require_hub_delivery
from ..services.async_tools import to_thread_non_abandon
from .. import active_account, rbac, repo
from ..ws import team_changes
from ..repo import comment_drawings
from ..repo.asset_sync import UndeliverableMove
from ..config import AUTH_ENABLED, DEFAULT_WORKER_ID, MEDIA_PRESERVATION_ENABLED
from ..deps import (
    EXPECT_ACCOUNT_HEADER,
    current_account,
    expected_account_differs,
    account_global_roles,
    account_scope_uid,
    actor_id,
    require_edit_generation,
    require_super_admin_workspace,
    require_view_generation,
    account_actor_uid,
    can_view_generation_with_member_projects,
    final_move_actor,
)
from ..models import (
    AutoTagsIn,
    ColorIn,
    CommentIn,
    GenerationOut,
    EditHistoryOut,
    HistoryEdgeIn,
    HistoryGraphOut,
    HistoryOut,
    ModelOut,
    SourceIn,
    TagsIn,
)
from ..emailnorm import norm_email
from ..services import cli_bridge, comment_strokes, hf_workspace_members, shared_connection, syncer
from ..services.request_guards import require_loopback_browser_request
from ..services.event_journal import journal_audit_event
from ..services.media_preservation import preserve_generation_now
from ..services.telemetry_drain import drain_isolated_telemetry
from ..usecases import generation_personal_meta, hf_missing

logger = logging.getLogger(__name__)

# 구서버 단건 폴백의 순차 왕복 상한 — 이 수를 넘는 팀 카드 선택은 폴백에서 실패로 남긴다
# (서버 업데이트가 정식 경로. 폴백은 롤아웃 과도기 안전망일 뿐이다).
_LEGACY_FANOUT_LIMIT = 100

router = APIRouter(prefix="/api", tags=["generation"])


def _check_slack_open_account(request: Request) -> None:
    """New navigation clients pin reads/seen; old callers keep their existing contract."""
    if request.headers.get(EXPECT_ACCOUNT_HEADER):
        owner = (current_account(request) or {}).get('email', '') if AUTH_ENABLED else active_account.account_key()
        if expected_account_differs(request, owner or ''):
            raise HTTPException(409, '화면과 허브의 계정이 다릅니다')


# ── 계정 무관 공유 메타데이터(서버 CLI 제공) — 모델 목록·params·비용. 모두에게 동일한
#    데이터라 서버의 힉스필드 CLI 가 대표로 제공한다(생성 '실행'과 달리 계정별 분리 불필요).
@router.get("/models", response_model=list[ModelOut])
async def list_models():
    """생성 모달용 모델 목록(CLI). 네트워크 호출이므로 명시적 엔드포인트."""
    try:
        return await cli_bridge.list_models()
    except cli_bridge.CLIError as e:
        raise HTTPException(status_code=502, detail=str(e))


@router.get("/models/{job_set_type}/params")
async def model_params(job_set_type: str, fresh: bool = False):
    """모델의 CLI 조절 가능 파라미터 스키마(동적 옵션 렌더용)."""
    if not cli_bridge.valid_model_id(job_set_type):
        raise HTTPException(status_code=422, detail="모델 id 형식이 올바르지 않습니다")
    try:
        return await cli_bridge.get_model_params(job_set_type, allow_stale=not fresh)
    except cli_bridge.CLIError as e:
        raise HTTPException(status_code=502, detail=str(e))


class CostIn(BaseModel):
    model: str
    prompt: str = ""
    params: dict[str, Any] = {}
    fresh: bool = False
    # 영상 수정 창 — 고칠 영상의 힉스필드 작업 id(없으면 영상 수정 견적은 CLI 가 거절한다). CLI 인자로 가므로 UUID 만.
    video_ref: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


@router.get("/voices")
async def list_voices(cursor: str | None = Query(default=None, max_length=2000)):
    try:
        return await cli_bridge.list_voices(cursor=cursor)
    except cli_bridge.CLIError:
        raise HTTPException(502, "목소리 목록을 확인할 수 없습니다. Host 콘솔에서 연결 상태를 확인하세요") from None


@router.get("/voices/{voice_id}")
async def get_voice(voice_id: str):
    try:
        return await cli_bridge.get_voice(voice_id)
    except cli_bridge.CLIError:
        raise HTTPException(502, "공식 프리셋 목소리를 확인할 수 없습니다") from None


@router.get("/account")
async def account_status():
    """계정 상태(연결·크레딧·이메일) — 하단 상태줄 클릭 시 수동 조회."""
    return await cli_bridge.get_account_status()


@router.get("/creators")
def list_creators(
    request: Request,
    tab: str = Query("my", pattern="^(my|team)$"),
    project_id: str | None = None,
    workspace_ids: list[str] = Query(default=[]),
    workspace_scope: Optional[Literal["personal"]] = None,
    folder_path: str | None = None,
    facet_scope: Optional[Literal["library"]] = None,
):
    """생성자 집계. My의 facet_scope=library는 실제 본인 라이브러리 범위이며 구 응답은 보존한다."""
    raw_ws = workspace_ids if isinstance(workspace_ids, (list, tuple)) else []
    if len(raw_ws) > 200 or any(
        not isinstance(w, str) or not w.strip() or len(w.strip()) > 200 for w in raw_ws
    ):
        raise HTTPException(422, "워크스페이스 ID는 비어 있지 않은 200자 이하 문자열이어야 합니다")
    library_facet = tab == "my" and facet_scope == "library"
    picked_ws = list(dict.fromkeys(w.strip() for w in raw_ws)) if tab == "team" or library_facet else []
    scope = workspace_scope if tab == "team" or library_facet else None
    scoped = bool(picked_ws or scope)
    # 같은 임계구역에서 캡처한 key/uid를 원격 왕복 끝까지 유지한다.
    # 기존 개인메타 helper 자체의 동작은 바꾸지 않고 이 조회에서만 uid도 고정한다.
    with _personal_meta_account_scope(request) as pinned_uid:
        uid_token = active_account.set_uid_override(pinned_uid)
        try:
            # 로컬 우선: team 생성자와 전체 집계는 공유 서버가 권위다.
            if tab == "team" and _proxy.proxying():
                if not scoped:
                    return _proxy.proxy_get("/api/creators", request)
                pairs = [
                    (key, value) for key, value in parse_qsl(request.url.query, keep_blank_values=True)
                    if key not in ("workspace_ids", "workspace_scope")
                ]
                pairs.extend(("workspace_ids", w) for w in picked_ws)
                if scope:
                    pairs.append(("workspace_scope", scope))
                data = _proxy.proxy_json("GET", "/api/creators", raw_query=urlencode(pairs))
                if not isinstance(data, dict) or data.get("workspace_filter_applied") is not True:
                    raise HTTPException(409, "워크스페이스별 생성자 집계를 사용하려면 공유 서버를 업데이트해 주세요")
                if not isinstance(data.get("items"), list) or any(not isinstance(row, dict) for row in data["items"]):
                    raise HTTPException(502, "공유 서버의 생성자 집계 응답을 확인할 수 없습니다")
                return {"items": data["items"], "workspace_filter_applied": True}
            # 미링크 AUTH-on 계정은 기존 impossible UID로 제한한다. None으로 완화하지 않는다.
            account_uid = account_scope_uid(request)
            if library_facet and not account_uid and (AUTH_ENABLED or _proxy.proxying()):
                # AUTH off 로컬 허브는 request 계정 대신 위에서 키와 함께 캡처한 UID를 쓴다.
                # AUTH on 미확정 로그인은 활성 PC 계정이나 제공자 UID로 완화하지 않는다.
                account_uid = (pinned_uid if not AUTH_ENABLED else None) or "\x00"
            team_member_projects = None
            if tab == "team":
                read_all = (not AUTH_ENABLED) or rbac.has_global_cap(
                    account_global_roles(request), "read_all"
                )
                if not read_all:
                    team_member_projects = repo.my_member_projects(account_uid or "\x00")
            items = repo.list_creators(
                account_uid=account_uid, tab=tab, project_id=project_id,
                team_member_projects=team_member_projects,
                workspace_ids=picked_ws, workspace_scope=scope,
                folder_path=folder_path if library_facet else None,
                facet_scope="library" if library_facet else None,
            )
            if library_facet:
                return {"items": items, "creator_scope_applied": True}
            return {"items": items, "workspace_filter_applied": True} if scoped else items
        finally:
            active_account.reset_uid_override(uid_token)


def _require_hf_roster_editor(request: Request) -> None:
    if AUTH_ENABLED:  # 격리 개발 모드의 로그인 세션
        account = current_account(request)
    else:
        email = norm_email(active_account.account_key())
        if not email or not _proxy.proxying():
            raise HTTPException(401, "공유 서버에 로그인해 주세요.")
        # 로컬 허브에서는 세션·권한만 서버에서 확인한다. 명단 조회 자체는 중계하지 않는다.
        try:
            account = _proxy.proxy_json("GET", "/api/auth/me", timeout=5)
        except HTTPException as exc:
            code = exc.status_code if exc.status_code in (401, 403) else 502
            raise HTTPException(code, "공유 서버 로그인을 확인하지 못했습니다.") from None
        if (not isinstance(account, dict) or not isinstance(account.get("email"), str)
                or norm_email(account["email"]) != email):
            raise HTTPException(403, "현재 앱의 로그인 계정을 확인해 주세요.")
    if not account or not account.get("email"):
        raise HTTPException(401, "로그인해 주세요.")
    if (account.get("status") != "approved" or account.get("hidden")
            or not rbac.has_global_cap(account.get("global_role") or account.get("global_roles"), "create_project")):
        raise HTTPException(403, "참가자 편집 권한이 필요합니다.")


@router.get("/workspaces/hf-members")
async def hf_members(request: Request):
    if shared_connection.is_shared_team_server():
        raise HTTPException(404, "Not Found")
    require_loopback_browser_request(request, "이 PC의 앱에서만 명단을 읽을 수 있습니다.")
    epoch = active_account.account_epoch()
    await asyncio.to_thread(_require_hf_roster_editor, request)
    if active_account.account_epoch() != epoch:
        raise HTTPException(409, "로그인 계정이 바뀌었습니다.")
    try:
        snapshot = await hf_workspace_members.read_members()
    except hf_workspace_members.MembersError as exc:
        raise HTTPException(409 if exc.code == "changed" else 502,
                            {"code": exc.code, "message": str(exc)}) from None
    if active_account.account_epoch() != epoch:
        raise HTTPException(409, "로그인 계정이 바뀌었습니다.")
    return JSONResponse(snapshot, headers={"Cache-Control": "no-store"})


@router.get("/workspaces")
async def list_workspaces():
    """워크스페이스 목록(개인/팀). is_selected 로 현재 컨텍스트 표시.
    ⚠️ 서버 CLI(하우스 계정) 기준 — 모든 로그인 사용자에게 같은 목록이 보인다."""
    try:
        return await cli_bridge.list_workspaces()
    except cli_bridge.CLIError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None


def _workspace_account_email(request: Request) -> str | None:
    """워크스페이스 접근 목록을 제한할 현재 계정 이메일."""
    account = getattr(request.state, "account", None)
    if account and account.get("email"):
        return str(account["email"])
    if _proxy.proxying():
        from ..active_account import active_email

        return active_email()
    return None


def _resolve_workspace_target(
    request: Request,
    *,
    workspace_id: str | None = None,
    workspace_name: str | None = None,
) -> dict[str, str]:
    """UUID를 우선 사용해 현재 계정이 접근 가능한 실제 워크스페이스를 확인한다.

    이름만 보내는 구버전 화면은 계속 지원하되, 동명 워크스페이스를 안전하게 구분할 수 있는
    새 화면의 UUID를 절대 다시 이름 검색으로 약화하지 않는다.
    """
    cleaned_id = str(workspace_id or "").strip()
    cleaned_name = str(workspace_name or "").strip()
    if not cleaned_id and not cleaned_name:
        raise HTTPException(status_code=422, detail="워크스페이스를 선택하세요")
    if _proxy.proxying():
        if cleaned_id:
            query = f"workspace_id={quote(cleaned_id, safe='')}"
            # 구서버는 workspace_id 쿼리를 무시하고 name 필수 계약만 검사한다. 표시명도 함께
            # 보내면 고유 이름은 롤링 업데이트 중에도 동작하고, 중복 이름은 안전하게 거절된다.
            if cleaned_name:
                query += f"&name={quote(cleaned_name, safe='')}"
        else:
            query = f"name={quote(cleaned_name, safe='')}"
        result = _proxy.proxy_json(
            "GET", f"/api/workspaces/resolve?{query}", timeout=15
        )
        if not isinstance(result, dict) or not result.get("id") or not result.get("name"):
            raise HTTPException(status_code=502, detail="서버의 워크스페이스 확인 응답이 올바르지 않습니다")
        resolved_id = str(result["id"])
        if cleaned_id and resolved_id != cleaned_id:
            # 롤링 업데이트 중인 구서버는 workspace_id 쿼리를 무시하고 같은 표시명만
            # 해석할 수 있다. 이때 다른 UUID가 돌아오면 선택하지 않은 공간으로 배정하지
            # 말고 서버 업데이트를 요구하는 쪽이 안전하다.
            raise HTTPException(
                status_code=409,
                detail="선택한 워크스페이스와 서버의 확인 결과가 다릅니다. 서버를 먼저 업데이트하세요",
            )
        return {"id": resolved_id, "name": str(result["name"])}
    try:
        account_email = _workspace_account_email(request)
        if cleaned_id:
            return repo.resolve_workspace_id(cleaned_id, account_email=account_email)
        return repo.resolve_workspace_name(cleaned_name, account_email=account_email)
    except repo.WorkspaceNameNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except repo.WorkspaceNameAmbiguous as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.get("/workspaces/available")
def available_workspaces(request: Request):
    """현재 계정이 카드 귀속 명령에 사용할 수 있는 등록 워크스페이스 목록."""
    if _proxy.proxying():
        return _proxy.proxy_get("/api/workspaces/available", request)
    account_email = _workspace_account_email(request)
    rows = (
        repo.list_workspace_registry(account_email, available_only=True)
        if account_email
        else repo.list_workspace_options()
    )
    workspaces: list[dict[str, str]] = []
    seen: set[str] = set()
    for row in rows:
        workspace_id = str(row.get("id") or "").strip()
        workspace_name = str(row.get("name") or "").strip()
        if not workspace_id or not workspace_name or workspace_id in seen:
            continue
        seen.add(workspace_id)
        workspaces.append({"id": workspace_id, "name": workspace_name})
    return {"workspaces": workspaces}


@router.get("/workspaces/resolve")
def resolve_workspace_by_name(
    request: Request,
    name: str | None = Query(default=None, min_length=1, max_length=200),
    workspace_id: str | None = Query(default=None, min_length=1, max_length=200),
):
    """UUID(우선) 또는 구버전 표시명이 현재 계정에서 사용 가능한지 확인한다."""
    return _resolve_workspace_target(
        request,
        workspace_id=workspace_id,
        workspace_name=name,
    )


class WorkspaceSelectIn(BaseModel):
    workspace_id: str


_WORKSPACE_SELECT_GONE = (
    "워크스페이스 선택은 더 이상 서버가 CLI 를 바꾸는 방식이 아닙니다. "
    "앱을 새로고침하면 선택이 앱 안에서 즉시 적용됩니다."
)


@router.post("/workspaces/select")
async def select_workspace(body: WorkspaceSelectIn, request: Request):
    """폐기(2026-09-11) — 허브는 더 이상 CLI 전역 워크스페이스를 바꾸지 않는다.

    ★왜 200 으로 조용히 넘기지 않는가: 옛 프론트는 이 응답의 목록에서 `is_selected` 를 읽어
     **앱 선택으로 채택**한다. CLI 전역은 이제 '마지막으로 생성한 공간' 이라 사용자가 방금 고른
     공간이 되돌아가고, 그 뒤 생성 요청이 그 공간으로 작성된다 — 봉투 고정(HIGGSFIELD_WORKSPACE_ID)은
     요청에 적힌 대로 정확히 과금하므로 이 오류를 막아 주지 못한다. 그래서 조용한 성공 대신 **410** 이다.
     403 은 옛 씬 코드가 성공으로 취급하므로 폐기 응답으로 쓸 수 없다.

    지금 선택은 앱이 소유한다(로컬 저장 + 창 간 storage 동기화). 목록은 `GET /api/workspaces`.
    생성 시점의 CLI 공간은 에이전트가 요청에 박힌 값으로 맞춘다(agent_push._ensure_request_workspace).
    """
    raise HTTPException(status_code=410, detail=_WORKSPACE_SELECT_GONE)


@router.post("/workspaces/unselect")
async def unselect_workspace(request: Request):
    """폐기(2026-09-11) — 위 select 와 같은 이유."""
    raise HTTPException(status_code=410, detail=_WORKSPACE_SELECT_GONE)


@router.post("/cost")
async def estimate_cost(body: CostIn):
    """예상 크레딧 추정(잡 생성 안 함). Generate 버튼에 표시."""
    if not cli_bridge.valid_model_id(body.model):
        raise HTTPException(status_code=422, detail="모델 id 형식이 올바르지 않습니다")
    try:
        return await cli_bridge.estimate_cost(
            body.model, body.params, body.prompt, allow_stale=not body.fresh, include_metadata=True,
            video_ref=body.video_ref,
        )
    except cli_bridge.CLIError as e:
        raise HTTPException(status_code=502, detail=str(e))


def _require_parents_viewable(request: Request, parent_ids: list[str]) -> None:
    """계보 부모로 지정된 생성물이 요청자에게 보이는 것인지 확인한다(로컬에 있는 것만).

    로컬에 없는 id(프록시 팀 카드·아직 동기화 전)는 기존처럼 저장소가 판단하게 그대로 둔다 —
    여기서는 '있는데 못 보는 것'만 막는다. 판정은 상세 조회와 같은 require_view_generation."""
    for pid in parent_ids:
        if not pid:
            continue
        parent, _local_id, _server_id = repo.resolve_and_get(pid)
        if parent:
            require_view_generation(request, parent)


def _parent_allowed(request: Request):
    """계보 부모 열람 술어 — 저장소가 전이 축소 뒤 남은 부모에 적용한다.

    상세 조회와 같은 판정(can_view_generation_with_member_projects). 멤버십은 여기서 한 번 읽어 닫아
    넘긴다 — 저장소 트랜잭션 안에서 DB 를 다시 열지 않게(ARCHITECTURE §6 중첩 금지)."""
    member_ids: set[str] | None = None
    _viewer_uid, read_all = _viewer_scope(request)
    actor = account_actor_uid(request)
    if AUTH_ENABLED and actor and not read_all:
        member_ids = set(repo.my_member_projects(actor))
    return lambda gen: can_view_generation_with_member_projects(request, gen, member_ids)


def _viewer_scope(request: Request) -> tuple[str | None, bool]:
    """(viewer_uid, read_all) — 계보 관련 노드 가시성 판정용.
    read_all = 단독 모드(AUTH off) 또는 전역 read_all(admin/PM/PD) 보유."""
    acc = getattr(request.state, "account", None)
    viewer_uid = acc.get("creator_uid") if acc else None
    read_all = (not AUTH_ENABLED) or rbac.has_global_cap(
        account_global_roles(request), "read_all"
    )
    return viewer_uid, read_all


# 생성물 id 참조(gen_id) 를 한 번만 해석해 라우트에 주입하는 dependency. 팀 탭 카드·동기화 항목은
# focusId 가 서버 job_id 라 get_generation(id 전용)으론 못 찾으므로, resolve_and_get 으로 id·job_id 둘 다
# 해석한다. ★dependency 는 'id 해석'만 — '로컬 처리냐 서버 위임이냐'는 각 라우트가 계속 결정한다.
@dataclass(frozen=True)
class ResolvedGen:
    requested_id: str  # 원 요청 id(로컬 id 또는 서버 job_id)
    gen: Optional[dict[str, Any]]  # 직렬화된 generation(로컬에 없으면 None)
    local_id: Optional[str]  # 로컬 generation.id(남의 팀 카드면 None)
    server_id: str  # 서버 앵커(job_id; 없으면 로컬 id; 행 자체가 없으면 requested_id)


def resolve_gen_ref(gen_id: str) -> ResolvedGen:
    gen, local_id, server_id = repo.resolve_and_get(gen_id)
    return ResolvedGen(gen_id, gen, local_id, server_id)


@router.get("/generations/{gen_id}/edit-state")
def get_edit_state(request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    # 로컬 전용. 팀 서버와 원격 프록시에는 요청하지 않는다.
    if ref.local_id and not shared_connection.is_shared_team_server():
        _, read_all = _viewer_scope(request)
        result = repo.get_edit_state(ref.local_id, account_actor_uid(request), read_all)
        if result:
            return result
    raise HTTPException(404, "edit_source_not_found")


@router.get("/generations/{gen_id}/edit-history", response_model=EditHistoryOut)
def get_edit_history(request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    if not ref.gen:
        if _proxy.proxying():
            path = f"/api/generations/{quote(ref.server_id, safe='')}"
            try:
                remote = _proxy.proxy_get(f"{path}/edit-history", request)
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                # 옛 서버는 수정 기록이 없다. id·job_id 모두 열람을 검사하는 가계 조회로
                # 원본을 확인하고, 일반 파생 관계는 수정 기록에 섞지 않는다.
                history = _proxy.proxy_get(f"{path}/history", request)
                target = history.get("target") if isinstance(history, dict) else None
                if (not isinstance(target, dict) or not target.get("id") or target.get("deleted")
                        or ref.server_id not in (target["id"], target.get("job_id"))):
                    raise
                remote = {"focus_id": target["id"], "truncated": False,
                          "versions": [{**target, "parent_gen_id": None, "has_edit_state": False}]}
            return {**remote, "local_source": False}
        raise HTTPException(404, "수정 원본을 찾을 수 없습니다")
    require_view_generation(request, ref.gen)
    _, read_all = _viewer_scope(request)
    data = repo.get_edit_history(ref.local_id, account_actor_uid(request), read_all)
    if not data:
        raise HTTPException(404, "수정 원본을 찾을 수 없습니다")
    return data


@router.get("/generations/{gen_id}/history", response_model=HistoryOut)
def get_history(request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """한 결과물의 가계(재료⬆/파생⬇/사용처/약한형제) — 카드 히스토리 뱃지 클릭 시 패널 표시용."""
    if not ref.gen:
        if _proxy.proxying():  # 로컬에 없으면 팀(서버) 항목 → 서버 가계 위임
            return _proxy.proxy_get(f"/api/generations/{ref.server_id}/history", request)
        raise HTTPException(status_code=404, detail="generation 없음")
    require_view_generation(request, ref.gen)  # GET /{id} 와 동일 가시성(비공개는 본인/공유만)
    viewer_uid, read_all = _viewer_scope(request)
    data = repo.get_history(ref.local_id, viewer_uid=viewer_uid, read_all=read_all)
    if not data:
        raise HTTPException(status_code=404, detail="generation 없음")
    return data


@router.get("/generations/{gen_id}/metrics")
def gen_metrics(request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """생성물의 실제 크레딧·소요시간(정보 팝업용). 로컬에 없으면 팀(서버) 항목이라 위임한다."""
    if not ref.gen:
        if _proxy.proxying():
            return _proxy.proxy_get(f"/api/generations/{ref.server_id}/metrics", request)
        return {}
    require_view_generation(request, ref.gen)  # GET /{id} 와 동일 가시성
    return repo.get_generation_metrics(ref.local_id) or {}


@router.get("/generations/{gen_id}/history-tree", response_model=HistoryGraphOut)
def get_history_tree(request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """연결된 가계 전체 그래프(노드+엣지+루트) — 구성탭 히스토리 트리 렌더용."""
    if not ref.gen:
        if _proxy.proxying():
            return _proxy.proxy_get(f"/api/generations/{ref.server_id}/history-tree", request)
        raise HTTPException(status_code=404, detail="generation 없음")
    require_view_generation(request, ref.gen)
    viewer_uid, read_all = _viewer_scope(request)
    data = repo.get_history_graph(ref.local_id, viewer_uid=viewer_uid, read_all=read_all)
    if not data:
        raise HTTPException(status_code=404, detail="generation 없음")
    return data


@router.post("/generations/{gen_id}/history", response_model=HistoryOut, status_code=201)
def add_history(body: HistoryEdgeIn, request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """수동 히스토리 연결 — 이 결과물의 부모를 손으로 지정(동기화 잡 등). 갱신된 가계 반환."""
    if not ref.gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    require_edit_generation(request, ref.gen)  # 히스토리 수정은 본인/admin 만
    # 부모는 '열람 가능한 것'만 붙일 수 있다 — 자식 편집 권한만 보면 남의 비공개 생성물 id 를 부모로
    # 걸어 계보 응답으로 그 프롬프트·파라미터·에셋 URL 을 읽어낼 수 있었다(코덱스 레인C C1).
    _require_parents_viewable(request, [body.parent_gen_id])
    try:
        repo.add_history_edge(body.parent_gen_id, ref.local_id, body.relation)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return repo.get_history(ref.local_id)


@router.delete("/generations/{gen_id}/history/{parent_gen_id}", response_model=HistoryOut)
def remove_history(parent_gen_id: str, request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """히스토리 엣지 해제 — 이 결과물과 그 부모의 연결을 푼다. 갱신된 가계 반환."""
    if not ref.gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    require_edit_generation(request, ref.gen)  # 히스토리 수정은 본인/admin 만
    try:
        repo.remove_history_edge(parent_gen_id, ref.local_id)
    except repo.EditEdgeProtected as exc:
        raise HTTPException(409, str(exc)) from exc
    return repo.get_history(ref.local_id)


class DeriveFromIn(BaseModel):
    parent_ids: list[str]


@router.post("/generations/{gen_id}/derive-from", response_model=HistoryOut)
def derive_from(body: DeriveFromIn, request: Request, ref: ResolvedGen = Depends(resolve_gen_ref)):
    """생성 직후 파생 부모(들)를 'derived' 엣지로 일괄 기록 — **전이 축소** 적용.
    후보 중 다른 후보(또는 child)의 조상인 것은 잉여(자손을 거쳐 도달)라 빼고 가장 가까운 부모만 남긴다.
    (드래그 부모 + 보드 포커스/선택이 합쳐져 들어와도 원본→중간→자식 체인이 평탄해지지 않게 한다.)"""
    if not ref.gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    require_edit_generation(request, ref.gen)  # 본인/admin 만 — 계보 기록도 수정 가드와 동일
    # 부모 열람 권한은 전이 축소 **뒤** 실제로 연결될 부모에만(코덱스 레인C C1 + 코드 리뷰 P2).
    # 후보 전체에 걸면 비공개 조상 P + 공유 자손 Q 를 함께 선택한 정상 생성이 통째로 실패한다.
    try:
        repo.record_derived_parents(ref.local_id, body.parent_ids, allowed=_parent_allowed(request))
    except PermissionError:
        raise HTTPException(status_code=404, detail="generation 없음")  # 존재를 숨긴다(열람 가드 규약)
    viewer_uid, read_all = _viewer_scope(request)
    return repo.get_history(ref.local_id, viewer_uid=viewer_uid, read_all=read_all)


def _resolve_local_or_reclaim(gen_id, request: Request):
    """(gen, local_id, server_id) — 로컬 우선, 프록시 팀 카드(서버 UUID)는 서버에서 job_id 로 되찾기.

    Phase 0b 이후 팀 탭 카드 id = 서버 UUID(≠ 로컬 id ≠ job_id)라 resolve_and_get 의 'id/job_id'
    로컬 매칭이 실패한다. 이때 프록시 모드면 서버 단건을 조회해 그 카드의 job_id 를 얻고, 그 job_id 로
    로컬 행을 되찾는다([share.py] _local_id_from_out 과 동형). color/tags 처럼 '로컬이 진실'인 개인메타를
    팀 탭에서 편집할 때 404 를 없앤다. 내 로컬 행이 아니면(남의 카드) 그대로 (None, None, gen_id).

    ★여기 `proxy_get` 은 **네트워크 왕복**이다 — 이 함수를 부르는 쓰기 경로는 그 사이 계정이
     바뀔 수 있으므로 **반드시 `_personal_meta_account_scope` 안에서** 불러야 한다
     (`_set_personal_shadow`·`_set_meta` 둘 다 그렇게 한다)."""
    gen, local_id, server_id = repo.resolve_and_get(gen_id)
    if gen or not _proxy.proxying():
        return gen, local_id, server_id
    try:
        srv = _proxy.proxy_get(f"/api/generations/{gen_id}", request)
    except HTTPException as e:
        if e.status_code == 404:
            return gen, local_id, server_id  # 서버에도 없음 → 원래 결과(404 유발) 유지
        raise  # 서버 다운·권한·만료(502/403/401)는 그대로 전파(오해 소지 404 로 뭉개지 않음)
    job_id = srv.get("job_id") if isinstance(srv, dict) else None
    if job_id:
        return repo.resolve_and_get(job_id)  # 서버 앵커로 로컬 행 재해석
    return gen, local_id, server_id


def _set_meta(gen_id, request, apply, *, mirror_suffix: str | None = None, mirror_body=None):
    """color/tags/source/comment 개인메타 setter 공통 셰이프.

    팀 탭 카드는 서버 job_id 로 표시되므로 resolve_and_get 으로 한 번에 로컬 행을 해석(단일 커넥션)
    → 404/권한 → 로컬 적용 → (지정 시) 공유본이면 서버에도 미러.

    ★ 미러는 '팀이 보는' 공유 필드(source/comment)만 한다. color/tags 는 작성자 전용(마스킹 대상)이라
    서버에 두지 않고 로컬 전용으로 두며, 팀 탭에는 허브가 오버레이(library._overlay_personal_meta)로
    합친다 — 개인 메타를 공유 컬럼에 미러하던 dual-storage 불일치(미러 실패·낙관 레이스)를 원천 제거.

    ★첫 DB 접근부터 저장까지 **한 계정에 고정**한다(2026-09-13). 이 경로에는 네트워크 왕복이
     **둘** 있다 — `_resolve_local_or_reclaim` 안의 팀 카드 조회, 그리고 source/comment 의 미러.
     그 사이 다른 창에서 계정을 바꾸면 `apply` 가 **새 계정 DB** 에 썼다(코덱스가 실제 HTTP 로
     재현: 전역 태그가 3/3 회 B 에만 저장). 앞서 `_set_personal_shadow`(색·태그)만 고쳤는데
     전역 태그·소스·코멘트는 이 헬퍼를 써서 범위 밖이었다."""
    with _personal_meta_account_scope(request):
        gen, local_id, server_id = _resolve_local_or_reclaim(gen_id, request)
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_edit_generation(request, gen)  # 본인/admin 만 수정
        # 공유 필드(source/comment)는 팀이 보는 값이라 서버가 진실 → 서버 먼저. 실패(권한 403·서버 502
        # 등)면 로컬도 안 바꿔 "로컬만 바뀌고 팀엔 옛값"인 무음 불일치를 막는다(unpublish 와 동형).
        # 404(서버에 아직 항목 없음)는 목표상 무해 → 삼키고 로컬 적용(로컬이 유일 보관처).
        if mirror_suffix and _proxy.proxying() and gen.get("shared"):
            try:
                _proxy.proxy_json(
                    "PUT", f"/api/generations/{server_id}/{mirror_suffix}", body=mirror_body
                )
            except HTTPException as e:
                if e.status_code != 404:
                    raise
        apply(local_id)
        updated = repo.get_generation(local_id)
        if mirror_suffix and updated and updated.get("shared") and any(
            gen.get(key) != updated.get(key) for key in ("comment", "is_source", "source_name")
        ):
            team_changes(request).add("team_changed")
        return updated


@router.put("/generations/{gen_id}/tags", response_model=GenerationOut)
def set_tags(gen_id: str, body: TagsIn, request: Request):
    """태그 — 내 카드=gen_tag / 남의 팀 카드=로컬 shadow(gen_tag_overlay). 색과 동형, 서버 미러 없음."""
    return _set_personal_shadow(
        gen_id, request,
        local_apply=lambda i: repo.set_tags(i, body.tags),
        shadow_apply=lambda a: repo.set_tags_overlay(a, body.tags),
        result_key="tags", result_value=body.tags,
    )


@router.put("/generations/{gen_id}/auto-tags", response_model=GenerationOut)
def set_gen_auto_tags(gen_id: str, body: AutoTagsIn, request: Request):
    # 전역(auto) 태그를 카드에 부여/해제 — 일반태그와 동형(개인 전용, 미러 안 함).
    # repo 가 작성자 소유의 '기존' 전역 태그만 부여(신규 생성은 사이드바 전용).
    return _set_meta(gen_id, request, lambda i: repo.set_gen_auto_tags(i, body.auto_tags))


class GenerationTagsBatchItem(BaseModel):
    id: str
    tags: list[str] = Field(default_factory=list)


class GenerationTagsBatchIn(BaseModel):
    items: list[GenerationTagsBatchItem] = Field(default_factory=list)
    auto: bool = False


class GenerationWorkspaceBatchIn(BaseModel):
    generation_ids: list[str] = Field(min_length=1, max_length=500)
    operation: str = Field(pattern="^(assign|remove)$")
    workspace_id: str | None = Field(default=None, min_length=1, max_length=200)
    workspace_name: str | None = Field(default=None, min_length=1, max_length=200)


def _workspace_assignment_error(exc: repo.WorkspaceAssignmentError) -> HTTPException:
    if isinstance(exc, repo.WorkspaceGenerationNotFound):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, repo.WorkspaceOwnershipError):
        return HTTPException(status_code=403, detail=str(exc))
    return HTTPException(status_code=409, detail=str(exc))


@router.put("/generations/workspace/batch")
def set_generation_workspace_batch(body: GenerationWorkspaceBatchIn, request: Request):
    """선택한 내 카드의 현재 워크스페이스 귀속을 일괄 변경한다.

    일반/전역 태그 테이블은 건드리지 않는다. 공유본은 팀 서버를 먼저 갱신하고, 실패하면
    로컬 변경을 시작하지 않아 양쪽에 서로 다른 귀속이 남는 경우를 최소화한다.
    """
    with active_account.pinned_account_scope():
        workspace = _resolve_workspace_target(
            request,
            workspace_id=body.workspace_id,
            workspace_name=body.workspace_name,
        )
        owner_uid = _my_uid(request)
        if _proxy.proxying() and not owner_uid:
            raise HTTPException(
                status_code=409,
                detail="로그인 계정의 생성자 정보를 확인한 뒤 다시 시도하세요",
            )
        super_claims: dict[str, Any] | None = None
        mutation_owner_uid = owner_uid
        try:
            preview = repo.plan_generation_workspace_batch(
                body.generation_ids,
                body.operation,
                workspace,
                owner_uid=owner_uid,
            )
        except repo.WorkspaceOwnershipError as exc:
            # 공유 서버 본체에서 남의 카드가 섞였을 때만 10분 전용 권한을 요구한다. 로컬 허브의
            # 일반(my) 경로는 권한을 넓히지 않고, 팀 탭 전용 라우트가 서버로 직접 전달한다.
            if _proxy.proxying():
                raise _workspace_assignment_error(exc)
            super_claims = require_super_admin_workspace(request)
            mutation_owner_uid = None
            try:
                preview = repo.plan_generation_workspace_batch(
                    body.generation_ids,
                    body.operation,
                    workspace,
                    owner_uid=None,
                )
            except repo.WorkspaceAssignmentError as retry_exc:
                raise _workspace_assignment_error(retry_exc)
        except repo.WorkspaceAssignmentError as exc:
            raise _workspace_assignment_error(exc)

        # 서버를 먼저 바꾸므로 여기서 본다 — 로컬에서 막히면 서버만 옮겨진 채 남는다.
        assigned_project = preview.get("assigned_project")
        project_moved = [str(row["id"]) for row in preview["changed"] if row.get("project_action") == "set"]
        if project_moved:
            kt_result.ensure_saved(request, project_moved)
        verified = require_hub_delivery(project_moved, assigned_project["id"]) if assigned_project else True
        # 공유된 내 카드는 팀 탭의 서버 복사본도 같은 값이어야 한다. 변경 여부와 관계없이 선택된
        # 공유본 전부를 보내 재시도만으로 불일치가 수렴하게 한다(서버 연산은 멱등).
        shared_server_ids: list[str] = []
        if _proxy.proxying():
            for row in preview["resolved"]:
                if row.get("shared"):
                    # plan 결과 행에 job_id 가 이미 있다(R7 1-D) — 행마다 finalize_id_map
                    # 재조회(최대 500 커넥션)를 돌 이유가 없다. 서버 id=job_id(없으면 로컬 id).
                    server_id = row.get("job_id") or str(row["id"])
                    if server_id and server_id not in shared_server_ids:
                        shared_server_ids.append(server_id)
            if shared_server_ids:
                remote = _proxy.proxy_json(
                    "PUT",
                    "/api/generations/workspace/batch",
                    body={
                        "generation_ids": shared_server_ids,
                        "operation": body.operation,
                        "workspace_id": workspace["id"],
                        "workspace_name": workspace["name"],
                    },
                    timeout=30,
                )
                remote_workspace = remote.get("workspace") if isinstance(remote, dict) else None
                if not isinstance(remote_workspace, dict) or remote_workspace.get("id") != workspace["id"]:
                    raise HTTPException(
                        status_code=409,
                        detail="로컬과 서버의 워크스페이스 정보가 일치하지 않습니다. 계정 상태를 새로고침하세요",
                    )

        try:
            result = repo.set_generation_workspace_batch(
                body.generation_ids,
                body.operation,
                workspace,
                owner_uid=mutation_owner_uid,
                final_actor=final_move_actor(request),  # 프로젝트가 바뀌는 최종본은 양쪽 검수자만(Jay 결정 3A)
                check_delivery=AUTH_ENABLED,
            )
        except (repo.FinalMoveDenied, UndeliverableMove) as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except repo.WorkspaceAssignmentError as exc:
            logger.error(
                "워크스페이스 원격 검증 뒤 로컬 재검증 실패: operation=%s workspace=%s error=%s",
                body.operation,
                workspace["id"],
                exc,
            )
            raise _workspace_assignment_error(exc)

        # 격리 test_dev에서는 운영 서버 대신 로컬 manage_hub.db까지 같은 요청에서 갱신한다.
        # 실패해도 workspace 변경은 완료되며 outbox가 남아 다음 대시보드 조회에서 재시도된다.
        try:
            drain_isolated_telemetry()
        except Exception:  # noqa: BLE001
            pass

        # 항목마다 단건 재조회(N+1) 대신 로컬 id 를 한 번에 배치 직렬화한다.
        # 응답 항목·순서는 resolved 순서 그대로, 없는 행 스킵 규칙도 종전과 같다.
        refetched = repo.get_generations_batch([str(row["id"]) for row in result["resolved"]])
        updates = []
        for row in result["resolved"]:
            generation = refetched.get(str(row["id"]))
            if generation:
                updates.append(
                    {"requested_id": str(row["requested_id"]), "generation": generation}
                )
        if any(row.get("shared") for row in result["changed"]):
            team_changes(request).add("team_changed")
        if super_claims:
            foreign_changed = [
                str(row["requested_id"])
                for row in result["changed"]
                if row.get("creator_uid") != owner_uid
            ]
            for offset in range(0, len(foreign_changed), 50):
                chunk = foreign_changed[offset : offset + 50]
                if not chunk:
                    continue
                journal_audit_event(
                    "generation.workspace_super_admin_changed",
                    actor_uid=actor_id(request),
                    target_type="generation_batch",
                    target_id=chunk[0] if len(foreign_changed) == 1 else None,
                    project_id=(result.get("assigned_project") or {}).get("id"),
                    fields=["workspace_id", "workspace_scope", "project_id"],
                    details={
                        "generation_ids": chunk,
                        "operation": body.operation,
                        "workspace_id": workspace["id"],
                        "super_session_id": str(super_claims["j"]),
                        "item_count": len(foreign_changed),
                        "chunk_index": offset // 50,
                        "creator_unchanged": True,
                    },
                )
        return {
            "workspace": workspace,
            "operation": body.operation,
            "changed": [str(row["requested_id"]) for row in result["changed"]],
            "unchanged": [str(row["requested_id"]) for row in result["unchanged"]],
            # #+ 가 함께 배정한 프로젝트(대상 워크스페이스의 유일 프로젝트) — 없으면 null.
            "project": result.get("assigned_project"),
            "updates": updates,
            **delivery_notice(project_moved, (assigned_project or {}).get("id"), verified),
        }


@router.put("/generations/workspace/team-batch")
def set_team_generation_workspace_batch(body: GenerationWorkspaceBatchIn, request: Request):
    """팀 탭 선택을 로컬 복사본이 아니라 공유 서버의 권위 행에 직접 적용한다."""
    with active_account.pinned_account_scope():
        if not _proxy.proxying():
            return set_generation_workspace_batch(body, request)
        workspace = _resolve_workspace_target(
            request,
            workspace_id=body.workspace_id,
            workspace_name=body.workspace_name,
        )
        result = _proxy.proxy_json(
            "PUT",
            "/api/generations/workspace/batch",
            body={
                "generation_ids": body.generation_ids,
                "operation": body.operation,
                "workspace_id": workspace["id"],
                "workspace_name": workspace["name"],
            },
            timeout=30,
            use_super_admin=True,
        )
        remote_workspace = result.get("workspace") if isinstance(result, dict) else None
        if not isinstance(remote_workspace, dict) or remote_workspace.get("id") != workspace["id"]:
            raise HTTPException(
                status_code=409,
                detail="선택한 워크스페이스와 서버의 변경 결과가 일치하지 않습니다",
            )
        return result


def _batch_meta_callbacks(request: Request):
    """FastAPI 권한·프록시 예외를 usecase가 소비할 수 있는 값 콜백으로 변환한다."""
    def can_edit(ref: dict[str, Any]) -> bool:
        try:
            require_edit_generation(request, ref)
            return True
        except HTTPException:
            return False

    def _fetch_server_cards_fanout(gen_ids: list[str]) -> dict[str, dict[str, Any]]:
        """구서버(배치 라우트 없음) 폴백 — 단건 조회 fan-out. 서버 GET /generations/{id} 는
        id_resolve 로 job_id 앵커도 해석하므로 배치와 같은 키로 카드를 되찾는다.
        대량 선택의 순차 왕복 폭주를 막기 위해 상한을 두고, 초과분은 실패로 남긴다."""
        cards: dict[str, dict[str, Any]] = {}
        limited = gen_ids[:_LEGACY_FANOUT_LIMIT]
        if len(gen_ids) > len(limited):
            logger.warning(
                "구서버 단건 폴백 상한 초과 — %d개 중 %d개만 조회(나머지는 실패 처리)",
                len(gen_ids),
                len(limited),
            )
        for gen_id in limited:
            try:
                card = _proxy.proxy_json(
                    "GET", f"/api/generations/{quote(gen_id, safe='')}", timeout=15
                )
            except HTTPException as exc:
                # 개별 404(서버에 없음)·403(열람권한 없음)은 그 항목만 실패로 남긴다.
                if exc.status_code in (404, 403):
                    continue
                raise
            if isinstance(card, dict):
                cards[gen_id] = card
        return cards

    def fetch_server_cards(gen_ids: list[str]) -> dict[str, dict[str, Any]]:
        if not gen_ids:
            return {}
        try:
            result = _proxy.proxy_json(
                "POST",
                "/api/generations/batch",
                body={"gen_ids": gen_ids},
                timeout=15,
            )
        except HTTPException as exc:
            # 404/405만 구서버(배치 라우트 없음) — 단건 폴백. 401/403/5xx 를 여기서 삼키면
            # 인증 만료·서버 장애가 "팀 카드 N건 실패"로 뭉개져 원인이 보이지 않는다(합의 설계).
            if exc.status_code not in (404, 405):
                raise
            return _fetch_server_cards_fanout(gen_ids)
        items = result.get("items") if isinstance(result, dict) else None
        if not isinstance(items, dict):
            return {}
        return {
            requested_id: card
            for requested_id, card in items.items()
            if isinstance(requested_id, str) and isinstance(card, dict)
        }

    return can_edit, fetch_server_cards


@router.put("/generations/tags/batch")
def set_tags_batch(body: GenerationTagsBatchIn, request: Request):
    """다중 태그를 로컬/팀 shadow별 한 트랜잭션으로 저장한다. 항목별 부분 성공은 유지한다."""
    if len(body.items) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 생성물까지 변경할 수 있습니다")
    with _personal_meta_account_scope(request) as my_uid:
        can_edit, fetch_server_cards = _batch_meta_callbacks(request)
        result = generation_personal_meta.set_tags_batch(
            [(item.id, item.tags) for item in body.items],
            auto=body.auto,
            proxying=_proxy.proxying(),
            my_uid=my_uid,
            can_edit=can_edit,
            fetch_server_cards=fetch_server_cards,
        )
    return {"succeeded": result.succeeded, "failed": result.failed}


# {tag:path} — 이름에 '/' 가 들면 주소가 %2F 를 풀어 한 칸 라우트와 안 맞아 지울 수 없었다(서버셋 설계 ①).
@router.delete("/tags/{tag:path}")
def delete_tag(tag: str, request: Request):
    """태그를 generation 에서 삭제(에셋 T 패널 ✕ 와 동일). AUTH on 이면 내 생성물에서만(남의 태그 보존)."""
    return {"removed": repo.delete_tag_everywhere(tag, account_uid=account_scope_uid(request))}


@router.post("/generations/clear-failed")
def clear_failed(request: Request):
    """비정상 종료(성공/진행중 아님) 생성물을 휴지통으로. AUTH on 이면 내 것만(남의 실패본 보존)."""
    return {"removed": repo.delete_failed_orphans(account_uid=account_scope_uid(request))}


@router.post("/generations/trash-hf-missing")
async def trash_hf_missing(request: Request):
    """내 생성물 중 힉스필드에서 삭제된 것(generate get 실패)을 찾아 휴지통으로 보낸다.
    무료 호출(생성 아님). 확인 불가(None)는 건드리지 않는다 — 일시적 오류로 멀쩡한 걸 지우지 않게.
    재등장한 항목은 흐림(hf_missing) 표시만 해제. 반환: {checked, trashed}.
    AUTH on 이면 내 생성물만 검증 대상(남의 잡을 다른 신원 CLI 로 오판·삭제 방지)."""
    fetch_server_candidates = None
    apply_server_results = None
    if _proxy.proxying():
        fetch_server_candidates = lambda: _proxy.proxy_json(
            "GET", "/api/manage/hf-missing-candidates"
        )
        apply_server_results = lambda results: _proxy.proxy_json(
            "POST",
            "/api/manage/hf-missing-apply",
            body={"results": results},
        )

    return await hf_missing.trash_missing_generations(
        account_scope_uid(request),
        fetch_server_candidates=fetch_server_candidates,
        apply_server_results=apply_server_results,
    )


@router.delete("/generations/{gen_id}")
def delete_generation(gen_id: str, request: Request):
    """generation 1건 휴지통행(soft delete). 우리 카탈로그에서만 숨김 —
    힉스필드 원본엔 영향 없음. '지운 생성물 보기' 토글로 흐리게 재표시·복구 가능.
    ★공유 중(팀 발행)인 항목은 삭제 불가 — 팀이 보는 걸 몰래 지우지 못하게. 먼저 공유 해제(S) 후 삭제."""
    with active_account.pinned_account_scope():
        gen, local_id, _ = repo.resolve_and_get(gen_id)
        if not gen:
            if _proxy.proxying():
                raise HTTPException(
                    status_code=403,
                    detail="팀 공유물은 삭제할 수 없습니다. 공유 해제 후 내 작업 탭에서 삭제하세요.",
                )
            return {"deleted": False}
        require_edit_generation(request, gen)  # 본인/admin 만 삭제(권한 먼저 — 존재·공유 정보 안 새게)
        try:
            if gen.get("shared"):
                raise repo.GenerationSharedError
            return {"deleted": repo.move_to_trash_if_unshared(local_id, gen.get("creator_uid"))}
        except repo.GenerationSharedError:
            raise HTTPException(
                status_code=409,
                detail="공유 중인 항목은 삭제할 수 없습니다. 먼저 공유 해제(S)한 뒤 삭제하세요.",
            )


@router.post("/generations/{gen_id}/restore")
def restore_generation(gen_id: str, request: Request):
    """휴지통에서 복구 — 카탈로그에 정상 표시로 되돌림. 본인(또는 admin)만.
    휴지통 항목은 메인 DB 에 없어 require_edit 가 통하지 않으므로, 복구 함수에 소유권 게이트를 건다."""
    gen, local_id, _ = repo.resolve_and_get(gen_id)  # 메인에 있으면 로컬 행(단일 커넥션), 휴지통 id 는 그대로
    gen_id = local_id or gen_id
    if gen:  # 드물게 메인에 있으면 기존 편집 가드
        require_edit_generation(request, gen)
        restored = repo.restore_generation(gen_id)
    else:
        # 휴지통 항목: AUTH off 또는 admin → 게이트 없음, 그 외엔 본인 것만(남의 삭제물 복구 차단).
        is_admin = rbac.has_any_global_role(account_global_roles(request), rbac.ADMIN)
        owner = None if (not AUTH_ENABLED or is_admin) else actor_id(request)
        try:
            restored = repo.restore_generation(gen_id, account_uid=owner)
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
    if restored:
        from ..services.slack_notify import notifier
        notifier.kick()
    return {"restored": restored}


def _my_uid(request: Request) -> Optional[str]:
    """'내 카드' 판정용 uid — AUTH on 이면 로그인 계정, AUTH off 프록시(에이전트)면 활성 계정(서버 로그인)."""
    uid = account_scope_uid(request)
    if not uid and _proxy.proxying():
        from ..active_account import active_uid
        uid = active_uid()
    return uid


@contextmanager
def _personal_meta_account_scope(request: Request):
    """개인메타 판정·저장을 같은 계정에 고정하되 전환 lock은 캡처 중에만 보유한다.

    ★배치뿐 아니라 **단건**도 쓴다(2026-09-13). 단건 경로 안에는 판정과 저장 사이에
     `_proxy.proxy_get` 네트워크 왕복이 있어, 그 사이 다른 창에서 계정을 바꾸면 shadow 가
     **새 계정 DB** 에 저장됐다(코덱스 재현: A 에 안 남고 B 에 색이 저장됨).
    ★lock 은 캡처 동안만 잡는다 — `set_override` 는 컨텍스트 값만 바꾸므로 왕복이 안에
     들어가도 보유 시간이 늘지 않는다(코덱스 확인: `active_account.py:135`).
    """
    from .. import active_account

    with active_account.transition_lock:
        account_key = active_account.account_key() or ""
        my_uid = _my_uid(request)
    token = active_account.set_override(account_key)
    try:
        yield my_uid
    finally:
        active_account.reset_override(token)


def _set_personal_shadow(gen_id, request, *, local_apply, shadow_apply, result_key, result_value):
    """개인메타(색/태그) setter 공통 — 서버 미러 안 함.
    · 내 카드(로컬 행 + 내 것, 또는 단독/local-only)이면 로컬 행에 저장(local_apply).
    · 남의 팀 카드(프록시 + 타인 소유거나 로컬 행 없음)이면 내 로컬 shadow 에만(shadow_apply).
      공유 카드 자체는 안 바꾸므로 require_edit 불필요·서버 미러 없음.
    ★서버 단건 GET 은 프론트가 준 gen_id(팀 카드 서버 UUID)로 — server_id(=job_id)로는 서버가 404."""
    # ★첫 DB 접근부터 저장까지 **한 계정에 고정**한다(2026-09-13). 아래 `_proxy.proxy_get` 을
    #  기다리는 사이 다른 창에서 계정을 바꾸면 `shadow_apply` 가 새 계정 DB 에 썼다(코덱스 재현).
    #  배치 경로는 이미 같은 스코프를 쓰고 있었다 — 단건만 빠져 있었다.
    with _personal_meta_account_scope(request) as my:
        gen, local_id, server_id = _resolve_local_or_reclaim(gen_id, request)
        is_other = (
            bool(gen) and _proxy.proxying()
            and bool(gen.get("creator_uid")) and gen.get("creator_uid") != my
        )
        if gen and not is_other:
            require_edit_generation(request, gen)  # 본인/admin 만
            local_apply(local_id)
            return repo.get_generation(local_id)
        if _proxy.proxying():
            srv = _proxy.proxy_get(f"/api/generations/{gen_id}", request)
            anchor = (
                (srv.get("job_id") or srv.get("id") or gen_id) if isinstance(srv, dict) else gen_id
            )
            shadow_apply(anchor)
            if isinstance(srv, dict):
                srv[result_key] = result_value
                return srv
    raise HTTPException(status_code=404, detail="generation 없음")


@router.put("/generations/{gen_id}/color", response_model=GenerationOut)
def set_color(gen_id: str, body: ColorIn, request: Request):
    """색 — 내 카드=generation.color / 남의 팀 카드=로컬 shadow(gen_color_overlay). 서버 미러 없음."""
    return _set_personal_shadow(
        gen_id, request,
        local_apply=lambda i: repo.set_color(i, body.color),
        shadow_apply=lambda a: repo.set_color_overlay(a, body.color),
        result_key="color", result_value=body.color,
    )


class GenerationColorBatchItem(BaseModel):
    id: str
    color: Optional[str] = None


class GenerationColorsBatchIn(BaseModel):
    items: list[GenerationColorBatchItem] = Field(default_factory=list)


@router.put("/generations/colors/batch")
def set_colors_batch(body: GenerationColorsBatchIn, request: Request):
    """다중 색상을 로컬/팀 shadow별 한 트랜잭션으로 저장한다. 권한·존재 실패는 항목별 반환한다."""
    if len(body.items) > 500:
        raise HTTPException(status_code=400, detail="한 번에 최대 500개 생성물까지 변경할 수 있습니다")
    with _personal_meta_account_scope(request) as my_uid:
        can_edit, fetch_server_cards = _batch_meta_callbacks(request)
        result = generation_personal_meta.set_colors_batch(
            [(item.id, item.color) for item in body.items],
            proxying=_proxy.proxying(),
            my_uid=my_uid,
            can_edit=can_edit,
            fetch_server_cards=fetch_server_cards,
        )
    return {"succeeded": result.succeeded, "failed": result.failed}


@router.put("/generations/{gen_id}/source", response_model=GenerationOut)
def set_source(gen_id: str, body: SourceIn, request: Request):
    """소스 라이브러리 등록/해제(@이름). 등록하면 @ 피커에 노출된다."""
    # source 는 공유 필드(마스킹 안 함) → 공유본이면 서버에도 미러.
    return _set_meta(
        gen_id, request, lambda i: repo.set_source(i, body.name, body.is_source),
        mirror_suffix="source", mirror_body=body.model_dump(),
    )


@router.get("/sources", response_model=list[GenerationOut])
def list_sources(
    request: Request,
    query: str | None = None,
    tag: str | None = None,
    asset_project: str | None = None,
    asset_dir: str | None = None,
):
    """스포트라이트 @/# 피커: 소스 등록된 생성본을 이름/태그로 검색.
    asset_project 가 오면 에셋 파트 소스(현재 폴더 asset_dir 로 스코프)도 함께 반환.
    에셋 소스는 계정별 개인화라 내(actor_id) 것만 합류한다."""
    if asset_project:
        from ._assets_access import asset_name
        asset_project = asset_name(asset_project, request)
    viewer_uid, read_all = _viewer_scope(request)
    member = repo.my_member_projects(viewer_uid) if (viewer_uid and not read_all) else []
    return repo.search_sources(
        query=query,
        tag=tag,
        asset_project=asset_project,
        asset_dir=asset_dir,
        owner_uid=actor_id(request),
        viewer_uid=viewer_uid,
        read_all=read_all,
        member_projects=member,
    )


@router.put("/generations/{gen_id}/comment", response_model=GenerationOut)
def set_comment(gen_id: str, body: CommentIn, request: Request):
    """gen 자체 코멘트 필드 수정 — 본인/admin 만(스레드 코멘트와 별개)."""
    # comment 는 공유 필드(마스킹 안 함) → 공유본이면 서버에도 미러.
    return _set_meta(
        gen_id, request, lambda i: repo.set_comment(i, body.comment),
        mirror_suffix="comment", mirror_body=body.model_dump(),
    )


# ── 생성본 코멘트 스레드(공유, 에셋과 별개) ───────────────────────────────
class GenCommentAddIn(BaseModel):
    text: str
    author: str | None = None
    parent_id: str | None = None
    muted: bool = False  # [구] '내 알림 끄기' — private 로 대체, 구클라 호환용으로만 받는다
    private: bool = False  # 비공개 — 내 로컬 DB 에만 저장, 서버로 절대 안 보냄


class GenCommentEditIn(BaseModel):
    text: str
    worker_id: str | None = None


class GenCommentReadIn(BaseModel):
    worker_id: str | None = None


# 로컬 우선에서 '공유 코멘트'는 팀이 한 스레드를 봐야 하므로 서버에 둔다 — 발행된(shared) 내
# 생성물이거나, 로컬에 없는 팀 항목이면 코멘트는 서버로 위임한다. 비공개(미발행) 로컬 작업만 로컬.
def _comments_on_server(gen: dict | None) -> bool:
    return _proxy.proxying() and (gen is None or bool(gen.get("shared")))


class CommentCountsIn(BaseModel):
    gen_ids: list[str] = Field(default_factory=list, max_length=500)


@router.post("/generations/comment-counts")
def gen_comment_counts(body: CommentCountsIn, request: Request):
    """주어진 gen_id 들의 코멘트 수·미확인 여부(배치). 로컬 우선에서 발행본(서버 공유) 카드의
    코멘트 뱃지를 서버 기준으로 보강할 때 로컬 허브가 이걸 서버로 위임해 받아온다."""
    if _proxy.proxying():
        # 로컬 id ↔ 서버 id(job_id) 변환: 요청은 서버 id 로 보내고 응답 키를 로컬 id 로 되돌린다
        # (로컬 카드 id 로 그대로 위임하면 서버가 못 찾아 공유본 C 뱃지가 0 으로 떴다).
        requested = list(dict.fromkeys(gid for gid in (body.gen_ids or []) if gid))
        # id 마다 finalize_id_map(커넥션 최대 500회) → 배치 1회 해석(R7 1-D).
        # 미해결 id 는 단건 계약과 동일하게 원 id 폴백(서버 위임은 받은 id 그대로).
        meta = repo.resolve_generation_meta_batch(requested)
        srv_of = {
            gid: (
                (meta[gid].get("job_id") or meta[gid].get("id") or gid)
                if gid in meta
                else gid
            )
            for gid in requested
        }
        resp = _proxy.proxy_json(
            "POST", "/api/generations/comment-counts", body={"gen_ids": list(srv_of.values())}
        )
        remote = resp if isinstance(resp, dict) else {}
        # 한계: 요청 id 가 서버 UUID(팀 탭)이고 비공개가 로컬 id 앵커로 저장된 경우, 여기선
        # 배치 규모(≤500) 때문에 서버 재조회 없이 로컬 해석만 하므로 그 조합의 뱃지 수가
        # 빠질 수 있다(스레드 자체는 add/list 의 되찾기 앵커로 항상 온전).
        private = repo.private_generation_comment_counts(requested, actor_id(request))
        merged: dict[str, dict[str, Any]] = {}
        for gid, sid in srv_of.items():
            value = remote.get(sid)
            slot = value.copy() if isinstance(value, dict) else {}
            slot["comment_count"] = int(slot.get("comment_count") or 0) + private.get(gid, 0)
            slot["has_unread"] = bool(slot.get("has_unread"))
            merged[gid] = slot
        return merged
    viewer_uid, read_all = _viewer_scope(request)
    member = repo.my_member_projects(viewer_uid) if (viewer_uid and not read_all) else []
    return repo.generation_comment_counts(
        body.gen_ids, actor_id(request), read_all=read_all, member_projects=member
    )


@router.get("/generations/{gen_id}/comments")
def list_gen_comments(gen_id: str, request: Request):
    """생성본 코멘트 스레드(작성자·시각 포함, 오래된→최신). 공유 스레드에 내 비공개(로컬)를 합친다."""
    with _personal_meta_account_scope(request):
        _check_slack_open_account(request)
        gen = repo.get_generation(gen_id)
        if _comments_on_server(gen):
            _, server_id = repo.finalize_id_map(gen_id)  # 공유본은 서버가 job_id 로 안다
            shared = _proxy.proxy_get(f"/api/generations/{server_id}/comments", request)
            # 비공개는 서버에 없다 — 작성과 같은 앵커 규칙(로컬 행 되찾기 포함)으로 합쳐야
            # 팀 탭(서버 UUID)에서 연 스레드에도 내 비공개가 보인다(합의 BE-P1-4).
            _, r_local_id, r_server_id = _resolve_local_or_reclaim(gen_id, request)
            anchor = r_local_id or r_server_id
            # 비공개 그림 메타는 로컬에서 붙인다(서버 스레드의 그림 메타는 서버가 붙여 온다 — C5 목록은 메타만)
            mine = comment_drawings.attach_meta(repo.list_private_generation_comments(anchor, actor_id(request)))
            merged = ([*shared, *mine] if isinstance(shared, list) else mine)
            merged.sort(key=lambda c: (str(c.get("created_at") or ""), str(c.get("id") or "")))
            return merged
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_view_generation(request, gen)  # 비공개 남의 코멘트 열람 차단(공유/본인만)
        return comment_drawings.attach_meta(repo.list_generation_comments(gen_id, actor_id(request)))


@router.post("/generations/{gen_id}/comments")
def add_gen_comment(gen_id: str, body: GenCommentAddIn, request: Request):
    with _personal_meta_account_scope(request):
        gen = repo.get_generation(gen_id)
        # ★비공개는 프록시를 타지 않는다 — 공유 생성물에 단 것이어도 내 로컬 DB 에만 남는다.
        #  앵커는 목록과 같은 규칙(로컬 행 있으면 로컬 id) — 어디서 열어도 같은 스레드에 보이게.
        if body.private:
            # 공유 팀 서버 본체는 비공개 저장을 거절한다 — 브라우저가 서버에 직결된 배포에서
            # private=true 가 중앙 DB 에 남으면 '비공개=내 로컬에만' 불변식이 깨진다(적대 리뷰 P1).
            if _proxy.is_shared_team_server():
                raise HTTPException(
                    status_code=400, detail="비공개 코멘트는 로컬 허브에서만 저장할 수 있습니다"
                )
            # 앵커 해석(합의 BE-P1-4) — 팀 탭 카드(서버 UUID)는 서버에서 job_id 를 되찾아
            # 내 로컬 행(L)으로 정규화한다. 서버 UUID 그대로 저장하면 같은 생성물을 내 작업
            # 탭(L)으로 열 때 스레드가 갈라져 비공개 메모가 사라져 보인다.
            _, r_local_id, r_server_id = _resolve_local_or_reclaim(gen_id, request)
            anchor = r_local_id or r_server_id
            text = (body.text or "").strip()
            if not text:
                raise HTTPException(status_code=400, detail="빈 코멘트")
            try:
                cid = repo.add_generation_comment(
                    anchor,
                    actor_id(request),
                    text,
                    body.parent_id,
                    body.muted,
                    is_private=True,
                    # 서버 공개 부모 → 로컬 비공개 답글(프록시)은 부모가 로컬에 없는 게 정상.
                    allow_external_parent=_proxy.proxying(),
                )
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            return {"id": cid}
        if _comments_on_server(gen):
            _, server_id = repo.finalize_id_map(gen_id)
            return _proxy.proxy_json(
                "POST", f"/api/generations/{server_id}/comments", body=body.model_dump()
            )
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_view_generation(request, gen)  # 볼 수 있는 것(공유/본인)에만 코멘트 작성
        text = (body.text or "").strip()
        if not text:
            raise HTTPException(status_code=400, detail="빈 코멘트")
        # 작성자는 로그인 신원(creator_uid)으로 귀속 — body.author 는 무시(클라가 'me' 로 보내던
        # 값을 더는 신뢰하지 않는다). AUTH off 면 actor_id 가 'me' 로 떨어져 기존 단독 동작 유지.
        try:
            cid = repo.add_generation_comment(
                gen_id, actor_id(request), text, body.parent_id, body.muted, changes=team_changes(request)
            )
            from ..services.slack_notify import notifier
            notifier.kick()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"id": cid}


# ── 그림 붙인 코멘트(comments-v2) — docs/status/크게보기_코멘트그림_설계_2026-11-05.md §10 C1·C3 ──
# 옛 길(위 POST /comments)은 그대로 둔다. 이 길은 옛 서버에 없으므로 그림이 조용히 버려지지 않는다(404 → 409 안내).
_NO_STORE = {"Cache-Control": "private, no-store"}


class GenCommentV2In(BaseModel):
    id: str  # 클라가 정한 uuid — 같은 요청 재시도는 같은 결과(C1)
    text: str
    parent_id: str | None = None
    private: bool = False
    drawings: list[dict[str, Any]] | None = Field(default=None, max_length=comment_strokes.MAX_DRAWINGS)


def _route_missing(exc: HTTPException) -> bool:
    """서버에 경로 자체가 없음(옛 서버) — FastAPI 기본 404 본문. 생성물 없음·권한 숨김 404 와 구분한다."""
    return exc.status_code == 404 and exc.detail == "Not Found"


def _create_v2(*, gen_id: str, gen_key: str, body: GenCommentV2In, drawings: list[dict[str, Any]],
               request: Request, private: bool, allow_external_parent: bool = False) -> dict[str, Any]:
    try:
        return comment_drawings.create_comment_v2(
            gen_id=gen_id, gen_key=gen_key, author=actor_id(request), comment_id=body.id, text=body.text,
            parent_id=body.parent_id, is_private=private, drawings=drawings,
            allow_external_parent=allow_external_parent)
    except comment_drawings.CommentDeleted as exc:
        raise HTTPException(status_code=410, detail={"result": "deleted", "id": body.id}) from exc
    except comment_strokes.StructureError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except comment_drawings.CommentConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/generations/{gen_id}/comments-v2")
def add_gen_comment_v2(gen_id: str, body: GenCommentV2In, request: Request):
    """글 + 그림(획 목록)을 한 번에 저장. 비공개 = 늘 로컬, 로컬 장부에 있는 id = 처음 장소(로컬)의 결과,
    공유·팀 항목 = 서버의 같은 경로로 위임, 미발행 = 로컬. 응답 {id, result, drawings:[{id, content_hash}]}."""
    if not comment_strokes.is_uuid(body.id):
        raise HTTPException(status_code=400, detail="bad_comment_id")
    try:
        drawings = comment_strokes.normalize_drawings(body.drawings)
    except comment_strokes.StrokeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    with _personal_meta_account_scope(request):
        if body.private:
            if _proxy.is_shared_team_server():  # 서버 본체는 비공개를 받지 않는다(옛 길과 같은 불변식)
                raise HTTPException(status_code=400, detail="비공개 코멘트는 로컬 허브에서만 저장할 수 있습니다")
            _, r_local_id, r_server_id = _resolve_local_or_reclaim(gen_id, request)
            anchor = r_local_id or r_server_id
            return _create_v2(gen_id=anchor, gen_key=anchor, body=body, drawings=drawings, request=request,
                              private=True, allow_external_parent=_proxy.proxying())
        # C1 — 로컬 장부를 공유 분기보다 먼저 본다: 처음 로컬에서 만든 코멘트는 그 사이 발행됐어도 로컬의 처음 결과
        local_retry = comment_drawings.has_request(body.id)
        gen = repo.get_generation(gen_id)
        if not local_retry and _comments_on_server(gen):
            _, server_id = repo.finalize_id_map(gen_id)
            # 기능 조회와 저장을 같은 서버로(호출마다 주소·토큰을 다시 읽지 않게) — 기울인 글자는 옛 서버가 bad_item 으로 거절한다
            with _proxy.pinned_connection((_proxy.base_url(), _proxy.token())):
                if comment_strokes.has_text_rot(body.drawings) and not _proxy.server_has_feature("comment_text_rot"):
                    raise HTTPException(status_code=409, detail="팀 서버 업데이트 뒤 기울인 글자를 붙일 수 있습니다")
                try:
                    return _proxy.proxy_json("POST", f"/api/generations/{server_id}/comments-v2", body=body.model_dump())
                except HTTPException as exc:
                    if _route_missing(exc):
                        raise HTTPException(status_code=409, detail="팀 서버 업데이트 뒤 그림을 붙일 수 있습니다") from exc
                    raise
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_view_generation(request, gen)
        result = _create_v2(gen_id=gen_id, gen_key=gen_id, body=body, drawings=drawings, request=request,
                            private=False)
        from ..services.slack_notify import notifier
        if result["result"] == "created" and repo.comment_gen_shared(body.id):
            team_changes(request).add("team_comments_changed")
        notifier.kick()  # 옛 길(POST /comments)과 같이 저장 때 Slack 알림을 깨운다
        return result


# by-id 코멘트 연산(수정/삭제/확인) 라우팅: 공유본(share 있음)에 달린 코멘트는 — 로컬에 같은 id 가
# 있어도(발행 번들이 같은 id 로 서버에 심음) — 서버 단일 스레드가 정답이므로 서버로 위임한다.
# 내 비공개 작업 코멘트(share 없음)만 로컬에서 처리. comment_gen_shared: None=서버전용/True=공유본/False=비공개.
def _comment_local(comment_id: str) -> bool:
    if not _proxy.proxying():
        return True
    # 비공개는 공유 생성물에 달렸어도 로컬이 정답(서버에 애초에 없다) — shared 판정보다 먼저.
    if repo.generation_comment_is_private(comment_id) is True:
        return True
    return repo.comment_gen_shared(comment_id) is False


@router.put("/generation-comments/{comment_id}")
def edit_gen_comment(comment_id: str, body: GenCommentEditIn, request: Request):
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="빈 코멘트")
    # actor_id는 요청 신원이므로 DB 키만 고정하고 별도 uid override는 쓰지 않는다.
    with _personal_meta_account_scope(request):
        if not _comment_local(comment_id):
            return _proxy.proxy_json(
                "PUT", f"/api/generation-comments/{comment_id}", body=body.model_dump()
            )
        try:
            if repo.edit_generation_comment(comment_id, actor_id(request), text):
                team_changes(request).add("team_comments_changed")
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        return {"ok": True}


@router.delete("/generation-comments/{comment_id}")
def delete_gen_comment(comment_id: str, request: Request):
    with _personal_meta_account_scope(request):
        # 로컬 비공개 답글이 달린 부모는 지우지 못한다(검증 P2) — 부모만 서버에서 사라지면
        # 비공개 답글이 부모 없는 고아로 남는다. 프론트 잠금은 조언일 뿐이라 여기서 강제한다.
        if repo.generation_comment_has_private_children(comment_id):
            raise HTTPException(
                status_code=409,
                detail="비공개 답글이 달려 있어 삭제할 수 없습니다 — 비공개 답글을 먼저 지우세요",
            )
        if not _comment_local(comment_id):
            return _proxy.proxy_json("DELETE", f"/api/generation-comments/{comment_id}")
        try:
            if repo.delete_generation_comment(comment_id, actor_id(request)):
                team_changes(request).add("team_comments_changed")
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except comment_strokes.StructureError as e:  # 삭제 기록 표를 믿을 수 없으면 지우기 전에 거절(C2)
            raise HTTPException(status_code=503, detail=str(e))
        return {"ok": True}


@router.post("/generations/{gen_id}/comments/read")
def read_gen_comments(gen_id: str, body: GenCommentReadIn, request: Request):
    with _personal_meta_account_scope(request):
        gen = repo.get_generation(gen_id)
        if _comments_on_server(gen):
            _, server_id = repo.finalize_id_map(gen_id)
            return _proxy.proxy_json(
                "POST", f"/api/generations/{server_id}/comments/read", body=body.model_dump()
            )
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_view_generation(request, gen)
        repo.mark_generation_comments_read(actor_id(request), gen_id)
        return {"ok": True}


@router.post("/generation-comments/{comment_id}/seen")
def seen_gen_comment(comment_id: str, request: Request):
    """코멘트 한 건 확인 처리(패널에서 NEW 코멘트 클릭). 개인 상태라 멱등·가벼운 처리."""
    with _personal_meta_account_scope(request):
        _check_slack_open_account(request)
        if not _comment_local(comment_id):  # 공유본(서버) 코멘트 확인은 서버 seen 으로
            with _proxy.pinned_connection((_proxy.base_url(), _proxy.token())):
                return _proxy.proxy_json("POST", f"/api/generation-comments/{comment_id}/seen")
        repo.mark_generation_comment_seen(actor_id(request), comment_id)
        return {"ok": True}


def _visible_drawing(comment_id: str, drawing_id: str, request: Request) -> dict[str, Any]:
    """권한 검사를 통과한 코멘트에서만 그림을 꺼낸다 — 비공개는 작성자만, 공개는 그 생성물을 볼 수 있는 사람만."""
    comment, drawing = comment_drawings.load_drawing(comment_id, drawing_id)
    if comment is None or drawing is None:
        raise HTTPException(status_code=404, detail="그림 없음")
    if comment["is_private"]:
        if comment["author"] != actor_id(request):
            raise HTTPException(status_code=404, detail="그림 없음")
    else:
        gen = repo.get_generation(comment["gen_id"])
        if not gen:
            raise HTTPException(status_code=404, detail="그림 없음")
        require_view_generation(request, gen)
    return drawing


@router.get("/generation-comments/{comment_id}/drawings/{drawing_id}")
def get_comment_drawing(comment_id: str, drawing_id: str, request: Request):
    """그림 1장의 획 목록(C5 — 목록에는 메타만). 비공개·미발행 = 로컬, 공유 = 서버 권위(서버 거절을 로컬 사본으로 대신하지 않는다)."""
    with _personal_meta_account_scope(request):
        if not _comment_local(comment_id):
            return JSONResponse(_proxy.proxy_json("GET", f"/api/generation-comments/{comment_id}/drawings/{drawing_id}"),
                                headers=_NO_STORE)
        d = _visible_drawing(comment_id, drawing_id, request)
        return JSONResponse({
            "id": d["id"], "comment_id": d["comment_id"], "idx": d["idx"], "kind": d["kind"],
            "width": d["width"], "height": d["height"], "time_sec": d["time_sec"],
            "strokes": json.loads(d["strokes_json"]), "has_thumb": d["thumb_jpg"] is not None,
            "content_hash": d["content_hash"],
        }, headers=_NO_STORE)


@router.get("/generation-comments/{comment_id}/drawings/{drawing_id}/thumb")
def get_comment_drawing_thumb(comment_id: str, drawing_id: str, request: Request):
    """영상 그림의 목록용 미리보기(JPEG). 없으면 404 — 화면은 획만 보인다(thumb=null 은 정상 계약, C6)."""
    with _personal_meta_account_scope(request):
        if not _comment_local(comment_id):
            data, content_type = _proxy.proxy_bytes(
                f"/api/generation-comments/{comment_id}/drawings/{drawing_id}/thumb",
                max_bytes=comment_strokes.MAX_THUMB_BYTES)
            return Response(content=data, media_type=content_type, headers=_NO_STORE)
        d = _visible_drawing(comment_id, drawing_id, request)
        if d["thumb_jpg"] is None:
            raise HTTPException(status_code=404, detail="미리보기 없음")
        return Response(content=d["thumb_jpg"], media_type="image/jpeg", headers=_NO_STORE)


@router.post("/generations/{gen_id}/cache")
async def cache_one(gen_id: str, request: Request):
    if not MEDIA_PRESERVATION_ENABLED:
        raise HTTPException(
            status_code=409,
            detail="HTTPS URL-only 모드에서는 원본을 서버에 저장하지 않습니다",
        )
    # preflight(해석→권한→큐 등록)를 하나의 동기 helper 로 묶어 스레드에서(R7 1-H) —
    # 로컬 miss 의 _resolve_local_or_reclaim 은 동기 proxy_get(최대 60초)이라 이벤트
    # 루프를 통째로 막았다. 순서 고정: 권한 실패 시 큐 쓰기 0. 등록 뒤 취소는 durable
    # queue 가 남는 것이 계약(보존 워커가 이어서 처리).
    def _preflight() -> str:
        gen, local_id, _ = _resolve_local_or_reclaim(gen_id, request)  # 팀 카드(서버 UUID)→로컬 행
        if not gen:
            raise HTTPException(status_code=404, detail="generation 없음")
        require_view_generation(request, gen)  # 남의 비공개 프롬프트·params·에셋 URL 열람 차단
        repo.request_media_preservation(local_id, "manual", force=True)
        return local_id

    resolved_id = await to_thread_non_abandon(_preflight)  # 취소 시 request 정리보다 스레드 완료 우선
    res = await preserve_generation_now(resolved_id)

    def _assemble() -> dict:
        out = res
        if out is None:
            out = {
                "status": (repo.get_media_preservation(resolved_id) or {}).get(
                    "status", "running"
                )
            }
        out["generation"] = repo.get_generation(resolved_id)
        return out

    return await to_thread_non_abandon(_assemble)


@router.post("/cache-all")
async def cache_all(request: Request):
    """모든 생성물의 미보관 원격 미디어를 관리자 권한으로 일괄 보관한다."""
    from ..deps import require_admin

    require_admin(request)  # 전 계정 미디어 일괄 캐시 — AUTH on 이면 admin 만(AUTH off 면 통과)
    if not MEDIA_PRESERVATION_ENABLED:
        raise HTTPException(
            status_code=409,
            detail="HTTPS URL-only 모드에서는 원본을 서버에 저장하지 않습니다",
        )
    # 전체 DB 규모에 비례하는 항목별 직렬화·개별 커넥션(N+1)을 배치 한 번으로 바꾸고,
    # async 라우트의 이벤트 루프가 SQLite busy 대기(최대 5초)에 막히지 않게 스레드로 격리한다.
    queued = await asyncio.to_thread(repo.request_media_preservation_for_all_done)
    return {"queued": queued, "message": "용량 한도 안에서 백그라운드 보존을 시작했습니다"}
