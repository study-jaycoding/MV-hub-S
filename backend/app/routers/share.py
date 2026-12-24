"""공유·가져오기·최종 선택 라우터.

단독·공유 서버 모드에서는 로컬 SQLite를 직접 변경하고, 작업자 프록시 모드에서는 공유 서버를
권위로 삼아 write-ahead 원장으로 로컬 표시를 수렴시킨다.
"""

from __future__ import annotations

from contextlib import contextmanager
from functools import wraps
from hashlib import sha256
from inspect import signature
from uuid import uuid4
import json
from typing import Annotated, Any

from ..services import kt_result
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from . import _proxy
from ._share_authority import _actor, authority, http_call
from .. import active_account, db, deps, rbac, repo
from ..ws import team_changes
from ..config import DEFAULT_WORKER_ID, MEDIA_PRESERVATION_ENABLED
from ._telemetry import touch_generation_telemetry
from ..db import get_connection
from ..deps import (
    account_global_roles,
    actor_id,
    current_account,
    can_view_generation,
    require_edit_generation,
    require_project_role,
    require_view_generation,
)
from ..models import ShareCommandIn, FinalReviewIn, GenerationOut, IntentOutcomesIn, PublishIn
from ..repo import resolve_usage
from ..repo.share_commands import public_state
from ..repo.restore_generation import RestoreGenerationConflict, database_generation, require_restore_generation
from ..repo.share import SHARE_PROJECT_REQUIRED, ShareProjectRequired
from ..services.async_tools import to_thread_non_abandon
from ..services.event_journal import journal_audit_event
from ..services.media_preservation import preserve_generation_now
from ..services.resolve_selection_monitor import selection_monitor
from ..services.share_state_reconciler import kick_share_state_reconciler
from ..services import share_commands as remote_commands

router = APIRouter(prefix="/api", tags=["share"])



_FINAL_UNPUBLISH_DETAIL = (
    "최종(골드)으로 지정된 항목은 공유를 해제할 수 없습니다 (먼저 최종 해제)"
)


# 단일 정의로 통합(_telemetry.touch_generation_telemetry) — publish.py 와 복붙돼 있던 것.
_touch_telemetry = touch_generation_telemetry


@contextmanager
def _stable_proxy_identity_lock(requested_id: str):
    """잠금 전후 id 매핑이 같은 identity를 가리킬 때만 프록시 변경을 허용한다.

    로컬 행 물질화 등으로 기다리는 사이 server_id가 바뀌면 실제 대상 키를 잡지 않은 상태다.
    원장 prepare 전에 409로 닫아 다음 요청이 새 매핑으로 다시 잠그게 한다.
    """
    server_origin = _proxy.base_url()
    local_id, server_id = repo.finalize_id_map(requested_id)
    locked_key = repo.share_state_identity_key(server_origin, job_anchor=server_id)
    with repo.share_state_action_locks([locked_key]):
        local_id, server_id = repo.finalize_id_map(requested_id)
        actual_key = repo.share_state_identity_key(server_origin, job_anchor=server_id)
        if actual_key != locked_key:
            raise HTTPException(
                status_code=409,
                detail="generation 식별자가 갱신되었습니다. 요청을 다시 시도하세요",
            )
        yield local_id, server_id


def _local_id_from_out(out) -> str | None:
    """프록시 응답(out)의 job_id 앵커로 로컬 행 id 를 되찾는다. 팀 탭 카드는 서버 UUID(id≠job_id, Phase 0b)라
    finalize_id_map(gen_id) 이 로컬을 못 찾아 local_id=None 이 된다 → 서버가 돌려준 job_id 로 로컬 미러
    대상을 확정해, 팀 탭에서 공유해제/최종해도 내작업이 함께 갱신되게 한다."""
    if isinstance(out, dict) and out.get("job_id"):
        return repo.finalize_id_map(out["job_id"])[0]
    return None


def _ensure_not_final_before_unpublish(gen: dict[str, Any] | None) -> None:
    """로컬 미러가 최종이면 서버를 변경하기 전에 공유 해제를 차단한다.

    서버 404를 목표 달성으로 취급하는 프록시 경로에서도 이 검사를 먼저 해야
    ``is_final => shared`` 로컬 불변식이 깨지지 않는다.
    """
    if gen and gen.get("is_final"):
        raise HTTPException(status_code=409, detail=_FINAL_UNPUBLISH_DETAIL)


def _journal_share_change(request: Request, gen: dict[str, Any], *, shared: bool) -> None:
    """실제로 바뀐 공유 상태만 장기 감사 이력에 남긴다.

    프롬프트와 결과 URL은 넣지 않고 생성물·프로젝트 식별자와 공개 여부만 기록한다.
    """
    journal_audit_event(
        "generation.published" if shared else "generation.unpublished",
        actor_uid=actor_id(request),
        target_type="generation",
        target_id=gen.get("id"),
        project_id=gen.get("project_id"),
        fields=["shared"],
        details={"shared": shared},
    )


def _card_answer(request: Request, gen_id: str):
    """검수 동작의 답 — 지금 볼 수 있는 카드면 그대로, 볼 수 없으면 상태 값만(프롬프트·결과·참고 자료는 빼고).

    남의 공유를 내린 검수자는 그 순간부터 그 카드를 볼 수 없다. 404 로 답하면 이미 내려간 것을 다시 내리는 재시도가 실패로 바뀐다.
    """
    gen = repo.get_generation(gen_id)
    if gen is None or can_view_generation(request, gen):
        return gen
    return JSONResponse(public_state(gen))


def _is_remote_generation_missing(exc: HTTPException) -> bool:
    """라우트 자체가 없는 404와 서버에 generation 행이 없는 404를 구분한다.

    업데이트 중 구버전 서버의 FastAPI 기본 404(``Not Found``)를 목표 달성으로 오판하면
    서버 공유는 남아 있는데 로컬 배지만 사라질 수 있다. 현재 서버가 generation 조회 실패에
    쓰는 명시적 detail만 멱등 성공으로 인정하고, 모르는 404는 안전하게 전파한다.
    """
    detail = exc.detail
    if isinstance(detail, dict):
        detail = detail.get("detail")
    return str(detail or "").strip().lower() in {
        "generation 없음",
        "generation not found",
    }


def _prepare_proxy_intent(
    *,
    local_id: str | None,
    server_id: str,
    operation_kind: str,
    desired_shared: bool,
    desired_final: bool,
    base_shared: bool,
    base_final: bool,
    expected_final_by: str | None = None,
    desired_held: bool | None = None,
    base_held: bool | None = None,
    held_open: bool = False,
) -> dict[str, Any]:
    """프록시 mutation의 서버 호출 전 prepared 기록. 실패하면 503으로 서버 호출을 막는다.

    ``held_open``: 보류 축을 주장하지 않는다(원장의 desired_held = NULL) — 결과를 서버만 아는 조작(되살리는 최종 해제)이다.
    없으면 최종 지정 · 해제 · 공유 해제는 '보류 아님'을 주장한다(전과 같다).
    """
    try:
        if desired_held is None and not held_open and operation_kind in {"finalize", "unfinalize", "unpublish"}:
            desired_held = False
        return repo.prepare_share_state_intent(
            _proxy.base_url(),
            server_generation_id=(None if local_id else server_id),
            job_anchor=(server_id if local_id else None),
            local_id=local_id,
            operation_kind=operation_kind,
            desired_shared=desired_shared,
            desired_final=desired_final,
            base_shared=base_shared,
            base_final=base_final,
            expected_final_by=expected_final_by,
            desired_held=desired_held,
            base_held=base_held,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail="공유 상태 원장을 기록하지 못해 서버 호출을 중단했습니다",
        ) from exc


def _transition_proxy_intent(
    ref: dict[str, Any], status: str, **fields: Any
) -> bool:
    return repo.transition_share_state_intent(
        ref["intent_id"],
        ref["intent_seq"],
        ref["claim_token"],
        status,
        **fields,
    )


def _record_proxy_failure(
    ref: dict[str, Any], exc: HTTPException, *, composite_partial: bool = False
) -> None:
    """확정 4xx만 종결한다. 연결/5xx는 서버 결과가 불명이라 prepared를 보존한다."""
    should_kick = False
    try:
        if exc.status_code == 401:
            _transition_proxy_intent(
                ref, "auth_required", last_error_code="remote_auth_required"
            )
        elif 400 <= exc.status_code < 500:
            if composite_partial:
                # 발행은 됐지만 finalize가 거절된 합성 의도다. 3b가 base_shared에 따라
                # 조건부 unpublish 또는 공유 유지+final rejected 정책을 수행해야 한다.
                if _transition_proxy_intent(
                    ref,
                    "pending",
                    observed_state={
                        "shared": True,
                        "is_final": False,
                        "publish_confirmed": True,
                    },
                    last_error_code=f"finalize_remote_{exc.status_code}",
                ):
                    repo.release_share_state_intent_claim(
                        ref["intent_id"], ref["intent_seq"], ref["claim_token"]
                    )
                    should_kick = True
            else:
                _transition_proxy_intent(
                    ref, "rejected", last_error_code=f"remote_{exc.status_code}"
                )
        else:
            # 결과가 불명인 prepared는 즉시 관측 가능하게 route lease만 반납한다.
            repo.release_share_state_intent_claim(
                ref["intent_id"], ref["intent_seq"], ref["claim_token"]
            )
            should_kick = True
    except db.DatabaseEpochChanged:
        raise
    except Exception:  # noqa: BLE001 — 원래 서버 오류를 가리지 않으며 prepared 잔존도 안전하다
        pass
    if should_kick:
        kick_share_state_reconciler()
    # 공유 서버가 늦어 답을 못 받았다 — 실패가 아니라 결과 불명이다. 화면이 이 원장으로 끝을 확인하게 참조를 실어 올린다(Jay 결정 10A)
    if _proxy.upstream_timed_out(exc):
        raise _proxy.slow_with_refs(exc, [repo.intent_ref_entry(ref)]) from exc


@router.get("/share/intents/{intent_id}")
def share_intent_state(intent_id: str, seq: int, scope: str | None = None):
    """늦은 공유·최종 요청의 끝 — pending | confirmed | failed | unknown(+reason). 이 허브의 원장(지금 계정 DB)만 본다(Jay 결정 10A).
    scope = 요청할 때의 계정 — 그사이 허브 계정이 바뀌었으면 남의 원장을 묻지 않고 모름으로 끝낸다(Codex 10A 리뷰)."""
    with _pinned_account_scope():
        if scope is not None and scope != (active_account.account_key() or ""):
            return {"state": "unknown", "reason": "account_changed"}
        return repo.share_intent_outcome(intent_id, seq)


@router.post("/share/intents/outcomes")
def share_intent_outcomes(body: IntentOutcomesIn):
    """여러 늦은 요청의 끝을 한 번에 — 참조 순서대로 {intent_id, seq, state, reason?}. 판정은 위 한 건짜리와 같다(Codex 63회차)."""
    with _pinned_account_scope():
        account = active_account.account_key() or ""
        return [
            {"intent_id": ref.intent_id, "seq": ref.seq,
             **({"state": "unknown", "reason": "account_changed"} if ref.scope is not None and ref.scope != account
                else repo.share_intent_outcome(ref.intent_id, ref.seq))}
            for ref in body.refs
        ]


def _mirror_proxy_success(
    ref: dict[str, Any],
    out: dict[str, Any] | None,
    *,
    local_id: str | None,
    shared: bool,
    is_final: bool,
    final_by: str | None = None,
    shared_by: str | None = None,
    preservation_reason: str | None = None,
) -> bool:
    """서버 성공 관측을 pending으로 보강한 뒤 로컬 적용+converged CAS를 원자로 수행한다."""
    if ref.get("remote_result_json") and isinstance(out, dict):
        shared, is_final, final_by = bool(out.get("shared")), bool(out.get("is_final")), out.get("final_by")
    if ref.get("operation_kind") == "unpublish" or (ref.get("operation_kind") == "final_review" and not shared):
        selection_monitor.share_changed()
    observed = {"shared": shared, "is_final": is_final}
    held = out.get("is_held") if isinstance(out, dict) else None
    if not shared or is_final:
        held = False
    if isinstance(held, bool):
        observed["is_held"] = held
    else:
        held = None  # 구서버 누락을 False로 만들지 않는다.
    if isinstance(out, dict) and out.get("final_by") is not None:
        observed["final_by"] = out.get("final_by")
    server_generation_id = out.get("id") if isinstance(out, dict) else None
    job_anchor = out.get("job_id") if isinstance(out, dict) else None
    matches = (
        shared == bool(ref.get("desired_shared")) and is_final == bool(ref.get("desired_final"))
        and (ref.get("desired_held") is None or held == bool(ref["desired_held"]))
    )
    terminal_status = "converged" if matches else "superseded"
    try:
        transitioned = _transition_proxy_intent(
            ref,
            "pending",
            server_generation_id=(server_generation_id or ref.get("server_generation_id")),
            job_anchor=(job_anchor or ref.get("job_anchor")),
            local_id=local_id,
            observed_state=observed,
        )
        applied = (
            transitioned
            and repo.apply_share_state_intent_local(
                ref["intent_id"],
                ref["intent_seq"],
                ref["claim_token"],
                local_id=local_id,
                shared=shared,
                is_final=is_final,
                is_held=held,
                final_by=final_by,
                shared_by=shared_by,
                preservation_reason=preservation_reason,
                observed_state=observed,
                status=terminal_status,
            )
            == repo.SHARE_STATE_APPLY_APPLIED
        )
    except db.DatabaseEpochChanged:
        raise
    except Exception:
        applied = False
    if not applied:
        try:
            repo.mark_share_state_intent_waiting_local(
                ref["intent_id"], ref["intent_seq"], ref["claim_token"]
            )
        except Exception:  # noqa: BLE001 — prepared/pending 잔존 자체가 재시작 안전망
            pass
        kick_share_state_reconciler()
    elif terminal_status == "superseded" and not ref.get("remote_result_json") and ref.get("operation_kind") in {"hold", "unhold", "final_review", "unfinalize"}:
        if local_id:
            _touch_telemetry(local_id)
        raise HTTPException(409, "검토 상태가 다른 작업으로 변경되었습니다. 새로고침 후 다시 확인해 주세요")
    return applied


def _mirror_pending_response(out: dict[str, Any] | None) -> JSONResponse:
    """response_model 필터를 우회해 실패가 아닌 서버 성공 + 미러 대기 의미를 보존한다."""
    payload = dict(out or {})
    payload["mirror_pending"] = True
    return JSONResponse(status_code=200, content=jsonable_encoder(payload))


def _require_review_response(ref: dict[str, Any], out: Any) -> None:
    if not isinstance(out, dict) or any(
        not isinstance(out.get(field), bool) for field in ("shared", "is_final", "is_held")
    ):
        # 서버가 적용했을 수도 있으므로 rejected로 닫거나 반대로 되돌리지 않는다.
        error = HTTPException(503, "검토 상태를 확인하지 못했습니다. 공유 서버 업데이트를 확인해 주세요")
        _record_proxy_failure(ref, error)
        raise error


def _require_unpublish(request: Request, gen: dict[str, Any]) -> None:
    """공유 해제 권한(B안) — 본인/admin(system), 또는 그 항목 프로젝트의 검수 역할(PM·Supervisor).

    창작자는 자기 공유물을 내릴 수 있고(require_edit_generation 통과), 검수 역할은 팀 전체를
    내릴 수 있다. 미분류(프로젝트 없음)는 검수 역할 개념이 없어 본인/admin 만."""
    try:
        require_edit_generation(request, gen)  # 본인/admin 이면 통과
        return
    except HTTPException as e:
        if e.status_code != 403:
            raise  # 403(권한 없음)만 검수 역할 체크로 넘어감 — 그 외는 전파
    pid = (gen.get("project_id") or "").strip()
    if not (pid and pid != "none"):
        raise HTTPException(status_code=403, detail="공유 해제 권한이 없습니다")
    require_project_role(request, pid, *rbac.REVIEW_ROLES)  # 검수 역할이 아니면 403


@contextmanager
def _pinned_account_scope():
    """이 블록 전체를 '들어올 때의 계정 DB' 하나로 고정한다.

    finalize·unpublish 는 로컬 읽기 → 원장 prepare → 프록시 토큰 → 서버 호출 → 로컬 미러 →
    텔레메트리 → BackgroundTask 등록으로 이어지는 긴 흐름이고, repo·_proxy.token() 은 전부
    **호출 시점의** 활성 계정 DB 를 읽는다. 서버 왕복을 기다리는 사이 다른 창에서 A→B 로
    전환하면 'A 의 intent + B 의 토큰 + B 로 간 미러/텔레메트리' 같은 섞인 조합이 조용히 생긴다.
    첫 DB 접근 전에 키를 한 번 캡처해 override 로 얹으면 응답까지 모든 단계가 같은 계정을 본다.

    캡처 시점의 override 값은 account_key() 가 이미 돌려주던 값과 같아 동작은 그대로고
    (AUTH on 서버는 항상 None → "" → 레거시 단일 DB) '중간 전환에 흔들리지 않음'만 더해진다.
    ★finalize/unpublish 는 동기 def 라우트(threadpool)라 여기서 전환 락을 직접 기다려도
    이벤트 루프를 막지 않는다 — async 라우트라면 _capture_account_scope 를 워커로 빼야 한다.

    ★계정 키와 uid 는 한 쌍으로 캡처해 둘 다 고정한다. 키만 고정하면 라우트 본문의
    active_uid() 가 머신 포인터를 따로 읽어 'DB=A · 소유 uid=B' 오귀속이 남는다(R13-IMPORT-1).
    """
    try:
        with db.pinned_share_operation():
            yield
    except db.DatabaseEpochChanged as exc:
        raise HTTPException(409, {"code": exc.code, "state": "unknown", "recheck_required": True}) from exc


def _account_scoped_route(fn):
    """라우트 호출 전체를 _pinned_account_scope 로 감싼다(동기 라우트 전용).

    functools.wraps 가 __wrapped__ 를 남기므로 FastAPI 의 시그니처 해석(inspect.signature)은
    원래 파라미터를 그대로 보고, 코루틴이 아니므로 종전대로 threadpool 에서 실행된다.
    """

    @wraps(fn)
    def wrapper(*args, **kwargs):
        with _pinned_account_scope():
            bound = signature(fn).bind_partial(*args, **kwargs).arguments
            expected = bound.get("expected_revision")
            if expected is not None and not _proxy.proxying():
                kind = {"hold_generation": "hold", "unhold_generation": "unhold"}.get(fn.__name__, fn.__name__)
                if kind in {"publish", "unpublish", "finalize", "unfinalize", "final_review", "hold", "unhold"}:
                    parameters = ({"state": bound["body"].state} if kind == "final_review" else
                                  {"restore_held": bound.get("restore_held", False)} if kind == "unfinalize" else
                                  {"visibility": bound["body"].visibility} if kind == "publish" else {})
                    return _versioned_local(bound["request"], bound["gen_id"], kind, expected, parameters)
            return fn(*args, **kwargs)

    return wrapper


@router.post("/generations/{gen_id}/publish", response_model=GenerationOut)
@_account_scoped_route
def publish(gen_id: str, body: PublishIn, request: Request, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """generation 을 팀에 발행한다(명시적). 한 generation 은 0~1개의 share.
    발행 = share-set 에 추가(서버 발행은 publish-to-shared 번들 경로가 담당).
    ★네트워크 왕복이 없는 로컬 전용 구간이지만, 읽기(get_generation)~쓰기(publish·보존요청·
    텔레메트리)가 여러 DB 왕복으로 나뉘어 있어 같은 계정 DB 고정을 동일하게 적용한다."""
    if _proxy.proxying():
        # 프록시 모드의 서버 발행은 번들 write-ahead 경로만 허용한다. 이 로컬-only API를
        # 열어 두면 서버에는 없고 이 PC에만 shared인 상태가 생긴다.
        raise HTTPException(
            status_code=400,
            detail="프록시 모드에서는 /api/publish-to-shared 번들 발행을 사용하세요",
        )
    gen = repo.get_generation(gen_id)
    if not gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    require_edit_generation(request, gen)  # 공유는 본인(또는 admin)만 — 남의 작업 공유 불가
    if gen["status"] != "done":
        raise HTTPException(status_code=409, detail="완료된 생성만 발행할 수 있음")
    # 공유자는 항상 인증된 본인 — body.shared_by 는 신뢰하지 않는다(위장 방지).
    # 프론트는 이 필드를 보내지 않으므로 동작 변화 없음(필드는 하위호환용으로만 남김).
    if gen.get("generator") == "kt":
        kt_result.ensure_saved(request, [gen_id])
    shared_by = actor_id(request)
    was_shared = bool(gen.get("shared"))
    try:
        repo.publish(gen_id, shared_by, body.visibility, changes=team_changes(request))
    except ShareProjectRequired:
        raise HTTPException(status_code=409, detail=SHARE_PROJECT_REQUIRED) from None
    if MEDIA_PRESERVATION_ENABLED:
        repo.request_media_preservation(gen_id, "shared")
    _touch_telemetry(gen_id)
    out = repo.get_generation(gen_id)
    if out and not was_shared and out.get("shared"):
        _journal_share_change(request, out, shared=True)
    return out


@router.post("/generations/{gen_id}/unpublish", response_model=GenerationOut)
@_account_scoped_route
def unpublish(gen_id: str, request: Request, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """팀 공유 해제 — share 행을 제거한다(내가 공유한 것을 되돌림).
    ⚠️ 최종(골드)인 항목은 공유 해제 불가 — '최종인데 공유 안 됨' 모순 차단(먼저 최종 해제).
    ★finalize 와 동일하게 첫 DB 접근부터 응답까지 한 계정 DB 로 고정한다(_pinned_account_scope):
    서버 unpublish 왕복 중 계정이 바뀌면 A 원장에 prepare 해 놓고 B 토큰으로 호출하거나
    B DB 에 미러/텔레메트리를 쓰게 된다."""
    requested_id = gen_id
    gen_id = repo.resolve_local_id(gen_id)  # 서버 핸들러가 job_id 로 와도 자기 행을 찾게(내작업탭→서버 방향)
    gen = repo.get_generation(gen_id)
    # 로컬 우선: 발행은 번들로 서버에 올라가 있으므로 '서버 해제'가 진실이다. 서버를 먼저 호출해
    # 성공해야 로컬도 해제한다 — 실패(서버 다운/권한/만료)를 삼키면 "로컬은 해제됨, 팀엔 그대로
    # 노출"이라는 프라이버시 누수가 무음으로 생긴다. 단 404(서버에 이미 없음)는 목표 달성으로 간주.
    if _proxy.proxying():
        with _stable_proxy_identity_lock(requested_id) as (local_id, server_id):
            # 잠금을 기다린 뒤 로컬 final 가드도 다시 읽어 finalize 교차 실행을 직렬화한다.
            current = repo.get_generation(local_id) if local_id else None
            _ensure_not_final_before_unpublish(current)
            ref = _prepare_proxy_intent(
                local_id=local_id,
                server_id=server_id,
                operation_kind="unpublish",
                desired_shared=False,
                desired_final=False,
                base_shared=bool(current.get("shared")) if current else True,
                base_final=bool(current.get("is_final")) if current else False,
            )
            try:
                out = remote_commands.send(_proxy, ref, server_id, "unpublish", expected_revision=expected_revision)
                if out is None:
                    out = _proxy.proxy_json("POST", f"/api/generations/{server_id}/unpublish")
            except HTTPException as exc:
                if exc.status_code != 404 or not _is_remote_generation_missing(exc):
                    _record_proxy_failure(ref, exc)
                    raise
                out = None  # 서버에 이미 없음 = desired shared=false 달성

            if local_id is None:
                local_id = _local_id_from_out(out)
            if local_id is None and out is None:
                # 서버·로컬 모두 없는 멱등 404는 적용할 미러 자체가 없다.
                _transition_proxy_intent(
                    ref,
                    "converged",
                    observed_state={"shared": False, "is_final": False, "is_held": False},
                )
                raise HTTPException(status_code=404, detail="generation 없음")
            mirrored = _mirror_proxy_success(
                ref,
                out,
                local_id=local_id,
                shared=False,
                is_final=False,
            )
            if mirrored and local_id:
                _touch_telemetry(local_id)
                local = repo.get_generation(local_id)
                if local and isinstance(out, dict) and out.get("remote_share_revision") is not None:
                    local.update({key: out.get(key) for key in ("shared", "is_final", "is_held", "final_by", "final_at", "remote_share_revision")})
                return local
            if out is not None:
                return _mirror_pending_response(out)
            if local_id:
                server_state = dict(current or {})
                server_state.update({"shared": False, "is_final": False, "is_held": False})
                return _mirror_pending_response(server_state)
            raise HTTPException(status_code=404, detail="generation 없음")
    # 비프록시(서버 본체/단독 모드): 로컬에서 직접 처리.
    if not gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    _require_unpublish(request, gen)  # 공유 해제 = 본인/admin, 또는 그 프로젝트의 검수 역할(B안)
    try:
        was_shared = repo.unpublish_generation_if_not_final(gen_id, expect_project=gen.get("project_id"))
    except repo.FinalProjectChanged:
        raise HTTPException(status_code=409, detail=_FINAL_PROJECT_CHANGED) from None
    except repo.FinalGenerationUnpublishError as exc:
        raise HTTPException(status_code=409, detail=_FINAL_UNPUBLISH_DETAIL) from exc
    _touch_telemetry(gen_id)
    out = repo.get_generation(gen_id)
    if was_shared:
        team_changes(request).add("team_changed")
    if out and was_shared and not out.get("shared"):
        _journal_share_change(request, out, shared=False)
    return _card_answer(request, gen_id)


# ── v02 CMS — 검수 역할(PM·Supervisor)의 최종(골드) 선별 (로드맵 PART 2) ────────────────────
# 권한을 본 뒤 그사이 다른 사람이 프로젝트를 옮겼다(Jay 결정 3A) — 새 프로젝트 기준으로는 권한을 본 적이 없다.
_FINAL_PROJECT_CHANGED = "그사이 이 생성물의 프로젝트가 바뀌었습니다 — 새로고침한 뒤 다시 시도해 주세요"


def _finalizer_uid(request: Request) -> str | None:
    """최종 지정자 uid — 로그인 계정의 creator_uid, 없으면 제공자(나) uid."""
    acc = current_account(request)
    if acc and acc.get("creator_uid"):
        return acc["creator_uid"]
    try:
        return repo.get_provider().get("uid")
    except Exception:  # noqa: BLE001
        return None


def _capture_account_pin() -> tuple[str, str | None]:
    """계정 DB 키와 그 계정의 uid 를 **같은 전환 락 구간**에서 한 쌍으로 캡처한다.

    둘을 따로 읽으면 그 사이에 낀 전환이 'A DB 에 쓰면서 소유자는 B' 같은 조합을 조용히
    만든다 — 락 안에서 함께 떠야 (A,A) 아니면 (B,B) 만 나온다(R13-IMPORT-1)."""
    return active_account.capture_account_pin()


def _capture_account_scope() -> str:
    """현재 계정 DB 키만 전환 락 아래 짧게 캡처한다(느린 보존·서버 왕복은 락 밖).

    _pinned_account_scope 가 라우트 진입 시 한 번 부르고, 그 override 아래에서 다시 불리는
    BackgroundTask 등록부(add_task 인자)는 같은 키를 그대로 돌려받는다."""
    return _capture_account_pin()[0]


async def _preserve_final_media(local_id: str, account_scope: str, operation=None) -> None:
    """최종(골드) 지정 시 그 생성물의 원본을 로컬로 byte-cache 한다 — 힉스필드 CDN URL 이 나중에 죽어도
    최종본은 로컬 보존본으로 남는다(선택 보존). best-effort: 실패해도 finalize 결과엔 영향 없음.
    ★썸네일 LRU 삭제는 .thumbs 만 대상이라, 여기서 MEDIA_DIR 에 받은 원본 보존본은 지워지지 않는다.

    ★응답 이후(BackgroundTask)에 도는 코드다. ① 동기 DB 는 워커 스레드로 — 여기서 루프를 잡으면
    유지보수 게이트 대기가 서버 전체를 세운다. ② 계정 범위는 라우트에서 캡처한 키로 고정 — 응답
    뒤에 계정 전환이 끼면 B DB 를 읽어 gen 이 None 이 되고 골드 원본 보존이 조용히 유실됐다."""
    if not MEDIA_PRESERVATION_ENABLED:
        return
    try:
        # 과거 2인자 호출에는 UID가 없으므로 다른 활성 계정의 UID를 섞지 않는다.
        with active_account.pinned_account_scope((account_scope or "", None)):
            operation = operation or await to_thread_non_abandon(db.capture_share_operation)
            with db.pinned_share_operation(operation):
                # 요청을 먼저 영속화하므로 프로세스가 중단돼도 새 문맥의 주기 워커가 이어간다.
                gen = await to_thread_non_abandon(repo.get_generation, local_id)
                if not gen or not gen.get("is_final"):
                    return
                await to_thread_non_abandon(repo.request_media_preservation, local_id, "final")
                await preserve_generation_now(local_id)
    except db.DatabaseEpochChanged:
        return  # 복원된 DB에 예전 작업의 실패/완료 기록도 쓰지 않는다.


def _finish_proxy_final(background, local_id, server_id, current, finalizer_uid, expected_revision,
                        ref=None, edit_scope=None, db_generation=None):
    composite = ref is not None
    kind = "edit_finalize" if edit_scope else "finalize"
    if ref is None:
        ref = _prepare_proxy_intent(
            local_id=local_id,
            server_id=server_id,
            operation_kind=kind,
            desired_shared=True,
            desired_final=True,
            desired_held=False,
            base_shared=bool(current.get("shared")) if current else True,
            base_final=bool(current.get("is_final")) if current else False,
            expected_final_by=finalizer_uid,
        )
    try:
        extra = {"parameters": edit_scope, "db_generation": db_generation} if edit_scope else {}
        out = remote_commands.send(_proxy, ref, server_id, kind, expected_revision=expected_revision, **extra)
        if out is None and edit_scope:
            raise HTTPException(409, "공유 서버 업데이트가 필요합니다")
        if out is None:
            out = _proxy.proxy_json("POST", f"/api/generations/{server_id}/finalize")
    except HTTPException as exc:
        _record_proxy_failure(ref, exc, composite_partial=composite)
        raise
    if local_id is None:
        local_id = _local_id_from_out(out)
        current = repo.get_generation(local_id) if local_id else current
    mirrored = _mirror_proxy_success(
        ref,
        out,
        local_id=local_id,
        shared=True,
        is_final=True,
        final_by=finalizer_uid,
        shared_by=(current.get("worker_id") if current else DEFAULT_WORKER_ID),
        preservation_reason="final",
    )
    if mirrored and local_id:
        _touch_telemetry(local_id)
        if MEDIA_PRESERVATION_ENABLED:
            background.add_task(
                _preserve_final_media, local_id, _capture_account_scope(), db.capture_share_operation()
            )
    if edit_scope:
        return json.loads(ref["remote_result_json"])
    return out if mirrored and local_id else _mirror_pending_response(out)


def edit_finalize(request, background, key, scope, revision, db_generation):
    if not _proxy.proxying():
        state = share_command_state(key, request)
        command = remote_commands.build_command(str(uuid4()), key, "edit_finalize", state, scope,
                                                expected_revision=revision)
        command["db_generation"] = db_generation
        return share_command(ShareCommandIn(**command), request)["receipt"]
    with _stable_proxy_identity_lock(key) as (local_id, server_id):
        if server_id != key:
            raise HTTPException(409, "생성물 번호가 바뀌었습니다")
        current = repo.get_generation(local_id) if local_id else None
        return _finish_proxy_final(background, local_id, server_id, current, _finalizer_uid(request), revision,
                                   edit_scope=scope, db_generation=db_generation)


def edit_release(request, key, scope, revision, db_generation):
    if not _proxy.proxying():
        state = share_command_state(key, request)
        command = remote_commands.build_command(str(uuid4()), key, "edit_release", state, scope,
                                                expected_revision=revision)
        command["db_generation"] = db_generation
        share_command(ShareCommandIn(**command), request)
        return
    with _stable_proxy_identity_lock(key) as (local_id, server_id):
        if server_id != key:
            raise HTTPException(409, "생성물 번호가 바뀌었습니다")
        current = repo.get_generation(local_id) if local_id else None
        ref = _prepare_proxy_intent(
            local_id=local_id, server_id=server_id, operation_kind="edit_release",
            desired_shared=True, desired_final=False, desired_held=False,
            base_shared=bool(current.get("shared")) if current else True,
            base_final=bool(current.get("is_final")) if current else True,
        )
        try:
            out = remote_commands.send(_proxy, ref, server_id, "edit_release", scope,
                                       expected_revision=revision, db_generation=db_generation)
            if out is None:
                raise HTTPException(409, "공유 서버 업데이트가 필요합니다")
        except HTTPException as exc:
            _record_proxy_failure(ref, exc)
            raise
        _require_review_response(ref, out)
        local_id = local_id or _local_id_from_out(out)
        if _mirror_proxy_success(ref, out, local_id=local_id, shared=True, is_final=False,
                                 shared_by=(current.get("worker_id") if current else DEFAULT_WORKER_ID)) and local_id:
            _touch_telemetry(local_id)


def _require_remote_review(project_id: str | None) -> None:
    """공유 전인 것의 최종 지정은 발행이 먼저다 — 서버가 최종을 거절할 사람이면 발행도 하지 않는다(팀에 잠깐 보이지 않게)."""
    if not project_id:  # 프로젝트가 없으면 본인·관리자 규칙이라 이 목록과 무관하다
        return
    try:
        answer = _proxy.proxy_json("GET", "/api/projects/my-finalize-roles")
    except HTTPException as exc:
        if exc.status_code in {404, 405}:
            raise HTTPException(status_code=409, detail="공유 서버 업데이트가 필요합니다") from exc
        raise
    allowed = answer.get("project_ids") if isinstance(answer, dict) else None
    if not isinstance(allowed, list) or not all(isinstance(pid, str) for pid in allowed):
        raise HTTPException(status_code=503, detail="최종 지정 권한을 확인하지 못했습니다")
    if not {"*", project_id} & set(allowed):
        raise HTTPException(status_code=403, detail="이 프로젝트에서 최종을 지정할 권한이 없습니다")


@router.post("/generations/{gen_id}/finalize", response_model=GenerationOut)
@_account_scoped_route
def finalize(gen_id: str, request: Request, background: BackgroundTasks, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """생성본을 최종(골드)으로 지정 — 그 프로젝트의 검수 역할(PM·Supervisor)만. AUTH off 면 통과.
    최종은 곧 후보 확정이므로 공유(share)가 없으면 함께 발행한다(게이트 아님: 공유는 이미 자유).
    로컬 우선: 골드는 '공유된 항목의 서버 상태'다. 프록시 모드면 (필요시 번들 발행 후) 서버에
    finalize 를 위임하고 — 역할 검증·골드 상태는 서버가 가진다 — 내 로컬 카드에도 골드를 미러한다.
    ★첫 DB 접근(resolve_local_id)부터 응답까지 한 계정 DB 로 고정한다(_pinned_account_scope).
    프록시 토큰·intent·미러·텔레메트리·BackgroundTask 인자가 전부 같은 계정을 보게 하기 위함."""
    requested_id = gen_id
    gen_id = repo.resolve_local_id(gen_id)  # 서버 핸들러가 job_id 로 와도 자기 행을 찾게(내작업탭→서버 방향)
    gen = repo.get_generation(gen_id)
    if _proxy.proxying():
        if gen and gen.get("generator") == "kt" and not gen.get("shared"):
            _require_remote_review(gen.get("project_id"))
            kt_result.ensure_saved(request, [gen_id])
        with _stable_proxy_identity_lock(requested_id) as (local_id, server_id):
            current = repo.get_generation(local_id) if local_id else None
            finalizer_uid = _finalizer_uid(request)
            composite = bool(current is not None and not current.get("shared"))
            if composite:
                if current["status"] != "done":
                    raise HTTPException(status_code=409, detail="완료된 생성만 최종 지정할 수 있음")
                _require_remote_review(current.get("project_id"))
                from .publish import publish_bundle_to_server

                pub = publish_bundle_to_server(
                    [local_id],
                    operation_kind="composite_finalize",
                    desired_final=True,
                    expected_final_by=finalizer_uid,
                    settle_intents=False,
                    expected_project=current.get("project_id") or "",
                    **({"expected_revision": expected_revision} if expected_revision is not None else {}),
                )
                if pub.remote_accepted:
                    selection_monitor.share_changed()
                ref = pub.intent_refs.get(server_id)
                if not ref:
                    raise HTTPException(
                        status_code=503,
                        detail="합성 최종 원장을 찾지 못해 서버 finalize를 중단했습니다",
                    )
                if ref.get("remote_result_json"):
                    expected_revision = json.loads(ref["remote_result_json"])["share_revision"]
                # 서버 발행 승인 여부로 판정한다. 로컬 미러 실패는 원장 대기일 뿐 finalize를
                # 되돌리거나 중단할 이유가 아니다.
                if not pub.remote_accepted:
                    raise HTTPException(
                        status_code=409,
                        detail=pub.get("message")
                        or "서버가 발행을 반영하지 않아 최종 지정을 중단했습니다",
                    )
            else:
                ref = None
            return _finish_proxy_final(background, local_id, server_id, current, finalizer_uid, expected_revision, ref)
    # 비프록시(서버 본체/단독 모드): 로컬에서 직접 처리.
    if not gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    if gen["status"] != "done":
        raise HTTPException(status_code=409, detail="완료된 생성만 최종 지정할 수 있음")
    if gen.get("project_id"):
        # 골드(최종) 결정권 = 그 프로젝트의 검수 역할(PM·Supervisor).
        # 전역 admin 은 최상위 관리자라 예외로 통과.
        if not rbac.has_any_global_role(account_global_roles(request), rbac.ADMIN):
            require_project_role(request, gen["project_id"], *rbac.REVIEW_ROLES)
    else:
        # 프로젝트 미배정 → 검수 역할 개념이 없다. 본인/admin 만(남의 비공개 강제 공유 차단).
        require_edit_generation(request, gen)
    # 최종 = 후보 확정 → 공유 동반. 공유 확인부터 final 기록까지 한 쓰기락으로 묶어
    # 로컬 unpublish가 둘 사이에 끼어드는 모순(is_final=1, share 없음)을 차단한다.
    # 권한은 위에서 지금 귀속(gen.project_id)으로 봤다 — 쓰기 트랜잭션 안에서 그 귀속 그대로인지 다시 본다(Jay 결정 3A·C10).
    try:
        if gen.get("generator") == "kt":
            kt_result.ensure_saved(request, [gen_id])
        repo.finalize_generation_with_share(
            gen_id, actor_id(request), _finalizer_uid(request), "team", expect_project=gen.get("project_id"),
            may_share=can_view_generation(request, {**gen, "shared": False}), changes=team_changes(request),
        )
    except LookupError:
        raise HTTPException(status_code=404, detail="generation 없음") from None
    except repo.FinalProjectChanged:
        raise HTTPException(status_code=409, detail=_FINAL_PROJECT_CHANGED) from None
    except ShareProjectRequired:
        raise HTTPException(status_code=409, detail=SHARE_PROJECT_REQUIRED) from None
    _touch_telemetry(gen_id)
    journal_audit_event(
        "generation.finalized",
        actor_uid=actor_id(request),
        target_type="generation",
        target_id=gen_id,
        project_id=gen.get("project_id"),
        fields=["is_final", "final_by", "final_at"],
        details={"is_final": True},
    )
    # 기본 URL-only 모드에서는 최종 선택이 원본 다운로드를 시작하지 않는다.
    if MEDIA_PRESERVATION_ENABLED:
        background.add_task(_preserve_final_media, gen_id, _capture_account_scope(), db.capture_share_operation())
    return _card_answer(request, gen_id)


@router.post("/generations/{gen_id}/unfinalize", response_model=GenerationOut)
@_account_scoped_route
def unfinalize(gen_id: str, request: Request, restore_held: bool = False, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """최종(골드) 해제 → 일반 공유 상태로 복귀(공유는 유지). 검수 역할(PM·Supervisor)만.
    ``?restore_held=1``(새 앱이 붙인다 — Jay 2026-10-14): 최종이 되던 순간에 보류였던 것은 **보류로** 돌아온다. 표식이 없으면
    전과 같다(공유로) — 옛 앱의 원장은 해제 뒤의 보류를 False 로 기대해서, 서버가 알아서 되살리면 맞게 바뀌고도 409 가 된다.
    옛 서버는 모르는 쿼리를 무시한다(전처럼 공유로).
    ★unpublish 와 같은 구조(원장 prepare → 서버 왕복 → 로컬 미러)라 같은 계정 고정을 쓴다."""
    requested_id = gen_id
    gen_id = repo.resolve_local_id(gen_id)  # 서버 핸들러가 job_id 로 와도 자기 행을 찾게(내작업탭→서버 방향)
    gen = repo.get_generation(gen_id)
    if _proxy.proxying():
        with _stable_proxy_identity_lock(requested_id) as (local_id, server_id):
            current = repo.get_generation(local_id) if local_id else None
            ref = _prepare_proxy_intent(
                local_id=local_id,
                server_id=server_id,
                operation_kind="unfinalize",
                desired_shared=True,
                desired_final=False,
                base_shared=bool(current.get("shared")) if current else True,
                base_final=bool(current.get("is_final")) if current else True,
                # 되살리는 해제의 결과(보류 | 공유)는 서버만 안다 — 보류 축을 주장하지 않고, 응답의 값을 그대로 미러한다
                held_open=restore_held,
            )
            try:
                out = remote_commands.send(_proxy, ref, server_id, "unfinalize", {"restore_held": restore_held}, expected_revision=expected_revision)
                if out is None:
                    out = _proxy.proxy_json("POST", f"/api/generations/{server_id}/unfinalize",
                                            **({"params": {"restore_held": 1}} if restore_held else {}))
            except HTTPException as exc:
                _record_proxy_failure(ref, exc)
                raise
            _require_review_response(ref, out)
            if local_id is None:
                local_id = _local_id_from_out(out)
                current = repo.get_generation(local_id) if local_id else current
            mirrored = _mirror_proxy_success(
                ref,
                out,
                local_id=local_id,
                shared=out["shared"],
                is_final=out["is_final"],
                final_by=out.get("final_by"),
                shared_by=(current.get("worker_id") if current else DEFAULT_WORKER_ID),
            )
            if mirrored and local_id:
                _touch_telemetry(local_id)
                return out
            return _mirror_pending_response(out)
    if not gen:
        raise HTTPException(status_code=404, detail="generation 없음")
    if gen.get("project_id"):
        # 골드(최종) 결정권 = 그 프로젝트의 검수 역할(PM·Supervisor).
        # 전역 admin 은 최상위 관리자라 예외로 통과.
        if not rbac.has_any_global_role(account_global_roles(request), rbac.ADMIN):
            require_project_role(request, gen["project_id"], *rbac.REVIEW_ROLES)
    else:
        require_edit_generation(request, gen)  # 미배정 → 본인/admin 만
    try:
        restored = repo.release_final(gen_id, restore_held=restore_held, expect_project=gen.get("project_id"),
                                      may_share=can_view_generation(request, {**gen, "shared": False}),
                                      changes=team_changes(request))
    except LookupError:
        raise HTTPException(status_code=404, detail="generation 없음") from None
    except repo.FinalProjectChanged:
        raise HTTPException(status_code=409, detail=_FINAL_PROJECT_CHANGED) from None
    _touch_telemetry(gen_id)
    # 기록은 잠금 안에서 실제로 바뀐 것만 — 되살리는 길에서 이미 최종이 아니었으면(None) 바꾼 것이 없다
    if restored is not None:
        journal_audit_event(
            "generation.unfinalized",
            actor_uid=actor_id(request),
            target_type="generation",
            target_id=gen_id,
            project_id=gen.get("project_id"),
            fields=["is_final", "final_by", "final_at"],
            details={"is_final": False},
        )
    if restored:
        journal_audit_event(
            "generation.held", actor_uid=actor_id(request), target_type="generation", target_id=gen_id,
            project_id=gen.get("project_id"), fields=["is_held"], details={"is_held": True, "restored": True},
        )
    return _card_answer(request, gen_id)


@router.post("/generations/{gen_id}/final-review", response_model=GenerationOut)
@_account_scoped_route
def final_review(gen_id: str, body: FinalReviewIn, request: Request, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """최종을 명시적으로 일반/공유/보류로 전환한다. 중간 상태는 노출하지 않는다."""
    target = body.state
    if _proxy.proxying():
        with _stable_proxy_identity_lock(gen_id) as (local_id, server_id):
            current = repo.get_generation(local_id) if local_id else None
            ref = _prepare_proxy_intent(
                local_id=local_id, server_id=server_id, operation_kind="final_review",
                desired_shared=target != "unshared", desired_final=False, desired_held=target == "held",
                base_shared=bool(current.get("shared")) if current else True,
                base_final=bool(current.get("is_final")) if current else True,
                base_held=current.get("is_held") if current else None,
            )
            try:
                out = remote_commands.send(_proxy, ref, server_id, "final_review", {"state": target}, expected_revision=expected_revision)
                if out is None:
                    out = _proxy.proxy_json("POST", f"/api/generations/{server_id}/final-review", body={"state": target})
            except HTTPException as exc:
                if exc.status_code == 404 and _is_remote_generation_missing(exc) and target == "unshared":
                    if local_id is None:
                        _transition_proxy_intent(ref, "converged", observed_state={
                            "shared": False, "is_final": False, "is_held": False,
                        })
                        raise
                    out = {**(current or {}), "shared": False, "is_final": False, "is_held": False,
                           "final_by": None, "final_at": None}
                else:
                    _record_proxy_failure(ref, exc)
                    if exc.status_code == 404 and not _is_remote_generation_missing(exc):
                        raise HTTPException(409, "최종 상태 변경을 사용하려면 공유 서버를 업데이트해 주세요") from exc
                    raise
            _require_review_response(ref, out)
            if local_id is None:
                local_id = _local_id_from_out(out)
                current = repo.get_generation(local_id) if local_id else current
            mirrored = _mirror_proxy_success(
                ref, out, local_id=local_id, shared=out["shared"], is_final=out["is_final"],
                final_by=out.get("final_by"),
                shared_by=current.get("worker_id") if current else DEFAULT_WORKER_ID,
            )
            if mirrored and local_id:
                _touch_telemetry(local_id)
                return {**(repo.get_generation(local_id) or {}), **out}  # 볼 수 없게 된 카드의 답은 상태만 온다
            return _mirror_pending_response(out)

    gen_id = repo.resolve_local_id(gen_id)
    gen = repo.get_generation(gen_id)
    if not gen:
        raise HTTPException(404, "generation 없음")
    if gen.get("project_id"):
        if not rbac.has_any_global_role(account_global_roles(request), rbac.ADMIN):
            require_project_role(request, gen["project_id"], *rbac.REVIEW_ROLES)
    else:
        require_edit_generation(request, gen)
    try:
        previous = repo.transition_final_review(
            gen_id, target, gen.get("worker_id") or DEFAULT_WORKER_ID, expect_project=gen.get("project_id"),
            may_share=can_view_generation(request, {**gen, "shared": False}),
        )
    except LookupError:
        raise HTTPException(404, "generation 없음") from None
    except repo.FinalProjectChanged:
        raise HTTPException(409, _FINAL_PROJECT_CHANGED) from None
    except ShareProjectRequired:
        raise HTTPException(409, SHARE_PROJECT_REQUIRED) from None
    except repo.GenerationHoldStateError as exc:
        messages = {
            "not_found": "generation 없음", "not_done": "완료된 생성물만 상태를 변경할 수 있습니다",
            "deleted": "휴지통의 생성물은 상태를 변경할 수 없습니다",
            "not_final": "최종 상태가 변경되었습니다. 새로고침 후 다시 확인해 주세요",
        }
        raise HTTPException(404 if exc.reason == "not_found" else 409, messages[exc.reason]) from exc
    _touch_telemetry(gen_id)
    journal_audit_event(
        "generation.unfinalized", actor_uid=actor_id(request), target_type="generation", target_id=gen_id,
        project_id=gen.get("project_id"), fields=["is_final", "final_by", "final_at"], details={"is_final": False},
    )
    if previous["shared"] or target != "unshared":
        team_changes(request).add("team_changed")
    if previous["shared"] != (target != "unshared"):
        _journal_share_change(request, gen, shared=target != "unshared")
    if bool(previous["is_held"]) != (target == "held"):
        journal_audit_event(
            "generation.held" if target == "held" else "generation.unheld",
            actor_uid=actor_id(request), target_type="generation", target_id=gen_id,
            project_id=gen.get("project_id"), fields=["is_held"], details={"is_held": target == "held"},
        )
    return _card_answer(request, gen_id)


def _change_generation_hold(gen_id: str, request: Request, *, held: bool, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    """검토 보류/복귀. 서버 판정만 미러하며 원본 다운로드는 시작하지 않는다."""
    if _proxy.proxying():
        with _stable_proxy_identity_lock(gen_id) as (local_id, server_id):
            current = repo.get_generation(local_id) if local_id else None
            ref = _prepare_proxy_intent(
                local_id=local_id,
                server_id=server_id,
                operation_kind="hold" if held else "unhold",
                desired_shared=True,
                desired_final=False,
                desired_held=held,
                base_shared=bool(current.get("shared")) if current else True,
                base_final=bool(current.get("is_final")) if current else False,
                base_held=current.get("is_held") if current else None,
            )
            try:
                action = "hold" if held else "unhold"
                out = remote_commands.send(_proxy, ref, server_id, action, expected_revision=expected_revision)
                if out is None:
                    out = _proxy.proxy_json("POST", f"/api/generations/{server_id}/{action}")
            except HTTPException as exc:
                _record_proxy_failure(ref, exc)
                if exc.status_code == 404 and not _is_remote_generation_missing(exc):
                    raise HTTPException(409, "보류 기능을 사용하려면 공유 서버를 업데이트해 주세요") from exc
                raise
            _require_review_response(ref, out)
            if local_id is None:
                local_id = _local_id_from_out(out)
                current = repo.get_generation(local_id) if local_id else current
            mirrored = _mirror_proxy_success(
                ref, out, local_id=local_id,
                shared=bool(out.get("shared")), is_final=bool(out.get("is_final")),
                final_by=out.get("final_by"),
                shared_by=current.get("worker_id") if current else DEFAULT_WORKER_ID,
            )
            if mirrored and local_id:
                _touch_telemetry(local_id)
                return out
            return _mirror_pending_response(out)

    gen_id = repo.resolve_local_id(gen_id)
    gen = repo.get_generation(gen_id)
    if not gen:
        raise HTTPException(404, "generation 없음")
    # 검토 결정권은 최종 지정과 동일하다(PM·Supervisor).
    if gen.get("project_id"):
        if not rbac.has_any_global_role(account_global_roles(request), rbac.ADMIN):
            require_project_role(request, gen["project_id"], *rbac.REVIEW_ROLES)
    else:
        require_edit_generation(request, gen)
    try:
        if repo.set_generation_hold(gen_id, held, expect_project=gen.get("project_id")):
            team_changes(request).add("team_changed")
    except repo.FinalProjectChanged:
        raise HTTPException(status_code=409, detail=_FINAL_PROJECT_CHANGED) from None
    except repo.GenerationHoldStateError as exc:
        messages = {
            "not_found": "generation 없음",
            "not_shared": "공유된 생성물만 보류 상태를 변경할 수 있습니다",
            "not_done": "완료된 생성물만 보류 상태를 변경할 수 있습니다",
            "deleted": "휴지통의 생성물은 보류 상태를 변경할 수 없습니다",
            "final": "최종 지정을 먼저 해제한 후 보류할 수 있습니다",
        }
        raise HTTPException(404 if exc.reason == "not_found" else 409, messages[exc.reason]) from exc
    _touch_telemetry(gen_id)
    if bool(gen.get("is_held")) != held:
        journal_audit_event(
            "generation.held" if held else "generation.unheld",
            actor_uid=actor_id(request), target_type="generation", target_id=gen_id,
            project_id=gen.get("project_id"), fields=["is_held"], details={"is_held": held},
        )
    return _card_answer(request, gen_id)


@router.post("/generations/{gen_id}/hold", response_model=GenerationOut)
@_account_scoped_route
def hold_generation(gen_id: str, request: Request, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    return _change_generation_hold(gen_id, request, held=True, expected_revision=expected_revision)


@router.post("/generations/{gen_id}/unhold", response_model=GenerationOut)
@_account_scoped_route
def unhold_generation(gen_id: str, request: Request, expected_revision: Annotated[int | None, Query(ge=0)] = None):
    return _change_generation_hold(gen_id, request, held=False, expected_revision=expected_revision)


# ── 제공자 신원 ───────────────────────────────────────────────────────────
@router.get("/provider")
def get_provider() -> dict[str, Any]:
    """내 제공자 신원 {uid, name, email}. 작성자 표기의 기준."""
    return repo.get_provider()


def _remote_media_url(item: dict[str, Any]) -> str | None:
    """서버 GenerationOut 의 미디어 경로를 번들 import 가 먹을 수 있는 URL 로 정규화."""
    file_path = str(item.get("file_path") or "")
    raw = file_path if file_path.startswith("asset-sync:") else (item.get("source_url") or file_path)
    url = str(raw).strip() if raw else ""
    return url or None


def _remote_generation_item(remote: dict[str, Any]) -> dict[str, Any]:
    """프록시로 받은 서버 generation 1건을 로컬 import_bundle_item 입력 형태로 변환."""
    assets = remote.get("assets") or []
    asset = None
    for a in assets:
        if not isinstance(a, dict):
            continue
        url = _remote_media_url(a)
        if url:
            asset = {"type": a.get("type") or "image", "file_path": url,
                     "asset_content_id": a.get("asset_content_id")}
            # 영상 포스터(원격 http 썸네일)도 보존 → _upsert_synced 가 thumbnail_path 로 복원.
            thumb = a.get("thumbnail_path")
            if thumb and thumb.startswith("http"):
                asset["thumbnail_url"] = thumb
            break

    refs: list[dict[str, Any]] = []
    for r in remote.get("references") or []:
        if not isinstance(r, dict):
            continue
        url = _remote_media_url(r)
        if not url:
            continue
        refs.append(
            {
                "id": r.get("id"),
                "type": r.get("type") or "image",
                "file_path": url,
                "role": r.get("role"),
                "source": r.get("source") or "uploaded",
                "content_sha": r.get("content_sha"),
                "content_bytes": r.get("content_bytes"),
                "registry_asset_id": r.get("registry_asset_id"),
                "version_verified": r.get("version_verified"),
                "asset_content_id": r.get("asset_content_id"),
                "position": r.get("position"),
            }
        )

    return {
        "generation": {
            # 앵커 보존 — 번들 규약(id=job_id||id)과 동일하게. 서버 UUID 를 그대로 쓰면 물질화된
            # 로컬 행의 job_id 가 원래 앵커가 아니라 서버 UUID 가 되어, 이후 동기화·확인(ack)·개인메타의
            # job_id 매칭이 전부 어긋난다(코덱스 P1 보강).
            "id": remote.get("job_id") or remote.get("id"),
            "prompt": remote.get("prompt") or "",
            "display_prompt": remote.get("display_prompt"),
            "model": remote.get("model"),
            "params": remote.get("params") or {},
            "status": remote.get("status") or "done",
            "created_at": remote.get("created_at") or "",
            "sort_ts": remote.get("sort_ts"),
            "creator_uid": remote.get("creator_uid"),
            "workspace_scope": remote.get("workspace_scope") or "unknown",
            "workspace_id": remote.get("workspace_id"),
            "workspace_name": remote.get("workspace_name"),
            "project_id": remote.get("project_id"),
            "folder_path": remote.get("folder_path"),
        },
        "asset": asset,
        "references": refs,
        "tags": remote.get("tags") or [],
        "auto_tags": remote.get("auto_tags") or [],
        "comments": [],
    }


def _materialize_remote_shared(gen_id: str, request: Request) -> tuple[dict[str, Any] | None, str | None]:
    """로컬 프록시 모드에서 서버에만 있는 팀 공유 항목을 로컬 DB 에 먼저 심는다.

    재생성(gen_requests → import_generation)은 로컬 DB 행을 원본으로 삼아 프롬프트·레퍼런스·히스토리를 복제하므로,
    팀 탭의 남의 카드처럼 로컬에 아직 없는 항목은 서버에서 단건 조회 후 동기화본으로 물질화한다.
    """
    if not _proxy.proxying():
        return None, None
    remote = _proxy.proxy_get(f"/api/generations/{gen_id}", request)
    if not isinstance(remote, dict) or not remote.get("id"):
        return None, None
    if not remote.get("shared"):
        raise HTTPException(status_code=409, detail="공유되지 않은 항목은 가져올 수 없음")

    shared_by = str(remote.get("creator_uid") or remote.get("worker_id") or "team").strip()
    if not shared_by or shared_by == DEFAULT_WORKER_ID:
        shared_by = "team"
    shared_name = remote.get("creator_name") or remote.get("worker_name") or shared_by
    with get_connection() as conn:
        repo.ensure_worker(conn, shared_by, shared_name, "team")

    repo.import_bundle_item(_remote_generation_item(remote), DEFAULT_WORKER_ID, shared_by)
    # 되찾기도 앵커로 — 물질화 행은 job_id=앵커로 저장되므로 서버 UUID 로는 못 찾는다(위 id 규약과 쌍).
    anchor = str(remote.get("job_id") or remote["id"])
    local_id, _ = repo.finalize_id_map(anchor)
    source_id = local_id or anchor
    return repo.get_generation(source_id), source_id


@router.post("/generations/{gen_id}/regen-source", response_model=GenerationOut)
@_account_scoped_route
def regen_source(gen_id: str, request: Request):
    """공유 탭의 '내 워크스페이스에서 재생성' 앞단 — 그 공유 원본을 이 PC DB 에서 찾거나 서버에서 받아 심어 돌려준다.

    재생성 자체는 화면이 일반 재생성 요청(gen_requests, kind=regenerate)으로 보낸다 — 워크스페이스·권한·중복 누름·
    에이전트가 가져가는 요청행까지 일반 재생성과 같다. 예전 '가져오기'는 대기(pending) 행만 만들고 요청행을 안 넣어
    힉스필드로 나가지 않았다(Jay 2026-10-16).
    ★finalize/unpublish 와 같은 계정 고정(_pinned_account_scope): 중간에 _materialize_remote_shared 로 서버를
    왕복한다 — 그 사이 다른 창에서 A→B 로 전환해도 'A 에서 읽은 원본을 B DB 에 심는' 섞인 조합이 생기지 않게."""
    src = repo.get_generation(gen_id)
    if not src and _proxy.proxying():
        # 팀 탭은 서버 id(job_id)로 표시 → 내 로컬 항목이면 job_id 로 재해석해 찾는다.
        # (남의 공유본은 로컬에 원본이 없어 여전히 404 — 그건 별개 사안.)
        local_id, _ = repo.finalize_id_map(gen_id)
        if local_id and local_id != gen_id:
            gen_id = local_id
            src = repo.get_generation(gen_id)
        if not src:
            src, materialized_id = _materialize_remote_shared(gen_id, request)
            if materialized_id:
                gen_id = materialized_id
    if not src:
        raise HTTPException(status_code=404, detail="원본 generation 없음")
    require_view_generation(request, src)  # ⑥: 볼 수 있는 것만 가져올 수 있다(멤버십 경계 일치)
    if not src["shared"]:
        raise HTTPException(status_code=409, detail="공유되지 않은 항목은 가져올 수 없음")
    return src


@router.get("/share/capabilities")
def share_capabilities():
    if _proxy.proxying():
        try:
            return _proxy.proxy_json("GET", "/api/share/capabilities")
        except HTTPException as exc:
            if exc.status_code in {404, 405}:
                return {"share_command": 0, "receipt_replay": False}
            raise
    with db.get_connection() as conn:
        return {"share_command": 1, "receipt_replay": True, "content_schema": 2, "edit_final_v1": 1, "edit_release_v1": 1,
                "final_publish_v1": 1,  # 발행 명령의 final_project 를 확인한다(거절될 최종이면 공유도 안 함)
                "resolve_usage_v1": 1 if deps.AUTH_ENABLED else 0,
                "backup_set_format": 3,
                "comment_drawings": 1,  # publish-bundle-v2 를 받는다(C3 사전 확인)
                "comment_text_rot": 1,  # 그림 글자의 rot(기울기) 칸을 받는다 — comment_drawings 는 옛 앱이 == 1 로 봐서 따로 둔다(12-10)
                "asset_comment_drawings": 1,  # /api/assets/comments-v2 를 받는다(어셋 그림 §3.2 — 화면의 [편집] 표시 조건)
                "db_generation": database_generation(conn)}


@router.get("/share/edit-finals")
def edit_finals(project_id: str, request: Request):
    """교체할 수 있는 최종만 반환한다. 팀에서 쓰는 항목은 쓰기 잠금 안에서도 다시 검사한다."""
    if _proxy.proxying():
        return _proxy.proxy_json("GET", "/api/share/edit-finals", params={"project_id": project_id})
    with db.get_connection() as conn:
        conn.execute("BEGIN")
        fresh, _ = _actor(conn, request)
        uid = deps.account_actor_uid(fresh)
        row = conn.execute("SELECT project_role FROM project_member WHERE project_id=? AND creator_uid=?",
                           (project_id, uid)).fetchone()
        if deps.AUTH_ENABLED and not rbac.can_edit_finalize(account_global_roles(fresh), row[0] if row else None):
            raise HTTPException(403, "이 프로젝트의 편집 저장 권한이 없습니다")
        items = []
        for item in resolve_usage.unused_finals(conn, project_id):
            if not deps.can_view_generation_with_member_projects(fresh, dict(item), {project_id} if row else set()):
                continue
            key = item["job_id"] or item["id"]
            filename = (item["file_path"] or "").replace("\\", "/").split("/")[-1].split("?")[0]
            items.append({"key": key, "id": item["id"], "folder_path": (item["folder_path"] or "").strip().strip("/"),
                          "revision": item["share_revision"], "filename": filename or key})
        return {"items": items, "incomplete": False}


class UsageScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(pattern=r"^[0-9a-f]{32}$")


class UsageState(UsageScope):
    resolve_project_ids: list[Annotated[str, Field(min_length=1, max_length=256)]] = Field(min_length=1)


class UsageReport(UsageScope):
    resolve_project_id: str = Field(min_length=1, max_length=256)
    db_generation: str
    project_id: str = Field(min_length=1)
    seq: int = Field(strict=True, ge=1, le=2**63 - 1)
    generation_ids: set[str]


def _usage_access(conn, request, device=""):
    if not deps.AUTH_ENABLED:
        raise HTTPException(403, "공유 서버 로그인이 필요합니다")
    fresh, _ = _actor(conn, request)
    uid = deps.account_actor_uid(fresh)
    read_all = rbac.has_global_cap(account_global_roles(fresh), "read_all")
    reporter = sha256(device.encode()).hexdigest()
    return reporter, current_account(fresh)["email"], resolve_usage.team_projects(conn, uid, read_all)


@router.get("/share/resolve-usage")
def team_resolve_usage(request: Request):
    with db.get_connection() as conn:
        conn.execute("BEGIN")
        _, email, projects = _usage_access(conn, request)
        return resolve_usage.team_keys(conn, projects, email)


@router.post("/share/resolve-usage/state")
def team_resolve_usage_state(body: UsageState, request: Request):
    request.state.library_unchanged = True
    with db.get_connection() as conn:
        conn.execute("BEGIN")
        reporter, email, projects = _usage_access(conn, request, body.device_id)
        state = resolve_usage.team_state(conn, projects, reporter, email, body.resolve_project_ids)
        return {**state, "db_generation": database_generation(conn)}


@router.post("/share/resolve-usage")
def report_resolve_usage(body: UsageReport, request: Request):
    request.state.library_unchanged = True
    with db.get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        reporter, email, projects = _usage_access(conn, request, body.device_id)
        if body.project_id not in projects:
            raise HTTPException(403, "프로젝트 열람 권한이 없습니다")
        try:
            require_restore_generation(conn, body.db_generation)
            changed = resolve_usage.replace_team(conn, reporter, email, body.resolve_project_id, body.project_id,
                                                 body.seq, body.generation_ids)
        except (RestoreGenerationConflict, ValueError) as exc:
            raise HTTPException(409, "사용 기록을 다시 확인해 주세요") from exc
    if changed:
        team_changes(request).add("team_changed")
    return {"changed": changed}


@router.get("/share/command-state/{gen_id}")
@_account_scoped_route
def share_command_state(gen_id: str, request: Request):
    if _proxy.proxying():
        return _proxy.proxy_json("GET", f"/api/share/command-state/{gen_id}")
    from ..usecases import share as share_usecase
    return http_call(share_usecase.inspect_state, authority(request), gen_id)


@router.post("/share/commands")
@_account_scoped_route
def share_command(body: ShareCommandIn, request: Request):
    if _proxy.proxying():
        return _proxy.proxy_json("POST", "/api/share/commands", body=body.as_command())
    from ..usecases import share as share_usecase
    if body.command_kind == "publish_bundle":
        raise HTTPException(400, "번들 명령은 publish-bundle 입구를 사용하세요")
    if body.command_kind in ("publish", "finalize", "edit_finalize"):
        from ..repo import share_commands
        with get_connection() as conn:
            target = share_commands.state(conn, body.target_id)
            save = (target and target["generator"] == "kt" and not target["deleted_at"]
                    and target["share_revision"] == body.expected_revision and target["status"] == "done")
            if save:
                authority(request)(conn).authorize(target, body.command_kind)
        if save:
            kt_result.ensure_saved(request, [target["id"]])
    result = http_call(share_usecase.execute, authority(request), body.as_command(), changes=team_changes(request))
    if not result["replayed"]:
        _touch_telemetry(result["current"]["id"])
        current = result["current"]
        journal_audit_event(
            "generation.share_command", actor_uid=actor_id(request), target_type="generation",
            target_id=current["id"], project_id=current.get("project_id"),
            fields=["shared", "is_final", "is_held"],
            details={"command_kind": body.command_kind, "share_revision": current["share_revision"]},
        )
        if MEDIA_PRESERVATION_ENABLED and current["shared"]:
            repo.request_media_preservation(current["id"], "final" if current["is_final"] else "shared")
    return result


def _versioned_local(request, gen_id, kind, expected_revision, parameters):
    from ..usecases import share as share_usecase
    state = http_call(share_usecase.inspect_state, authority(request), gen_id)
    command = ShareCommandIn(operation_id=str(uuid4()), target_id=gen_id, command_kind=kind,
                             workspace_scope=state.get("workspace_scope") or "unknown", workspace_id=state.get("workspace_id"),
                             expected_revision=expected_revision, parameters=parameters, db_generation=state.get("db_generation"))
    share_command(command, request)
    current = repo.get_generation(state["id"])
    current["remote_share_revision"] = current["share_revision"]
    if not can_view_generation(request, current):
        return JSONResponse({**public_state(current), "remote_share_revision": current["remote_share_revision"]})
    return current
