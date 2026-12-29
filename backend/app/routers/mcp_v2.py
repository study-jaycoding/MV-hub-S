"""Local, persistent MCP clients using the same authorized read and generation routes."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import hmac
import importlib.util
import io
import json
import logging
import math
import re
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlencode, urlsplit
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import Field, StrictBool, ValidationError, model_validator
from starlette.responses import FileResponse

from .. import active_account, config, repo, db
from ..db_paths import get_db_path
from ..deps import account_actor_uid, actor_id, current_account, resolve_agent_account, expected_account_differs, session_token, realtime_scope
from ..emailnorm import norm_email
from ..mcp_models import StrictModel
from ..models import (AUDIO_MODELS_V1, GenRequestIn, WorkspaceContext, prompt_reference_rule_error,
                      seedance_audio_reference_error, validate_media_request)
from ..repo import mcp_v2 as store
from ..services import agent_chat, auth, cli_bridge, thumbs, reference_match, upload_limits, asset_tree
from ..services import mcp_screen
from ..services.auth import hub_id  # main·시험은 mcp_v2.hub_id 로 부른다
from ..services.seedance_draft import DRAFT_MODELS, fresh_params
from ..services.async_tools import to_thread_non_abandon
from ..services.path_safety import safe_join
from . import _proxy, asset_sync, assets, gen_requests, generation, library, manage, mcp, projects

router = APIRouter(prefix="/api/mcp/v2", tags=["mcp"])
_registration_lock = store.registration_lock
_result_wait_slots = threading.BoundedSemaphore(8)
_RESULT_POLL_SECONDS = 2.0
_ESTIMATE_BUDGET_SECONDS = 20.0
SNAPSHOT_SECONDS = 10.0  # 칸 계획 스냅샷 읽기 예산(설계 A2-3) — 시작한 발행은 별개로 끝까지
_log = logging.getLogger(__name__)
_observed_lock = threading.Lock()
_observed_last = 0


def _required_hub_id():
    try:
        return hub_id()
    except (auth.AuthSecretUnavailable, sqlite3.Error) as exc:  # 비밀값을 DB 에서 다시 읽다 실패한 것도 같은 '잠시 뒤'(Codex 리뷰 ①)
        raise HTTPException(503, "DB 유지보수 중입니다. 잠시 후 다시 시도하세요.", headers={"Retry-After": "5"}) from exc


_UPSTREAM_DOWN = "공유 서버 응답을 확인하지 못했습니다. 잠시 뒤 다시 시도하세요."


def _upstream_me(base, token):
    """공유 서버의 현재 로그인 — 장애(연결 실패·5xx·형식이 틀린 200)는 권한 문제가 아니다. 재등록 안내 대신 '잠시 뒤'로
    (Codex 리뷰 ②: 5xx·잘못된 200 까지 403 '로그인을 확인할 수 없음'으로 바꿔 다시 연결하라고 안내했다). 401·403 만 권한 거부다."""
    try:
        status, account = _proxy.raw_request("GET", base + "/api/auth/me", token=token, timeout=5)
    except HTTPException as exc:  # 연결 실패·시간 초과(502)
        raise HTTPException(502, _UPSTREAM_DOWN, headers={"X-MVHub-MCP-Error": "upstream_unavailable"}) from exc
    if status in (401, 403):
        raise HTTPException(403, "현재 앱 로그인을 확인할 수 없습니다.")
    if status != 200 or not isinstance(account, dict) or not account.get("email"):
        raise HTTPException(502, _UPSTREAM_DOWN, headers={"X-MVHub-MCP-Error": "upstream_unavailable"})
    return account


@dataclass
class Context:
    request: Request
    pin: tuple
    path: Path
    account: dict
    owner: str
    hub: str
    upstream: tuple[str, str] | None
    client: dict | None = None
    account_epoch: int | None = None


def _internal(ctx, path, query=None, *, submit=False):
    state = {"account": ctx.account if config.AUTH_ENABLED or submit else None}
    return Request({**ctx.request.scope, "method": "POST" if submit else "GET", "path": path,
                    "raw_path": path.encode(), "query_string": urlencode(query or {}, doseq=True).encode(),
                    "state": state, "headers": []})


def _capture(request, client_secret=None):
    epoch = active_account.account_epoch()
    if _proxy.is_shared_team_server():
        raise HTTPException(403, "공유 서버에서는 MCP를 등록하거나 실행할 수 없습니다.")
    pin = active_account.capture_account_pin()
    with active_account.pinned_account_scope(pin):
        path, identity = get_db_path().resolve(), _required_hub_id()
        client = store.client_for_secret(mcp.digest(client_secret)) if client_secret else None
        email = norm_email((client or {}).get("account_email") or pin[0] or (current_account(request) or {}).get("email"))
        if email:
            agent_chat.store.check_current(agent_chat.Identity(identity, str(path), email).file_path())
        if client_secret and (not client or client["revoked_at"] or not hmac.compare_digest(client["hub_id"], identity)):
            raise HTTPException(403, "MCP 연결이 해제되었거나 허브가 바뀌었습니다. 앱에서 다시 연결하세요.")
        upstream = None
        if config.AUTH_ENABLED:
            email = client["account_email"] if client else norm_email((current_account(request) or {}).get("email"))
            account = repo.get_account(email) if email else None
            active = repo.get_setting("mcp_active_account")
            if (client and active != email) or (active and active != email):
                raise HTTPException(403, "앱의 활성 계정이 바뀌었습니다. 다시 연결하세요.")
        elif _proxy.is_worker_hub():
            email = norm_email(pin[0])
            base, token = _proxy.base_url(), _proxy.token()
            if not email or not token:
                raise HTTPException(401, "앱에서 공유 서버에 로그인하세요.")
            upstream = (base, token)
            account = _upstream_me(base, token)
            if norm_email(account.get("email")) != email:
                raise HTTPException(403, "현재 앱 로그인을 확인할 수 없습니다.")
        else:
            email = norm_email(pin[0])
            account = repo.get_account(email) if email else current_account(request)
        if not account or account.get("status") != "approved" or account.get("hidden"):
            raise HTTPException(403, "승인된 앱 계정으로 로그인하세요.")
        if not config.AUTH_ENABLED:
            local_account = resolve_agent_account(None)
            if norm_email(local_account["email"]) != norm_email(account["email"]):
                raise HTTPException(403, "로컬 생성 계정이 바뀌었습니다. 다시 로그인하세요.")
            # Match the browser's local creator identity, not the shared server's UID.
            account = {**account, "creator_uid": local_account.get("creator_uid")}
        owner = actor_id(request) if not client else config.DEFAULT_WORKER_ID
        if config.AUTH_ENABLED:
            owner = str(account.get("creator_uid") or f"acct:{norm_email(account['email'])}")
        if client and (client["account_email"] != norm_email(account["email"]) or client["owner_uid"] != owner
                       or client["password_stamp"] != account.get("password_changed_at")):
            raise HTTPException(403, "계정 또는 비밀번호가 바뀌었습니다. 앱에서 다시 연결하세요.")
        agent_chat.store.check_current(agent_chat.Identity(identity, str(path), norm_email(account["email"])).file_path())
        # agent-link must validate its expected account/identity before any persistent writes.
        if request.url.path != "/api/mcp/v2/app/agent-link":
            store.recover_interrupted_plans(str(path).casefold())
        return Context(request, pin, path, account, owner, identity, upstream, client, epoch)


def _still_current(ctx):
    if ctx.account_epoch is not None and ctx.account_epoch != active_account.account_epoch():
        raise HTTPException(403, "로그인이 바뀌었습니다. 다시 연결하세요.")
    agent_chat.store.check_current(_chat_identity(ctx).file_path())
    # Inspect the machine pointer, not this request's ContextVar override.
    with active_account.transition_lock:
        key_token = active_account.set_override(None)
        uid_token = active_account._uid_override.set(None)
        try:
            current = active_account.capture_account_pin()
        finally:
            active_account._uid_override.reset(uid_token)
            active_account.reset_override(key_token)
    if current != ctx.pin or get_db_path().resolve() != ctx.path or _required_hub_id() != ctx.hub:
        raise HTTPException(403, "활성 계정 또는 허브가 바뀌었습니다.")
    if ctx.upstream and (ctx.upstream != (_proxy._stored_base_url(), _proxy._stored_token())):
        raise HTTPException(403, "공유 서버 로그인이 바뀌었습니다.")
    if ctx.client:
        fresh = store.client_for_secret(ctx.client["secret_hash"])
        if not fresh or fresh["revoked_at"]:
            raise HTTPException(403, "MCP 연결이 해제되었습니다.")
    if config.AUTH_ENABLED:
        account = repo.get_account(ctx.account["email"])
        active = repo.get_setting("mcp_active_account")
        if (ctx.client and active != ctx.account["email"]) or (active and active != ctx.account["email"]):
            raise HTTPException(403, "앱의 활성 계정이 바뀌었습니다.")
        if not account or account.get("status") != "approved" or account.get("hidden") or account.get("password_changed_at") != ctx.account.get("password_changed_at"):
            raise HTTPException(403, "계정 인증이 바뀌었습니다.")


async def _app_context(request: Request, _headers=Depends(mcp.app_headers)):
    ctx = await asyncio.to_thread(_capture, request)
    with active_account.pinned_account_scope(ctx.pin), _proxy.pinned_connection(ctx.upstream):
        yield ctx


@contextlib.asynccontextmanager
async def _client_scope(request: Request, secret: str):
    async with agent_chat.request_scope():
        ctx = await asyncio.to_thread(_capture, request, secret)
        agent_chat.store.check_current(_chat_identity(ctx).file_path())
        with active_account.pinned_account_scope(ctx.pin), _proxy.pinned_connection(ctx.upstream):
            await asyncio.to_thread(_still_current, ctx)
            await asyncio.to_thread(store.touch_client, ctx.client["id"])
            yield ctx


async def _client_context(request: Request, secret=Depends(mcp.client_guard)):
    async with _client_scope(request, secret) as ctx:
        yield ctx


async def _upload_client_context(request: Request, secret=Depends(mcp.client_upload_guard)):
    async with _client_scope(request, secret) as ctx:
        yield ctx


def _workspace(ctx, workspace):
    ws = WorkspaceContext.model_validate(workspace)
    if ws.scope not in ("personal", "team"):
        raise HTTPException(422, "생성할 워크스페이스를 선택하세요.")
    if ws.scope == "team":
        # This endpoint checks membership upstream even on an AUTH-off worker hub.
        policy = manage.credit_plan_my_models(_internal(ctx, "/api/manage/credit-plan/my-models", {"workspace_id": ws.id}), ws.id)
        if not isinstance(policy, dict) or policy.get("workspace_id") != ws.id or not isinstance(policy.get("allowed_models"), list):
            raise HTTPException(403, "워크스페이스 권한을 확인할 수 없습니다.")
        if not ws.name:
            available = generation.available_workspaces(_internal(ctx, "/api/workspaces/available"))
            match = next((row for row in available.get("workspaces", []) if row.get("id") == ws.id), None)
            if not match:
                raise HTTPException(403, "현재 계정의 워크스페이스를 확인할 수 없습니다.")
            ws = ws.model_copy(update={"name": match.get("name")})
        ws = gen_requests._validated_generation_workspace(ws, norm_email(ctx.account["email"]))
    return ws.model_dump()


class ConfigureIn(StrictModel):
    clients: list[Literal["codex", "claude", "claude_desktop", "other"]] = Field(min_length=1, max_length=4)
    scope: Literal["workspace", "account"] = "workspace"
    workspace: WorkspaceContext | None = None
    allow_execution: StrictBool = False

    @model_validator(mode="after")
    def check_scope(self):
        if (self.scope == "account" and self.workspace is not None) or (self.scope == "workspace" and self.workspace is None):
            raise ValueError("계정 범위와 고정 워크스페이스는 함께 지정할 수 없습니다")
        return self


@lru_cache(maxsize=1)
def _setup_module():
    path = mcp._ROOT / "tools" / "mcp_adapter" / "local_setup.py"
    spec = importlib.util.spec_from_file_location("mvhub_mcp_local_setup", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _configure_local(client, setup, credential):
    return _setup_module().configure_client(client, setup, credential)


def _remove_profiles(hub, client_ids):
    """다시 등록하며 회수한 연결의 프로필 파일만 지운다 — 실패해도 등록은 그대로(정리일 뿐)."""
    if not client_ids:
        return
    try:
        _setup_module().remove_profiles(hub, client_ids)
    except Exception:  # noqa: BLE001 - 남은 파일은 연결이 이미 회수돼 쓸 수 없다
        pass


def _setup_error_message(exc):
    # Only fixed, known diagnostics may cross the credential/configuration boundary.
    if isinstance(exc, HTTPException) and exc.status_code == 403:
        return "등록 도중 활성 계정이나 허브 연결이 바뀌었습니다. 현재 앱 로그인을 확인한 뒤 다시 연결하세요."
    for message in (
        "MV Hub와 LLM을 같은 Windows 로그인 사용자로 실행하세요. 서비스 계정에서는 자동 연결할 수 없습니다.",
        "MCP 자동 연결은 Windows 사용자 계정에서 설정하세요.",
        "이 Windows 계정에서 MCP 연결 권한을 읽거나 저장할 수 없습니다.",
        "MCP 실행 파일이 없습니다. 앱 설치 상태를 확인하세요.",
        "Windows 사용자 저장 폴더를 확인할 수 없습니다.",
        "설정이 다른 프로그램에서 바뀌었습니다. 다시 연결하세요.",
        "클라이언트 설정이 너무 커 자동 등록할 수 없습니다.",
    ):
        if isinstance(exc, ValueError) and exc.args == (message,):
            return message
    if isinstance(exc, PermissionError):
        return "MCP 연결 파일이나 LLM 설정 파일을 읽거나 저장할 권한이 없습니다. 파일 접근 권한을 확인하세요."
    return "MCP 설정을 완료하지 못했습니다. 앱 설치와 LLM 설정 파일 상태를 확인한 뒤 다시 연결하세요."


def _register_client(ctx, name, setup, workspace, allow_execution, *, automatic=False):
    # Serialize config replacement and grant rotation together; no await holds this lock.
    with _registration_lock, (_setup_module().connection_lock(name) if name in ("claude", "codex") else contextlib.nullcontext()):
        _still_current(ctx)
        email = norm_email(ctx.account["email"])
        if config.AUTH_ENABLED:
            repo.set_setting("mcp_active_account", email)
        secret = secrets.token_urlsafe(32)
        cid = store.create_client(mcp.digest(secret), ctx.hub, ctx.owner, email,
                                  ctx.account.get("password_changed_at"), workspace, name, allow_execution)
        try:
            result = _configure_local(name, setup, {"secret": secret, "hub_id": ctx.hub, "client_id": cid, "url": setup["url"]})
            if result.get("status") == "skipped":  # 그 프로그램이 없다 — 방금 만든 연결만 거둔다(프로필 파일은 만들지 않았다)
                store.revoke(cid, ctx.owner, email)
                if automatic:
                    store.set_link_state(ctx.owner, email, name, "retry", cid)
                return {**result, "id": cid}
            if result.get("status") not in ("configured", "manual"):
                raise ValueError("configuration failed")
            _still_current(ctx)
            if result["status"] == "configured" and name in ("codex", "claude", "claude_desktop"):
                _remove_profiles(ctx.hub, store.revoke_replaced_clients(cid, ctx.owner, email, name))
                if name in ("claude", "codex"):
                    store.set_link_state(ctx.owner, email, name, "linked", cid)
        except Exception as exc:
            store.revoke(cid, ctx.owner, email)
            result = {"client": name, "status": "error", "message": _setup_error_message(exc)}
        if automatic and result["status"] != "configured":
            store.revoke(cid, ctx.owner, email)
            result.pop("config", None)
            store.set_link_state(ctx.owner, email, name, "retry", cid)
        elif automatic and (not allow_execution or workspace.get("scope") != "account"):
            result["status"] = "limited"
        return {**result, "id": cid}


PANEL_CLIENT = "agent_panel"
# 칸 연결의 실행 가능 표시(화면 읽기 설계 3-3) — DB can_execute=0 은 그대로, 실제 실행은 칸 실행 문(_panel_execute)만 연다.
#  false 를 그대로 보이면 AI 가 "실행 권한이 없다"고 말했다.
PANEL_EXECUTE_RULE = ("MV Agent 칸 — 사용자가 이 대화에서 생성하라고 한 계획만, 사용자가 보낸 차례가 도는 동안 "
                      "execute_generation_plan 으로 실행합니다(일반 실행권과 별개).")


def _execute_view(ctx):
    """connect·read_context(workspace) 가 싣는 실행 가능 표시 — 칸 연결이면 칸 실행 문 규칙, 아니면 일반 실행권 그대로."""
    if ctx.client.get("name") == PANEL_CLIENT:
        return {"can_execute": True, "execute_rule": PANEL_EXECUTE_RULE}
    return {"can_execute": bool(ctx.client["can_execute"])}


def issue_panel_client(ctx, setup):
    """Ask Agent 칸 전용 연결 — 전역 LLM 설정(~/.claude.json·~/.codex/config.toml)은 건드리지 않고 칸 폴더에 프로필만 쓴다.
    실행 허용은 영구히 끔(repo 도 이 이름은 강제로 끈다). 반환 = (연결 id, 어댑터 실행 entry — 비밀값 없음, 프로필 경로만)."""
    with _registration_lock:
        _still_current(ctx)
        email = norm_email(ctx.account["email"])
        if config.AUTH_ENABLED:  # /app/configure 와 같게 — AUTH 켠 허브의 연결은 활성 MCP 계정에만 듣는다(_capture)
            repo.set_setting("mcp_active_account", email)
        secret = secrets.token_urlsafe(32)
        cid = store.create_client(mcp.digest(secret), ctx.hub, ctx.owner, email, ctx.account.get("password_changed_at"),
                                  {"scope": "account"}, PANEL_CLIENT, False)
        try:
            entry = _setup_module().write_panel_profile(setup, {"secret": secret, "hub_id": ctx.hub, "client_id": cid, "url": setup["url"]})
            _still_current(ctx)
        except Exception:
            store.revoke(cid, ctx.owner, email)
            raise
        return cid, entry


@router.post("/app/configure")
async def configure(body: ConfigureIn, request: Request, ctx=Depends(_app_context)):
    # Only newly issued grants can carry this marker; existing grants remain restricted.
    ws = {"scope": "account"} if body.scope == "account" else await asyncio.to_thread(_workspace, ctx, body.workspace.model_dump())
    setup = await mcp.setup(request, identity=None)
    results = []
    for name in dict.fromkeys(body.clients):
        try:
            results.append(await to_thread_non_abandon(_register_client, ctx, name, setup, ws, body.allow_execution))
        except HTTPException:
            raise
        except Exception as exc:
            results.append({"client": name, "status": "error", "message": _setup_error_message(exc)})
    return {"clients": results}


class AgentLinkIn(StrictModel):
    engines: list[Literal["claude", "codex"]] = Field(min_length=1, max_length=8)
    identity_key: str = Field(min_length=1, max_length=256)


def _link_previous(ctx, name, marker):
    row = store.client_by_id(marker["id"]) if marker else None
    if row and (row["owner_uid"], row["account_email"], row["hub_id"], row["name"]) == (
            ctx.owner, norm_email(ctx.account["email"]), ctx.hub, name):
        return row
    return None


def _agent_link(ctx, name, setup):
    email = norm_email(ctx.account["email"])
    # Team membership calls upstream. Resolve it before acquiring registration/file locks.
    marker_before = store.link_state(ctx.owner, email, name)
    previous = _link_previous(ctx, name, marker_before)
    workspace = None
    if previous and marker_before["state"] in ("linked", "retry"):
        try:
            old_workspace = json.loads(previous["workspace"])
            workspace = old_workspace if old_workspace.get("scope") == "account" else _workspace(ctx, old_workspace)
        except (HTTPException, ValueError, TypeError):
            pass
    module = _setup_module()
    with _registration_lock:
        _still_current(ctx)
        marker = store.link_state(ctx.owner, email, name)
        if marker and marker["state"] == "off":
            return {"client": name, "status": "off"}
        rows = [store.client_by_id(row["id"]) for row in store.list_clients(ctx.owner, email) if row["name"] == name]
        live = [row for row in rows if store.valid_client(row, ctx.owner, email, ctx.account.get("password_changed_at"), ctx.hub)]
        with module.connection_lock(name):
            found = module.registration(name, setup, live)
            if found["status"] == "matched":
                row = next(row for row in live if row["id"] == found["id"])
                result = module.ensure_access(name, setup, row)
                _still_current(ctx)
                if result["status"] in ("configured", "limited"):
                    store.set_link_state(ctx.owner, email, name, "linked", row["id"])
                return result
            if not marker and not rows and found["status"] == "missing":
                return _register_client(ctx, name, setup, {"scope": "account"}, True, automatic=True)
            if not live and marker == marker_before and previous and workspace is not None:
                old_found = module.registration(name, setup, [previous])
                if (old_found["status"] == "matched" or (marker["state"] == "retry" and old_found["status"] == "missing")):
                    return _register_client(ctx, name, setup, workspace, bool(previous["can_execute"]), automatic=True)
            return {"client": name, "status": "manual" if found["status"] == "manual" else "reconnect"}


@router.post("/app/agent-link")
async def agent_link(body: AgentLinkIn, request: Request, ctx=Depends(_app_context)):
    expected = request.headers.getlist("X-MVHub-Expect-Account")
    if (len(expected) != 1 or not expected[0].strip() or expected_account_differs(request, ctx.account["email"])
            or body.identity_key != _chat_identity(ctx).key()):
        raise HTTPException(409, "계정 또는 허브가 바뀌었습니다.")
    setup = await mcp.setup(request, identity=None)
    results = []
    for name in dict.fromkeys(body.engines):
        try:
            results.append(await to_thread_non_abandon(_agent_link, ctx, name, setup))
        except HTTPException:
            raise
        except Exception as exc:
            results.append({"client": name, "status": "error", "message": _setup_error_message(exc)})
    return {"clients": results}


@router.get("/app/clients")
async def clients(ctx=Depends(_app_context)):
    return {"clients": await asyncio.to_thread(store.list_clients, ctx.owner, norm_email(ctx.account["email"]))}


@router.post("/app/clients/{client_id}/revoke")
async def revoke(client_id: UUID, ctx=Depends(_app_context)):
    def run():
        with _registration_lock:
            _still_current(ctx)
            return store.revoke_explicit(str(client_id), ctx.owner, norm_email(ctx.account["email"]), ctx.account.get("password_changed_at"), ctx.hub)
    if not await to_thread_non_abandon(run):
        raise HTTPException(404, "연결을 찾을 수 없습니다.")
    return {"ok": True}


@router.post("/client/connect")
async def connect(body: mcp.ConnectIn, ctx=Depends(_client_context)):
    grant = json.loads(ctx.client["workspace"])
    return {"client_id": ctx.client["id"], "hub_id": ctx.hub, "connected": True,
            **_execute_view(ctx), "scope": "account" if grant.get("scope") == "account" else "workspace",
            "workspace": None if grant.get("scope") == "account" else grant}


_CHAT_KINDS = ("agent_chats", "agent_chat")  # MV Agent 대화 기록(설계 docs/status/MVAgent_대화기록_MCP읽기_2026-11-12.md) — 공간 없이 계정 단위


class ReadIn(StrictModel):
    kind: Literal["workspaces", "workspace", "projects", "generations", "models", "references", "scenes", "scene",
                  "agent_chats", "agent_chat", "screen"] = "workspace"
    workspace_scope: Literal["personal", "team"] | None = None
    workspace_id: str | None = Field(default=None, max_length=200)
    project_id: str | None = Field(default=None, max_length=200)
    search: str | None = Field(default=None, max_length=500)
    limit: int = Field(default=30, ge=1, le=100)
    model: str | None = Field(default=None, max_length=200)
    asset_project: str | None = Field(default=None, max_length=200)
    offset: int | None = Field(default=None, ge=0, le=100_000, strict=True)
    folder_path: str | None = Field(default=None, max_length=500)
    media_type: Literal["image", "video", "audio"] | None = None
    cursor_ts: float | None = Field(default=None, allow_inf_nan=False, strict=True)
    cursor_id: str | None = Field(default=None, min_length=1, max_length=200)
    conversation_id: UUID | None = None
    chat_cursor: str | None = Field(default=None, min_length=1, max_length=400)
    # 정확히 찾기(설계 docs/status/MVAgent_끌어다넣기_2026-11-12.md 2-4) — 끌어다 붙인 자료를 목록 검색 없이 id·경로 그대로
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9_.:-]+$")]] | None = Field(
        default=None, min_length=1, max_length=8)
    asset_paths: list[Annotated[str, Field(min_length=1, max_length=1000)]] | None = Field(default=None, min_length=1, max_length=8)

    @model_validator(mode="after")
    def check_cursor(self):
        if self.generation_ids is not None or self.asset_paths is not None:
            self._check_exact()
        if self.offset is not None and (self.kind != "references" or not self.asset_project):
            raise ValueError("offset은 에셋 참고 자료 검색에만 사용할 수 있습니다")
        if (self.cursor_ts is None) != (self.cursor_id is None):
            raise ValueError("다음 페이지의 시각과 ID를 함께 지정하세요")
        chat = self.kind in _CHAT_KINDS
        if (self.conversation_id is not None) != (self.kind == "agent_chat"):
            raise ValueError("conversation_id는 agent_chat에만, 그리고 반드시 지정하세요")
        if self.chat_cursor is not None and not chat:
            raise ValueError("chat_cursor는 대화 기록 조회에만 사용할 수 있습니다")
        if chat and (self.limit > 50 or self.workspace_scope is not None or self.workspace_id is not None):
            raise ValueError("대화 기록은 공간 없이, 한 번에 50개까지 조회합니다")
        return self

    def _check_exact(self):
        """정확 모드 규칙 — 새 입력이 있을 때만(기존 search/limit/offset 호출은 그대로). limit 은 받되 쓰지 않는다(어댑터가 늘 20 을 보냄)."""
        if self.kind != "references":
            raise ValueError("generation_ids·asset_paths 는 kind='references' 에만 쓸 수 있습니다")
        if self.generation_ids is not None and self.asset_paths is not None:
            raise ValueError("generation_ids 와 asset_paths 는 함께 쓸 수 없습니다")
        values = self.generation_ids if self.generation_ids is not None else self.asset_paths
        if len(set(values)) != len(values):
            raise ValueError("같은 항목을 두 번 지정했습니다")
        if any(re.search(r"[\x00-\x1f\x7f]", value) for value in values):
            raise ValueError("경로에 제어 글자를 쓸 수 없습니다")
        if any(value is not None for value in (self.search, self.offset, self.project_id, self.folder_path, self.media_type,
                                               self.cursor_ts, self.cursor_id)):
            raise ValueError("정확히 찾기는 search·offset·project_id·folder_path·media_type·커서와 함께 쓸 수 없습니다")
        if self.generation_ids is not None and self.asset_project is not None:
            raise ValueError("generation_ids 는 asset_project 와 함께 쓸 수 없습니다")
        if self.asset_paths is not None and not self.asset_project:
            raise ValueError("asset_paths 는 asset_project 와 함께 지정하세요")


def _matches(row, workspace):
    return row.get("workspace_scope") == workspace["scope"] and (row.get("workspace_id") or None) == workspace["id"]


def _workspace_identity(workspace):
    return {"scope": workspace.get("scope"), "id": workspace.get("id")}


def _request_workspace(ctx, scope=None, workspace_id=None):
    grant = json.loads(ctx.client["workspace"])
    if scope is None:
        if workspace_id is not None or grant.get("scope") == "account":
            raise HTTPException(422, "워크스페이스를 명시하세요. read_context(kind='workspaces')로 조회할 수 있습니다.")
        selected = grant
    else:
        selected = WorkspaceContext(scope=scope, id=workspace_id).model_dump()
        if grant.get("scope") != "account" and _workspace_identity(grant) != _workspace_identity(selected):
            raise HTTPException(409, "이 연결에 허용된 워크스페이스와 다릅니다.")
        if grant.get("scope") != "account":
            selected = grant
    return _workspace(ctx, selected)


def _available_workspaces(ctx, limit, search=None):
    grant = json.loads(ctx.client["workspace"])
    if grant.get("scope") != "account":
        return [_workspace(ctx, grant)]
    rows = generation.available_workspaces(_internal(ctx, "/api/workspaces/available")).get("workspaces", [])
    candidates = [{"scope": "personal", "id": None, "name": None}]
    candidates.extend({"scope": "team", "id": row.get("id"), "name": row.get("name")} for row in rows)
    result = []
    for candidate in candidates:
        if search and search.casefold() not in " ".join(str(candidate.get(key) or "") for key in ("scope", "id", "name")).casefold():
            continue
        try:
            result.append(_workspace(ctx, candidate))
        except HTTPException as exc:
            if exc.status_code not in (403, 404, 409):
                raise
        if len(result) >= limit:
            break
    _still_current(ctx)
    return result


def _projects(ctx, ws):
    query = {"tab": "my"}
    if ws["id"]:
        query["workspace_id"] = ws["id"]
    result = projects.list_projects(_internal(ctx, "/api/projects", query), False, "my", ws["id"])
    return [row for row in result.get("projects", []) if _matches(row, ws)]


def _folder_tree(ctx, project_id):
    result = manage.get_project_folder(project_id, _internal(ctx, f"/api/manage/project-folders/{project_id}"))
    return result.get("tree") if not result.get("error") else None


def _folder_exists(tree, path):
    return bool(tree and (tree.get("path") == path or any(_folder_exists(child, path) for child in tree.get("children", []))))


def _scenes(ctx, ws):
    result = []
    rows = repo.list_scene_backups(ctx.owner, "", True)
    bucket = store.page_scene_bucket([{"scene_id": row["id"], "data": row["data"]} for row in rows])
    for row in rows:
        try:
            scene = json.loads(row["data"])
        except (ValueError, TypeError):
            continue
        if not isinstance(scene, dict):
            continue
        # 지정 없는 씬은 앱 탭 줄처럼 어느 공간에서나 보인다(Jay 11-10 '앱과 같게' — docs/status/MVAgent_화면읽기_2026-11-10.md 3-2).
        #  지정된 씬은 그 팀 공간에서만. add_to_canvas 의 쓰기 잠금 안 확인(store.add_canvas_task)과 같은 규칙.
        if store.scene_is_trashed(bucket, row["id"]) or not store.scene_fits_workspace(row["data"], ws):
            continue
        assigned = store.scene_workspace_id(scene.get("workspace"))
        entry = {"id": row["id"], "name": row.get("name") or scene.get("name"), "parent_id": store.page_relation(bucket, row["id"])[0]}
        if assigned is None:
            entry.update(workspace_unassigned=True, workspace_note="공간 지정 없는 씬 — 앱 탭 줄에서 어느 공간에서나 보입니다.")
        if scene.get("backupForkOf"):
            # 옛 창 사본(bk_*) — 그 사본을 가져온 브라우저에서만 붙는다. 원래 씬에서 갈라진 사본이라 고르지 않게 알린다(Codex 리뷰 P2)
            entry.update(backup_copy=True, note="옛 창 사본입니다. 이 사본을 연 브라우저에서만 캔버스에 붙습니다 — 보통은 원래 씬을 고르세요.")
        result.append(entry)
    return result


def _generations(ctx, ws, args):
    params = {"tab": "my", "limit": args.limit, "lean_params": 0}
    if ws["id"]:
        params["workspace_id"] = ws["id"]
    else:
        params["workspace_scope"] = "personal"
    if args.project_id:
        params["project_id"] = args.project_id
    if args.search:
        params["search"] = args.search
    params.update({key: value for key in ("folder_path", "media_type", "cursor_ts", "cursor_id")
                   if (value := getattr(args, key)) is not None})
    return library.list_generations(_internal(ctx, "/api/generations", params), BackgroundTasks(),
        tab="my", limit=args.limit, lean_params=0, workspace_id=ws["id"], workspace_ids=[],
        workspace_scope="personal" if ws["scope"] == "personal" else None,
        project_id=args.project_id, search=args.search, colors=[], tags=[], auto_tags=[],
        share_dir=None, media_type=args.media_type, folder_path=args.folder_path,
        cursor_ts=args.cursor_ts, cursor_id=args.cursor_id)


def _authorize_asset_project(ctx, ws, project):
    request = _internal(ctx, "/api/assets/projects", {"workspace_id": ws["id"]} if ws["id"] else {})
    available = assets.list_projects(request, BackgroundTasks(), ws["id"])
    allowed = available.projects if hasattr(available, "projects") else available["projects"]
    aliases = available.aliases if hasattr(available, "aliases") else (available.get("aliases", {}) if isinstance(available, dict) else {})
    current = aliases.get(project, project)
    if current not in allowed:
        raise HTTPException(404, "허용된 에셋 폴더가 아닙니다.")
    # AUTH-off auto mounts must also occur in the upstream-authorized project set.
    manual = {item["name"] for item in assets._owner_mounts(ctx.owner)} | {assets._COMBINED_INTERNAL}
    if project not in manual:
        identity = repo.get_project_by_name(project)
        upstream = _projects(ctx, ws)
        if not identity or identity["id"] not in {item["id"] for item in upstream}:
            raise HTTPException(404, "프로젝트 에셋 권한이 없습니다.")


def _asset_tree(ctx, ws, project):
    _authorize_asset_project(ctx, ws, project)
    return assets.project_tree(_internal(ctx, "/api/assets/tree", {"project": project}), BackgroundTasks(), project, True)["children"]


def _asset_tree_snapshot(ctx, ws, project):
    _still_current(ctx)
    _authorize_asset_project(ctx, ws, project)
    return assets.project_tree_snapshot(_internal(ctx, "/api/assets/tree"), project)


def _issue_asset_reference(ctx, ws, project, node):
    ref = {"file_path": f"asset:{project}|{node['path']}", "type": node["type"], "name": node.get("name")}
    rid = store.save_reference(ctx.client, {"kind": "asset", "project": project,
        "path": node["path"], "workspace": _workspace_identity(ws)}, node["version"], ref)
    return {"id": rid, "name": node.get("name"), "type": node["type"], "path": node["path"], "project": project}


def _flatten(nodes):
    for node in nodes:
        if node.get("type") == "dir":
            yield from _flatten(node.get("children", []))
        else:
            yield node


def _generation_reference(row, asset):
    reference = {"file_path": asset.get("source_url") or asset["file_path"], "type": asset["type"],
                 "source_gen_id": row["id"], "name": row.get("prompt", "")[:100]}
    cid = asset.get("asset_content_id")
    if isinstance(cid, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", cid):
        reference["asset_content_id"] = cid
        # Verified content survives location promotion; owner/project/type changes still invalidate it.
        identity = {key: row.get(key) for key in ("id", "creator_uid", "project_id")}
        identity["asset"] = {key: asset[key] for key in ("id", "type", "asset_content_id")}
    else:
        identity = row.get("assets", [])
    return reference, mcp.digest(store.encode(identity))


_EXACT_MEDIA = 8  # 생성물당 핸들 — 계획 항목의 reference_ids 상한과 같게, 넘으면 more(9번째부터 고르는 입력은 없음)
_MEDIA_TYPES = ("image", "video", "audio")


def _exact_references(ctx, ws, args):
    """정확히 찾기(설계 2-4) — 생성물 id·어셋 경로 그대로 핸들을 발급한다. 다른 공간 생성물은 없는 것과 같이 not_found
    (존재를 드러내지 않음), 어셋은 다 읽은 스냅샷에서만 not_found 이고 아니면 unknown. 긴 조회 뒤 발급 전 신원(어셋은 권한도)을 다시 본다."""
    references, lookups = [], []
    if args.generation_ids is not None:
        found = []
        for gen_id in args.generation_ids:
            try:
                row = library.get_generation(gen_id, _internal(ctx, "/api/generations/" + gen_id))
            except HTTPException as exc:
                if exc.status_code in (401, 403):
                    raise
                found.append((gen_id, None, "not_found" if exc.status_code == 404 else "unknown"))
                continue
            except Exception:  # noqa: BLE001 - 작업자 허브가 팀 항목을 공유 서버에 묻다 끊기거나 늦으면 그 줄만 확인 못 함
                found.append((gen_id, None, "unknown"))
                continue
            ok = isinstance(row, dict) and _matches(row, ws)
            found.append((gen_id, row if ok else None, "ok" if ok else "not_found"))
        _still_current(ctx)  # 신원이 바뀌었으면 403 그대로 — not_found 로 바꾸지 않는다
        for gen_id, row, status in found:
            if row is None:
                lookups.append({"generation_id": gen_id, "status": status, "count": 0})
                continue
            media = [asset for asset in row.get("assets", []) if asset.get("type") in _MEDIA_TYPES]
            for index, asset in enumerate(media[:_EXACT_MEDIA]):
                ref, version = _generation_reference(row, asset)
                rid = store.save_reference(ctx.client, {"kind": "generation", "id": row["id"], "asset_id": asset["id"],
                                                        "workspace": _workspace_identity(ws)}, version, ref)
                references.append({"id": rid, "name": ref["name"], "type": ref["type"], "source_gen_id": row["id"], "asset_index": index})
            line = {"generation_id": gen_id, "status": "ok", "count": min(len(media), _EXACT_MEDIA)}
            if len(media) > _EXACT_MEDIA:
                line["more"] = True
            lookups.append(line)
        return {"references": references, "lookups": lookups}
    _directory, snapshot = _asset_tree_snapshot(ctx, ws, args.asset_project)
    nodes = {node.get("path"): node for node in _flatten(snapshot.children)}
    _still_current(ctx)  # 긴 읽기는 뒤의 발급을 허락하지 않는다(가져오기와 같은 규칙)
    _authorize_asset_project(ctx, ws, args.asset_project)
    for path in args.asset_paths:
        node = nodes.get(path)
        if node and node.get("version") and node.get("type") in _MEDIA_TYPES:
            references.append(_issue_asset_reference(ctx, ws, args.asset_project, node))
            lookups.append({"path": path, "status": "ok", "count": 1})
        else:  # 미디어가 아닌 파일은 확실히 없음, 그 밖(없음·판 없음)은 다 읽은 스냅샷에서만 not_found(독립 리뷰 P2)
            sure = snapshot.complete or (node is not None and node.get("type") not in _MEDIA_TYPES)
            lookups.append({"path": path, "status": "not_found" if sure else "unknown", "count": 0})
    return {"references": references, "lookups": lookups}


def _issue_references(ctx, ws, args):
    if args.generation_ids is not None or args.asset_paths is not None:
        return _exact_references(ctx, ws, args)
    result = []
    if args.asset_project:
        offset, matched, more = args.offset or 0, 0, False
        terms = (args.search or "").casefold().split()
        for node in _flatten(_asset_tree(ctx, ws, args.asset_project)):
            if not node.get("version") or node.get("type") not in ("image", "video", "audio"):
                continue
            if not all(term in str(node.get("path", "")).casefold() for term in terms):
                continue
            matched += 1
            if matched <= offset:
                continue
            if len(result) >= args.limit:
                more = True
                break
            result.append(_issue_asset_reference(ctx, ws, args.asset_project, node))
        return {"references": result, "next_offset": offset + len(result) if more else None}
    else:
        for row in _generations(ctx, ws, args):
            for asset in row.get("assets", []):
                if asset.get("type") not in ("image", "video", "audio"):
                    continue
                ref, version = _generation_reference(row, asset)
                rid = store.save_reference(ctx.client, {"kind": "generation", "id": row["id"], "asset_id": asset["id"], "workspace": _workspace_identity(ws)}, version, ref)
                result.append({"id": rid, "name": ref["name"], "type": ref["type"], "source_gen_id": row["id"]})
                if len(result) >= args.limit:
                    return {"references": result}
    return {"references": result}


def _references(ctx, ws, ids, trees):
    """trees = 한 검증 회차(_validate_items 한 번)의 프로젝트별 자료 지도 — 권한 확인·fresh 트리 조회를
    회차마다 프로젝트당 한 번만 한다(F-B-01: 전엔 자료마다 NAS 트리를 다시 훑었다). 회차 사이에는 새로 만든다."""
    result = []
    for rid in ids:
        saved = store.get_reference(ctx.client, rid)
        if not saved:
            raise HTTPException(404, "참고 자료 핸들을 다시 조회하세요.")
        source = saved["source"]
        reference = dict(saved["reference"])
        issued_workspace = source.get("workspace") or json.loads(ctx.client["workspace"])
        if _workspace_identity(issued_workspace) != _workspace_identity(ws):
            raise HTTPException(404, "다른 워크스페이스에서 발급한 참고 자료입니다.")
        if source["kind"] == "asset":
            nodes = trees.get(source["project"])
            if nodes is None:
                try:
                    nodes = {n.get("path"): n for n in _flatten(_asset_tree(ctx, ws, source["project"]))}
                except HTTPException as exc:
                    if exc.status_code != 404 or source["project"] != assets._COMBINED_INTERNAL:
                        raise
                    nodes = {}  # Deleting the last import also removes imp/cap from the project list.
                trees[source["project"]] = nodes
            version = (nodes.get(source["path"]) or {}).get("version")
        else:
            row = library.get_generation(source["id"], _internal(ctx, "/api/generations/" + source["id"]))
            if not _matches(row, ws):
                raise HTTPException(404, "참고 자료의 워크스페이스가 다릅니다.")
            if reference.get("asset_content_id"):
                asset = next((a for a in row.get("assets", []) if a["id"] == source["asset_id"]), None)
                if asset is None:
                    version = None
                else:
                    reference, version = _generation_reference(row, asset)
            else:
                # Pre-upgrade handles retain their original whole-response version guard.
                version = mcp.digest(store.encode(row.get("assets", [])))
        if not version or version != saved["version"]:
            raise HTTPException(409, "참고 자료가 바뀌었습니다. 다시 조회해 계획을 만드세요.", headers={"X-MVHub-MCP-Error": "reference_changed"})
        reference["role"] = "@" + reference["type"].capitalize() + str(sum(r["type"] == reference["type"] for r in result) + 1)
        result.append(reference)
    return result


async def _models(ctx, ws):
    models = await generation.list_models()
    if ws["id"]:
        policy = await asyncio.to_thread(manage.credit_plan_my_models,
            _internal(ctx, "/api/manage/credit-plan/my-models", {"workspace_id": ws["id"]}), ws["id"])
        allowed = policy.get("allowed_models", [])
        if allowed:
            models = [model for model in models if model["job_set_type"] in allowed]
    return models


def _chat_identity(ctx) -> agent_chat.Identity:
    """칸(routers/agent_chat._identity)과 같은 식 — 같은 허브·DB·계정이면 같은 대화 파일."""
    return agent_chat.Identity(ctx.hub, str(ctx.path), norm_email(ctx.account["email"]))


async def _read_chats(ctx, args):
    """MV Agent 대화 기록 읽기 — 계정 범위 연결만(차례마다 공간이 달라 공간 고정 권한 밖 내용이 섞인다), 칸 연결은 막는다.
    읽기 전용 연결로만 열어 파일을 만들거나 바꾸지 않는다. 읽은 뒤 신원을 다시 본다."""
    if ctx.client.get("name") == PANEL_CLIENT:
        raise HTTPException(403, "MV Agent 칸 연결은 대화 기록을 읽을 수 없습니다.")
    if json.loads(ctx.client["workspace"]).get("scope") != "account":
        raise HTTPException(403, "계정 연결에서만 대화 기록을 읽을 수 있습니다. 앱에서 'Codex·Claude 연결 허용'으로 다시 등록하세요.")
    path = _chat_identity(ctx).file_path()
    try:
        if args.kind == "agent_chats":
            result = await asyncio.to_thread(agent_chat.chat_list, path, search=args.search, limit=args.limit, cursor=args.chat_cursor)
        else:
            try:  # 목록은 CLI 캐시(5분) — 처음엔 느릴 수 있어 3초만 기다린다(갱신 자체는 shield 로 계속)
                rows = await asyncio.wait_for(asyncio.shield(generation.list_models()), 3)
                names = {row["job_set_type"]: row["display_name"] for row in rows
                         if isinstance(row, dict) and isinstance(row.get("job_set_type"), str) and isinstance(row.get("display_name"), str)}
            except Exception:  # noqa: BLE001 - 이름표는 보이기용 — 못 읽으면 모델 코드 그대로
                names = {}
            result = await asyncio.to_thread(agent_chat.chat_read, path, str(args.conversation_id), limit=args.limit,
                                             cursor=args.chat_cursor, model_names=names, live=agent_chat.service.is_live)
    except agent_chat.BadCursor as exc:
        raise HTTPException(422, "앞 응답의 next_cursor 를 그대로 쓰세요.") from exc
    except sqlite3.Error as exc:
        _log.warning("agent chat read failed", exc_info=True)
        raise HTTPException(503, "대화 기록을 읽지 못했습니다.") from exc
    if result is None:
        raise HTTPException(404, "대화를 찾을 수 없습니다.")
    await asyncio.to_thread(_still_current, ctx)  # 읽는 사이 해제·계정이 바뀌었으면 넘기지 않는다
    agent_chat.store.check_current(path)
    return result


async def _read(ctx, args):
    if args.kind == "screen":
        if ctx.client.get("name") == PANEL_CLIENT:
            raise HTTPException(403, "칸 연결은 화면 표를 요청할 수 없습니다.")
        mcp_screen.service.rate(ctx.client["id"], norm_email(ctx.account["email"]))
        r = mcp_screen.service.target(norm_email(ctx.account["email"]))
        epoch = r.epoch
        return await _screen_authorize(ctx, r, commit=lambda: mcp_screen.service.ticket(r, ctx.client["id"], epoch))
    if args.kind in _CHAT_KINDS:  # 공간 확인(_request_workspace) 앞 — 대화는 계정 단위
        return await _read_chats(ctx, args)
    if args.kind == "workspaces":
        return {"workspaces": await asyncio.to_thread(_available_workspaces, ctx, args.limit, args.search)}
    ws = await asyncio.to_thread(_request_workspace, ctx, args.workspace_scope, args.workspace_id)
    if args.kind == "workspace":
        return {"workspace": ws, **_execute_view(ctx),
                "instructions": "일반 생성은 캔버스 없이 실행됩니다. 계획 저장 후 명시적으로 실행하세요. 캔버스 추가는 add_to_canvas입니다."}
    if args.kind == "models":
        models = await _models(ctx, ws)
        if args.model:
            if args.model not in {model["job_set_type"] for model in models}:
                raise HTTPException(422, "사용할 수 없는 모델입니다.")
            return await generation.model_params(args.model)
        return {"models": models}
    if args.kind in ("scenes", "scene"):
        return {"scenes": await asyncio.to_thread(_scenes, ctx, ws)}
    if args.kind == "projects":
        rows = await asyncio.to_thread(_projects, ctx, ws)
        if args.project_id:
            if args.project_id not in {row["id"] for row in rows}:
                raise HTTPException(404, "프로젝트를 찾을 수 없습니다.")
            return {"project_id": args.project_id, "tree": await asyncio.to_thread(_folder_tree, ctx, args.project_id)}
        return {"projects": [{key: row.get(key) for key in ("id", "name", "workspace_scope", "workspace_id")} for row in rows][:args.limit]}
    if args.kind == "references":
        return await asyncio.to_thread(_issue_references, ctx, ws, args)
    rows = await asyncio.to_thread(_generations, ctx, ws, args)
    await asyncio.to_thread(_still_current, ctx)
    last = rows[-1] if rows else None
    result = {"generations": [{**{key: row.get(key) for key in ("id", "prompt", "model", "status", "project_id", "folder_path", "workspace_scope", "workspace_id")},
                               "asset_count": len(row.get("assets") or [])} for row in rows], "next_cursor": None}
    if last and len(rows) == args.limit:
        timestamp = last.get("sort_ts")
        try:
            valid_timestamp = type(timestamp) in (int, float) and math.isfinite(timestamp)
        except OverflowError:
            valid_timestamp = False
        if valid_timestamp:
            result["next_cursor"] = {"cursor_ts": timestamp, "cursor_id": last["id"]}
        else:
            result.update(pagination_unavailable=True,
                          note="마지막 항목의 정렬 시각이 없어 다음 페이지를 조회할 수 없습니다. 전체 검색이 끝난 것은 아닙니다. 앱에서 결과를 확인하세요.")
    return result


def _import_permissions(ctx, scope, workspace_id, project_id, asset_project):
    _still_current(ctx)
    ws = _request_workspace(ctx, scope, workspace_id)
    if project_id and project_id not in {project["id"] for project in _projects(ctx, ws)}:
        raise HTTPException(404, "선택한 공간의 프로젝트를 찾을 수 없습니다.")
    if asset_project:
        _authorize_asset_project(ctx, ws, asset_project)
    return ws


@router.post("/client/references/import")
async def import_reference(
    request: Request,
    filename: str = Query(min_length=1, max_length=200),
    workspace_scope: Literal["personal", "team"] | None = None,
    workspace_id: str | None = Query(default=None, max_length=200),
    asset_project: str | None = Query(default=None, max_length=200),
    project_id: str | None = Query(default=None, max_length=100),
    label: str | None = Query(default=None, min_length=1, max_length=200),
    ctx=Depends(_upload_client_context),
):
    maximum = upload_limits.REFERENCE_UPLOAD_MAX_BYTES
    lengths = request.headers.getlist("content-length")
    if len(lengths) != 1 or len(lengths[0]) > 20 or not re.fullmatch(r"[0-9]+", lengths[0]):
        raise HTTPException(400, "정확한 Content-Length가 필요합니다.")
    size = int(lengths[0])
    if size > maximum:
        raise HTTPException(413, "참고 그림이 64MiB를 초과합니다.")
    suffix = Path(filename).suffix.lower()
    name = label or filename
    if label and not Path(label).suffix:
        name += suffix
    if (suffix not in {".png", ".jpg", ".jpeg", ".webp"} or Path(name).suffix.lower() != suffix
            or any(ord(c) < 32 or c in '<>:"/\\|?*' for c in name)
            or name.endswith((".", " ")) or asset_tree.is_hidden_name(name)
            or re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])", name.split(".", 1)[0].rstrip())):
        raise HTTPException(422, "PNG·JPEG·WEBP 파일 이름을 사용하세요.")
    ws = await asyncio.to_thread(_import_permissions, ctx, workspace_scope, workspace_id, project_id, asset_project)
    internal = _internal(ctx, "/api/assets/reference-import", submit=True)
    from ..db import pinned_share_operation
    from ..services.asset_sync import capture_local_operation
    operation = await to_thread_non_abandon(capture_local_operation, internal)
    with pinned_share_operation(operation):
        dest = assets.ASSETS_ROOT / assets._PROMPT_IMPORT_PROJECT
        tmp, size, digest, head = await assets._stream_reference_tmp(request, dest, size, maximum)
        try:
            if suffix not in reference_match.image_suffix(head):
                raise HTTPException(422, "확장자와 그림 파일 형식이 다릅니다.")
            match = {"attempted": False, "complete": False, "linked": False, "candidates": []}
            if asset_project:
                match = await reference_match.match_reference(tmp, lambda: _asset_tree_snapshot(ctx, ws, asset_project))
            # Long reads cannot authorize a later write or handle issuance.
            ws = await asyncio.to_thread(_import_permissions, ctx, workspace_scope, workspace_id, project_id, asset_project)
            candidates = [dict(_issue_asset_reference(ctx, ws, asset_project, node), cell_diff=node["cell_diff"])
                          for node in match["candidates"]]
            if match["linked"]:
                reference, reused, sync_state = {k: v for k, v in candidates[0].items() if k != "cell_diff"}, True, "not_required"
            else:
                try:
                    target, reused, sync = await to_thread_non_abandon(
                        assets._commit_import_and_sync, tmp, dest, name, digest, "image", size, internal, project_id)
                finally:
                    asset_tree.invalidate_project_tree(dest)
                    asset_tree.invalidate_combined_tree(assets.ASSETS_ROOT, assets._INTERNAL_FOLDERS)
                ws = await asyncio.to_thread(_import_permissions, ctx, workspace_scope, workspace_id, project_id, asset_project)
                nodes = await asyncio.to_thread(_asset_tree, ctx, ws, assets._COMBINED_INTERNAL)
                ws = await asyncio.to_thread(_import_permissions, ctx, workspace_scope, workspace_id, project_id, asset_project)
                node = next((node for node in _flatten(nodes) if node.get("path") == "imports/" + target.name), None)
                if not node or not node.get("version"):
                    raise HTTPException(409, "저장된 참고 그림을 다시 조회하세요.")
                reference = _issue_asset_reference(ctx, ws, assets._COMBINED_INTERNAL, node)
                sync_state = sync["sync_state"]
            return {"reference": reference, "stored": "original" if match["linked"] else "copy", "reused": reused,
                    "match": {**match, "candidates": candidates}, "sync_state": sync_state}
        finally:
            await to_thread_non_abandon(tmp.unlink, missing_ok=True)


class PlanItem(StrictModel):
    label: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=4000)
    model: str = Field(min_length=1, max_length=200)
    params: dict[str, Any] = Field(default_factory=dict)
    reference_ids: list[str] = Field(default_factory=list, max_length=8)
    project_id: str | None = Field(default=None, max_length=200)
    folder_path: str | None = Field(default=None, max_length=500)


class PlanIn(StrictModel):
    title: str = Field(min_length=1, max_length=200)
    context_id: str | None = Field(default=None, max_length=120)
    workspace_scope: Literal["personal", "team"] | None = None
    workspace_id: str | None = Field(default=None, max_length=200)
    items: list[PlanItem] = Field(min_length=1, max_length=20)


# 값을 안 주면 채우는 모델 옵션 — 화면 useModels.MODEL_DEFAULT_OVERRIDE 와 같은 값. Kling 4.5 Preview Generation mode 는
#  'Default(아무것도 안 보냄)' 없이 늘 보낸다(Jay 2026-12-18 · 힉스필드 웹 기본 Director).
_PARAM_DEFAULTS = {"kling_4_5_preview": {"prompt_mode": "director"}}


def _validate_params(params, schema):
    fields = {p["name"]: p for p in schema.get("params", []) if isinstance(p, dict) and p.get("name")}
    for name, value in params.items():
        field = fields.get(name)
        if not field or name.lower() in {"prompt", "references", "file_path", "url", "image_url", "video_url", "input_images"}:
            raise HTTPException(422, "지원하지 않는 모델 옵션입니다.", headers={"X-MVHub-MCP-Error": "invalid_option"})
        kind = str(field.get("type", "string")).split("|")[0]
        valid = ((kind == "integer" and type(value) is int) or (kind in ("number", "float") and type(value) in (int, float) and math.isfinite(value))
                 or (kind == "boolean" and type(value) is bool) or (kind == "string" and isinstance(value, str)))
        if not valid or (field.get("enum") and str(value) not in {str(v) for v in field["enum"]}):
            raise HTTPException(422, "모델 옵션 형식이나 선택값이 잘못되었습니다.", headers={"X-MVHub-MCP-Error": "invalid_option"})
        if isinstance(value, str) and (len(value) > 500 or "://" in value or "\\" in value or "/" in value):
            raise HTTPException(422, "자료 경로는 모델 옵션으로 받지 않습니다. reference_ids를 사용하세요.", headers={"X-MVHub-MCP-Error": "invalid_option"})
        for bound, compare in (("minimum", lambda a, b: a < b), ("maximum", lambda a, b: a > b)):
            if bound in field and type(value) in (int, float) and compare(value, field[bound]):
                raise HTTPException(422, "모델 옵션이 허용 범위를 벗어났습니다.", headers={"X-MVHub-MCP-Error": "invalid_option"})


async def _validate_items(ctx, items, ws):
    ws = await asyncio.to_thread(_workspace, ctx, ws)
    models = {model["job_set_type"] for model in await _models(ctx, ws)}
    available = await asyncio.to_thread(_projects, ctx, ws) if any(item.get("project_id") for item in items) else []
    trees: dict[str, dict] = {}  # 이 회차의 에셋 자료 지도(_references)
    for item in items:
        if item["model"] not in models:
            raise HTTPException(422, "사용할 수 없는 모델입니다.")
        if "draft_job_id" in item["params"]:
            raise HTTPException(422, "Draft 완성은 앱에서 원본 생성물을 선택해 실행하세요.",
                                headers={"X-MVHub-MCP-Error": "invalid_option"})
        schema = await generation.model_params(item["model"])
        if item["model"] in DRAFT_MODELS and not any(
            field.get("name") == "draft" for field in schema.get("params", []) if isinstance(field, dict)
        ):
            schema = {**schema, "params": [*schema.get("params", []), {"name": "draft", "type": "boolean"}]}
        # 준비 때 채운 prompt_mode 가 실행 때 다시 검증된다 — 스키마에 칸이 없어도 같은 결과가 나게 보강한다(배포 1218d 리뷰 B-04)
        if "prompt_mode" in _PARAM_DEFAULTS.get(item["model"], {}) and not any(
            field.get("name") == "prompt_mode" for field in schema.get("params", []) if isinstance(field, dict)
        ):
            schema = {**schema, "params": [*schema.get("params", []),
                                           {"name": "prompt_mode", "type": "string", "enum": ["director", "precision"]}]}
        _validate_params(item["params"], schema)
        item["params"] = {**_PARAM_DEFAULTS.get(item["model"], {}), **fresh_params(item["model"], item["params"])}
        if item.get("project_id") and item["project_id"] not in {p["id"] for p in available}:
            raise HTTPException(404, "선택한 워크스페이스의 프로젝트를 찾을 수 없습니다.")
        if item.get("folder_path"):
            if not item.get("project_id") or not _folder_exists(await asyncio.to_thread(_folder_tree, ctx, item["project_id"]), item["folder_path"]):
                raise HTTPException(422, "프로젝트의 컷 폴더를 다시 조회하세요.")
        item["references"] = await asyncio.to_thread(_references, ctx, ws, item["reference_ids"], trees)
        # 실행 때 GenRequestIn 검증으로 처음 거절되면 항목이 '불명확'으로 남는다 — 준비 때 거절한다.
        seedance_error = seedance_audio_reference_error(item["model"], item["references"])
        if seedance_error:
            raise HTTPException(422, seedance_error, headers={"X-MVHub-MCP-Error": "invalid_input"})
        rule_error = prompt_reference_rule_error(item["model"], item.get("prompt") or "", item["references"])
        if rule_error:
            raise HTTPException(422, rule_error, headers={"X-MVHub-MCP-Error": "invalid_input"})
        if item["model"] in AUDIO_MODELS_V1:
            try:
                validate_media_request(item["model"], item.get("prompt") or "", item["params"], item["references"])
            except ValueError as exc:
                raise HTTPException(422, str(exc), headers={"X-MVHub-MCP-Error": "invalid_input"}) from exc
    await asyncio.to_thread(_still_current, ctx)
    return ws


def _presentation(items, *, scope="plan", item_index=None):
    """One observed-state contract for plan and selected-result responses; never an ETA."""
    labels = {"planned": "생성 준비 완료", "queued": "생성 대기 중", "running": "생성 중",
              "completed": "생성 완료", "failed": "생성 실패", "cancelled": "생성 취소",
              "attention": "상태 확인 필요", "unknown": "상태 확인 중"}
    stages = []
    for item in items:
        state, queue, generation = item.get("state"), item.get("queue_status"), item.get("generation_status")
        if state == "pending":
            stage = "planned"
        elif state == "rejected":
            stage = "failed"
        elif state == "uncertain":
            stage = "attention"
        elif state != "submitted":
            stage = "unknown"
        elif queue in {"failed", "rejected"} or generation == "failed":
            stage = "failed"
        elif queue in {"cancelled", "canceled"} or generation in {"cancelled", "canceled"}:
            stage = "cancelled"
        elif generation == "done":
            stage = "completed"
        elif generation == "running":
            stage = "running"
        elif generation in {None, "pending"}:
            stage = "queued"
        else:
            stage = "unknown"
        stages.append(stage)
    counts = {stage: stages.count(stage) for stage in labels}
    distinct = set(stages)
    if not stages:
        stage = "unknown"
    elif len(distinct) == 1:
        stage = stages[0]
    elif distinct & {"unknown", "attention"}:
        stage = "attention"
    elif "running" in distinct:
        stage = "running"
    elif "queued" in distinct:
        stage = "queued"
    else:
        stage = "attention"
    target = f"선택 항목 {item_index + 1}" if scope == "item" else "생성 결과" if scope == "generation" else "전체 계획"
    message = f"{target} · {labels[stage]} · 완료 {counts['completed']}/{len(items)}"
    for key, label in (("failed", "실패"), ("cancelled", "취소"), ("attention", "확인 필요"), ("unknown", "미확인")):
        if counts[key]:
            message += f" · {label} {counts[key]}"
    if len(distinct) > 1 and counts["planned"]:
        message += f" · 미실행 {counts['planned']}"
    result = {"version": 1, "scope": scope, "stage": stage, "message": message,
              "details": {"completed": counts["completed"], "total": len(items), "by_stage": counts}}
    if scope == "item":
        result["item_index"] = item_index
    return result


def _public_plan(plan):
    if plan is None:
        raise HTTPException(404, "계획을 찾을 수 없습니다.")
    result = {"id": plan["id"], "plan_id": plan["id"], "title": plan["title"], "status": plan["status"], "workspace": plan["workspace"],
            "presentation": _presentation(plan["items"]),
            "items": [{key: value for key, value in item.items() if key not in ("references", "idempotency_key")} for item in plan["items"]]}
    if plan["status"] in ("attention", "executing"):
        result["next_step"] = (
            "이 계획을 다시 실행해도 남은 항목을 재개하지 않습니다. get_plan으로 항목별 상태를 확인하세요. "
            "submitted 항목은 이미 접수되었으므로 재생성하지 마세요. uncertain/submitting 항목은 접수 여부가 "
            "확정되기 전 새 계획으로 재시도하지 마세요. attention 상태에서는 pending(미시도) 또는 "
            "rejected(거절) 항목만 원인을 해결한 뒤 새 계획에 넣으세요. executing 상태에서는 먼저 실행 종료를 확인하세요."
        )
    return result


class PlanId(StrictModel):
    plan_id: UUID


class CanvasIn(PlanId):
    scene_id: str = Field(min_length=1, max_length=200)


class ResultIn(PlanId):
    item_index: int = Field(default=0, ge=0, le=19)
    asset_index: int = Field(default=0, ge=0, le=99)
    wait_seconds: int = Field(default=0, ge=0, le=25, strict=True)


class GenerationIn(StrictModel):
    generation_id: UUID
    workspace_scope: Literal["personal", "team"]
    workspace_id: str | None = Field(default=None, max_length=200)
    asset_index: int = Field(default=0, ge=0, le=99, strict=True)


class SelectedResultsIn(PlanId):
    item_indexes: list[Annotated[int, Field(ge=0, le=19, strict=True)]] = Field(min_length=1, max_length=8)

    @model_validator(mode="after")
    def unique_indexes(self):
        if len(set(self.item_indexes)) != len(self.item_indexes):
            raise ValueError("같은 항목을 두 번 선택할 수 없습니다")
        return self


class WaitResultsIn(SelectedResultsIn):
    wait_seconds: int = Field(default=25, ge=0, le=25, strict=True)


class ShowResultsIn(SelectedResultsIn):
    asset_index: int = Field(default=0, ge=0, le=99, strict=True)


async def _authorized_plan(ctx, plan_id):
    plan = await asyncio.to_thread(store.get_plan, ctx.client, plan_id)
    if plan is None:
        raise HTTPException(404, "계획을 찾을 수 없습니다.")
    await asyncio.to_thread(_workspace, ctx, plan["workspace"])
    await asyncio.to_thread(_still_current, ctx)
    return plan


def _read_preview(response):
    if not isinstance(response, FileResponse) or response.media_type != "image/jpeg":
        raise ValueError("Expected cached JPEG")
    root = Path(thumbs.THUMB_DIR)
    if root.is_symlink() or getattr(root, "is_junction", lambda: False)():
        raise ValueError("Redirected thumbnail directory")
    path = Path(response.path)
    target = safe_join(root, path)
    if target is None or target.suffix.lower() not in (".jpg", ".jpeg"):
        raise ValueError("Thumbnail outside cache")
    with target.open("rb") as stream:
        data = stream.read(512 * 1024 + 1)
    if len(data) > 512 * 1024:
        return None
    from PIL import Image
    with Image.open(io.BytesIO(data)) as image:
        if image.format != "JPEG":
            raise ValueError("Invalid thumbnail")
        if max(image.size) > 1024:
            return None
        image.verify()
    return data


def _generation_row(ctx, generation_id):
    row = library.get_generation(generation_id, _internal(ctx, "/api/generations/" + generation_id))
    if not isinstance(row, dict):
        raise HTTPException(502, "생성 결과 응답 형식을 확인할 수 없습니다.")
    return row


def _display_context(row, workspace, creator, asset_index):
    """Metadata only: the external connector must independently authorize its lookup."""
    value = {"provider": "higgsfield", "origin_job_id": None, "status": "origin_missing",
             "rendered": False, "client_support": "unverified", "automatic_display": False}
    if not creator or row.get("creator_uid") != creator or not _matches(row, workspace):
        return {**value, "status": "unavailable"}
    if row.get("status") != "done":
        return {**value, "status": "not_ready"}
    try:
        job_id = str(UUID(str(row.get("job_id"))))
    except (ValueError, TypeError, AttributeError):
        return value  # An MV generation/server ID is never a substitute for an upstream job ID.
    assets = row.get("assets") or []
    value.update(origin_job_id=job_id, workspace=_workspace_identity(workspace),
                 access="confirm_external_account_workspace_and_folder")
    if asset_index >= len(assets):
        return {**value, "status": "asset_missing"}
    asset = assets[asset_index]
    value.update(asset_id=asset.get("id"), asset_index=asset_index,
                 preview_key=f"higgsfield:{job_id}:{asset.get('id') or 'index-' + str(asset_index)}")
    if len(assets) != 1 or asset.get("type") != "image":
        return {**value, "status": "media_not_verified"}
    return {**value, "status": "external_access_unverified", "tool": "job_display", "arguments": {"id": job_id},
            "note": "외부 계정·공간·공유 폴더 권한과 클라이언트 지원을 확인하세요. 이미 표시한 결과는 자동 재표시하지 마세요."}


async def _result_once(ctx, args, *, preview=True, plan=None):
    """plan 을 받으면(묶음 대기 — _selected_results 가 한 회에 한 번 읽고 앞뒤로 권한을 검사한 계획) 그 계획을 쓰고 항목마다의
    공간·세션 재확인을 건너뛴다 — 항목·2초마다 공간 확인(팀이면 공유 서버)을 다시 물어 8개면 초당 ~8회였다(Codex 리뷰 P2 ③).
    생성물의 공간·만든 이 검사(_matches)는 항목마다 그대로다."""
    batch_plan = plan
    row = None
    direct = isinstance(args, GenerationIn)
    if direct:
        workspace = await asyncio.to_thread(_request_workspace, ctx, args.workspace_scope, args.workspace_id)
        row = await asyncio.to_thread(_generation_row, ctx, str(args.generation_id))
        creator = account_actor_uid(_internal(ctx, "/api/generations")) if config.AUTH_ENABLED else ctx.account.get("creator_uid")
        if not _matches(row, workspace) or not creator or row.get("creator_uid") != creator:
            raise HTTPException(404, "생성 결과를 찾을 수 없습니다.")
        item = {**row, "state": "submitted", "generation_id": row["id"], "generation_status": row.get("status")}
        plan = {"id": None, "title": "생성 결과", "workspace": workspace}
        item_index = None
    else:
        plan = batch_plan if batch_plan is not None else await _authorized_plan(ctx, str(args.plan_id))
        if args.item_index >= len(plan["items"]):
            raise HTTPException(404, "계획 항목을 찾을 수 없습니다.")
        item = plan["items"][args.item_index]
        item_index = args.item_index
    result = {"plan_id": plan["id"], "item_index": item_index, "asset_index": args.asset_index,
              "generation_id": item.get("generation_id"), "generation_status": item.get("generation_status"),
              "item_state": item.get("state"), "queue_status": item.get("queue_status"),
              "asset_count": 0, "asset_type": None, "media": None, "note": "아직 완료된 미리보기가 없습니다."}
    if direct:
        result["source"] = "library"
    # These are already-authorized display fields, not another lookup or the raw prompt.
    result.update(title=plan["title"][:200], workspace=plan["workspace"],
                  **{key: item.get(key) for key in ("label", "model", "project_id", "folder_path")})
    result["params"] = {key: value[:100] if isinstance(value, str) else value
                        for key, value in (item.get("params") or {}).items()
                        if key in {"aspect_ratio", "resolution", "duration"}
                        and isinstance(value, (str, int, float, bool))
                        and (not isinstance(value, float) or math.isfinite(value))}
    if result["generation_id"]:
        if row is None:
            row = await asyncio.to_thread(_generation_row, ctx, result["generation_id"])
        creator = ctx.owner if config.AUTH_ENABLED else ctx.account.get("creator_uid")
        if (not _matches(row, plan["workspace"]) or
                (row.get("creator_uid") and row["creator_uid"] != creator)):
            raise HTTPException(404, "생성 결과를 찾을 수 없습니다.")
        result["generation_status"] = row.get("status")
        result["display_context"] = _display_context(row, plan["workspace"], creator, args.asset_index)
        result["display_context"]["mv_preview_requested"] = preview
        assets_list = row.get("assets", [])
        result["asset_count"] = len(assets_list)
        if row.get("status") == "done":
            result["note"] = ("완료되었지만 선택한 미디어가 없습니다. 앱에서 결과를 확인하세요." if preview else
                              "생성이 완료되었습니다. show_results로 결과를 확인하세요.")
        if direct and not preview and args.asset_index < len(assets_list):
            result["asset_type"] = assets_list[args.asset_index].get("type")
        if preview and row.get("status") == "done" and args.asset_index < len(assets_list):
            asset = assets_list[args.asset_index]
            result["asset_type"] = asset.get("type")
            source = asset.get("thumbnail_path")
            if asset.get("type") == "image":
                source = source or asset.get("file_path")
            elif (asset.get("type") != "video" or not source or
                  any(original and urlsplit(source)._replace(query="", fragment="") == urlsplit(original)._replace(query="", fragment="")
                      for original in (asset.get("file_path"), asset.get("source_url"))) or
                  Path(urlsplit(source).path).suffix.lower() in library.VIDEO_EXTENSIONS):
                source = None
            result["note"] = "미리보기를 사용할 수 없습니다. 앱에서 결과를 확인하세요."
            synced_image = asset.get("type") == "image" and (asset.get("file_path") or "").startswith("asset-sync:")
            # A denied synchronized file must not fall back to an older thumbnail.
            sources = ([asset["file_path"]] if synced_image else
                       [asset.get("file_path"), source] if asset.get("type") == "image" else [source])
            for source in dict.fromkeys(value for value in sources if value):
                try:
                    if synced_image:
                        location_id = source.removeprefix("asset-sync:")
                        original = await asyncio.to_thread(asset_sync.get_file, location_id,
                            _internal(ctx, "/api/asset-sync/files/" + location_id))
                    for width in (1024, 512, 256):
                        if synced_image:
                            cache = await asyncio.to_thread(thumbs.ensure_thumb, Path(original.path), width)
                            if cache is None:
                                break
                            await asyncio.to_thread(thumbs.mark_thumb_used, cache)
                            response = FileResponse(cache, media_type="image/jpeg")
                        else:
                            response = await library.media_thumb(src=source, w=width)
                        data = await asyncio.to_thread(_read_preview, response)
                        if data is not None:
                            result["media"] = {"mime": "image/jpeg", "data_base64": base64.b64encode(data).decode("ascii")}
                            result["note"] = "완료된 결과의 미리보기입니다."
                            break
                except (HTTPException, OSError, ValueError):
                    pass
                if result["media"] is not None:
                    break
    if _result_pending(result):
        result["note"] = ("생성 진행 중입니다. 같은 generation_id로 다시 조회하세요. 재생성하지 마세요." if direct else
                          "생성 진행 중입니다. 같은 항목의 get_result(wait_seconds=25)로 계속 확인하세요. 재생성하지 마세요.")
    elif result["generation_status"] != "done":
        result["note"] = "완료 대기를 중단했습니다. 항목·생성 상태를 확인하고 실패·취소·불명확한 접수를 자동 재제출하지 마세요."
    result["presentation"] = _presentation(
        [{**item, "generation_status": result["generation_status"]}], scope="generation" if direct else "item", item_index=item_index)
    if batch_plan is None:  # 묶음은 회마다 끝에서 한 번 재확인한다(_selected_results)
        await asyncio.to_thread(_workspace, ctx, plan["workspace"])
        await asyncio.to_thread(_still_current, ctx)
    return result


def _result_pending(result):
    return (result["item_state"] == "submitted"
            and result["queue_status"] not in {"failed", "cancelled", "canceled", "rejected"}
            and result["generation_status"] in {None, "pending", "running"})


async def _result(ctx, args):
    if not args.wait_seconds:
        return await _result_once(ctx, args)
    # Bound sleepers without holding a DB transaction or a worker thread between polls.
    if not _result_wait_slots.acquire(blocking=False):
        raise HTTPException(429, "결과 대기 요청이 많습니다. 잠시 후 기존 계획을 조회하세요. 재생성하지 마세요.",
                            headers={"X-MVHub-MCP-Error": "wait_limit"})
    try:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + args.wait_seconds
        result = await _result_once(ctx, args, preview=False)
        while _result_pending(result) and loop.time() < deadline:
            if await ctx.request.is_disconnected():
                raise HTTPException(499, "결과 조회 연결이 종료되었습니다.")
            await asyncio.sleep(min(_RESULT_POLL_SECONDS, deadline - loop.time()))
            result = await _result_once(ctx, args, preview=False)
        if result["generation_status"] == "done":
            return await _result_once(ctx, args)
        return result
    finally:
        _result_wait_slots.release()


async def _selected_results(ctx, args, *, preview=False):
    plan = await _authorized_plan(ctx, str(args.plan_id))
    if any(index >= len(plan["items"]) for index in args.item_indexes):
        raise HTTPException(422, "계획 항목 범위를 확인하세요.")
    wait = getattr(args, "wait_seconds", 0)
    if wait and not _result_wait_slots.acquire(blocking=False):
        raise HTTPException(429, "결과 대기 요청이 많습니다.", headers={"X-MVHub-MCP-Error": "wait_limit"})
    try:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + wait
        first = True
        while True:
            if not first:  # 회마다 계획을 한 번 새로 읽고 권한을 본다(앞) — 항목들은 이 계획을 같이 쓴다
                plan = await _authorized_plan(ctx, str(args.plan_id))
            first = False
            items = []
            for index in args.item_indexes:
                selected = ResultIn(plan_id=args.plan_id, item_index=index, asset_index=getattr(args, "asset_index", 0))
                try:
                    result = await _result_once(ctx, selected, preview=preview, plan=plan)
                except HTTPException as exc:
                    if exc.status_code not in (404, 502, 503, 504):
                        raise
                    result = {"plan_id": str(args.plan_id), "item_index": index, "media": None,
                              "error": {"code": "not_found" if exc.status_code == 404 else "request_failed"}}
                    if exc.status_code == 404:  # 끝이되 '결과 없음(조회 불가)' — 완료·실패와 구분
                        result["generation_status"] = "missing"
                items.append(result)
            # Never return partial data after the session or workspace permission changed.
            await _authorized_plan(ctx, str(args.plan_id))
            # 조회가 잠깐 실패한 항목(request_failed)은 끝이 아니다 — 남은 시간까지 다시 본다(설계 A2-4, 모든 연결 공통)
            pending = any(_result_pending(item) if "error" not in item else item["error"]["code"] == "request_failed"
                          for item in items)
            if not pending or loop.time() >= deadline:
                return {"plan_id": str(args.plan_id), "items": items,
                        "all_done": all(item.get("presentation", {}).get("stage") == "completed" for item in items),
                        "all_terminal": not pending}
            if await ctx.request.is_disconnected():
                raise HTTPException(499, "결과 조회 연결이 종료되었습니다.")
            await asyncio.sleep(max(0, min(_RESULT_POLL_SECONDS, deadline - loop.time())))
    finally:
        if wait:
            _result_wait_slots.release()


def _observed() -> str:
    """읽기 직전에 매기는 엄격히 늘어나는 번호(10진 글자 — JS 정수 정밀도 밖, 화면은 BigInt 로 비교). 설계 A2-3."""
    global _observed_last
    with _observed_lock:
        _observed_last = max(time.time_ns(), _observed_last + 1)
        return str(_observed_last)


async def plan_snapshot(ctx, plan_id):
    """칸 표시용 계획 스냅샷 — 항목 상태 + 접수된 항목의 생성 상태(404 = missing, 일시 오류 = 필드 생략).
    _result_once 에 계획을 넘겨 항목마다의 공간 확인을 건너뛰므로 돌려주기 전에 권한을 다시 본다(묶음 대기와 같게)."""
    observed = _observed()
    plan = await _authorized_plan(ctx, plan_id)
    items = []
    for index, item in enumerate(plan["items"]):
        row = {"index": index, "state": item.get("state"), "generation_id": item.get("generation_id")}
        if item.get("state") == "submitted" and item.get("generation_id"):
            try:
                result = await _result_once(ctx, ResultIn(plan_id=plan_id, item_index=index), preview=False, plan=plan)
                row["generation_status"] = result.get("generation_status")
            except HTTPException as exc:
                if exc.status_code == 404:
                    row["generation_status"] = "missing"
                elif exc.status_code not in (502, 503, 504):
                    raise
        items.append(row)
    await _authorized_plan(ctx, plan_id)
    return {"plan_id": plan_id, "plan_status": plan["status"], "observed_at": observed, "items": items}


async def panel_snapshot(ctx, plan_id, turn=None):
    """칸 화면에 돌려줄 스냅샷 — 그 차례가 돌면 진행 잠금 안에서 읽는다. 실패·시간 초과면 None(제출 결과를 바꾸지 않는다)."""
    try:
        if turn is None:
            return await asyncio.wait_for(plan_snapshot(ctx, plan_id), SNAPSHOT_SECONDS)
        async with turn.progress_lock:
            return await asyncio.wait_for(plan_snapshot(ctx, plan_id), SNAPSHOT_SECONDS)
    except Exception:  # noqa: BLE001 - 표시용 — 무엇이 실패해도 원래 응답은 그대로 간다
        _log.warning("panel plan snapshot failed: %s", plan_id, exc_info=True)
        return None


async def _panel_progress(ctx, turn, plan_id):
    """칸 연결의 실행·기다림 뒤 — 그 고정한 차례에 스냅샷 사건. 읽기+발행을 진행 잠금으로 한 번에 하나씩(사건 순서 = 읽은 순서)."""
    if turn is None:
        return
    try:
        async with turn.progress_lock:
            if turn.stopped() or turn.done.is_set():
                return
            snapshot = await asyncio.wait_for(plan_snapshot(ctx, plan_id), SNAPSHOT_SECONDS)
            # 요청이 취소돼도 시작한 발행이 끝날 때까지 잠금을 쥔다 — 다음 스냅샷이 먼저 나가지 않게
            await to_thread_non_abandon(agent_chat.service.emit_progress, turn, snapshot)
    except Exception:  # noqa: BLE001 - 표시 실패는 제출·대기 응답을 바꾸지 않는다
        _log.warning("panel plan progress skipped: %s", plan_id, exc_info=True)


async def _estimate_plan(ctx, plan_id):
    plan = await _authorized_plan(ctx, plan_id)
    loop = asyncio.get_running_loop()
    deadline = loop.time() + _ESTIMATE_BUDGET_SECONDS
    items = []
    for index, item in enumerate(plan["items"]):
        credits = None
        remaining = deadline - loop.time()
        if remaining > 0:
            await asyncio.to_thread(_still_current, ctx)
            try:
                estimate = await asyncio.wait_for(cli_bridge.estimate_cost(
                    item["model"], item.get("params"), item.get("prompt", ""), timeout=min(5.0, remaining)), remaining)
                value = estimate.get("credits") if isinstance(estimate, dict) else None
                if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                    credits = value
            except (RuntimeError, TimeoutError, ValueError, OverflowError):
                pass
        items.append({"item_index": index, "credits": credits, "status": "estimated" if credits is not None else "unavailable"})
    await _authorized_plan(ctx, plan_id)
    total = sum((item["credits"] for item in items), 0.0) if all(item["credits"] is not None for item in items) else None
    return {"plan_id": plan_id, "is_estimate": True, "items": items,
            "total_credits": total if total is not None and math.isfinite(total) else None,
            "note": "예상 크레딧이며 실제 청구액과 다를 수 있습니다. 견적 조회는 생성하거나 실행을 승인하지 않습니다."}


async def _execute(ctx, plan_id):
    if not ctx.client["can_execute"]:
        raise HTTPException(403, "앱에서 이 클라이언트의 실행을 허용하세요.", headers={"X-MVHub-MCP-Error": "execution_not_allowed"})
    return await submit_plan(ctx, plan_id)


def _claim(gate, client, plan_id, workspace):
    """작업 스레드 안 — 문(gate)이 있으면 그 잠금을 쥔 채 확인하고 동기 claim_plan 전체를 끝낸 뒤 놓는다(설계 A2-2c)."""
    if gate is None:
        return store.claim_plan(client, plan_id, workspace)
    with gate():
        return store.claim_plan(client, plan_id, workspace)


async def submit_plan(ctx, plan_id, gate=None):
    """실행권 검사 아래의 공통 제출 — MCP 실행·MV Agent 칸의 [실행] 단추(사람)·칸 연결의 AI 실행(gate = 칸 실행 문)이 같이 쓴다.
    계획 원자 선점(claim_plan)·항목별 중복 방지 키·취소와 불명확 접수 복구가 그대로 따라온다(떼어 쓰지 말 것)."""
    plan = await _authorized_plan(ctx, plan_id)
    if plan["status"] != "planned":
        return _public_plan(plan)
    ws = await _validate_items(ctx, plan["items"], plan["workspace"])
    # 실행권 선점도 끝까지 기다린다 — 선점 중 응답이 끊겨 취소되면, 실제로 선점했을 때만 '주의'로 남긴다(아무 항목도 안 보냈다).
    #  그냥 두면 큐 0·항목 pending·계획 executing 으로 멈춰 같은 프로세스에선 다시 실행도 못 했다(Codex 리뷰 P2). 경쟁 실행의 계획은 건드리지 않는다.
    claim = asyncio.ensure_future(asyncio.to_thread(_claim, gate, ctx.client, plan_id, plan["workspace"]))
    try:
        claimed = await asyncio.shield(claim)
    except agent_chat.TurnGone as exc:  # 칸 차례가 선점보다 먼저 멈췄다 — 아무것도 안 냈다
        raise HTTPException(409, "MV Agent 차례가 멈췄거나 끝나 실행하지 않았습니다.") from exc
    except asyncio.CancelledError:
        # 선점 스레드의 예외(DB 오류 등)가 원래 취소를 덮지 않게 함께 삼키고 끝난 상태만 본다(Codex 재리뷰 P2) — 취소는 아래 raise 로 그대로
        while not claim.done():
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.shield(claim)
        if not claim.cancelled() and claim.exception() is None and claim.result():
            await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "attention")
        raise
    if not claimed:
        return _public_plan(await asyncio.to_thread(store.get_plan, ctx.client, plan_id))
    # 계획 쓰기는 끝까지 기다린다(to_thread_non_abandon) — 응답이 끊겨 이 작업이 취소돼도 뒤늦게 끝난 쓰기가 아래 '주의'를 덮지 않게.
    sending = None  # 실제로 제출을 부른 항목 — 접수됐을 수 있다
    try:
        for item in plan["items"]:
            item["state"] = "submitting"
            await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "executing")
            try:
                await asyncio.to_thread(_still_current, ctx)
                body = GenRequestIn.model_validate({"workspace": ws, "kind": "create", "idempotency_key": item["idempotency_key"],
                    "create": {key: item[key] for key in ("prompt", "model", "params", "references", "project_id", "folder_path")}})
                sending = item
                result = await gen_requests.create_gen_request(body, _internal(ctx, "/api/gen-requests", submit=True))
                item.update(state="submitted", generation_id=result["id"])
            except Exception as exc:
                rejected = False
                if isinstance(exc, HTTPException):
                    code = exc.status_code
                    not_started = (exc.headers or {}).get("X-MVHub-Submission") == "not-started"
                    rejected = not_started or (400 <= code < 500 and code not in (408, 409, 429))
                item.update(state="rejected" if rejected else "uncertain",
                            error="생성 요청이 거부되었습니다." if rejected else "접수 여부를 확인할 수 없습니다. get_plan으로 확인하세요.")
                await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "attention")
                return _public_plan(await asyncio.to_thread(store.get_plan, ctx.client, plan_id))
            await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "executing")
        await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "submitted")
    except (asyncio.CancelledError, Exception) as exc:
        # 실행 중 취소·계획 저장 실패(F-A-04 — 전엔 일반 예외면 executing 으로 고착). 보내던 항목만 불명확(접수됐을 수 있다),
        #  보내기 전이면 대기로 되돌리고, 접수된 항목은 그대로 둔다. '주의'로 남기고 뒤 항목 제출·자동 재제출은 없다.
        #  이 정리 저장마저 실패하면 그 오류가 그대로 나간다(성공으로 숨기지 않음 — 남은 executing 은 재시작 복구가 본다).
        for item in plan["items"]:
            if item.get("state") == "submitting":
                if item is sending:
                    item.update(state="uncertain", error="접수 여부를 확인할 수 없습니다. get_plan으로 확인하세요.")
                else:
                    item["state"] = "pending"
        await to_thread_non_abandon(store.update_plan, plan_id, plan["items"], "attention")
        if isinstance(exc, asyncio.CancelledError):
            raise
    return _public_plan(await asyncio.to_thread(store.get_plan, ctx.client, plan_id))


# 라이브러리를 바꾸지 않는 MCP 동작(조회·대기·미리보기·견적·계획 조회) — 200 POST 라 경로만으로는 '라이브러리 바뀜' 이 되어
# Claude·Codex 가 부를 때마다 모든 창이 목록 전체를 다시 읽었다. execute_generation_plan 은 내부 create_gen_request 라
# 이 신호가 새 카드를 알리는 유일한 계기다 — 넣지 않는다. 모르는 메서드도 지금처럼 신호.
_LIBRARY_READ_METHODS = frozenset({
    "read_context", "get_result", "get_generation", "wait_results", "show_results",
    "estimate_plan", "get_plan", "request_execution",
})


# MV Agent 칸 연결이 허브에서 부를 수 있는 동작 — 어댑터의 패널 모드·CLI 허용 목록과 별개로 허브도 막는다.
# 실행은 can_execute=0 그대로 두고 칸 실행 문(_panel_execute)으로만 — get_result·show_results 는 그림을 CLI 로 보내 뺀다.
_PANEL_METHODS = frozenset({"read_context", "prepare_generation_plan", "estimate_plan", "get_plan",
                            "execute_generation_plan", "wait_results", "get_generation", "add_to_canvas", "screen_action"})


# ── 화면 동작(docs/status/MVAgent_화면동작_2026-11-12.md 3-1) — 허브가 모양·한도·대상을 보고 실행 표를 발급, 옆 칸이 실행 ──
_SceneId = Annotated[str, Field(min_length=1, max_length=100)]
_CardId = Annotated[str, Field(min_length=1, max_length=100)]


class _SceneArgs(StrictModel):
    scene_id: _SceneId


class _NodeIn(StrictModel):
    kind: Literal["generation", "text"]
    text: str | None = Field(None, max_length=2000)


class _CreateArgs(_SceneArgs):
    nodes: list[_NodeIn] = Field(min_length=1, max_length=5)


class _ConnectArgs(_SceneArgs):
    pairs: list[tuple[_CardId, _CardId]] = Field(min_length=1, max_length=10)


class _HiddenArgs(StrictModel):
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=80)]] = Field(min_length=1, max_length=50)
    hidden: StrictBool


_SCREEN_ARGS = {"canvas.read_selection": _SceneArgs, "canvas.create_nodes": _CreateArgs, "canvas.connect": _ConnectArgs,
                "library.set_hidden": _HiddenArgs}


class _LibraryArgs(StrictModel):
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9_.:-]+$")]] = Field(
        min_length=1, max_length=50)


class _MoveArgs(_LibraryArgs):
    project_id: Annotated[str, Field(min_length=1, max_length=200)] | None
    folder_path: str | None = Field(None, min_length=1, max_length=500)

    @model_validator(mode="after")
    def relative_path(self):
        if "folder_path" in self.model_fields_set:
            path = (self.folder_path or "").replace("\\", "/")
            if not self.project_id or re.search(r"[:\x00-\x1f\x7f]", path) or any(
                    part.strip() != part or part in ("", ".", "..") for part in path.split("/")):
                raise ValueError("프로젝트의 상대 폴더 경로를 지정하세요")
            self.folder_path = path
        return self


class _TagArgs(_LibraryArgs):
    add: list[str] = Field(default_factory=list, max_length=10)
    remove: list[str] = Field(default_factory=list, max_length=10)

    @model_validator(mode="after")
    def clean_tags(self):
        for names in (self.add, self.remove):
            if any(not 1 <= len(name.strip()) <= 40 or re.search(r"[,\x00-\x1f\x7f-\x9f]", name) for name in names):
                raise ValueError("잘못된 태그")
            names[:] = dict.fromkeys(name.strip() for name in names)
        if not (self.add or self.remove) or set(self.add).intersection(self.remove):
            raise ValueError("추가·제거할 태그를 구분하세요")
        return self


class _ColorArgs(_LibraryArgs):
    color: Literal["r", "g", "b"] | None


class _DownloadArgs(_LibraryArgs):
    format: Literal["files", "zip"]


_LIBRARY_ARGS = {"library.move": _MoveArgs, "library.set_tags": _TagArgs, "library.set_color": _ColorArgs,
                 "library.trash": _LibraryArgs, "library.restore": _LibraryArgs, "library.download": _DownloadArgs}


class ScreenActionIn(StrictModel):
    name: Literal["canvas.read_selection", "canvas.create_nodes", "canvas.connect", "library.set_hidden"]
    args: dict


class PanelScreenActionIn(ScreenActionIn):
    name: Literal["canvas.read_selection", "canvas.create_nodes", "canvas.connect", "library.set_hidden",
                  "library.move", "library.set_tags", "library.set_color", "library.trash", "library.restore", "library.download"]


class _TrashRead(StrictModel):
    kind: Literal["trash"]
    search: str | None = Field(None, max_length=500)
    offset: int = Field(0, ge=0, le=100000, strict=True)
    limit: int = Field(20, ge=1, le=50, strict=True)
    workspace_scope: Literal["personal", "team"] | None = None
    workspace_id: str | None = Field(None, max_length=200)
    generation_ids: list[Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9_.:-]+$")]] | None = Field(
        None, min_length=1, max_length=50)


def _owner_uid(ctx):
    """이 연결의 신원이 만든 생성물의 만든 이 값 — 조회 성공만으로 소유를 믿지 않는다(_result_once 와 같은 출처)."""
    return account_actor_uid(_internal(ctx, "/api/generations")) if config.AUTH_ENABLED else ctx.account.get("creator_uid")


async def _owned_generation_ids(ctx, workspace, ids):
    """차례에 고정한 공간에서 이 신원의 내 생성물만 남긴다 — 나머지는 건너뜀 목록(없음·남의 것·다른 공간 구별 없이)."""
    if not isinstance(workspace, dict) or workspace.get("scope") not in ("personal", "team"):
        return [], list(dict.fromkeys(ids))
    ws = await asyncio.to_thread(_request_workspace, ctx, workspace["scope"], workspace.get("id") or None)
    owner = await asyncio.to_thread(_owner_uid, ctx)
    keep, skipped = [], []
    for gid in dict.fromkeys(ids):
        try:
            row = await asyncio.to_thread(_generation_row, ctx, gid)
        except HTTPException:
            skipped.append(gid)
            continue
        (keep if owner and row.get("creator_uid") == owner and _matches(row, ws) else skipped).append(gid)
    return keep, skipped


def _panel_workspace(ctx, turn):
    fixed = turn.screen_workspace if turn and turn.screen_tab else None
    if not isinstance(fixed, dict) or fixed.get("scope") not in ("personal", "team"):
        raise HTTPException(409, "옆 칸에서 작업할 공간을 확인하세요.")
    return _workspace_identity(_request_workspace(ctx, fixed["scope"], fixed.get("id") or None))


def _panel_read_trash(ctx, turn, args):
    ws = _panel_workspace(ctx, turn)
    if (args.workspace_scope and args.workspace_scope != ws["scope"]) or (
            args.workspace_id and args.workspace_id != ws["id"]):
        raise HTTPException(409, "이 차례의 공간과 다릅니다.")
    rows = repo.panel_trash_rows(_owner_uid(ctx), ws, ids=args.generation_ids, search=args.search,
                                 offset=args.offset, limit=args.limit + 1)
    more = not args.generation_ids and len(rows) > args.limit
    return {"trash": rows[:args.limit] if more else rows, "next_offset": args.offset + args.limit if more else None}


def _check_destination(ctx, ws, args):
    pid, path = args["project_id"], args.get("folder_path")
    if pid is not None and pid not in {p["id"] for p in _projects(ctx, ws)}:
        raise HTTPException(422, "이 공간의 프로젝트를 지정하세요.")
    if path and not _folder_exists(_folder_tree(ctx, pid), path):
        raise HTTPException(422, "프로젝트의 컷 폴더를 다시 조회하세요.")


def _library_rows(ctx, name, ids, owner, ws):
    if not owner:
        return {}
    if name == "library.restore":
        return {row["id"]: row for row in repo.panel_trash_rows(owner, ws, ids=ids)}
    batch = library.get_generations_batch(library.GenerationBatchIn(gen_ids=ids, authority="local"),
                                          _internal(ctx, "/api/generations/batch"))
    return {gid: row for gid, row in batch["items"].items()
            if gid in ids and row.get("id") == gid and row.get("creator_uid") == owner
            and not row.get("deleted") and _matches(row, ws)}


def _prepare_library(ctx, turn, name, payload):
    ws, owner = _panel_workspace(ctx, turn), _owner_uid(ctx)
    if name == "library.move":
        _check_destination(ctx, ws, payload)
    ids = list(dict.fromkeys(payload["generation_ids"]))
    rows = _library_rows(ctx, name, ids, owner, ws)
    keep, skipped, shared = [], [], []
    for gid in ids:
        row = rows.get(gid)
        if not row or (name == "library.trash" and row.get("status") in ("pending", "running")):
            skipped.append(gid)
        elif row.get("shared") and name in ("library.move", "library.trash"):
            shared.append(gid)
        else:
            keep.append(gid)
    target = {"owner": owner, "workspace": ws, "epoch": ctx.account_epoch,
              "excluded": {"skipped": len(skipped), "shared": len(shared)},
              "locations": {gid: (rows[gid].get("project_id"), rows[gid].get("folder_path")) for gid in keep}}
    if name == "library.trash":
        target["statuses"] = {gid: rows[gid].get("status") for gid in keep}
    return keep, skipped, shared, target


async def _panel_screen_action(ctx, turn, body: PanelScreenActionIn):
    if turn is None:
        raise HTTPException(409, "MV Agent 칸에 진행 중인 차례가 없어 화면을 바꾸지 않았습니다.")
    if not turn.screen_tab:
        raise HTTPException(409, "화면 동작은 옆 칸이 열린 MV Hub 화면에서만 할 수 있어요(새 창·화면 정보를 뺀 차례는 안 돼요).")
    try:
        args = (_LIBRARY_ARGS.get(body.name) or _SCREEN_ARGS[body.name]).model_validate(body.args)
    except ValidationError as exc:
        raise HTTPException(422, "화면 동작의 값이 올바르지 않아요.") from exc
    skipped: list[str] = []
    shared, target = [], None
    if body.name.startswith("canvas."):
        if not turn.screen_scene:
            raise HTTPException(409, "캔버스가 이 창에 없어요 — 캔버스를 별도 창에 띄웠다면 본창으로 돌려 주세요.")
        if args.scene_id != turn.screen_scene:
            raise HTTPException(409, "사용자가 지금 보고 있는 캔버스 씬이 아니에요.")
        payload = args.model_dump(exclude_none=True)
        payload.pop("scene_id", None)
        payload = {"scene_id": args.scene_id, **payload}
        cost = len(args.nodes) if body.name == "canvas.create_nodes" else len(args.pairs) if body.name == "canvas.connect" else 0
    elif body.name in _LIBRARY_ARGS:
        payload = args.model_dump(exclude_unset=True)
        keep, skipped, shared, target = await asyncio.to_thread(_prepare_library, ctx, turn, body.name, payload)
        if not keep:
            return {"status": "skipped", "ok": False, "summary": "실행할 내 생성물이 없어요",
                    "data": {"skipped": skipped, "shared": shared}, "skipped": skipped}
        payload["generation_ids"], cost = keep, len(keep)
    else:
        keep, skipped = await _owned_generation_ids(ctx, turn.screen_workspace, args.generation_ids)
        if not keep:
            return {"status": "skipped", "ok": False, "summary": "바꿀 수 있는 내 생성물이 없어요", "data": {}, "skipped": skipped}
        payload, cost = {"generation_ids": keep, "hidden": args.hidden}, len(keep)
    if body.name == "canvas.connect":
        payload["pairs"] = [list(pair) for pair in args.pairs]
    try:
        action = await asyncio.to_thread(agent_chat.service.issue_action, turn, ctx.client["id"], body.name, payload, cost, target=target)
    except agent_chat.TurnGone as exc:
        raise HTTPException(409, "MV Agent 칸의 차례가 끝나 화면을 바꾸지 않았습니다.") from exc
    except agent_chat.ScreenLimit as exc:
        raise HTTPException(409, f"한 차례에 할 수 있는 양({exc.args[0]})을 넘었어요 — 다음 말에서 이어 해 주세요.") from exc
    if not await asyncio.to_thread(action.settled.wait, agent_chat.SCREEN_ACTION_SECONDS):
        await asyncio.to_thread(agent_chat.service.expire_action, turn, action)  # 기한 — 결과와 먼저 온 하나(잠금 안)
    result = action.result or {"status": "unknown", "ok": False, "summary": agent_chat.SCREEN_STATUS_TEXT["unknown"], "data": {}}
    if target:
        data = dict(result["data"])
        if result["status"] == "unknown":
            data["unknown"] = keep
        for key, extra in (("skipped", skipped), ("shared", shared)):
            if extra:
                data[key] = [*data.get(key, []), *extra]
        result = {**result, "data": data}
    return {**result, "skipped": skipped}


async def _panel_execute(ctx, plan_id, turn):
    """칸 연결의 AI 실행(설계 A2-2) — 요청 때 고정한 차례·이 대화에서 만든 계획·그 차례 잠금 안의 선점으로만 submit_plan."""
    if turn is None:
        raise HTTPException(409, "MV Agent 칸에 진행 중인 차례가 없어 실행하지 않았습니다.")
    if not await asyncio.to_thread(agent_chat.service.owns_plan, turn, ctx.client["id"], plan_id):
        raise HTTPException(404, "이 대화에서 만든 계획이 아닙니다.")
    client_id = ctx.client["id"]
    plan = await submit_plan(ctx, plan_id, gate=lambda: agent_chat.service.claim_gate(turn, client_id))
    await _panel_progress(ctx, turn, plan_id)
    return plan


@router.post("/client/action")
async def action(body: mcp.ActionIn, ctx=Depends(_client_context)):
    # The shared set is unconditional; only external screen actions are library-neutral (L1).
    if body.method in _LIBRARY_READ_METHODS or (body.method == "screen_action" and ctx.client.get("name") != PANEL_CLIENT):
        ctx.request.state.library_unchanged = True
    try:
        panel = ctx.client.get("name") == PANEL_CLIENT
        if panel and body.method not in _PANEL_METHODS:
            raise HTTPException(403, "MV Agent 칸 연결은 이 도구를 쓸 수 없습니다.")
        # 요청이 들어온 때의 차례를 고정한다 — 같은 대화의 새 차례 권한을 빌리거나 새 차례에 옛 결과를 남기지 않게(설계 A2-2a)
        turn = agent_chat.service.turn_for_client(ctx.client["id"]) if panel else None
        if body.method == "read_context":
            if panel and body.args.get("kind") == "trash":
                return await asyncio.to_thread(_panel_read_trash, ctx, turn, _TrashRead.model_validate(body.args))
            return await _read(ctx, ReadIn.model_validate(body.args))
        if body.method == "screen_action":
            if not panel:
                return await _external_screen_action(ctx, ExternalScreenActionIn.model_validate(body.args))
            return await _panel_screen_action(ctx, turn, PanelScreenActionIn.model_validate(body.args))
        if body.method == "prepare_generation_plan":
            data = PlanIn.model_validate(body.args)
            items = [item.model_dump() for item in data.items]
            ws = await asyncio.to_thread(_request_workspace, ctx, data.workspace_scope, data.workspace_id)
            ws = await _validate_items(ctx, items, ws)
            plan = _public_plan(await asyncio.to_thread(store.create_plan, ctx.client, data.title, items, ws))
            # 칸의 [실행] 은 허브가 여기서 직접 받은 계획만 실행한다 — CLI 글에 나온 id 로는 대응을 만들지 않는다.
            if panel and not await asyncio.to_thread(agent_chat.service.bind_plan, ctx.client["id"], plan):
                raise HTTPException(409, "MV Agent 칸의 진행 중인 차례가 없어 계획을 칸에 올리지 못했습니다.")
            return plan
        if body.method == "get_result":
            return await _result(ctx, ResultIn.model_validate(body.args))
        if body.method == "get_generation":
            result = await _result_once(ctx, GenerationIn.model_validate(body.args), preview=not panel)
            if panel:
                return {key: result[key] for key in ("generation_id", "generation_status", "queue_status",
                                                     "asset_count", "asset_index", "asset_type", "model")}
            return result
        if body.method == "wait_results":
            args = WaitResultsIn.model_validate(body.args)
            result = await _selected_results(ctx, args)
            if panel:
                await _panel_progress(ctx, turn, str(args.plan_id))
            return result
        if body.method == "show_results":
            return await _selected_results(ctx, ShowResultsIn.model_validate(body.args), preview=True)
        if body.method == "estimate_plan":
            return await _estimate_plan(ctx, str(PlanId.model_validate(body.args).plan_id))
        if body.method == "add_to_canvas":
            data = CanvasIn.model_validate(body.args)
            plan = await _authorized_plan(ctx, str(data.plan_id))
            scenes = await asyncio.to_thread(_scenes, ctx, plan["workspace"])
            if data.scene_id not in {scene["id"] for scene in scenes}:
                raise HTTPException(404, "현재 워크스페이스의 캔버스를 찾을 수 없습니다.")
            ids = [item["generation_id"] for item in plan["items"] if item["state"] == "submitted" and item["generation_id"]]
            if len(ids) != len(plan["items"]):
                raise HTTPException(409, "모든 항목의 접수가 확인된 뒤 캔버스에 추가하세요.")
            await asyncio.to_thread(_still_current, ctx)
            try:
                return await asyncio.to_thread(store.add_canvas_task, ctx.client, plan["id"], data.scene_id, ids, plan["workspace"])
            except LookupError as exc:  # 확인 뒤 그사이 씬이 지워졌다
                raise HTTPException(404, "현재 워크스페이스의 캔버스를 찾을 수 없습니다.") from exc
        data = PlanId.model_validate(body.args)
        if body.method == "execute_generation_plan":
            if panel:
                return await _panel_execute(ctx, str(data.plan_id), turn)
            return await _execute(ctx, str(data.plan_id))
        if body.method in ("get_plan", "request_execution"):
            return _public_plan(await _authorized_plan(ctx, str(data.plan_id)))
        raise HTTPException(422, "지원하지 않는 MCP 도구입니다.")
    except ValidationError as exc:
        raise HTTPException(422, "MCP 입력 형식이 올바르지 않습니다.", headers={"X-MVHub-MCP-Error": "invalid_input"}) from exc
    except HTTPException as exc:
        code = {401: "permission_denied", 403: "permission_denied", 404: "not_found", 409: "state_conflict",
                422: "invalid_input", 429: "busy"}.get(exc.status_code, "request_failed")
        exc.headers = {"X-MVHub-MCP-Error": code, **(exc.headers or {})}
        raise


class ExternalScreenActionIn(ScreenActionIn):
    screen_context: str = Field(min_length=32, max_length=100)


class ScreenPresenceIn(StrictModel):
    hub_id: str = Field(min_length=1, max_length=100)
    registration: str | None = Field(None, min_length=32, max_length=100)
    receiver_id: str | None = Field(None, max_length=100)
    secret: str = Field("", max_length=100)
    seq: int = Field(ge=0, strict=True)
    epoch: int = Field(ge=0, strict=True)
    workspace: WorkspaceContext
    scene_id: str | None = Field(None, max_length=100)
    visible: StrictBool
    enabled: StrictBool
    select: StrictBool = False
    release: StrictBool = False


class ScreenClaimIn(StrictModel):
    receiver_id: str = Field(min_length=16, max_length=100)
    secret: str = Field(min_length=32, max_length=100)


class ScreenResultIn(ScreenClaimIn):
    token: str = Field(min_length=32, max_length=100)
    ok: StrictBool
    summary: str = Field(max_length=300)
    data: dict = Field(default_factory=dict)

    @model_validator(mode="after")
    def bounded_data(self):
        # Fifty allowed 80-character IDs alone exceed 4K; keep the full bounded receipt.
        if len(json.dumps(self.data, ensure_ascii=False, allow_nan=False)) > 8192 or "undo" in self.data:
            raise ValueError("화면 결과가 너무 큽니다")
        return self


def _screen_binding(request):
    with active_account.transition_lock:
        pin = active_account.capture_account_pin()
        with active_account.pinned_account_scope(pin):
            email = norm_email((current_account(request) or {}).get("email")) if config.AUTH_ENABLED else norm_email(pin[0])
            if not request.headers.get("X-MVHub-Expect-Account") or expected_account_differs(request, email):
                mcp_screen.refuse("screen_account_changed", 403)
            return (str(get_db_path().resolve()), _required_hub_id(), active_account.account_epoch(), email,
                    mcp_screen.digest(session_token(request) or ""), pin, db.pool_epoch())


def _screen_validate(ctx, r, name=None, commit=None, args=None):
    with mcp_screen.service.lock:
        checked = replace(r, workspace=dict(r.workspace))
    with active_account.pinned_account_scope(ctx.pin), _proxy.pinned_connection(ctx.upstream):
        if ctx.upstream:
            account = _upstream_me(*ctx.upstream)
            if (norm_email(account.get("email")) != checked.account or account.get("status") != "approved"
                    or account.get("hidden") or account.get("password_changed_at") != ctx.account.get("password_changed_at")):
                mcp_screen.refuse("screen_account_changed", 403)
        ws = _request_workspace(ctx, checked.workspace["scope"], checked.workspace.get("id"))
        if name and name.startswith("canvas.") and (not checked.scene_id or checked.scene_id not in {s["id"] for s in _scenes(ctx, ws)}):
            mcp_screen.refuse("screen_scene_unavailable")
        if name == "library.set_hidden" and args:
            owner = _owner_uid(ctx)
            for gid in args["generation_ids"]:
                try:
                    row = _generation_row(ctx, gid)
                except HTTPException:
                    mcp_screen.refuse("screen_generation_unavailable", 403)
                if not owner or row.get("creator_uid") != owner or not _matches(row, ws):
                    mcp_screen.refuse("screen_generation_unavailable", 403)

        # Revocation uses registration_lock; login transitions use transition_lock.
        # No await between the final authority check and the one-shot state transition.
        with store.registration_lock, active_account.transition_lock:
            _still_current(ctx)
            _still_current(r.context)
            if r.binding[6] != db.pool_epoch():
                mcp_screen.refuse("screen_database_changed", 403)
            if norm_email(ctx.account["email"]) != r.account or ctx.hub != r.context.hub or ctx.path != r.context.path:
                mcp_screen.refuse("screen_account_changed", 403)
            fresh = store.client_for_secret(ctx.client["secret_hash"])
            if fresh["workspace"] != ctx.client["workspace"] or fresh["account_email"] != ctx.client["account_email"]:
                mcp_screen.refuse("screen_permission_changed", 403)
            if name and name != "canvas.read_selection" and not fresh.get("can_execute"):
                mcp_screen.refuse("permission_denied", 403)
            with mcp_screen.service.lock:
                if (r.epoch, r.workspace, r.scene_id, r.enabled) != (checked.epoch, checked.workspace, checked.scene_id, checked.enabled):
                    mcp_screen.refuse("screen_context_invalid")
                return commit() if commit else None


async def _screen_authorize(ctx, r, name=None, commit=None, args=None):
    return await to_thread_non_abandon(_screen_validate, ctx, r, name, commit, args)


@router.post("/app/screen-presence")
async def screen_presence(body: ScreenPresenceIn, request: Request, _headers=Depends(mcp.app_headers)):
    started = mcp_screen.service.clock()
    binding = await asyncio.to_thread(_screen_binding, request)
    if body.hub_id != binding[1]:
        mcp_screen.refuse("screen_hub_changed", 403)
    if body.workspace.scope not in ("personal", "team"):
        mcp_screen.refuse("screen_workspace_invalid", 422)
    if body.release and (not (body.receiver_id or body.registration) or body.enabled or body.select):
        mcp_screen.refuse("screen_release_invalid", 422)
    if body.release and not body.receiver_id:
        mcp_screen.service.cancel_registration(binding, binding[3], body.registration)
        return {"released": True}
    if body.receiver_id:
        r = mcp_screen.service.authenticate(body.receiver_id, body.secret, binding)
        mcp_screen.service.update(r, body)
        secret = None
    else:
        if not body.enabled:
            mcp_screen.refuse("screen_unavailable")
        ctx = await asyncio.to_thread(_capture, request)
        if binding != await asyncio.to_thread(_screen_binding, request):
            mcp_screen.refuse("screen_account_changed", 403)
        r, secret = mcp_screen.service.register(binding, norm_email(ctx.account["email"]), ctx, body, started)
    with mcp_screen.service.lock:
        candidates = sum(v.account == r.account and v.enabled for v in mcp_screen.service.receivers.values())
        selected = mcp_screen.service.selected.get(r.account)
        return {"receiver_id": r.id, **({"receiver_secret": secret} if secret else {}),
                "multiple": candidates > 1 or selected not in (None, r.id), "selected": selected == r.id}


async def _screen_app_action(request, body, action_id):
    binding = await asyncio.to_thread(_screen_binding, request)
    r = mcp_screen.service.authenticate(body.receiver_id, body.secret, binding)
    a = mcp_screen.service.lookup(action_id, r)
    # Full application and original MCP authority at claim/result; heartbeat stays cheap.
    await asyncio.to_thread(_capture, request)
    if binding != await asyncio.to_thread(_screen_binding, request):
        mcp_screen.refuse("screen_account_changed", 403)
    return a


@router.post("/app/screen-actions/{action_id}/claim")
async def screen_claim(action_id: str, body: ScreenClaimIn, request: Request, _headers=Depends(mcp.app_headers)):
    a = await _screen_app_action(request, body, action_id)
    def claim():
        mcp_screen.service.authenticate(body.receiver_id, body.secret, _screen_binding(request))
        return mcp_screen.service.claim(a)
    return await _screen_authorize(a.context, a.receiver, a.name, claim, a.args)


@router.post("/app/screen-actions/{action_id}/result")
async def screen_result(action_id: str, body: ScreenResultIn, request: Request, _headers=Depends(mcp.app_headers)):
    a = await _screen_app_action(request, body, action_id)
    def finish():
        mcp_screen.service.authenticate(body.receiver_id, body.secret, _screen_binding(request))
        return {"accepted": mcp_screen.service.finish(a, body.token, body.ok, body.summary, body.data)}
    return await _screen_authorize(a.context, a.receiver, a.name, finish, a.args)


async def _external_screen_action(ctx, body):
    mcp_screen.service.rate(ctx.client["id"], norm_email(ctx.account["email"]))
    args = _SCREEN_ARGS[body.name].model_validate(body.args)
    r, epoch = mcp_screen.service.consume(body.screen_context, ctx.client["id"], norm_email(ctx.account["email"]),
                                        args.scene_id if body.name.startswith("canvas.") else None)
    await _screen_authorize(ctx, r, body.name)
    skipped = []
    payload = args.model_dump(exclude_none=True)
    if body.name.startswith("canvas."):
        cost = len(args.nodes) if body.name == "canvas.create_nodes" else len(args.pairs) if body.name == "canvas.connect" else 0
    else:
        keep, skipped = await _owned_generation_ids(ctx, r.workspace, args.generation_ids)
        if not keep:
            await _screen_authorize(ctx, r, body.name)
            return {"status": "skipped", "ok": False, "summary": "바꿀 수 있는 내 생성물이 없어요", "data": {}, "skipped": skipped}
        payload["generation_ids"] = keep
        cost = len(keep)
    a = None
    issued_receiver = None
    def issue():
        nonlocal a, issued_receiver
        with mcp_screen.service.lock:
            a = mcp_screen.service.issue(r, epoch, ctx, body.name, payload, cost)
            issued_receiver = replace(r, workspace=dict(r.workspace))
        return a
    try:
        await _screen_authorize(ctx, r, body.name, issue, payload)
        from ..ws import manager
        await manager.broadcast({"type": "mcp_screen_action", "receiver_id": r.id, "action_id": a.id}, realtime_scope(ctx.account))
        if not await asyncio.to_thread(a.settled.wait, mcp_screen.ACTION_SECONDS):
            mcp_screen.service.expire(a)
        # A later navigation must not turn an accepted result into a retryable screen error.
        await _screen_authorize(ctx, issued_receiver, body.name, args=payload)
        return {**a.result, "skipped": skipped}
    finally:
        if a is not None:
            mcp_screen.service.expire(a)


@router.get("/app/canvas-tasks")
async def canvas_tasks(request: Request, workspace_scope: Literal["personal", "team"], workspace_id: str | None = None,
                       _headers=Depends(mcp.app_headers)):
    workspace = {"scope": workspace_scope, "id": workspace_id}
    def has_pending():
        with active_account.pinned_account_scope():
            email = norm_email((current_account(request) or {}).get("email")) if config.AUTH_ENABLED else norm_email(active_account.active_email())
            return bool(email) and store.has_canvas_tasks(actor_id(request), email, workspace)
    if not await asyncio.to_thread(has_pending):
        return {"tasks": []}
    ctx = await asyncio.to_thread(_capture, request)
    with active_account.pinned_account_scope(ctx.pin), _proxy.pinned_connection(ctx.upstream):
        await asyncio.to_thread(_still_current, ctx)
        await asyncio.to_thread(_workspace, ctx, workspace)
        return {"tasks": await asyncio.to_thread(store.canvas_tasks, ctx.owner, norm_email(ctx.account["email"]), workspace)}


class CompleteIn(StrictModel):
    workspace: WorkspaceContext


@router.post("/app/canvas-tasks/{task_id}/complete")
async def complete_task(task_id: UUID, body: CompleteIn, ctx=Depends(_app_context)):
    from ..services.scene_writer import WriterConflict
    try:
        completed = await asyncio.to_thread(store.complete_canvas_task, str(task_id), ctx.owner, norm_email(ctx.account["email"]), body.workspace.model_dump())
    except WriterConflict as exc:
        raise HTTPException(409, exc.code)
    if not completed:
        raise HTTPException(404, "캔버스 작업을 찾을 수 없습니다.")
    return {"ok": True}


@router.post("/app/canvas-tasks/{task_id}/cancel")
async def cancel_task(task_id: UUID, body: CompleteIn, ctx=Depends(_app_context)):
    workspace = await asyncio.to_thread(_workspace, ctx, body.workspace.model_dump())
    await asyncio.to_thread(_still_current, ctx)
    if not await asyncio.to_thread(store.cancel_canvas_task, str(task_id), ctx.owner, norm_email(ctx.account["email"]), workspace):
        raise HTTPException(404, "취소할 대기 작업을 찾을 수 없습니다. 이미 완료되었을 수 있습니다.")
    return {"ok": True}
