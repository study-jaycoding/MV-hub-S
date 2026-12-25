"""로컬 실행 생성요청(gen-request) 라우터.

흐름(project_content_hub_push_model):
  버튼 → POST /gen-requests : placeholder 카드 즉시 생성 + 요청 큐잉(요청자 계정 소유)
  에이전트 → GET /gen-requests/pending : 자기 계정 대기 요청을 claim(claimed)
            → begin-submission ACK → 로컬 CLI 로 제출(create-first) →
            POST /gen-requests/{id}/anchor : job_id 앵커(tracking/verifying) →
            POST /gen-requests/{id}/reconcile : 최종 job 으로 권위 보정(done/failed 확정)
            (실패 시 /fail). /fulfill 은 현행 에이전트가 쓰지 않는 구버전 호환 경로다.
서버는 힉스필드 CLI 를 돌리지 않는다. 모든 엔드포인트는 허브 세션 인증 필수.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import ValidationError, model_validator

from .. import active_account, rbac, repo
from ..config import AUTH_ENABLED, DEFAULT_WORKER_ID
from ..emailnorm import norm_email
from ..deps import (
    account_actor_uid,
    account_global_roles,
    actor_id,
    assert_account_current,
    expected_account_differs,
    realtime_scope,
    require_admin,
    require_agent_account,
    require_project_role,
    require_view_generation,
)
from ..models import (
    AnchorIn,
    CanvasLinkResolveIn,
    CanvasLinkRepairIn,
    CanvasManualClaimIn,
    FulfillIn,
    GenerationDeploymentPauseIn,
    GenerationOut,
    GenRequestIn,
    PendingRequestOut,
    RecoveryDecisionIn,
    RecoveryProbeResultIn,
    RegenerateIn,
    SubmissionFingerprintIn,
    WorkspaceContext,
)
from ..services.agent_signals import agent_signals
from ..services import cli_bridge, edit_state
from ..models import (
    AUDIO_MODELS_V1, MEDIA_V2_MODELS, SEEDANCE_AUDIO_LIMITED_MODELS, UPSCALE_MODELS, VIDEO_VOICE_MODELS,
    seedance_audio_reference_error,
)
from ..services.seedance_draft import DraftFinishConflict, DraftResolutionError, DraftSourceUnavailable, finish_params, fresh_params
from ..services.operational_logging import log_event
from ..services.release_update import update_in_progress
from ..services.update_activity import UpdateActivityBusy, list_checkpoint
from ..usecases.gen_requests import (
    CanvasGenerationConflict,
    GenRequestCommand,
    GenerationIdempotencyConflict,
    RecoveryRequeueBlocked,
    anchor_request,
    begin_submission,
    claim_gen_requests,
    confirm_generation_not_submitted_and_requeue,
    confirm_not_submitted_and_requeue,
    fail_request,
    fulfill_request,
    reconcile_request,
    release_claim,
    repair_canvas_generation_links,
    require_submission_recovery,
    submit_gen_request,
)
from ..ws import manager
from ._telemetry import schedule_telemetry_drain

# 규율: 이 파일의 async 핸들러에서 동기 repo(SQLite) 호출을 직접 하지 않는다.
# DB만 쓰는 핸들러는 def로 FastAPI 워커 스레드에서 실행하고, WebSocket 알림 등 await가
# 필요한 핸들러의 DB 호출은 asyncio.to_thread로 이관한다.
router = APIRouter(prefix="/api", tags=["gen-requests"])

_generation_log = logging.getLogger("mvhub.generation")
_AGENT_UPDATE_REQUIRED_MESSAGE = (
    "에이전트 업데이트가 필요합니다. 최신 에이전트로 업데이트한 후 다시 이용해 주세요."
)
_GENERATION_DEPLOYMENT_PAUSE_KEY = "generation_deployment_paused"
_GENERATION_DEPLOYMENT_PAUSE_MESSAGE = (
    "배포 준비로 새 생성 요청과 에이전트 실행 접수를 잠시 중지했습니다. 잠시 후 다시 시도해 주세요."
)
_TRUE_SETTING_VALUES = frozenset({"1", "true", "yes", "on"})
# 구 에이전트는 idle마다 폴링하므로 계정별 안내·운영 로그를 짧게 합친다. 영구 1회성으로
# 만들면 안내 순간 브라우저가 닫혀 있던 사용자가 이후에도 원인을 못 보므로 5분 뒤 재안내한다.
_AGENT_UPDATE_NOTICE_THROTTLE_SECONDS = 300.0
_AGENT_UPDATE_NOTICE_MAX_ACCOUNTS = 4096
_agent_update_notice_at: dict[str, float] = {}


def _generation_deployment_paused() -> bool:
    """DB에 영속된 배포 창 스위치. 키가 없으면 기존 동작(open)을 유지한다."""
    value = repo.get_setting(_GENERATION_DEPLOYMENT_PAUSE_KEY, "0")
    return str(value or "").strip().lower() in _TRUE_SETTING_VALUES


async def _require_generation_deployment_open(*, submission: bool = False) -> None:
    if await asyncio.to_thread(_generation_deployment_paused):
        raise HTTPException(
            status_code=503,
            detail=_GENERATION_DEPLOYMENT_PAUSE_MESSAGE,
            headers={"Retry-After": "60", **(NOT_STARTED if submission else {})},
        )


def _submission_stage_capable(caps: set[str], agent_id: str | None) -> bool:
    """유료 claim 최소 계약. 버전 숫자가 아니라 도장 기능과 인스턴스 신원을 함께 요구한다."""
    return "submission-stage" in caps and bool(agent_id and agent_id.strip())


def _reserve_agent_update_notice(account_email: str) -> bool:
    """같은 계정의 연속 폴링을 안내·로그 한 건으로 합치고 메모리에도 상한을 둔다."""
    now = time.monotonic()
    key = account_email.strip().lower()
    last = _agent_update_notice_at.get(key)
    if last is not None and now - last < _AGENT_UPDATE_NOTICE_THROTTLE_SECONDS:
        return False
    _agent_update_notice_at[key] = now
    if len(_agent_update_notice_at) > _AGENT_UPDATE_NOTICE_MAX_ACCOUNTS:
        cutoff = now - _AGENT_UPDATE_NOTICE_THROTTLE_SECONDS
        for email, notified_at in list(_agent_update_notice_at.items()):
            if notified_at < cutoff:
                _agent_update_notice_at.pop(email, None)
        while len(_agent_update_notice_at) > _AGENT_UPDATE_NOTICE_MAX_ACCOUNTS:
            oldest = min(_agent_update_notice_at, key=_agent_update_notice_at.get)
            _agent_update_notice_at.pop(oldest, None)
    return True


async def _paid_claim_blocked(
    acc: dict,
    caps: set[str],
    agent_id: str | None,
    *,
    route: str,
) -> bool:
    """능력 미달 에이전트의 유료 claim을 막고, 실제 pending이 있을 때만 안내한다."""
    if _submission_stage_capable(caps, agent_id):
        return False

    email = acc["email"]
    agent_signals.touch(email)
    # 안내 판정은 workspace 게이트와 별개다. 어떤 workspace 요청이든 이 계정에 유료 pending이
    # 있으면 구 에이전트로는 처리할 수 없다는 사실을 사용자에게 알려야 한다.
    has_pending = await asyncio.to_thread(
        repo.has_pending_requests,
        email,
        workspace_capable=True,
    )
    if has_pending and _reserve_agent_update_notice(email):
        log_event(
            _generation_log,
            "generation_claim_capability_blocked",
            level=logging.WARNING,
            route=route,
            submission_stage_declared="submission-stage" in caps,
            agent_id_present=bool(agent_id and agent_id.strip()),
            notice_throttle_seconds=int(_AGENT_UPDATE_NOTICE_THROTTLE_SECONDS),
        )
        await manager.broadcast(
            {"type": "flash", "message": _AGENT_UPDATE_REQUIRED_MESSAGE},
            account_uid=realtime_scope(acc),
        )
    return True


# 이번 전송에서 생성·대기열 등록 전에 거절했다는 표식. 같은 키의 앞선 요청이 접수됐는지는 보장하지 않는다.
# 표식 없는 409는 기존 요청·캔버스 충돌일 수 있어 접수 여부가 불명확하다.
NOT_STARTED = {"X-MVHub-Submission": "not-started"}


def _require_matching_project_workspace(pid: str, workspace) -> None:
    """팀 프로젝트 생성물이 다른 워크스페이스 계정으로 제출되는 것을 차단한다."""
    from ..workspace_context import require_matching_project_workspace
    require_matching_project_workspace(pid, workspace, get_project=repo.get_project)


def _validated_generation_workspace(
    workspace: WorkspaceContext, account_email: str
) -> WorkspaceContext:
    """팀 생성 요청을 계정이 실제 접근 가능한 등록부 정보로 정규화한다."""
    if workspace.scope == "unknown":
        # 생성은 CLI의 현재 선택값을 추측해 실행할 수 없다. 구 프론트·직접 API가 workspace를
        # 빼먹더라도 placeholder/큐를 만들기 전에 막아, 구 에이전트가 직전 팀 공간에 과금하는
        # 배포 버전 혼합 사고를 차단한다. unknown 보존이 필요한 ingest/마이그레이션과는 별도 경계다.
        raise HTTPException(
            status_code=409,
            detail=(
                "생성할 워크스페이스 정보가 확인되지 않았습니다 — 프로그램을 최신 버전으로 "
                "업데이트한 뒤 워크스페이스를 다시 선택하세요"
            ),
            headers=dict(NOT_STARTED),
        )
    from ..workspace_context import validated_team_workspace
    return validated_team_workspace(workspace, account_email, auth_enabled=AUTH_ENABLED,
                                    list_workspace_registry=repo.list_workspace_registry,
                                    get_registry_workspace=repo.get_registry_workspace)

def _require_account(request: Request) -> dict:
    """생성요청용 신원. 공용 require_agent_account 로 단일화(신원 규칙 분산 방지)."""
    return require_agent_account(request)


class SubmissionIn(GenRequestIn):
    # 미디어·원본 검증이 실패해도 FastAPI 기본 422 에 create 전체가 실리지 않게 한다.
    @model_validator(mode="wrap")
    @classmethod
    def private_validation(cls, value, handler):
        try:
            return handler(value)
        except ValidationError:
            create = value.get("create") if isinstance(value, dict) else None
            if isinstance(create, dict) and "edit_state" in create:
                raise HTTPException(422, "invalid_edit_state", headers=dict(NOT_STARTED)) from None
            raise


@router.post("/gen-requests", response_model=GenerationOut, status_code=201)
async def create_gen_request(body: SubmissionIn, request: Request):
    """버튼이 호출 — placeholder 카드 즉시 생성 + 로컬 실행요청 큐잉. placeholder 반환.

    라우터는 HTTP/인증/권한/입력검증만 하고, 오케스트레이션(생성·큐잉·signal·PM)은
    usecases.gen_requests.submit_gen_request 가 수행한다(ARCHITECTURE.md)."""
    if await asyncio.to_thread(update_in_progress):
        raise HTTPException(
            status_code=409,
            detail="업데이트 중이거나 상태를 확인할 수 없어 새 생성을 시작할 수 없습니다. 프로그램을 다시 실행한 뒤에도 계속되면 관리자에게 문의하세요",
            headers=dict(NOT_STARTED),
        )
    # 접수 계정과 그 DB 키·활성 uid 를 한 번의 계정 고정 안에서 — 따로 읽으면 그사이(다른 스레드의 로그인 전환·아래 await)
    #   계정이 바뀌어 복사 장부가 다른 키로 남아 영구 대기했다. 전환 락 대기는 워커 스레드에서(이벤트 루프를 막지 않게).
    pin = await asyncio.to_thread(active_account.capture_account_pin)
    with active_account.pinned_account_scope(pin):
        acc = _require_account(request)
    request_account_key = pin[0]
    await asyncio.to_thread(assert_account_current, acc)  # 본문을 받는 사이 차단된 계정 — DB 대기가 이벤트 루프를 막지 않게
    # 답을 잃고 다시 보내는 사이 다른 탭이 다른 계정으로 로그인했으면 그 계정 DB 엔 이 요청표가 없어 새로 만든다 — 보내지 않는다(Jay 결정 2A)
    if expected_account_differs(request, acc["email"]):
        raise HTTPException(status_code=409, detail="그사이 이 PC 의 계정이 바뀌어 보내지 않았습니다 — 화면을 새로 고친 뒤 다시 눌러 주세요",
                            headers=dict(NOT_STARTED))
    await _require_generation_deployment_open(submission=True)
    workspace = await asyncio.to_thread(
        _validated_generation_workspace, body.workspace, acc["email"]
    )
    # AUTH on 미링크 계정도 자기 신원(acct:email)으로 귀속 — acc.get("creator_uid")가 None이면
    # repo 가 get_my_uid()(서버 하우스 uid)로 폴백해 '내 요청'이 남(하우스)의 신원에 귀속되던 것을 막는다.
    # 나중에 실제 uid 확보 시 remap_creator_uid 가 acct:email→user_ 로 정합한다. AUTH off 는 기존대로.
    creator_uid = account_actor_uid(request) if AUTH_ENABLED else acc.get("creator_uid")
    canvas_link = body.canvas_link.model_dump() if body.canvas_link else None

    if body.kind != "create" and body.create and body.create.edit_state is not None:
        raise HTTPException(422, "invalid_edit_state", headers=dict(NOT_STARTED))
    if body.kind == "create":
        if not body.create:
            raise HTTPException(status_code=400, detail="create 본문이 필요합니다")
        data = body.create.model_dump()
        if data["edit_source_gen_id"] is None:
            data.pop("edit_source_gen_id")  # 옛 일반·캔버스 예약과 같은 계약
        destinations = []
        destination_context = None
        if data.get("asset_destinations"):
            from .assets import generation_destinations
            from ..services import shared_connection
            # 미로그인('local') 제출은 usecase 가 쓰는 순간의 활성 계정 DB 로 간다(usecases/gen_requests._account_scoped) — 장부 키·주인 uid 도
            #   전처럼 여기서, 둘을 한자리에서 읽는다. 접수 때 값(빈 키·uid 없음)이면 그사이 로그인한 계정의 작업자가 못 집는다(Codex 재확인 [6]·[7]).
            ledger_key, ledger_uid = pin if request_account_key else (active_account.account_key() or "", active_account.active_uid())
            owner = actor_id(request) if getattr(request.state, 'account', None) else (ledger_uid or actor_id(request))
            destinations = await asyncio.to_thread(generation_destinations, request,
                data["asset_destinations"], workspace.model_dump(), owner)
            data["asset_destinations"] = [{"project": item["project_name"], "dir": item["relative_dir"],
                **({"project_id": item["project_id"]} if item.get("project_id") else {})} for item in destinations]
            destination_context = {"request_account_email": acc["email"], "owner_uid": owner,
                "account_key": ledger_key,
                "server_origin": await asyncio.to_thread(shared_connection.base_url), "workspace": workspace.model_dump()}
        else:
            data.pop("asset_destinations", None)  # An old contract without the field means an empty list.
        from ..repo._common import UnsavedKtResult, require_saved_media
        try:
            require_saved_media(data)
        except UnsavedKtResult as exc:
            raise HTTPException(409, str(exc), headers=dict(NOT_STARTED)) from None
        if data["model"].startswith("kt:"):
            raise HTTPException(409, "KT 모델은 캔버스의 KT 생성에서 사용해 주세요.", headers=dict(NOT_STARTED))
        data["params"] = fresh_params(data["model"], data.get("params"))
        state_json = None
        if body.create.edit_state is not None:
            try:
                state_json = edit_state.encode(body.create.edit_state, data)
            except edit_state.EditStateError as exc:
                raise HTTPException(422, str(exc), headers=dict(NOT_STARTED)) from None
        try:
            await cli_bridge.validate_media_submission(data["model"], data["prompt"], data["params"], data["references"])
        except ValueError as exc:
            raise HTTPException(422, str(exc), headers=dict(NOT_STARTED)) from None
        except cli_bridge.CLIError:
            raise HTTPException(502, "생성 옵션 또는 목소리를 확인할 수 없습니다", headers=dict(NOT_STARTED)) from None
        # project_id 검증(AUTH on) — 남의 프로젝트 id 를 넣어 그 팀 영역에 작업을 주입하거나
        # 존재하지 않는 project_id 로 귀속시키는 것을 막는다. read_only=True 라 그 프로젝트 멤버이거나
        # 전역 read_all(admin·PM·PD)이면 통과. 로컬 허브(AUTH off)는 가드가 즉시 통과(개인 모드 보존).
        pid = (data.get("project_id") or "").strip()
        if pid == "none":
            data["project_id"] = None  # UI sentinel '미분류' 를 저장 전에 정규화(API 직접 호출 대비)
        elif pid:
            await asyncio.to_thread(_require_matching_project_workspace, pid, workspace)
            await asyncio.to_thread(
                require_project_role,
                request,
                pid,
                rbac.CREATOR,
                rbac.SUPERVISOR,
                rbac.PROJECT_MANAGER,
                read_only=True,
            )
        cmd = GenRequestCommand(
            kind="create",
            email=acc["email"],
            creator_uid=creator_uid,
            worker_id=body.create.worker_id or DEFAULT_WORKER_ID,
            source_gen_id=body.source_gen_id,
            workspace=workspace.model_dump(),
            data=data,
            edit_state_json=state_json,
            edit_read_all=not AUTH_ENABLED or (
                bool(body.create.edit_source_gen_id) and rbac.has_global_cap(account_global_roles(request), "read_all")
            ),
            asset_destinations=destinations,
            asset_destination_context=destination_context,
            canvas_link=canvas_link,
            idempotency_key=body.idempotency_key if not canvas_link else None,
            request_contract=(
                {
                    "kind": "create",
                    "workspace": body.workspace.model_dump(),
                    "create": data,
                    "source_gen_id": body.source_gen_id,
                    "regenerate": None,
                }
                if body.idempotency_key and not canvas_link
                else None
            ),
        )
    else:  # regenerate
        if not body.source_gen_id:
            raise HTTPException(status_code=400, detail="source_gen_id 가 필요합니다")
        parent = await asyncio.to_thread(repo.get_generation, body.source_gen_id)
        if not parent:
            raise HTTPException(status_code=404, detail="원본 generation 없음")
        # 비공개·공유 안 된 남의 원본을 id 만 알고 재생성(=프롬프트·소스 복제)하는 우회 차단.
        await asyncio.to_thread(require_view_generation, request, parent)
        if parent.get("generator") == "kt" or (parent.get("model") or "").startswith("kt:"):
            raise HTTPException(409, "KT 결과는 캔버스의 KT 생성에서 다시 만들어 주세요.", headers=dict(NOT_STARTED))
        # 외부 제출 여부가 불명확한 카드를 일반 재생성으로 우회하면 같은 유료 작업이 두 번
        # 만들어질 수 있다. 복구 확인을 먼저 끝내야 기존 요청을 안전하게 다시 실행할 수 있다.
        recovery_request_id = await asyncio.to_thread(
            repo.get_recovery_request_id_for_generation,
            body.source_gen_id,
            acc["email"],
        )
        if recovery_request_id:
            raise HTTPException(
                status_code=409,
                detail=(
                    "외부 제출 여부를 먼저 확인해야 합니다 — 생성 정보에서 "
                    "'미제출 확인 후 다시 실행'을 사용하세요"
                ),
                headers=dict(NOT_STARTED),
            )
        # 재생성본은 부모 project_id 를 상속(import_generation) — 부모가 프로젝트에 속하면 그 프로젝트
        # 접근권도 확인한다. 안 하면 '옛날엔 그 프로젝트 멤버였다가 빠진' 사용자가 자기 옛 생성물을
        # 재생성해 그 팀 영역에 다시 주입하는 우회가 남는다(create 가드와 동일 기준).
        ppid = (parent.get("project_id") or "").strip()
        if ppid and ppid != "none":
            await asyncio.to_thread(_require_matching_project_workspace, ppid, workspace)
            await asyncio.to_thread(
                require_project_role,
                request,
                ppid,
                rbac.CREATOR,
                rbac.SUPERVISOR,
                rbac.PROJECT_MANAGER,
                read_only=True,
            )
        reg = body.regenerate or RegenerateIn()
        recipe = await asyncio.to_thread(repo.gen_recipe, body.source_gen_id)
        media_model = reg.model or (recipe or {}).get("model")
        if media_model in MEDIA_V2_MODELS | AUDIO_MODELS_V1 | VIDEO_VOICE_MODELS | SEEDANCE_AUDIO_LIMITED_MODELS | frozenset(UPSCALE_MODELS):
            # 원본 카드의 레시피로 검사한다 — 요청자 기준 최종 레시피와 다를 수 있는 한계는 기록(Jay 10-28, G 4차 P3).
            seedance_error = seedance_audio_reference_error(media_model, (recipe or {}).get("references") or [])
            if seedance_error:
                raise HTTPException(422, f"원본 카드의 레퍼런스로는 다시 생성할 수 없습니다. {seedance_error} "
                                         "레퍼런스를 다시 넣어 새로 생성하세요.", headers=dict(NOT_STARTED))
            try:
                await cli_bridge.validate_media_submission(media_model, reg.prompt or (recipe or {}).get("prompt", ""),
                                                           (recipe or {}).get("params") or {}, (recipe or {}).get("references") or [])
            except ValueError as exc:
                raise HTTPException(422, str(exc), headers=dict(NOT_STARTED)) from None
            except cli_bridge.CLIError:
                raise HTTPException(502, "생성 옵션 또는 목소리를 확인할 수 없습니다", headers=dict(NOT_STARTED)) from None
        if reg.finish_resolution is not None and not reg.finish_draft:
            raise HTTPException(400, "Draft 완성 요청에만 화질을 지정할 수 있습니다", headers=dict(NOT_STARTED))
        if reg.finish_draft:
            if not creator_uid or parent.get("creator_uid") != creator_uid:
                raise HTTPException(status_code=403, detail="내 계정의 Draft만 고화질로 생성할 수 있습니다")
            if (
                parent.get("workspace_scope") != workspace.scope
                or (parent.get("workspace_id") or None) != workspace.id
            ):
                raise HTTPException(status_code=409, detail="원본 Draft의 워크스페이스를 선택하세요",
                                    headers=dict(NOT_STARTED))
            if any(getattr(reg, key) is not None for key in ("prompt", "model", "color", "worker_id", "auto_tags")):
                raise HTTPException(status_code=400, detail="Draft 고화질 생성에서는 원본 옵션을 변경할 수 없습니다")
            try:
                finish_params(parent, reg.finish_resolution or "1080p")
            except DraftResolutionError as exc:
                raise HTTPException(status_code=422, detail=str(exc), headers=dict(NOT_STARTED)) from exc
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc), headers=dict(NOT_STARTED)) from exc
        # worker_id 는 parent 기준으로 라우터가 계산(usecase 가 parent 를 다시 읽으면 동작이 달라짐).
        cmd = GenRequestCommand(
            kind="regenerate",
            email=acc["email"],
            creator_uid=creator_uid,
            worker_id=reg.worker_id or parent["worker_id"] or DEFAULT_WORKER_ID,
            source_gen_id=body.source_gen_id,
            workspace=workspace.model_dump(),
            regenerate=reg,
            canvas_link=canvas_link,
            idempotency_key=body.idempotency_key if not canvas_link else None,
            request_contract=(
                {
                    "kind": "regenerate",
                    "workspace": body.workspace.model_dump(),
                    "create": None,
                    "source_gen_id": body.source_gen_id,
                    "regenerate": reg.model_dump(),
                }
                if body.idempotency_key and not canvas_link
                else None
            ),
        )

    try:
        gen = await submit_gen_request(cmd)
    except (DraftFinishConflict, DraftSourceUnavailable) as exc:
        # shortcut: 빈 preparing 예약은 남는다. retention 연결 시 placeholder·완성 표식 없는 행만 정리한다.
        raise HTTPException(status_code=409, detail=str(exc), headers=dict(NOT_STARTED)) from exc
    except repo.EditSourceDenied as exc:
        detail = "edit_source_not_found" if cmd.edit_state_json else "수정 원본을 열 수 없습니다"
        raise HTTPException(404, detail, headers=dict(NOT_STARTED)) from exc
    except (CanvasGenerationConflict, GenerationIdempotencyConflict) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not gen:
        raise HTTPException(status_code=500, detail="placeholder 생성 실패")
    schedule_telemetry_drain()
    return gen


@router.get("/gen-requests/deployment-pause")
def generation_deployment_pause(request: Request):
    """현재 배포 창 생성 일시중지 상태(관리자 전용)."""
    require_admin(request)
    return {
        "paused": _generation_deployment_paused(),
        "message": _GENERATION_DEPLOYMENT_PAUSE_MESSAGE,
    }


@router.put("/gen-requests/deployment-pause")
def set_generation_deployment_pause(
    body: GenerationDeploymentPauseIn,
    request: Request,
):
    """배포 창 생성 접수·claim 일시중지를 DB에 영속한다(관리자 전용)."""
    require_admin(request)
    repo.set_setting(_GENERATION_DEPLOYMENT_PAUSE_KEY, "1" if body.paused else "0")
    return {
        "paused": body.paused,
        "message": _GENERATION_DEPLOYMENT_PAUSE_MESSAGE,
    }


@router.post("/gen-requests/canvas-links/resolve")
def resolve_canvas_generation_links(body: CanvasLinkResolveIn, request: Request):
    """재시작한 캔버스가 요청 전 저장한 attempt와 실제 generation 연결을 복구한다."""
    acc = _require_account(request)
    return {
        "links": repo.resolve_canvas_generation_links(acc["email"], body.attempt_ids)
    }


@router.post("/gen-requests/canvas-links/repair")
def repair_orphaned_canvas_links(body: CanvasLinkRepairIn, request: Request):
    """placeholder만 저장된 비정상 종료 지점을 소유권 확인 후 다시 큐잉한다."""
    acc = _require_account(request)
    creator_uid = (
        account_actor_uid(request)
        if AUTH_ENABLED
        else acc.get("creator_uid") or repo.get_my_uid()
    )
    links = [link.model_dump() for link in body.links]
    return {
        "links": repair_canvas_generation_links(acc["email"], creator_uid, links)
    }


@router.get("/gen-requests/canvas-candidates")
def canvas_generation_candidates(request: Request, limit: int = 30):
    """어느 카드에도 안 담긴 내 생성물(진짜 고아)만 수동 복구 후보로 돌려준다.

    카드 소속표에 이미 있는 것은 씬을 열 때 자동으로 합쳐지므로 여기 나오면 안 된다.
    """
    acc = _require_account(request)
    creator_uid = (
        account_actor_uid(request)
        if AUTH_ENABLED
        else acc.get("creator_uid") or repo.get_my_uid()
    )
    ids = repo.list_canvas_generation_candidates(
        acc["email"],
        limit=limit,
        owner_uid=actor_id(request),
        creator_uid=creator_uid or "",
    )
    # ★단건 get_generation 반복(N+1)이 아니라 일괄 조회 — 같은 컬럼셋·첨부 규칙이라 결과는 같다.
    #  3,000건 DB 실측: 30개 36ms→6ms, 100개 116ms→8ms. 개수를 늘려도 거의 안 늘어난다.
    #  dict 라 순서가 없으므로 ids 순서(최신순)로 다시 세운다.
    found = repo.get_generations_batch(ids)
    return {"items": [found[gen_id] for gen_id in ids if gen_id in found]}


@router.get("/gen-requests/canvas-history")
def canvas_generation_history(
    request: Request,
    scene_id: str = "",
    scope: str = "scene",
    limit: int = 0,
    cursor_ts: float | None = None,
    cursor_id: str = "",
    cursor_scene: str = "",
    cursor_card: str = "",
):
    """내 생성물이 '어느 카드에 있었나'의 지난 기록 — (생성물, 씬, 카드)만 가볍게.

    서버는 지금 붙어 있는지 모른다(카드 소속표는 카드 삭제를 모른다). 판정은 로컬 씬 목록을
    가진 클라이언트가 하고, 살아남은 것만 /api/generations/batch 로 본문을 받아간다.

    scope="scene"(기본)은 이 캔버스만 — 인덱스를 타 창이 즉시 뜬다. "other"(다른 캔버스)는
    훑어야 해서 사용자가 눌렀을 때만 읽는다.
    """
    if scope not in ("scene", "other"):
        raise HTTPException(status_code=400, detail="scope 는 scene 또는 other 입니다")
    if not scene_id:
        raise HTTPException(status_code=400, detail="scene_id 가 필요합니다")
    acc = _require_account(request)
    # {"links": [...], "next": {ts, id} | None} — 클라가 '지금 붙어 있나'를 거른 뒤
    # 모자라면 next 로 이어 읽는다(상한으로 끊으면 오래된 복구 대상이 영영 안 보인다).
    return repo.list_card_generation_history(
        acc["email"],
        actor_id(request),
        scene_id,
        scope=scope,
        limit=limit,
        cursor_ts=cursor_ts,
        cursor_id=cursor_id,
        cursor_scene=cursor_scene,
        cursor_card=cursor_card,
    )


@router.post("/gen-requests/canvas-candidates/claim")
def claim_canvas_generation_candidate(body: CanvasManualClaimIn, request: Request):
    """선택한 구버전 생성물을 한 캔버스 카드에 1회 귀속한다."""
    acc = _require_account(request)
    creator_uid = (
        account_actor_uid(request)
        if AUTH_ENABLED
        else acc.get("creator_uid") or repo.get_my_uid()
    )
    claimed = repo.claim_canvas_generation_candidate(
        acc["email"],
        body.generation_id,
        body.scene_id,
        body.card_id,
        owner_uid=actor_id(request),
        creator_uid=creator_uid or "",
    )
    if not claimed:
        raise HTTPException(status_code=404, detail="복구할 수 있는 내 생성 요청이 아닙니다")
    return {"ok": True}


@router.get("/gen-requests/pending-exists")
async def pending_gen_requests_exist(
    request: Request,
    capability: str = "",
    agent_id: str | None = None,
):
    """idle 에이전트가 큐를 선점하지 않고 값싼 읽기로 깨움 신호 유실을 복구한다."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    if await asyncio.to_thread(update_in_progress):
        return {"pending": False}
    await _require_generation_deployment_open()
    caps = {c.strip() for c in capability.split(",") if c.strip()}
    if await _paid_claim_blocked(
        acc,
        caps,
        agent_id,
        route="pending-exists",
    ):
        # 구 에이전트를 실행 루프로 깨우지 않는다. 실제 요청은 그대로 pending이라 신 에이전트가
        # 붙는 즉시 아래 정상 경로에서 발견한다.
        return {"pending": False}
    return {
        "pending": await asyncio.to_thread(
            repo.has_pending_requests,
            acc["email"],
            workspace_capable="workspace" in caps,
            asset_content_capable="asset-content" in caps,
            media_v2_capable="media-v2" in caps,
            audio_models_v1_capable="audio-models-v1" in caps,
            video_voice_v1_capable="video-voice-v1" in caps,
            kling_45_v2_capable="kling-45-v2" in caps,
        )
    }


@contextlib.asynccontextmanager
async def _submission_scope(request: Request):
    """헤더가 없는 옛 작업자는 그대로 둔다. 로컬 DB는 기다리는 동안에도 접수 계정으로 고정."""
    reported = getattr(request, "headers", {}).get("X-MVHub-HF-Email")
    if reported is None or AUTH_ENABLED:
        yield _require_account(request), reported, None
        return
    epoch = getattr(request.state, "account_epoch", active_account.account_epoch())
    pin = await asyncio.to_thread(active_account.capture_account_pin)
    with active_account.pinned_account_scope(pin):
        yield _require_account(request), reported, epoch


def _hf_check(acc: dict, reported: str | None, epoch: int | None) -> str | None:
    if reported is None:
        return None
    expected = norm_email(acc["email"] if AUTH_ENABLED else active_account.account_key())
    if epoch is not None and epoch != active_account.account_epoch():
        result = "unknown"
    elif not AUTH_ENABLED and not expected:
        result = "standalone"
    elif not norm_email(reported):
        result = "unknown"
    else:
        result = "ok" if norm_email(reported) == expected else "mismatch"
    agent_signals.set_hf_hold(acc["email"], result if result in ("unknown", "mismatch") else None)
    return result


@router.get("/gen-requests/pending", response_model=list[PendingRequestOut])
async def pending_gen_requests(
    request: Request,
    limit: int = 16,
    capability: str = "",
    agent_id: str | None = None,
    response: Response = None,
):
    """에이전트가 호출 — 자기 계정 대기 요청을 원자적으로 claim하고 레시피를 반환한다.

    submission-stage 신 에이전트는 claimed로 받아 준비를 끝내고 begin-submission ACK 뒤에만
    placeholder가 running이 된다. 도장 기능이나 agent_id가 없는 에이전트에는 유료 요청을
    내리지 않는다. limit는 에이전트가 지금 제출할 수 있는 요청 수다.
    """
    async with _submission_scope(request) as (acc, reported, epoch):
        claimed = await _pending_for_account(acc, reported, epoch, limit, capability, agent_id, response)
    if claimed:
        # 새 전송 태스크가 요청에만 고정한 DB 계정을 물려받지 않게 한다.
        schedule_telemetry_drain()
    return claimed


async def _pending_for_account(acc, reported, epoch, limit, capability, agent_id, response):
    agent_signals.touch(acc["email"])
    if await asyncio.to_thread(update_in_progress):
        return []
    await _require_generation_deployment_open()
    # capability: 에이전트가 지원 기능을 콤마 목록으로 밝힌다.
    # 'workspace' 가 없으면(구 에이전트) 워크스페이스 지정 요청은 내려주지 않는다 — 지정을
    # 무시하고 현재 CLI 공간에서 실행·과금되는 사고 방지. 구 서버는 이 파라미터를 무시한다(하위호환).
    caps = {c.strip() for c in capability.split(",") if c.strip()}
    if await _paid_claim_blocked(acc, caps, agent_id, route="pending"):
        return []
    check = _hf_check(acc, reported, epoch)
    if response is not None and check:
        response.headers["X-MVHub-HF-Check"] = check
    if check in ("mismatch", "unknown"):
        return []
    # 위 게이트를 통과한 claim은 항상 staged다. agent_id는 공백을 제거해 lease owner로 고정한다.
    lease_owner = agent_id.strip() if agent_id else None
    claimed = await claim_gen_requests(
        acc["email"],
        realtime_scope(acc),
        limit,
        workspace_capable="workspace" in caps,
        lease_owner=lease_owner,
        submission_stage_capable=True,
        asset_content_capable="asset-content" in caps,
        media_v2_capable="media-v2" in caps,
        audio_models_v1_capable="audio-models-v1" in caps,
        video_voice_v1_capable="video-voice-v1" in caps,
        kling_45_v2_capable="kling-45-v2" in caps,
    )
    if claimed and epoch is not None and epoch != active_account.account_epoch():
        for item in claimed:
            await release_claim(acc["email"], realtime_scope(acc), item["id"], lease_owner)
        if response is not None:
            response.headers["X-MVHub-HF-Check"] = "unknown"
        return []
    return claimed


async def _release_claim_on_abort(acc: dict, rid: str, agent_id: str) -> None:
    """게이트 중단 뒤 반환을 끝내되 원래 취소/예외를 덮지 않는다."""
    cleanup = asyncio.create_task(release_claim(acc["email"], realtime_scope(acc), rid, agent_id))
    while not cleanup.done():
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.shield(cleanup)
    if cleanup.cancelled() or cleanup.exception() is not None:
        log_event(
            _generation_log,
            "generation_claim_abort_cleanup_failed",
            level=logging.WARNING,
            request_id=rid,
        )


@router.post("/gen-requests/{rid}/begin-submission")
async def begin_gen_request_submission(
    rid: str,
    request: Request,
    agent_id: str,
    body: SubmissionFingerprintIn | None = None,
    capability: str = "",
):
    """신 에이전트의 실제 `generate create` 직전 CAS. 성공 전에는 유료 CLI를 호출하면 안 된다."""
    async with _submission_scope(request) as (acc, reported, epoch):
        return await _begin_for_account(acc, reported, epoch, rid, agent_id, body, capability)


async def _begin_for_account(acc, reported, epoch, rid, agent_id, body, capability):
    agent_signals.touch(acc["email"])
    row = await asyncio.to_thread(repo.get_gen_request, rid)
    if row and (row.get("account_email") or "").lower() == acc["email"].lower():
        payload = json.loads(row.get("payload") or "{}")
        if (payload.get("media_protocol") == "audio-models-v1" or payload.get("model") in AUDIO_MODELS_V1) and "audio-models-v1" not in {item.strip() for item in capability.split(",")}:
            raise HTTPException(409, "이 생성 요청에는 최신 오디오 작업자가 필요합니다")
        if (payload.get("media_protocol") == "video-voice-v1" or payload.get("model") in VIDEO_VOICE_MODELS) and "video-voice-v1" not in {item.strip() for item in capability.split(",")}:
            raise HTTPException(409, "이 생성 요청에는 최신 보이스 체인지·번역 작업자가 필요합니다")
        if (payload.get("media_protocol") == "media-v2" or payload.get("model") in MEDIA_V2_MODELS) and "media-v2" not in {item.strip() for item in capability.split(",")}:
            raise HTTPException(409, "이 생성 요청에는 최신 미디어 작업자가 필요합니다")
        # 집기에서 이미 거르지만(_KLING_45_V2_GATE) 유료 제출 직전에 한 번 더 막는다(배포 1218d 리뷰 B-01)
        if payload.get("model") == "kling_4_5_preview" and "kling-45-v2" not in {item.strip() for item in capability.split(",")}:
            raise HTTPException(409, "이 생성 요청에는 최신 Kling 작업자가 필요합니다")
    check = _hf_check(acc, reported, epoch)
    if check in ("mismatch", "unknown"):
        await release_claim(acc["email"], realtime_scope(acc), rid, agent_id)
        raise HTTPException(409, "힉스필드 계정 확인 대기 중입니다", headers={"X-MVHub-HF-Check": check})
    applied = await begin_submission(
        acc["email"],
        realtime_scope(acc),
        rid,
        agent_id,
        body.model_dump() if body else None,
    )
    if not applied:
        raise HTTPException(
            status_code=409,
            detail="제출 권한이 만료됐거나 다른 에이전트가 인계했습니다 — 생성하지 않습니다",
        )
    # 순서가 핵심이다. 먼저 submitting을 DB에 기록해야 업데이트 시작 쪽의 2차 집계와
    # 어느 쪽이 먼저 실행돼도 안전하다. checking이 먼저였다면 이 요청을 즉시 pending으로
    # 되돌리고, submitting이 먼저였다면 업데이트 쪽이 활동 1건을 보고 중단한다.
    try:
        blocked = await asyncio.to_thread(update_in_progress)
    except BaseException:
        # 이 await 전 이미 submitting이다. ACK는 아직 주지 않아 CLI는 실행되지 않았다.
        await _release_claim_on_abort(acc, rid, agent_id)
        raise
    if epoch is not None and epoch != active_account.account_epoch():
        await release_claim(acc["email"], realtime_scope(acc), rid, agent_id)
        raise HTTPException(409, "계정이 전환되어 생성 제출을 시작하지 않습니다",
                            headers={"X-MVHub-HF-Check": "unknown"})
    if blocked:
        await release_claim(
            acc["email"],
            realtime_scope(acc),
            rid,
            agent_id,
        )
        raise HTTPException(
            status_code=409,
            detail="업데이트 중이거나 상태를 확인할 수 없어 생성 제출을 시작하지 않습니다. 프로그램을 다시 실행한 뒤에도 계속되면 관리자에게 문의하세요",
        )
    return {"ok": True, "applied": True}


@router.get("/gen-requests/recovery-probes")
def recovery_probe_requests(request: Request, limit: int = 16, capability: str = ""):
    """에이전트가 최신 HF 목록과 대조할 자기 계정의 모호한 제출 지문."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    capable = "kling-45-v2" in {item.strip() for item in capability.split(",")}
    return {"requests": repo.list_recovery_probe_requests(acc["email"], limit=limit, kling_45_v2_capable=capable)}


@router.post("/gen-requests/{rid}/recovery-probe")
def record_recovery_probe(rid: str, body: RecoveryProbeResultIn, request: Request, capability: str = ""):
    """읽기 전용 자동 조사의 후보 수를 ledger에 반영한다. 생성 호출은 이 경로에 없다."""
    acc = _require_account(request)
    if body.outcome == "unique" and (body.candidate_count != 1 or not body.job_id):
        raise HTTPException(status_code=400, detail="유일 후보 결과에는 job_id 1개가 필요합니다")
    if body.outcome in ("no_match", "unreachable") and body.candidate_count != 0:
        raise HTTPException(status_code=400, detail="후보 없음 결과의 개수가 올바르지 않습니다")
    if body.outcome == "multiple" and body.candidate_count < 2:
        raise HTTPException(status_code=400, detail="복수 후보 결과의 개수가 올바르지 않습니다")
    recorded = repo.record_recovery_probe_result(
        rid, acc["email"], body.outcome, body.candidate_count, body.job_id,
        submission_token=body.submission_token,
        kling_45_v2_capable="kling-45-v2" in {item.strip() for item in capability.split(",")},
    )
    if not recorded:
        raise HTTPException(status_code=409, detail="조사 결과를 반영할 복구 보류 요청이 없습니다")
    return {"ok": True, "applied": True, **recorded}


@router.post("/gen-requests/{rid}/release-claim")
async def release_gen_request_claim(
    rid: str,
    request: Request,
    agent_id: str,
):
    """CLI 호출 전에 서버 확인이 실패한 staged claim을 같은 에이전트가 안전하게 반환한다."""
    acc = _require_account(request)
    applied = await release_claim(acc["email"], realtime_scope(acc), rid, agent_id)
    if not applied:
        raise HTTPException(status_code=409, detail="반환할 준비 단계 요청이 없습니다")
    return {"ok": True, "applied": True}


@router.post("/gen-requests/{rid}/recovery-required")
async def mark_gen_request_recovery_required(rid: str, request: Request):
    """CLI 호출은 시작했지만 job_id를 얻지 못한 모호한 결말을 자동 재생성 금지로 격리한다."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    try:
        body = await request.json()
    except Exception:
        # 본문 없는 구 에이전트와 손상된 JSON도 기존 격리 동작을 유지한다.
        body = None
    reason = body.get("reason") if isinstance(body, dict) else None
    applied = await require_submission_recovery(
        acc["email"], realtime_scope(acc), rid, reason=reason
    )
    if not applied:
        raise HTTPException(status_code=409, detail="복구 보류로 전환할 수 없는 요청 상태입니다")
    return {"ok": True, "applied": True}


@router.post("/gen-requests/{rid}/confirm-not-submitted")
async def confirm_gen_request_not_submitted(
    rid: str,
    body: RecoveryDecisionIn,
    request: Request,
):
    """Higgsfield 기록에 외부 작업이 없음을 직접 확인한 경우에만 재큐잉한다."""
    if not body.confirmed_not_submitted:
        raise HTTPException(
            status_code=400,
            detail="외부 생성이 없음을 확인해야 다시 실행할 수 있습니다",
        )
    acc = _require_account(request)
    try:
        applied = await confirm_not_submitted_and_requeue(
            acc["email"], realtime_scope(acc), rid
        )
    except RecoveryRequeueBlocked as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not applied:
        raise HTTPException(status_code=409, detail="재큐잉할 복구 보류 요청이 아닙니다")
    return {"ok": True, "applied": True}


@router.post("/gen-requests/by-generation/{gen_id}/confirm-not-submitted")
async def confirm_generation_not_submitted(
    gen_id: str,
    body: RecoveryDecisionIn,
    request: Request,
):
    """정보창에서 generation id로 호출하는 명시적 복구 동작."""
    if not body.confirmed_not_submitted:
        raise HTTPException(
            status_code=400,
            detail="외부 생성이 없음을 확인해야 다시 실행할 수 있습니다",
        )
    acc = _require_account(request)
    try:
        applied = await confirm_generation_not_submitted_and_requeue(
            acc["email"],
            realtime_scope(acc),
            gen_id,
        )
    except RecoveryRequeueBlocked as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not applied:
        raise HTTPException(status_code=409, detail="재큐잉할 복구 보류 요청이 아닙니다")
    return {"ok": True, "applied": True}


@router.post("/gen-requests/{rid}/fulfill", response_model=GenerationOut)
async def fulfill_gen_request(rid: str, body: FulfillIn, request: Request):
    """에이전트가 로컬 실행 완료 후 호출 — 결과(raw 잡)를 placeholder 에 채우고 done 표시."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    req = await asyncio.to_thread(repo.get_gen_request, rid)
    if not req:
        raise HTTPException(status_code=404, detail="없는 요청")
    if req["account_email"] != (acc.get("email") or "").lower():
        raise HTTPException(status_code=403, detail="내 요청이 아닙니다")
    if req.get("status") in ("done", "failed"):
        # 이미 종결된 요청 → 멱등 무시(에이전트 재시작·중복 보고로 done↔failed 뒤집힘 방지).
        gen = await asyncio.to_thread(repo.get_generation, req["gen_id"])
        if not gen:
            raise HTTPException(status_code=500, detail="결과 조회 실패")
        return gen

    try:
        gen = await fulfill_request(req, rid, body.job, realtime_scope(acc))
    except UpdateActivityBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not gen:
        raise HTTPException(status_code=500, detail="결과 조회 실패")
    schedule_telemetry_drain()
    return gen


@router.post("/gen-requests/{rid}/anchor")
async def anchor_gen_request(
    rid: str, request: Request, job_id: str, verifying: bool = True, body: AnchorIn | None = None,
):
    """에이전트가 job_id 를 확보하면 호출 — placeholder는 running, 요청은 tracking/verifying으로 기록.
    ★가짜 실패 방지 — 실제 힉스필드엔 생성됐는데 우리만 '실패'로 뜨던 문제를 앵커로 막는다.
    verifying=False(create-first 정상 흐름): '생성중'으로 표시(제출 직후 앵커). verifying=True(모호한
    결말·재시작 복구): '확인중'으로 표시. terminal 완료는 되돌리지 않는다."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    req = await asyncio.to_thread(repo.get_gen_request, rid)
    if not req:
        raise HTTPException(status_code=404, detail="없는 요청")
    if req["account_email"] != (acc.get("email") or "").lower():
        raise HTTPException(status_code=403, detail="내 요청이 아닙니다")
    applied = await anchor_request(
        req, rid, job_id, verifying, realtime_scope(acc),
        from_probe=body.from_probe if body else False,
        submission_token=body.submission_token if body else None,
    )
    if applied is None:
        return {"ok": True, "applied": False, "outcome": "stale", "candidate_count": 0, "job_id": None}
    if applied:
        return {"ok": True, "applied": True}
    # ★미적용을 성공처럼 응답하면 에이전트가 크래시-세이프 outbox 에서 앵커를 지워버려
    #  유료 잡의 job_id 가 영영 카드에 안 붙었다(빈 200 이 원인).
    #  - 요청이 이미 종결/소멸: 재전송 무의미 → 200 + applied=False (구 에이전트가 200 을
    #    성공으로 보고 outbox 를 지워도 결과가 같아 무해).
    #  - 요청이 살아 있는데 거부(레이스 등): 재전송해야 함 → **409** — 구 에이전트도 비-200 을
    #    실패로 해석해 outbox 에 남긴다(혼합 배포에서도 앵커 유실 없음).
    latest = await asyncio.to_thread(repo.get_gen_request, rid)
    status = (latest or {}).get("status") or "missing"
    if status in ("done", "canceled", "failed", "missing"):
        return {"ok": True, "applied": False, "request_status": status}
    raise HTTPException(
        status_code=409,
        detail=f"앵커가 아직 반영되지 않았습니다(요청 상태={status}) — 재시도하세요",
    )


@router.get("/gen-requests/update-recovery")
def update_recovery_candidates(request: Request):
    """이번 업데이트 전에 영속 저장한 동일 계정·허브의 작업만 조회한다."""
    acc = _require_account(request)
    email = (acc.get("email") or "").strip().lower()
    agent_signals.touch(email)
    try:
        with active_account.pinned_account_scope((email, None)):
            candidates = list_checkpoint(email)
    except Exception as exc:
        log_event(_generation_log, "generation_update_recovery_pending",
                  level=logging.WARNING, reason="checkpoint_unavailable")
        raise HTTPException(status_code=503, detail="업데이트 전 생성 복구 기록을 확인하지 못했습니다. 다시 확인합니다.") from exc
    return {"candidates": candidates}


@router.get("/gen-requests/reconcile-candidates")
def reconcile_candidates(request: Request):
    """에이전트가 주기적으로 호출 — 이 계정의 '실제 상태 미확정' 로컬 카드 목록을 받아, 각 job_id 를
    자기 CLI 계정으로 generate get 해 확정하고 /reconcile 로 보정 push 한다(push 모델·계정 소유권).
    조회만이라 과금 없음. [{rid, gen_id, job_id}]."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    cands = repo.list_reconcile_candidates((acc.get("email") or "").lower())
    return {"candidates": cands}


@router.post("/gen-requests/{rid}/reconcile")
async def reconcile_gen_request(
    rid: str, body: FulfillIn, request: Request, force_fail_reason: str | None = None
):
    """재조정 — 에이전트가 generate list/get 으로 확보한 '권위 있는' 잡 상태로 placeholder 를 보정한다.
    fulfill 과 달리 이미 종결(done/failed)이어도, 특히 failed→done '되살리기'도 허용한다(가짜 실패 복구).
    안전: job_id 일치 + origin='local' + 내 계정일 때만(repo.apply_reconcile 강조건). 아직 처리중이면 보정 안 함.
    force_fail_reason: create-first 에서 레퍼런스 미부착 등 '로컬 검증 실패'를 되살림 금지로 확정할 때."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    req = await asyncio.to_thread(repo.get_gen_request, rid)
    if not req:
        raise HTTPException(status_code=404, detail="없는 요청")
    if req["account_email"] != (acc.get("email") or "").lower():
        raise HTTPException(status_code=403, detail="내 요청이 아닙니다")
    notes: dict = {}
    try:
        result = await reconcile_request(req, body.job, force_fail_reason, realtime_scope(acc), notes=notes)
    except UpdateActivityBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if notes.get("library_unchanged"):
        # 확인 시각만 바뀐 처리 중 반복 보고 — 모든 창이 목록 전체를 다시 읽지 않게(main.mutation_notify 가 synced 만 뺀다)
        request.state.library_unchanged = True
    if result.get("applied"):
        schedule_telemetry_drain()
    return result


@router.post("/gen-requests/{rid}/fail")
async def fail_gen_request(
    rid: str,
    request: Request,
    reason: str = "로컬 실행 실패",
    job_id: str | None = None,
    hf_status: str | None = None,
):
    """에이전트가 로컬 실행 실패를 보고 — 요청·placeholder 모두 failed.
    job_id/hf_status 를 주면(신에이전트) 그대로, 없으면(구에이전트) 사유 문자열에서 되찾아 placeholder 에
    앵커한다 → generate list ingest 가 새 유령 행을 안 만들고 이 행을 UPDATE(멱등)한다."""
    acc = _require_account(request)
    agent_signals.touch(acc["email"])
    req = await asyncio.to_thread(repo.get_gen_request, rid)
    if not req:
        raise HTTPException(status_code=404, detail="없는 요청")
    if req["account_email"] != (acc.get("email") or "").lower():
        raise HTTPException(status_code=403, detail="내 요청이 아닙니다")
    if req.get("status") in ("done", "failed"):
        return {"ok": True}  # 이미 종결 — 멱등 무시(완료된 것을 실패로 뒤집지 않음)
    applied = await fail_request(req, rid, reason, job_id, hf_status, realtime_scope(acc))
    if applied:
        schedule_telemetry_drain()
    return {"ok": True}
