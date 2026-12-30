"""인증 라우터 — 로그인/가입/세션 + 관리자 계정 승인 (로드맵 §4-1/§4-2).

가입은 자동 등록(pending), 첫 계정만 부트스트랩 관리자(approved/C0). 로그인은 승인된
계정만 토큰 발급. 관리자(C0/C1)는 가입 대기 계정을 승인/거부·등급 변경.
⚠️ enforcement(미들웨어)는 CONTENT_HUB_AUTH=1 일 때만. off 면 이 엔드포인트는 동작하되
   토큰 없이도 누구나 접근(개발). config 엔드포인트로 프론트가 모드를 안다.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import time
from collections.abc import Callable
from typing import Any, Optional, TypeVar

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel

from .. import active_account, repo
from ..services.scene_writer import enabled as scene_writer_enabled
from ..config import AUTH_ENABLED, MANAGE_ENABLED
from ..emailnorm import norm_email
from ..deps import (
    SESSION_COOKIE,
    actor_id,
    require_admin,
    require_global_cap,
    require_super_admin_workspace,
    session_token,
    super_admin_workspace_claims,
)
from ..services import auth
from ..services import local_agent_pair
from ..services import agent_chat, kt_submit, mcp_screen
from ..services.agent_signals import agent_signals
from ..services.async_tools import to_thread_non_abandon
from ..services.event_journal import journal_audit_event
from ..services.shared_connection import HUB_RELAY_HEADER, is_shared_team_server

router = APIRouter(prefix="/api/auth", tags=["auth"])

_COOKIE_MAX_AGE = 14 * 24 * 3600  # 토큰 TTL 과 동일(2주)

# ── 비밀번호 무차별 대입 방어(인메모리) ────────────────────────────────────────
# IP+이메일별 최근 실패 시각을 모아, 창(WINDOW) 안에서 MAX 회 넘으면 잠시 429 로 막는다.
# 키에 IP 를 넣어 한 공격자가 남의 계정을 잠가버리는 lockout-DoS 를 줄인다(다른 IP 는 영향 없음).
_RL_WINDOW = 300.0  # 5분
_RL_MAX = 8
_rl_fails: dict[str, list[float]] = {}
# 실패 기록 저장소 상한 — 매번 다른 이메일로 실패시키면 (IP|email) 키가 무한히 쌓인다(로그인은
# 비인증 원격에서 부를 수 있다). 상한을 넘으면 만료된 키를 먼저 쓸고, 그래도 넘치면 가장 오래된
# 키부터 버린다. 버려진 키는 창(_RL_WINDOW)을 새로 시작할 뿐, in-flight 예약·용량 규칙과는 무관.
_RL_FAILS_MAX_KEYS = 4096
# 검증 '진행 중' 예약 수 — 실패는 해시 검증이 끝나야 기록되므로, 예약 없이는 같은 키의 동시
# 요청 수백 건이 전부 검사를 통과해 창(MAX)을 우회한다(적대 리뷰 P2). 검사+예약은 async 핸들러의
# sync 구간에서 원자적(이벤트 루프가 끼어들 수 없음)이고, 완료 시 성공·실패·예외 모두 finally 로 푼다.
_rl_inflight: dict[str, int] = {}

# PBKDF2는 의도적으로 CPU를 많이 쓰는 보안 경계다. 동시 로그인 100건을 FastAPI의
# 공용 sync threadpool에서 모두 실행하면 저사양 서버의 다른 sync API까지 굶는다.
# 대기 요청은 event loop에서 가볍게 기다리고 실제 DB+해시 검증만 전용 용량으로 제한한다.
_LOGIN_VERIFY_MAX = 8
_LOGIN_LIMITER_ATTR = "_mvhub_login_verify_limiter"
_T = TypeVar("_T")


def _login_verify_capacity() -> int:
    configured = os.environ.get("CONTENT_HUB_LOGIN_VERIFY_CONCURRENCY", "").strip()
    if configured:
        try:
            return max(1, min(_LOGIN_VERIFY_MAX, int(configured)))
        except ValueError:
            pass
    process_cpu_count = getattr(os, "process_cpu_count", os.cpu_count)
    return max(1, min(_LOGIN_VERIFY_MAX, int(process_cpu_count() or 1)))


def _login_limiter() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    limiter = getattr(loop, _LOGIN_LIMITER_ATTR, None)
    if limiter is None:
        limiter = asyncio.Semaphore(_login_verify_capacity())
        setattr(loop, _LOGIN_LIMITER_ATTR, limiter)
    return limiter


async def _run_login_work(action: Callable[..., _T], *args: Any) -> _T:
    # to_thread의 실제 PBKDF2/DB 작업은 요청 취소로 멈추지 않는다. permit을 먼저 돌려주면
    # 취소 폭주 때 설정값보다 많은 해시가 겹친다. ★대기는 to_thread_non_abandon 에 맡긴다
    # (R11 A4) — 여기 있던 수제 판은 맨 await 라, 취소를 두 번 보내면 worker 가 취소되며
    # 스레드보다 먼저 반환했다(비인증 공개 경로라 외부에서 반복 취소가 가능하다).
    async with _login_limiter():
        return await to_thread_non_abandon(action, *args)


def _rl_key(request: Request, email: str) -> str:
    ip = request.client.host if request.client else "?"
    return f"{ip}|{norm_email(email)}"


def _rl_reserve(key: str) -> None:
    """검사 + in-flight 예약(원자적). 창 초과면 예약 없이 429.

    최근 실패 수에 '아직 결과가 안 나온 진행 중 검증'을 더해 판정한다 — 동시 폭주가
    실패 기록 전의 창을 우회하지 못하게. 통과하면 예약 1을 잡고, 호출부는 결과와 무관하게
    finally 에서 _rl_release 로 반드시 푼다."""
    now = time.monotonic()
    hits = [t for t in _rl_fails.get(key, []) if now - t < _RL_WINDOW]
    # 빈 리스트는 키 자체를 제거 — 안 그러면 (IP|email) 조합마다 빈 항목이 영구히 쌓여(성공 시에만
    # 제거됨) 이메일/IP 를 돌리는 공격에 dict 가 무한히 커진다(느린 메모리 누수).
    if hits:
        _rl_fails[key] = hits
    else:
        _rl_fails.pop(key, None)
    if len(hits) + _rl_inflight.get(key, 0) >= _RL_MAX:
        raise HTTPException(
            status_code=429,
            detail="로그인 시도가 너무 많습니다. 잠시 후(몇 분) 다시 시도하세요.",
        )
    _rl_inflight[key] = _rl_inflight.get(key, 0) + 1


def _rl_release(key: str) -> None:
    remaining = _rl_inflight.get(key, 0) - 1
    if remaining > 0:
        _rl_inflight[key] = remaining
    else:
        _rl_inflight.pop(key, None)


def _rl_fail(key: str) -> None:
    now = time.monotonic()
    _rl_fails.setdefault(key, []).append(now)
    if len(_rl_fails) > _RL_FAILS_MAX_KEYS:
        cutoff = now - _RL_WINDOW
        for stale_key, hits in list(_rl_fails.items()):
            if not hits or hits[-1] < cutoff:
                _rl_fails.pop(stale_key, None)
        while len(_rl_fails) > _RL_FAILS_MAX_KEYS:
            oldest = min(_rl_fails, key=lambda k: _rl_fails[k][-1])
            _rl_fails.pop(oldest, None)


def _rl_ok(key: str) -> None:
    _rl_fails.pop(key, None)


def _session_cookie_options(request: Request) -> dict:
    return {"path": "/", "httponly": True, "samesite": "lax",
            "secure": request.url.scheme == "https"}


def _set_session_cookie(response: Response, token: str, request: Request) -> None:
    """세션 쿠키 발급 — /media·/ws(헤더 못 붙임)용. httpOnly(스크립트 접근 차단)·SameSite=Lax."""
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=_COOKIE_MAX_AGE,
        **_session_cookie_options(request),
    )


def _activate_local_agent(request: Request, email: str) -> None:
    """test_dev에서 브라우저 로그인 계정을 로컬 에이전트가 이어받도록 깨운다."""
    if request.headers.get(HUB_RELAY_HEADER) == "1":
        return
    if AUTH_ENABLED and os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() in ("1", "true", "yes", "on"):
        from ..services.request_guards import is_loopback_request
        if is_loopback_request(request) and repo.get_setting("mcp_active_account") != norm_email(email):
            repo.set_setting("mcp_active_account", norm_email(email))
    previous = local_agent_pair.activate(request, email)
    if previous and previous != norm_email(email):
        active_account.bump_account_epoch()  # 짝 계정이 실제로 바뀌었다 — /me 반복·같은 계정은 올리지 않는다
        agent_signals.signal(previous, "pair-change")


class RegisterIn(BaseModel):
    email: str
    password: str
    name: Optional[str] = None


class LoginIn(BaseModel):
    email: str
    password: str


class StatusIn(BaseModel):
    status: str  # approved | rejected | pending


class AccountGlobalRolesIn(BaseModel):
    global_roles: list[str]  # admin/product_manager/production_director/member (복수)


class PasswordChangeIn(BaseModel):
    current: str  # 현재 비밀번호(본인 확인)
    password: str  # 새 비밀번호(6자 이상)


class HiddenIn(BaseModel):
    hidden: bool


class SuperAdminIn(BaseModel):
    password: str


@router.get("/config")
def auth_config():
    """프론트가 로그인 화면 표시 여부·부트스트랩 안내를 결정하는 데 쓴다."""
    return {
        "auth_enabled": AUTH_ENABLED,
        "has_accounts": repo.count_accounts() > 0,
        "manage_enabled": MANAGE_ENABLED,  # PM 대시보드 버튼 노출 여부(분리형)
        # 화면이 켤 때 읽는 기능 표식. request_retry_v1 = 생성·Comfy 요청을 답이 없을 때 같은 요청표로 한 번 더 보내도 되는 허브
        #  (계정 확인 헤더 X-MVHub-Expect-Account + Comfy run_key 장부). 없으면 화면은 다시 보내지 않는다(Jay 결정 2A).
        #  comment_drawings_v1 = 크게 보기 코멘트 그림(comments-v2·그림 조회)을 아는 허브 — 없으면 화면은 C 그리기를 열지 않는다.
        #  asset_comment_drawings_v1 = 어셋(파일) 코멘트 그림(/api/assets/comments-v2·그림 조회)을 아는 허브.
        #  agent_chat_v1 = MV Agent 칸(이 PC 의 Claude Code·Codex) 라우터가 붙은 로컬 허브.
        #  agent_chat_connect_v1 = 칸의 Claude 연결 경로(/api/agent-chat/claude)를 아는 허브 — 없으면 화면은 엔진 사유만 보인다.
        #  kt_submit_v1 = KT 생성 요청(/api/app-windows/kt-submit) — 기본 켜짐, CONTENT_HUB_KT_SUBMIT=0 이면 끔.
        #  kt_options_v1 = 모델마다의 추가 옵션과 프로젝트·시퀀스·샷 이름을 아는 허브 — 없으면 화면은 KT 로 보내지 않는다.
        #  kt_frames_v1 = 첫 프레임 역할의 이미지 두 장을 [시작, 끝]으로 받는 허브 — 없으면 화면은 끝 프레임을 막는다.
        #  kt_fill_image_v1 = KT 이미지 변환 입력과 샷·모델 목록(/api/app-windows/kt-catalog)도 아는 허브.
        #  kt_fill_v1 = KT 입력(/api/app-windows/kt-fill)을 아는 이 PC 의 허브(로그인을 켠 test_dev 포함) — 없으면 화면은 보내지 않는다.
        #  scene_writer_confirm_v1 = 허브 공책(브라우저 사이 한 곳 저장·임대) — 로컬 허브 기본 켬, CONTENT_HUB_SCENE_WRITER=0 이면 끔.
        "features": ["generation_asset_destinations_v1", "request_retry_v1", "edit_doc_backup_v1", "audio-models-v1", "video-voice-v1", "comfy_canvas_runs_v1", "comfy_input_binding_v1", "comfy_dynamic_inputs_v1", "comfy_set_destination_v1",
                     "comment_drawings_v1", "asset_comment_drawings_v1", "external_screen"]
                    + (["agent_chat_v1", "agent_chat_connect_v1"] if agent_chat.enabled() else [])
                    + ([] if is_shared_team_server() else ["edit_state_v1"] + (["kt_fill_v1", "kt_fill_image_v1", "kt_options_v1", "kt_result_v1", "kt_references_v1", "kt_set_v1", "kt_media_v1", "kt_library_v1", "kt_frames_v1"] if os.name == "nt" else []) + (["kt_submit_v1"] if kt_submit.enabled() else []))
                    + ([] if AUTH_ENABLED else ["scene_keep_v1"])  # 로컬 전용은 맨 뒤 — '서버 표식 + 로컬 추가' 모양 유지(test_scene_keeps)
                    + (["scene_writer_confirm_v1"] if not AUTH_ENABLED and scene_writer_enabled() else [])
                    + ([] if AUTH_ENABLED else ["asset_graph_notes_v1", "asset_graph_groups_v1"]),
        # 공유 팀 서버 본체인가 — 화면이 auth_enabled 와 함께 허브·서버 직결·격리 로컬(로그인 켬 + 중계 끔)을 나눈다(어셋 그림 §3.2).
        "shared_team_server": is_shared_team_server(),
    }


@router.post("/register")
async def register(body: RegisterIn, response: Response, request: Request):
    try:
        acc = await _run_login_work(repo.register, body.email, body.password, body.name)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    acc = await asyncio.to_thread(repo.get_account, acc["email"]) or acc
    # 첫 계정(부트스트랩 관리자)은 즉시 승인 → 바로 토큰 발급(자동 로그인) + 쿠키.
    token = auth.make_token(acc["email"], pwd_stamp=acc.get("password_changed_at")) if acc["status"] == "approved" else None
    if token:
        _set_session_cookie(response, token, request)
        active_account.bump_account_epoch()  # 토큰을 발급한 로그인 — 클린 피드 세션 등은 끝난다
    return {"account": acc, "token": token}


@router.post("/login")
async def login(body: LoginIn, response: Response, request: Request):
    key = _rl_key(request, body.email)
    _rl_reserve(key)
    try:
        acc = await _run_login_work(repo.authenticate, body.email, body.password)
        if not acc:
            _rl_fail(key)
            raise HTTPException(status_code=401, detail="이메일 또는 비밀번호가 올바르지 않습니다")
        if acc["status"] == "pending":
            raise HTTPException(status_code=403, detail="관리자 승인 대기 중입니다")
        if acc["status"] != "approved":
            raise HTTPException(status_code=403, detail="접근이 거부된 계정입니다")
        _rl_ok(key)
    finally:
        _rl_release(key)
    token = auth.make_token(acc["email"], pwd_stamp=acc.get("password_changed_at"))
    _set_session_cookie(response, token, request)  # /media·/ws 용 쿠키 동반 발급
    active_account.bump_account_epoch()  # 같은 계정의 재로그인도 새 토큰이다
    _activate_local_agent(request, acc["email"])
    return {"account": acc, "token": token}


@router.post("/access")
async def access(body: RegisterIn, response: Response, request: Request):
    """로그인=가입 통합 — 힉스필드 이메일+비밀번호 하나로. 처음 보는 이메일이면 자동 등록(승인 대기),
    이미 있으면 로그인. 별도 '가입' 단계를 없앤다(계정 식별자 = 힉스필드 이메일). push_agent 는 여전히
    /login 사용. 반환: {account, token(승인 전이면 null), pending}."""
    email = norm_email(body.email)
    key = _rl_key(request, email)
    _rl_reserve(key)
    try:
        existing = await asyncio.to_thread(repo.get_account, email)
        if existing:
            acc = await _run_login_work(repo.authenticate, email, body.password)
            if not acc:
                _rl_fail(key)
                raise HTTPException(status_code=401, detail="비밀번호가 틀렸습니다")
            _rl_ok(key)
            if acc["status"] != "approved":  # 승인 전(거부 포함) — 토큰 없이 상태만
                return {"account": acc, "token": None, "pending": acc["status"] == "pending"}
            token = auth.make_token(acc["email"], pwd_stamp=acc.get("password_changed_at"))
            _set_session_cookie(response, token, request)
            active_account.bump_account_epoch()
            _activate_local_agent(request, acc["email"])
            return {"account": acc, "token": token, "pending": False}
        # 처음 보는 이메일 → 자동 등록(첫 계정=관리자+승인, 그 외=member/pending)
        try:
            acc = await _run_login_work(repo.register, email, body.password, body.name)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    finally:
        _rl_release(key)
    acc = await asyncio.to_thread(repo.get_account, acc["email"]) or acc
    token = auth.make_token(acc["email"], pwd_stamp=acc.get("password_changed_at")) if acc["status"] == "approved" else None
    if token:
        _set_session_cookie(response, token, request)
        active_account.bump_account_epoch()
        _activate_local_agent(request, acc["email"])
    return {"account": acc, "token": token, "pending": acc["status"] == "pending"}


@router.get("/me")
def me(request: Request, response: Response):
    """현재 계정 확인과 함께 미디어·WebSocket용 쿠키를 복구한다."""
    acc = getattr(request.state, "account", None)
    if not acc:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다")
    # 일반 API는 localStorage의 Bearer 토큰으로 정상이어도 ch_session 쿠키가 없거나
    # 예전 값이면 브라우저 WebSocket만 403이 된다. /me 부트 검증 때 검증된 토큰을
    # HttpOnly 쿠키로 다시 발급해 두 인증 경로를 항상 같은 상태로 맞춘다.
    token = session_token(request)
    if token and (request.url.scheme == "https" or request.cookies.get(SESSION_COOKIE) != token):
        _set_session_cookie(response, token, request)
    _activate_local_agent(request, acc["email"])
    return acc


@router.post("/logout")
def logout(response: Response, request: Request):
    """토큰은 무상태라 서버 저장이 없다 — 클라이언트가 토큰을 버리고 세션 쿠키를 지운다."""
    acc = getattr(request.state, "account", None)
    from ..repo.mcp_v2 import registration_lock, revoke_account
    with registration_lock:
        screen_account = norm_email((acc or {}).get("email") or active_account.active_email())
        if screen_account:
            mcp_screen.service.invalidate(screen_account)
        if acc:
            revoke_account(acc["email"])
        previous = local_agent_pair.clear(request, (acc or {}).get("email"))
        if previous:
            agent_signals.signal(previous, "pair-change")
        active_account.bump_account_epoch()  # Serialize revocation and epoch change with MCP issuance.
    response.delete_cookie(SESSION_COOKIE, **_session_cookie_options(request))
    return {"ok": True}


@router.post("/super-admin/elevate")
async def elevate_super_admin(body: SuperAdminIn, request: Request):
    """현재 로그인한 영구 admin이 자기 비밀번호로 10분 workspace 변경 권한을 받는다."""
    account = getattr(request.state, "account", None)
    if not account:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다")
    require_admin(request)
    email = account["email"]
    key = _rl_key(request, email)
    _rl_reserve(key)
    try:
        verified = await _run_login_work(repo.authenticate, email, body.password)
        if not verified:
            _rl_fail(key)
            raise HTTPException(status_code=401, detail="현재 비밀번호가 올바르지 않습니다")
        if verified.get("status") != "approved" or "admin" not in (verified.get("global_roles") or []):
            raise HTTPException(status_code=403, detail="영구 Admin 역할이 있는 계정만 사용할 수 있습니다")
        _rl_ok(key)
    finally:
        _rl_release(key)

    issued_at = int(time.time())
    subject_uid = actor_id(request)
    jti = secrets.token_hex(16)
    token, expires_at = auth.make_super_admin_token(
        email,
        subject_uid,
        jti,
        now=issued_at,
    )
    # 세션 저장·감사 기록은 DB 쓰기다 — 비동기 라우트에서 직접 부르면 락 대기(최대 busy_timeout 5초)
    # 동안 이벤트 루프가 멈춰 다른 HTTP·WS 까지 같이 선다(코덱스 레인A P2-1). 순서는 그대로 두고
    # 한 동기 함수로 묶어 non-abandon 스레드에서 실행한다(ARCHITECTURE §6: 쓰기는 to_thread_non_abandon).
    def _persist_grant() -> None:
        repo.issue_super_admin_session(
            jti=jti,
            subject_email=email,
            subject_uid=subject_uid,
            token=token,
            scope=auth.SUPER_ADMIN_SCOPE,
            issued_at=issued_at,
            expires_at=expires_at,
        )
        journal_audit_event(
            "super_admin.issued",
            actor_uid=subject_uid,
            target_type="super_admin_session",
            target_id=jti,
            fields=["scope", "expires_at"],
            details={"scope": auth.SUPER_ADMIN_SCOPE, "ttl_seconds": auth.SUPER_ADMIN_TTL},
        )

    await to_thread_non_abandon(_persist_grant)
    return {
        "ok": True,
        "active": True,
        "token": token,
        "expires_at": expires_at,
        "ttl_seconds": auth.SUPER_ADMIN_TTL,
    }


@router.get("/super-admin/status")
def super_admin_status(request: Request):
    claims = super_admin_workspace_claims(request)
    return {
        "active": bool(claims),
        "expires_at": int(claims["expires_at"]) if claims else None,
    }


@router.post("/super-admin/revoke")
def revoke_super_admin(request: Request):
    claims = require_super_admin_workspace(request)
    repo.revoke_super_admin_session(str(claims["j"]))
    journal_audit_event(
        "super_admin.revoked",
        actor_uid=actor_id(request),
        target_type="super_admin_session",
        target_id=str(claims["j"]),
        fields=["revoked_at"],
        details={"manual": True},
    )
    return {"ok": True, "active": False, "expires_at": None}


# ── 관리자: 계정 승인·등급 ───────────────────────────────────────────────────
@router.get("/accounts")
def list_accounts(request: Request, status: Optional[str] = None, include_hidden: bool = False):
    require_admin(request)
    return repo.list_accounts(status, include_hidden=include_hidden)


@router.patch("/accounts/{email}/status")
def set_status(email: str, body: StatusIn, request: Request):
    require_admin(request)
    try:
        acc = repo.set_account_status(email, body.status)
    except repo.LastAdminError as e:  # ValueError(400) 보다 먼저 — 순서가 바뀌면 409 가 400 이 된다
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not acc:
        raise HTTPException(status_code=404, detail="없는 계정")
    journal_audit_event(
        "account.status_changed",
        actor_uid=actor_id(request),
        target_type="account",
        target_id=repo.account_target(email),
        fields=["status"],
        details={"status": body.status},
    )
    return acc


@router.patch("/accounts/{email}/global-roles")
def set_global_roles(email: str, body: AccountGlobalRolesIn, request: Request):
    """v02 전역 역할(복수) 부여 — grant_global 역량(admin)만. enforcement 가 읽는 축."""
    require_global_cap(request, "grant_global")
    try:
        acc = repo.set_account_global_roles(email, body.global_roles)
    except repo.LastAdminError as e:
        raise HTTPException(status_code=409, detail=str(e))
    if not acc:
        raise HTTPException(status_code=404, detail="없는 계정")
    journal_audit_event(
        "account.global_roles_changed",
        actor_uid=actor_id(request),
        target_type="account",
        target_id=repo.account_target(email),
        fields=["global_roles"],
        details={"roles": body.global_roles},
    )
    return acc


@router.post("/me/password")
def change_my_password(body: PasswordChangeIn, request: Request):
    """본인 비밀번호 변경 — 현재 비밀번호로 본인 확인 후 변경. (에이전트 로그인에도 같은 비번.)"""
    acc = getattr(request.state, "account", None)
    if not acc:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다")
    try:
        if not repo.set_password(acc["email"], body.password, current_password=body.current):
            raise HTTPException(status_code=401, detail="현재 비밀번호가 올바르지 않습니다")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True}


class NameIn(BaseModel):
    name: str


@router.post("/me/name")
def change_my_name(body: NameIn, request: Request):
    """본인 표시이름 변경(계정별 — 전역 provider 와 무관). creator.name 에도 미러 →
    멤버·작성자 표기를 표시이름으로 일관(UI 는 절대 uid 를 보이지 않음)."""
    acc = getattr(request.state, "account", None)
    if not acc:
        raise HTTPException(status_code=401, detail="로그인이 필요합니다")
    updated = repo.set_account_name(acc["email"], body.name)
    if not updated:
        raise HTTPException(status_code=404, detail="없는 계정")
    return updated


@router.post("/accounts/{email}/reset-password")
def reset_password(email: str, request: Request):
    """관리자: 그 계정 비밀번호를 기본값 111111 로 초기화."""
    require_admin(request)
    try:
        acc = repo.set_password(email, "111111")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not acc:
        raise HTTPException(status_code=404, detail="없는 계정")
    journal_audit_event(
        "account.password_reset",
        actor_uid=actor_id(request),
        target_type="account",
        target_id=repo.account_target(email),
        fields=["password"],
    )
    return {"ok": True, "account": acc}


@router.patch("/accounts/{email}/hidden")
def set_hidden(email: str, body: HiddenIn, request: Request):
    """관리자: 계정 숨김/표시 토글. 자기 계정은 숨길 수 없다(잠금 방지)."""
    require_admin(request)
    me = getattr(request.state, "account", None)
    # ★양변 모두 norm_email — 예전엔 좌변이 strip 없이 lower 만 해서, 세션 계정 이메일에
    #  앞뒤 공백이 있는 legacy 데이터면 자기 계정 판정이 빗나가 스스로를 숨길 수 있었다
    #  (관리자 잠금 방지 가드 우회). 정규화 규칙은 단일 정의(emailnorm)만 쓴다.
    if body.hidden and me and norm_email(me.get("email")) == norm_email(email):
        raise HTTPException(status_code=400, detail="자기 계정은 숨길 수 없습니다")
    acc = repo.set_account_hidden(email, body.hidden)
    if not acc:
        raise HTTPException(status_code=404, detail="없는 계정")
    journal_audit_event(
        "account.visibility_changed",
        actor_uid=actor_id(request),
        target_type="account",
        target_id=repo.account_target(email),
        fields=["hidden"],
        details={"hidden": body.hidden},
    )
    return acc
