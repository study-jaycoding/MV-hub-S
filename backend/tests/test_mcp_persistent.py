"""Isolated v2 contracts; generation submission is mocked, never paid CLI calls."""
from test_scene_notebook import restore_generation

import asyncio
import hashlib
import json
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import active_account, config, db, deps, repo
from app.repo import mcp_v2 as store
from app.routers import auth as auth_router, gen_requests, mcp_v2 as api, _proxy

APP_HEADERS = {"X-MVHub-Tab": "t" * 40}


@pytest.fixture
def external_link(local, tmp_path, monkeypatch):
    """Actual setup parser/writer against scratch homes; never the interactive user's files."""
    from pathlib import Path
    import sys
    module = api._setup_module()
    home, local_dir = tmp_path / "home", tmp_path / "local"
    home.mkdir()
    (home / ".claude.json").write_text("{}")
    (home / ".codex").mkdir()
    (home / ".codex" / "config.toml").write_text('model = "fixture"\n')
    monkeypatch.setattr(module, "_require_interactive_user", lambda: None)
    monkeypatch.setattr(module, "_crypt", lambda data, **_: data)
    for name in ("connection_lock", "registration", "ensure_access"):
        original = getattr(module, name)
        def wrapped(*args, _original=original, _name=name, **kwargs):
            kwargs["home"] = home
            if _name != "connection_lock":
                kwargs["local_appdata"] = local_dir
            return _original(*args, **kwargs)
        monkeypatch.setattr(module, name, wrapped)
    setup = {"python": sys.executable, "adapter": str(Path(module.__file__).with_name("server.py")),
             "url": "http://127.0.0.1:8012", "release": False}
    async def setup_api(*args, **kwargs):
        return setup
    monkeypatch.setattr(api.mcp, "setup", setup_api)
    def configure_local(name, setup, credential):
        local[1][name] = credential
        return module.configure_client(name, setup, credential, home=home, local_appdata=local_dir)
    monkeypatch.setattr(api, "_configure_local", configure_local)
    def invoke(engine="claude", **changes):
        with active_account.pinned_account_scope(active_account.capture_account_pin()):
            identity = api.agent_chat.Identity(api._required_hub_id(), str(api.get_db_path().resolve()), local[2]["email"]).key()
        return local[0].post("/api/mcp/v2/app/agent-link", headers={**APP_HEADERS, "X-MVHub-Expect-Account": "acct:" + local[2]["email"]},
                             json={"engines": [engine, engine], "identity_key": identity, **changes})
    return invoke, home, local_dir


def test_agent_link_first_reuse_off_and_explicit_reconnect(local, external_link):
    invoke, home, _ = external_link
    first = invoke().json()["clients"]
    assert len(first) == 1 and first[0]["status"] == "configured"
    cid = first[0]["id"]
    before = (home / ".claude.json").read_bytes()
    assert invoke().json()["clients"][0]["id"] == cid
    assert (home / ".claude.json").read_bytes() == before
    assert local[0].post(f"/api/mcp/v2/app/clients/{cid}/revoke", headers=APP_HEADERS).status_code == 200
    assert invoke().json()["clients"][0]["status"] == "off"
    assert (home / ".claude.json").read_bytes() == before
    configure(local, ["claude"], scope="account")
    fresh = invoke().json()["clients"][0]
    assert fresh["status"] == "configured" and fresh["id"] != cid
    local[0].post(f"/api/mcp/v2/app/clients/{cid}/revoke", headers=APP_HEADERS)
    assert invoke().json()["clients"][0]["id"] == fresh["id"]


def test_agent_link_reissue_keeps_restrictions_and_other_account_config(local, external_link):
    invoke, home, _ = external_link
    configure(local, ["claude"], execute=False)
    first = invoke().json()["clients"][0]
    assert first["status"] == "limited"
    assert local[0].post("/api/auth/logout").status_code == 200
    second = invoke().json()["clients"][0]
    row = store.client_by_id(second["id"])
    assert second["id"] != first["id"] and not row["can_execute"]
    assert json.loads(row["workspace"])["scope"] == "personal"
    local[0].post("/api/auth/logout")
    path = home / ".claude.json"
    value = json.loads(path.read_text())
    args = value["mcpServers"]["mvhub-test"]["args"]
    args[args.index("--profile") + 1] = str(home / "other-account.bin")
    path.write_text(json.dumps(value))
    before = path.read_bytes()
    assert invoke().json()["clients"][0]["status"] == "reconnect"
    assert path.read_bytes() == before


def test_agent_link_codex_reuses_grant_and_reports_permission_result(local, external_link):
    invoke, _, _ = external_link
    first = invoke("codex").json()["clients"][0]
    second = invoke("codex").json()["clients"][0]
    assert first["status"] == second["status"] == "configured"
    assert first["access"] == "allowed" and second["access"] == "present"
    assert first["id"] == second["id"]


def test_agent_link_password_invalid_explicit_revoke_stays_off(local, external_link):
    invoke, _, _ = external_link
    first = invoke().json()["clients"][0]
    # A password change leaves the DB grant unrevoked, but no longer usable.
    with db.get_connection() as conn:
        conn.execute("UPDATE mcp_client SET password_stamp='old' WHERE id=?", (first["id"],))
    assert local[0].post(f"/api/mcp/v2/app/clients/{first['id']}/revoke", headers=APP_HEADERS).status_code == 200
    assert invoke().json()["clients"][0]["status"] == "off"


def test_agent_link_missing_corrupt_profile_and_wrong_identity_do_not_issue(local, external_link):
    invoke, home, local_dir = external_link
    assert invoke(identity_key="wrong").status_code == 409
    assert not list(local_dir.rglob("*.bin"))
    first = invoke().json()["clients"][0]
    next(local_dir.rglob("*.bin")).write_bytes(b"corrupt")
    before = (home / ".claude.json").read_bytes()
    assert invoke().json()["clients"][0]["status"] == "reconnect"
    assert (home / ".claude.json").read_bytes() == before
    assert store.client_by_id(first["id"])["revoked_at"] is None


def test_agent_link_retry_rechecks_setup_and_revokes_incomplete_grant(local, external_link, monkeypatch):
    invoke, _, _ = external_link
    original = api._configure_local
    monkeypatch.setattr(api, "_configure_local", lambda name, *_: {"client": name, "status": "manual", "config": "not-ready"})
    first = invoke().json()["clients"][0]
    assert "config" not in first and store.client_by_id(first["id"])["revoked_at"]
    monkeypatch.setattr(api, "_configure_local", original)
    second = invoke().json()["clients"][0]
    assert second["status"] == "configured" and second["id"] != first["id"]


def test_agent_link_team_reissue_checks_membership_outside_lock(local, external_link, monkeypatch):
    invoke, _, _ = external_link
    first = invoke().json()["clients"][0]
    with db.get_connection() as conn:
        conn.execute("UPDATE mcp_client SET workspace=? WHERE id=?", (json.dumps({"scope": "team", "id": "team-x"}), first["id"]))
    local[0].post("/api/auth/logout")
    checked = []
    def denied(ctx, workspace):
        assert not api._registration_lock._is_owned()
        checked.append(workspace)
        raise HTTPException(403, "fixture membership removed")
    monkeypatch.setattr(api, "_workspace", denied)
    assert invoke().json()["clients"][0]["status"] == "reconnect"
    assert checked and store.client_by_id(first["id"])["revoked_at"]


def test_agent_link_simultaneous_first_calls_share_one_grant(local, external_link):
    from concurrent.futures import ThreadPoolExecutor
    invoke, _, _ = external_link
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(invoke) for _ in range(2)]
        responses = [future.result(timeout=15) for future in futures]
    assert all(response.status_code == 200 for response in responses)
    assert len({response.json()["clients"][0]["id"] for response in responses}) == 1


def test_agent_link_logout_waits_for_registration_then_revokes(local, external_link, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    invoke, _, _ = external_link
    entered, release, revoked = threading.Event(), threading.Event(), threading.Event()
    original, original_revoke = api._configure_local, store.revoke_account
    def blocked(*args):
        entered.set()
        assert release.wait(10)
        return original(*args)
    def revoke_account(email):
        revoked.set()
        return original_revoke(email)
    monkeypatch.setattr(api, "_configure_local", blocked)
    monkeypatch.setattr(store, "revoke_account", revoke_account)
    with ThreadPoolExecutor(max_workers=2) as pool:
        issuing = pool.submit(invoke)
        try:
            assert entered.wait(10)
            logout = pool.submit(local[0].post, "/api/auth/logout")
            assert not revoked.wait(0.1)
        finally:
            release.set()
        result = issuing.result(timeout=15)
        assert logout.result(timeout=15).status_code == 200
    cid = result.json()["clients"][0]["id"]
    assert revoked.is_set() and store.client_by_id(cid)["revoked_at"]


def test_agent_link_old_account_epoch_cannot_issue(local, external_link, monkeypatch):
    invoke, _, local_dir = external_link
    original = api._capture
    def stale(*args, **kwargs):
        ctx = original(*args, **kwargs)
        active_account.bump_account_epoch()
        return ctx
    monkeypatch.setattr(api, "_capture", stale)
    assert invoke().status_code == 403
    assert not list(local_dir.rglob("*.bin"))


def test_configure_mutex_failure_is_sanitized_without_issuing(local, external_link, monkeypatch):
    module = api._setup_module()
    def denied(*args, **kwargs):
        raise ValueError("private fixture path")
    monkeypatch.setattr(module, "connection_lock", denied)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
                             json={"clients": ["claude"], "scope": "account", "allow_execution": True})
    assert response.status_code == 200 and response.json()["clients"][0]["status"] == "error"
    assert "private fixture" not in response.text and not local[1]


def test_agent_link_requires_current_account_header_before_mutations(local, external_link, monkeypatch):
    recovered = []
    monkeypatch.setattr(store, "recover_interrupted_plans", lambda *_: recovered.append(True))
    for expected in (None, "", "acct:another@example.test"):
        headers = {**APP_HEADERS, **({"X-MVHub-Expect-Account": expected} if expected is not None else {})}
        response = local[0].post("/api/mcp/v2/app/agent-link", headers=headers,
                                 json={"engines": ["claude"], "identity_key": "wrong"})
        assert response.status_code == 409
    assert not local[1] and not recovered


@pytest.mark.parametrize("state,queue,generation,expected", [
    ("pending", None, None, "planned"), ("rejected", None, None, "failed"),
    ("uncertain", "preparing", None, "attention"), ("submitting", None, None, "unknown"),
    ("submitted", "failed", "running", "failed"), ("submitted", "rejected", None, "failed"),
    ("submitted", "cancelled", "pending", "cancelled"), ("submitted", "canceled", None, "cancelled"),
    ("submitted", "done", "done", "completed"), ("submitted", None, "failed", "failed"),
    ("submitted", "tracking", "running", "running"), ("submitted", "pending", None, "queued"),
    ("submitted", None, "pending", "queued"), ("submitted", None, "verifying", "unknown"),
    (None, None, None, "unknown"),
])
def test_presentation_observed_stage(state, queue, generation, expected):
    item = {"state": state, "queue_status": queue, "generation_status": generation}
    result = api._presentation([item])
    assert result["stage"] == expected
    assert result["version"] == 1 and result["scope"] == "plan"
    assert result["details"]["by_stage"][expected] == 1
    assert "%" not in result["message"]


def test_presentation_partial_failure_and_selected_item_are_distinct():
    done = {"state": "submitted", "generation_status": "done"}
    failed = {"state": "submitted", "generation_status": "failed"}
    running = {"state": "submitted", "generation_status": "running"}
    partial = api._presentation([done, done, failed])
    assert partial["stage"] == "attention"
    assert partial["details"]["completed"] == 2 and partial["details"]["total"] == 3
    active = api._presentation([done, failed, running])
    assert active["stage"] == "running" and "실패 1" in active["message"]
    assert "미실행 1" in api._presentation([running, failed, {"state": "pending"}])["message"]
    selected = api._presentation([done], scope="item", item_index=2)
    assert selected["stage"] == "completed" and selected["scope"] == "item"
    assert selected["details"]["total"] == 1 and selected["item_index"] == 2
    assert "선택 항목 3" in selected["message"] and "전체 계획" in active["message"]
    assert api._presentation([])["stage"] == "unknown"
    assert api._presentation([{"state": "pending"}] * 3)["stage"] == "planned"
    assert api._presentation([done, {"state": "unknown"}])["stage"] == "attention"


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "hub.db"))
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "1")
    db.flush_pool()
    db.init_db()
    for module in (config, deps, gen_requests):
        monkeypatch.setattr(module, "AUTH_ENABLED", True)
    account = repo.register("mcp@example.test", "testpass")
    credentials = {}
    def configure(name, setup, credential):
        credentials[name] = credential
        return {"client": name, "status": "configured", "message": "ok"}
    monkeypatch.setattr(api, "_configure_local", configure)
    removed_profiles = []
    monkeypatch.setattr(api, "_remove_profiles", lambda hub, ids: removed_profiles.append((hub, list(ids))))  # 실제 %LOCALAPPDATA% 를 건드리지 않게
    monkeypatch.setattr(api, "_test_removed_profiles", removed_profiles, raising=False)
    async def models():
        return [{"job_set_type": "test_model", "type": "image"}]
    async def params(model):
        return {"params": [{"name": "seed", "type": "integer"}, {"name": "quality", "type": "string", "enum": ["low", "high"]}]}
    monkeypatch.setattr(api.generation, "list_models", models)
    monkeypatch.setattr(api.generation, "model_params", params)
    app = FastAPI()
    @app.middleware("http")
    async def session(request, call_next):
        request.state.account = repo.get_account(account["email"])
        return await call_next(request)
    app.include_router(api.router)
    app.include_router(auth_router.router)
    with TestClient(app, base_url="http://127.0.0.1:8012", client=("127.0.0.1", 50421)) as client:
        yield client, credentials, account
    db.flush_pool()


def configure(local, names=None, execute=True, scope="workspace"):
    client, credentials, _ = local
    response = client.post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": names or ["codex"], "scope": scope,
              **({"workspace": {"scope": "personal"}} if scope == "workspace" else {}), "allow_execution": execute})
    assert response.status_code == 200, response.text
    assert all(item["status"] == "configured" for item in response.json()["clients"]), response.text
    assert "secret" not in response.text
    return response.json()


def headers(local, name="codex"):
    return {"X-MVHub-MCP": "1", "X-MVHub-MCP-Secret": local[1][name]["secret"]}


def action(local, method, args=None, name="codex"):
    return local[0].post("/api/mcp/v2/client/action", headers=headers(local, name), json={"method": method, "args": args or {}})


def prepare(local, **item):
    response = action(local, "prepare_generation_plan", {"title": "normal", "context_id": None,
        "items": [{"label": "one", "prompt": "hello", "model": "test_model", "params": {"seed": 3}, **item}]})
    assert response.status_code == 200, response.text
    return response.json()


def test_multiclient_restart_and_independent_revocation(local):
    configure(local, ["codex", "claude"])
    db.flush_pool()
    for name in ("codex", "claude"):
        response = local[0].post("/api/mcp/v2/client/connect", headers=headers(local, name), json={})
        assert response.status_code == 200, response.text
        assert response.json()["client_id"] == local[1][name]["client_id"]
    cid = local[1]["codex"]["client_id"]
    assert local[0].post(f"/api/mcp/v2/app/clients/{cid}/revoke", headers=APP_HEADERS).status_code == 200
    assert action(local, "read_context").status_code == 403
    assert action(local, "read_context", name="claude").status_code == 200


def test_reregistration_removes_only_the_revoked_profiles(local):
    # Codex 리뷰 P2 ⑤ — 다시 등록하면 앞 연결이 회수되지만 프로필 파일은 남아 쌓였다. 실제로 회수한 그 연결의 파일만 지운다
    configure(local, ["codex", "claude"])
    first = local[1]["codex"]["client_id"]
    configure(local, ["codex"])
    removed = api._test_removed_profiles
    assert [ids for _hub, ids in removed if ids] == [[first]]  # claude 의 연결·새 codex 연결은 그대로(처음 등록은 회수한 것이 없다)


def test_reference_reissue_reuses_handle(local):
    configure(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    source = {"kind": "generation", "id": "gen", "asset_id": "asset"}
    first = store.save_reference(client, source, "v1", {"path": "/media/a.png"})
    assert store.save_reference(client, source, "v1", {"path": "/media/a.png"}) == first  # 같은 조회 — 줄이 쌓이지 않는다
    assert store.save_reference(client, source, "v2", {"path": "/media/a.png"}) != first  # 판이 바뀌면 새 핸들
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mcp_reference").fetchone()[0] == 2


@pytest.mark.parametrize("name", ["codex", "claude", "claude_desktop"])
def test_automatic_reregistration_revokes_only_replaced_client(local, name):
    configure(local, ["codex", "claude", "claude_desktop"])
    previous = headers(local, name)
    configure(local, [name])
    response = local[0].post("/api/mcp/v2/client/connect", headers=previous, json={})
    assert response.status_code == 403
    assert action(local, "read_context", name=name).status_code == 200
    for other in {"codex", "claude", "claude_desktop"} - {name}:  # 다시 등록한 종류 말고는 하나도 거두지 않는다
        assert action(local, "read_context", name=other).status_code == 200


@pytest.mark.parametrize("name,status", [("codex", "manual"), ("claude", "manual"), ("claude_desktop", "manual"), ("other", "configured")])
def test_manual_or_other_registration_preserves_existing_grant(local, monkeypatch, name, status):
    configure(local, [name])
    previous = headers(local, name)
    def manual(client, setup, credential):
        local[1][client] = credential
        return {"client": client, "status": status, "message": "manual"}
    monkeypatch.setattr(api, "_configure_local", manual)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": [name], "workspace": {"scope": "personal"}, "allow_execution": True})
    assert response.status_code == 200 and response.json()["clients"][0]["status"] == status
    assert local[0].post("/api/mcp/v2/client/connect", headers=previous, json={}).status_code == 200
    assert action(local, "read_context", name=name).status_code == 200


@pytest.mark.parametrize("change", ["password", "blocked", "secret", "logout"])
def test_grant_rechecks_security_state(local, change):
    configure(local)
    if change == "logout":
        assert local[0].post("/api/auth/logout").status_code == 200
    else:
        with db.get_connection() as conn:
            if change == "password":
                conn.execute("UPDATE account SET password_changed_at='new-stamp'")
            elif change == "blocked":
                conn.execute("UPDATE account SET status='blocked'")
            else:
                conn.execute("UPDATE app_setting SET value='rotated' WHERE key='auth_secret'")
        if change == "secret":
            db.flush_pool()
    assert action(local, "read_context").status_code == 403


def test_prepare_has_no_canvas_or_submission_and_plan_is_client_owned(local, monkeypatch):
    configure(local, ["codex", "claude"])
    async def forbidden(*args, **kwargs):
        raise AssertionError("prepare must not submit")
    monkeypatch.setattr(gen_requests, "create_gen_request", forbidden)
    plan = prepare(local)
    assert plan["status"] == "planned"
    assert action(local, "get_plan", {"plan_id": plan["id"]}, "claude").status_code == 404
    assert action(local, "request_execution", {"plan_id": plan["id"]}).json()["status"] == "planned"
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM mcp_canvas_task").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM gen_request").fetchone()[0] == 0


def test_execute_once_uses_normal_authorized_route(local, monkeypatch):
    configure(local)
    calls = []
    async def submit(body, request):
        calls.append((body, request))
        return {"id": "test-generation"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = prepare(local)
    for _ in range(2):
        result = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
        assert result.status_code == 200, result.text
        assert result.json()["status"] == "submitted"
    assert len(calls) == 1
    body, request = calls[0]
    assert body.canvas_link is None and body.idempotency_key
    assert request.url.path == "/api/gen-requests"
    assert request.state.account["email"] == local[2]["email"]


def test_uncertain_never_automatically_resubmits(local, monkeypatch):
    configure(local)
    calls = []
    async def submit(*args):
        calls.append(1)
        raise TimeoutError()
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = prepare(local)
    result = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    assert result["items"][0]["state"] == "uncertain"
    action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert len(calls) == 1


@pytest.mark.parametrize("error,expected", [
    (ValueError("MCP 실행 파일이 없습니다. 앱 설치 상태를 확인하세요."), "MCP 실행 파일이 없습니다."),
    (ValueError("설정이 다른 프로그램에서 바뀌었습니다. 다시 연결하세요."), "다른 프로그램에서 바뀌었습니다"),
    (ValueError("이 Windows 계정에서 MCP 연결 권한을 읽거나 저장할 수 없습니다."), "권한을 읽거나 저장할 수 없습니다"),
    (PermissionError("private credential text"), "저장할 권한이 없습니다"),
    (RuntimeError("private credential text"), "설정 파일 상태를 확인"),
])
def test_registration_diagnostics_are_safe_and_failed_grant_revoked(local, monkeypatch, error, expected):
    configure(local)
    old_headers = headers(local)
    def fail(name, setup, credential):
        local[1][name] = credential
        raise error
    monkeypatch.setattr(api, "_configure_local", fail)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": ["codex"], "scope": "account", "allow_execution": True})
    assert response.status_code == 200
    result = response.json()["clients"][0]
    assert result["status"] == "error" and expected in result["message"]
    assert "private credential text" not in response.text
    assert local[0].post("/api/mcp/v2/client/connect", headers=headers(local), json={}).status_code == 403
    assert local[0].post("/api/mcp/v2/client/connect", headers=old_headers, json={}).status_code == 200


def test_one_click_skips_missing_desktop_and_keeps_other_grants(local, monkeypatch):
    # 데스크톱 앱이 없으면 그 새 연결만 거두고 건너뜀으로 보인다 — 앞의 데스크톱 연결과 같은 요청의 Codex·Claude Code 는 그대로
    configure(local, ["claude_desktop"])
    old_desktop = headers(local, "claude_desktop")
    original = api._configure_local
    def without_desktop(name, setup, credential):
        result = original(name, setup, credential)
        return {**result, "status": "skipped", "message": "Claude 데스크톱 앱이 없어 건너뛰었습니다."} if name == "claude_desktop" else result
    monkeypatch.setattr(api, "_configure_local", without_desktop)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": ["codex", "claude", "claude_desktop"], "scope": "account", "allow_execution": True})
    assert response.status_code == 200, response.text
    assert {item["client"]: item["status"] for item in response.json()["clients"]} == {
        "codex": "configured", "claude": "configured", "claude_desktop": "skipped"}
    assert local[0].post("/api/mcp/v2/client/connect", headers=headers(local, "claude_desktop"), json={}).status_code == 403
    for previous in (old_desktop, headers(local, "codex"), headers(local, "claude")):
        assert local[0].post("/api/mcp/v2/client/connect", headers=previous, json={}).status_code == 200


def test_desktop_failure_does_not_undo_other_registrations(local, monkeypatch):
    original = api._configure_local
    def desktop_fails(name, setup, credential):
        if name == "claude_desktop":
            local[1][name] = credential
            raise ValueError("설정이 다른 프로그램에서 바뀌었습니다. 다시 연결하세요.")
        return original(name, setup, credential)
    monkeypatch.setattr(api, "_configure_local", desktop_fails)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": ["codex", "claude", "claude_desktop"], "scope": "account", "allow_execution": True})
    results = {item["client"]: item for item in response.json()["clients"]}
    assert results["claude_desktop"]["status"] == "error" and "다시 연결하세요" in results["claude_desktop"]["message"]
    assert results["codex"]["status"] == results["claude"]["status"] == "configured"
    assert local[0].post("/api/mcp/v2/client/connect", headers=headers(local, "claude_desktop"), json={}).status_code == 403
    for name in ("codex", "claude"):
        assert local[0].post("/api/mcp/v2/client/connect", headers=headers(local, name), json={}).status_code == 200


def test_registration_account_change_after_config_write_is_explained(local, monkeypatch):
    original = api._configure_local
    def switch_after_write(*args):
        result = original(*args)
        repo.set_setting("mcp_active_account", "changed@example.test")
        return result
    monkeypatch.setattr(api, "_configure_local", switch_after_write)
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": ["codex"], "scope": "account", "allow_execution": True})
    result = response.json()["clients"][0]
    assert result["status"] == "error" and "계정이나 허브 연결이 바뀌었습니다" in result["message"]
    assert "changed@example.test" not in response.text
    failed = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    assert failed["revoked_at"]


def test_partial_failure_explains_unattempted_items_without_replaying(local, monkeypatch):
    configure(local)
    calls = []
    async def submit(*args):
        calls.append(1)
        if len(calls) == 2:
            raise TimeoutError()
        return {"id": "already-submitted"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = action(local, "prepare_generation_plan", {"title": "partial", "items": [
        {"label": str(i), "prompt": "hello", "model": "test_model", "params": {}} for i in range(3)]}).json()
    result = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    assert [item["state"] for item in result["items"]] == ["submitted", "uncertain", "pending"]
    for word in ("submitted", "uncertain/submitting", "pending", "새 계획", "재생성하지"):
        assert word in result["next_step"]
    again = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    assert again["next_step"] == result["next_step"] and len(calls) == 2


def _scene_row(client, scene_id):
    """캔버스 작업은 씬이 있어야 만든다(add_canvas_task 가 같은 잠금 안에서 확인 — Codex 리뷰 ⑥) — 시험용 씬 백업 한 줄."""
    data = json.dumps({"id": scene_id, "name": scene_id})
    with db.get_connection() as conn:
        conn.execute("INSERT OR REPLACE INTO scene_backup(owner_uid,project_id,scene_id,name,data,data_hash) VALUES(?,?,?,?,?,?)",
                     (client["owner_uid"], "", scene_id, scene_id, data, hashlib.sha256(data.encode()).hexdigest()))


@pytest.mark.parametrize("status", [409, 502, 503])
@pytest.mark.parametrize("headers,expected", [(dict(gen_requests.NOT_STARTED), "rejected"), (None, "uncertain")])
def test_marked_submission_rejection_and_message(local, monkeypatch, status, headers, expected):
    configure(local)
    async def refused(*args):
        raise HTTPException(status, "refused", headers=headers)
    monkeypatch.setattr(gen_requests, "create_gen_request", refused)
    plan = prepare(local)
    result = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    assert [item["state"] for item in result["items"]] == [expected]
    assert ("거부" if expected == "rejected" else "접수 여부") in result["items"][0]["error"]
    with db.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM gen_request").fetchone()[0] == 0


def test_real_pre_submit_refusals_carry_the_not_started_marker(monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: True)
    with pytest.raises(HTTPException) as caught:
        asyncio.run(gen_requests.create_gen_request(SimpleNamespace(), SimpleNamespace()))
    assert (caught.value.status_code, caught.value.headers) == (409, gen_requests.NOT_STARTED)
    with pytest.raises(HTTPException) as caught:
        gen_requests._validated_generation_workspace(api.WorkspaceContext(scope="unknown"), "a@example.test")
    assert caught.value.headers == gen_requests.NOT_STARTED


def test_restart_recovers_executing_without_resubmission(local, monkeypatch):
    # 실행 중에 허브가 죽으면 계획이 영원히 'executing' 이었다 — 새 프로세스가 이 DB 를 처음 볼 때 '주의'·보내던 항목 '불명확'으로
    configure(local)
    plan = prepare(local)
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items[0]["state"] = "submitting"
        conn.execute("UPDATE mcp_generation_plan SET items=?, status='executing' WHERE id=?", (json.dumps(items), plan["id"]))
    monkeypatch.setattr(store, "_recovered_dbs", set())  # 새 프로세스
    calls = []
    async def submit(*args):
        calls.append(1)
        return {"id": "should-not-happen"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    seen = action(local, "get_plan", {"plan_id": plan["id"]}).json()
    assert (seen["status"], seen["items"][0]["state"]) == ("attention", "uncertain")
    again = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    assert again["status"] == "attention" and calls == []  # 자동 재제출 없음
    # 같은 프로세스 안에서는 다시 돌지 않는다 — 이 프로세스가 지금 실행 중인 계획을 '주의'로 바꾸지 않게
    with db.get_connection() as conn:
        conn.execute("UPDATE mcp_generation_plan SET status='executing' WHERE id=?", (plan["id"],))
    action(local, "get_plan", {"plan_id": plan["id"]})
    with db.get_connection() as conn:
        assert conn.execute("SELECT status FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0] == "executing"


def test_cancelled_execute_leaves_attention(local, monkeypatch):
    # 실행 중 응답이 끊겨 작업이 취소돼도 'executing' 으로 남지 않는다 — 보내던 항목은 불명확, 계획은 주의(자동 재제출 없음)
    from starlette.requests import Request
    configure(local)
    plan = prepare(local)
    async def cancelled(*args):
        raise asyncio.CancelledError()
    monkeypatch.setattr(gen_requests, "create_gen_request", cancelled)
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    ctx = api._capture(request, local[1]["codex"]["secret"])
    with active_account.pinned_account_scope(ctx.pin), pytest.raises(asyncio.CancelledError):
        asyncio.run(api._execute(ctx, plan["id"]))
    with db.get_connection() as conn:
        row = conn.execute("SELECT status, items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()
    assert (row["status"], json.loads(row["items"])[0]["state"]) == ("attention", "uncertain")


@pytest.mark.parametrize("claimed", [True, False])
def test_cancel_while_claiming_leaves_attention_only_for_a_real_claim(local, monkeypatch, claimed):
    # Codex 리뷰 P2 — 실행권을 잡는 동안 응답이 끊겨 취소되면 큐 0·항목 pending·계획 executing 으로 멈췄다.
    #  실제로 잡았으면 '주의'로, 못 잡았으면(경쟁 실행) 손대지 않는다
    import threading
    from starlette.requests import Request
    configure(local)
    plan = prepare(local)
    release, entered = threading.Event(), threading.Event()
    real_claim = store.claim_plan
    def slow_claim(*args):
        entered.set()
        release.wait(5)
        return real_claim(*args) if claimed else False
    monkeypatch.setattr(store, "claim_plan", slow_claim)
    async def never(*args):
        raise AssertionError("cancelled before claiming must not submit")
    monkeypatch.setattr(gen_requests, "create_gen_request", never)
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    ctx = api._capture(request, local[1]["codex"]["secret"])
    async def run():
        task = asyncio.create_task(api._execute(ctx, plan["id"]))
        await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    with active_account.pinned_account_scope(ctx.pin):
        asyncio.run(run())
    with db.get_connection() as conn:
        assert conn.execute("SELECT status FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0] == ("attention" if claimed else "planned")


def test_cancel_while_claiming_keeps_the_cancellation_when_the_claim_thread_fails(local, monkeypatch):
    # Codex 재리뷰 P2 — 선점 대기 중 취소된 뒤 선점 스레드가 DB 오류를 내면 원래 취소가 DB 예외로 바뀌었다
    import sqlite3
    import threading
    from starlette.requests import Request
    configure(local)
    plan = prepare(local)
    release, entered = threading.Event(), threading.Event()
    def failing_claim(*args):
        entered.set()
        release.wait(5)
        raise sqlite3.OperationalError("database is locked")
    monkeypatch.setattr(store, "claim_plan", failing_claim)
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    ctx = api._capture(request, local[1]["codex"]["secret"])
    async def run():
        task = asyncio.create_task(api._execute(ctx, plan["id"]))
        await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    with active_account.pinned_account_scope(ctx.pin):
        asyncio.run(run())
    with db.get_connection() as conn:
        assert conn.execute("SELECT status FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0] == "planned"


def _two_item_plan(local):
    return action(local, "prepare_generation_plan", {"title": "two", "items": [
        {"label": str(i), "prompt": "hello", "model": "test_model", "params": {}} for i in range(2)]}).json()


# 실행 중 계획 저장(update_plan) 순서: ①0번 submitting ②0번 submitted ③1번 submitting ④1번 submitted ⑤계획 submitted.
# 제출이 실패하면 ②가 '주의' 저장이다(997줄).
@pytest.mark.parametrize("fail_at,submit_fails,states,submits", [
    (1, False, ["pending", "pending"], 0),  # 보내기 전 저장 실패 — 아무것도 안 보냈다
    (2, False, ["submitted", "pending"], 1),  # 접수 뒤 저장 실패 — 접수 id 보존, 뒤 항목 안 보냄
    (3, False, ["submitted", "pending"], 1),  # 둘째 항목 보내기 전
    (5, False, ["submitted", "submitted"], 2),  # 마지막 '계획 접수' 저장
    (2, True, ["uncertain", "pending"], 1),  # 제출 실패 뒤 '주의' 저장마저 실패
])
def test_execute_plan_write_failure_stops_and_marks_attention(local, monkeypatch, fail_at, submit_fails, states, submits):
    # F-A-04 — 선점 뒤 계획 저장이 일반 예외(SQLite 쓰기 오류)를 내면 계획이 executing 으로 고착됐다(허브 재시작 전까지)
    import sqlite3
    configure(local)
    calls = []
    async def submit(body, request):
        calls.append(body)
        if submit_fails:
            raise TimeoutError()
        return {"id": f"gen-{len(calls)}"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = _two_item_plan(local)
    real_update, writes = store.update_plan, []
    def flaky(*args):
        writes.append(args[2])
        if len(writes) == fail_at:
            raise sqlite3.OperationalError("disk I/O error")
        return real_update(*args)
    monkeypatch.setattr(store, "update_plan", flaky)
    result = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert result.status_code == 200, result.text
    # 모든 항목이 접수된 '주의' 계획은 조회에서 '제출됨'으로 보인다(get_plan 표시 규칙, 저장값은 아래 attention)
    assert result.json()["status"] == ("submitted" if set(states) == {"submitted"} else "attention")
    assert len(calls) == submits
    with db.get_connection() as conn:
        row = conn.execute("SELECT status, items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()
    items = json.loads(row["items"])
    assert (row["status"], [item["state"] for item in items]) == ("attention", states)
    for index, item in enumerate(items):
        if item["state"] == "submitted":
            assert item["generation_id"] == f"gen-{index + 1}"
    action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert len(calls) == submits  # 자동 재제출 없음


def test_execute_plan_cleanup_write_failure_is_not_hidden(local, monkeypatch):
    # 정리('주의') 저장까지 계속 실패하면 성공으로 숨기지 않고 오류로 돌려준다 — 남은 executing 은 재시작 복구가 맡는다
    import sqlite3
    configure(local)
    calls = []
    async def submit(body, request):
        calls.append(body)
        return {"id": "gen-1"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = _two_item_plan(local)
    real_update, writes = store.update_plan, []
    def failing(*args):
        writes.append(args[2])
        if len(writes) >= 2:
            raise sqlite3.OperationalError("disk I/O error")
        return real_update(*args)
    monkeypatch.setattr(store, "update_plan", failing)
    with pytest.raises(sqlite3.OperationalError):
        action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert len(calls) == 1 and writes[-1] == "attention"


def test_backup_copy_scene_is_marked_in_the_listing(local):
    # 옛 창 사본(bk_*)은 그 사본을 연 브라우저에서만 붙는다 — 목록에서 사본임을 알린다(Codex 리뷰 P2)
    configure(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    _scene_row(client, "original")
    copy = json.dumps({"id": "bk_copy", "name": "x (옛 창 사본)", "backupForkOf": {"id": "original", "sum": "s"}})
    with db.get_connection() as conn:
        conn.execute("INSERT INTO scene_backup(owner_uid,project_id,scene_id,name,data,data_hash) VALUES(?,?,?,?,?,?)",
                     (client["owner_uid"], "", "bk_copy", "x (옛 창 사본)", copy, hashlib.sha256(copy.encode()).hexdigest()))
    scenes = {scene["id"]: scene for scene in action(local, "read_context", {"kind": "scenes"}).json()["scenes"]}
    assert scenes["bk_copy"]["backup_copy"] is True and "원래 씬" in scenes["bk_copy"]["note"]
    assert "backup_copy" not in scenes["original"]


def test_attention_plan_shows_submitted_once_the_queue_confirms_every_item(local):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        conn.execute("UPDATE mcp_generation_plan SET status='attention' WHERE id=?", (plan["id"],))
    assert store.get_plan(client, plan["id"])["status"] == "attention"  # 큐 확인 전
    with db.get_connection() as conn:
        for item in items:
            conn.execute("INSERT INTO gen_request(id, gen_id, account_email, idempotency_key, status) VALUES(?,?,?,?,?)",
                         (str(uuid4()), str(uuid4()), client["account_email"], item["idempotency_key"], "pending"))
    assert store.get_plan(client, plan["id"])["status"] == "submitted"


def test_cancel_and_explicit_retry_use_new_task_id_without_stale_completion(local):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    _scene_row(client, "missing-scene")
    task = store.add_canvas_task(client, plan["id"], "missing-scene", ["existing-generation"])
    cancel_url = f"/api/mcp/v2/app/canvas-tasks/{task['id']}/cancel"
    complete_url = f"/api/mcp/v2/app/canvas-tasks/{task['id']}/complete"
    body = {"workspace": {"scope": "personal"}}
    assert local[0].post(cancel_url, json=body).status_code == 403
    for _ in range(2):
        assert local[0].post(cancel_url, headers=APP_HEADERS, json=body).status_code == 200
    assert local[0].post(complete_url, headers=APP_HEADERS, json=body).status_code == 404
    assert store.canvas_tasks(client["owner_uid"], client["account_email"], body["workspace"]) == []
    retry = store.add_canvas_task(client, plan["id"], "missing-scene", ["existing-generation"])
    assert retry["id"] != task["id"] and retry["status"] == "pending"
    assert store.add_canvas_task(client, plan["id"], "missing-scene", ["existing-generation"])["id"] == retry["id"]
    assert local[0].post(cancel_url, headers=APP_HEADERS, json=body).status_code == 404
    assert local[0].post(complete_url, headers=APP_HEADERS, json=body).status_code == 404
    new_complete = f"/api/mcp/v2/app/canvas-tasks/{retry['id']}/complete"
    for _ in range(2):
        assert local[0].post(new_complete, headers=APP_HEADERS, json=body).status_code == 200
    assert local[0].post(f"/api/mcp/v2/app/canvas-tasks/{retry['id']}/cancel", headers=APP_HEADERS, json=body).status_code == 404
    assert store.add_canvas_task(client, plan["id"], "missing-scene", ["existing-generation"])["status"] == "done"


def test_accepted_scene_delete_cancels_pending_attachment(local):
    # Codex 리뷰 P2 ⑥ — 씬을 지우면(서버가 삭제를 받아들인 그 트랜잭션에서) 그 씬으로 가던 대기 작업도 거둔다. 남으면 앱이 2분마다 영원히 다시 물었다
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    workspace = {"scope": "personal"}
    _scene_row(client, "gone")
    _scene_row(client, "stays")
    store.add_canvas_task(client, plan["id"], "gone", ["g1"])
    store.add_canvas_task(client, plan["id"], "stays", ["g1"])
    result = repo.sync_scene_backups(client["owner_uid"], "", [], ["gone"], restore_generation=restore_generation())
    assert result["deleted"] == 1
    assert [task["scene_id"] for task in store.canvas_tasks(client["owner_uid"], client["account_email"], workspace)] == ["stays"]


def test_conflicting_scene_delete_preserves_attachment(local):
    # 그사이 다른 창이 올려 지우지 않고 남긴 씬(kept)이면 작업도 그대로
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    _scene_row(client, "busy")
    store.add_canvas_task(client, plan["id"], "busy", ["g1"])
    result = repo.sync_scene_backups(client["owner_uid"], "", [], ["busy"], delete_bases={"busy": "stale-hash"}, restore_generation=restore_generation())
    assert result["kept"] == ["busy"]
    assert len(store.canvas_tasks(client["owner_uid"], client["account_email"], {"scope": "personal"})) == 1


def test_attachment_cannot_be_created_after_scene_delete(local):
    # 라우터가 씬을 확인한 직후 지워져도 작업이 남지 않는다 — 같은 쓰기 잠금 안에서 다시 본다
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    with pytest.raises(LookupError):
        store.add_canvas_task(client, plan["id"], "never-there", ["g1"])
    assert store.canvas_tasks(client["owner_uid"], client["account_email"], {"scope": "personal"}) == []


def test_cancel_checks_workspace_owner_and_membership(local, monkeypatch):
    configure(local)
    plan = prepare(local)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    _scene_row(client, "scene")
    task = store.add_canvas_task(client, plan["id"], "scene", ["generation"])
    workspace = {"scope": "personal"}
    assert not store.cancel_canvas_task(task["id"], "someone-else", client["account_email"], workspace)
    assert not store.cancel_canvas_task(task["id"], client["owner_uid"], "other@example.test", workspace)
    assert not store.cancel_canvas_task(task["id"], client["owner_uid"], client["account_email"], {"scope": "team", "id": "other"})
    def denied(*args):
        raise HTTPException(403, "membership lost")
    monkeypatch.setattr(api, "_workspace", denied)
    result = local[0].post(f"/api/mcp/v2/app/canvas-tasks/{task['id']}/cancel", headers=APP_HEADERS, json={"workspace": workspace})
    assert result.status_code == 403
    assert store.canvas_tasks(client["owner_uid"], client["account_email"], workspace)[0]["status"] == "pending"


def test_model_reference_and_path_inputs_fail_closed(local):
    configure(local)
    for item in ({"model": "unknown"}, {"params": {"file_path": "C:\\secret"}},
                 {"params": {"seed": True}}, {"params": {"quality": "bad"}},
                 {"reference_ids": ["https://external.test/image"]}, {"folder_path": "../other"}):
        response = action(local, "prepare_generation_plan", {"title": "bad", "items": [
            {"label": "one", "prompt": "hello", "model": "test_model", **item}]})
        assert response.status_code in (404, 422), response.text


def test_explicit_canvas_attachment_scoped_and_idempotent(local, monkeypatch):
    configure(local)
    async def submit(*args):
        return {"id": "existing-generation"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = prepare(local)
    action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    owner = local[2]["creator_uid"] or "acct:" + local[2]["email"]
    repo.sync_scene_backups(owner, "", [{"id": "personal-scene", "name": "mine", "data": '{"id":"personal-scene"}'},
        {"id": "team-scene", "name": "team", "data": '{"id":"team-scene","workspace":{"id":"other-team"}}'}], [], restore_generation=restore_generation())
    assert action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "team-scene"}).status_code == 404
    first = action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "personal-scene"}).json()
    second = action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "personal-scene"}).json()
    assert first["id"] == second["id"]
    assert first["generation_ids"] == ["existing-generation"]
    cancel_url = f"/api/mcp/v2/app/canvas-tasks/{first['id']}/cancel"
    assert local[0].post(cancel_url, headers=APP_HEADERS, json={"workspace": {"scope": "personal"}}).status_code == 200
    retry = action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "personal-scene"}).json()
    assert retry["id"] != first["id"] and retry["status"] == "pending"
    first = retry
    listed = local[0].get("/api/mcp/v2/app/canvas-tasks?workspace_scope=personal", headers=APP_HEADERS).json()
    assert listed["tasks"] == [first]
    url = f"/api/mcp/v2/app/canvas-tasks/{first['id']}/complete"
    assert local[0].post(url, headers=APP_HEADERS, json={"workspace": {"scope": "team", "id": "wrong"}}).status_code == 404
    for _ in range(2):
        assert local[0].post(url, headers=APP_HEADERS, json={"workspace": {"scope": "personal"}}).status_code == 200
    done = action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "personal-scene"}).json()
    assert done["id"] == first["id"] and done["status"] == "done"


def test_browser_cannot_use_client_credentials(local):
    configure(local)
    response = local[0].post("/api/mcp/v2/client/connect", headers={**headers(local), "Origin": "http://127.0.0.1:8012"}, json={})
    assert response.status_code == 403


def test_execution_permission_is_not_implied_by_registration(local):
    configure(local, execute=False)
    plan = prepare(local)
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 403


def test_pinned_upstream_does_not_change_or_leak(monkeypatch):
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://new.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "new-token")
    with _proxy.pinned_connection(("http://original.test", "original-token")):
        assert _proxy.base_url() == "http://original.test"
        assert _proxy.token() == "original-token"
    assert _proxy.base_url() == "http://new.test"


def test_account_switch_blocks_prior_grants(local):
    configure(local)
    repo.set_setting("mcp_active_account", "another@example.test")
    assert action(local, "read_context").status_code == 403


def test_normal_route_deployment_pause_is_enforced(local, monkeypatch):
    configure(local)
    plan = prepare(local)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    repo.set_setting("generation_deployment_paused", "1")
    async def forbidden(*args):
        raise AssertionError("normal route must block before usecase")
    monkeypatch.setattr(gen_requests, "submit_gen_request", forbidden)
    response = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert response.status_code == 200
    assert response.json()["status"] == "attention"
    assert response.json()["items"][0]["state"] == "rejected"


def test_normal_route_receives_validated_command(local, monkeypatch):
    configure(local)
    plan = prepare(local)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", lambda: None)
    commands = []
    async def submit(command):
        commands.append(command)
        return {"id": "queued"}
    monkeypatch.setattr(gen_requests, "submit_gen_request", submit)
    response = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert response.json()["status"] == "submitted", response.text
    assert len(commands) == 1 and commands[0].canvas_link is None
    assert commands[0].email == local[2]["email"]


def test_concurrent_execute_claims_plan_once(local, monkeypatch):
    configure(local)
    plan = prepare(local)
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=4) as executor:
        claimed = list(executor.map(lambda _: store.claim_plan(credential, plan["id"]), range(4)))
    assert claimed.count(True) == 1


def test_get_plan_observes_committed_queue_after_crash(local):
    configure(local)
    plan = prepare(local)
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    internal = store.get_plan(credential, plan["id"])
    store.claim_plan(credential, plan["id"])
    with db.get_connection() as conn:
        conn.execute("INSERT INTO gen_request(id,account_email,gen_id,kind,payload,status,idempotency_key) VALUES(?,?,?,'create','{}','pending',?)",
            (str(uuid4()), local[2]["email"], "crash-generation", internal["items"][0]["idempotency_key"]))
    result = action(local, "get_plan", {"plan_id": plan["id"]}).json()
    assert result["items"][0]["generation_id"] == "crash-generation"
    assert result["items"][0]["state"] == "submitted"


def test_reference_handles_are_client_scoped_and_revalidated(local, monkeypatch):
    configure(local, ["codex", "claude"])
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    row = {"id": "gen", "workspace_scope": "personal", "workspace_id": None,
           "assets": [{"id": "asset", "type": "image", "file_path": "/media/test.png"}]}
    rid = store.save_reference(credential, {"kind": "generation", "id": "gen", "asset_id": "asset"},
        api.mcp.digest(store.encode(row["assets"])), {"file_path": "/media/test.png", "type": "image", "source_gen_id": "gen"})
    monkeypatch.setattr(api.library, "get_generation", lambda *args: row)
    plan = prepare(local, reference_ids=[rid])
    assert "file_path" not in str(plan)
    row["assets"][0]["file_path"] = "/media/replaced.png"
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 409
    response = action(local, "prepare_generation_plan", {"title": "cross", "items": [
        {"label": "one", "prompt": "hi", "model": "test_model", "reference_ids": [rid]}]}, "claude")
    assert response.status_code == 404


@pytest.fixture
def content_source(local, monkeypatch):
    configure(local, ["codex", "claude"])
    row = {"id": "source-gen", "creator_uid": "source-owner", "project_id": "source-project",
           "workspace_scope": "personal", "workspace_id": None,
           "assets": [{"id": "source-asset", "type": "image", "file_path": "/media/source.png",
                       "source_url": "/media/source.png", "asset_content_id": "sha256:" + "a" * 64}]}
    monkeypatch.setattr(api, "_generations", lambda *args: [row])
    monkeypatch.setattr(api.library, "get_generation", lambda *args: row)
    return row


@pytest.mark.parametrize("client_name", ["codex", "claude"])
@pytest.mark.parametrize("before_prepare", [True, False])
def test_content_reference_survives_location_promotion(local, monkeypatch, content_source, client_name, before_prepare):
    from app.repo import asset_locations
    row = content_source
    cid = row["assets"][0]["asset_content_id"]
    response = action(local, "read_context", {"kind": "references"}, client_name)
    assert response.status_code == 200, response.text
    rid = response.json()["references"][0]["id"]
    credential = store.client_for_secret(api.mcp.digest(local[1][client_name]["secret"]))
    original = store.get_reference(credential, rid)
    location = {"location_id": "b" * 32, "project_id": row["project_id"], "owner_uid": row["creator_uid"],
                "storage_id": "server-storage", "root_revision": "c" * 64, "server_origin": "https://hub.invalid"}
    monkeypatch.setattr(asset_locations, "verified_locations", lambda *args: {
        (row["creator_uid"], row["project_id"], cid): {"bytes": 123, "location": location}})
    def promote():
        asset_locations.project_generation_locations(None, [row])
    if before_prepare:
        promote()
    args = {"title": "relocation", "items": [{"label": "one", "prompt": "hi", "model": "test_model", "reference_ids": [rid]}]}
    response = action(local, "prepare_generation_plan", args, client_name)
    assert response.status_code == 200, response.text
    plan = response.json()
    if not before_prepare:
        promote()
    calls = []
    async def submit(body, request):
        calls.append(body)
        return {"id": "test-generation"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    for _ in range(2):
        response = action(local, "execute_generation_plan", {"plan_id": plan["id"]}, client_name)
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "submitted"
    assert len(calls) == 1
    reference = calls[0].create.references[0]
    assert reference.file_path == "/api/asset-sync/files/" + location["location_id"]
    assert reference.asset_content_id == cid
    assert reference.source_gen_id == row["id"] and reference.role == "@Image1"
    assert store.get_reference(credential, rid) == original  # 발급 기록은 덮어쓰지 않는다.
    other = "claude" if client_name == "codex" else "codex"
    assert action(local, "prepare_generation_plan", args, other).status_code == 404


@pytest.mark.parametrize("change", ["content", "lost-content", "invalid-content", "asset-id", "type", "owner", "project", "removed", "permission"])
def test_content_reference_rechecks_identity_and_access_before_submit(local, monkeypatch, content_source, change):
    row = content_source
    rid = action(local, "read_context", {"kind": "references"}).json()["references"][0]["id"]
    plan = prepare(local, reference_ids=[rid])
    asset = row["assets"][0]
    if change == "content":
        asset["asset_content_id"] = "sha256:" + "b" * 64
    elif change == "lost-content":
        asset.pop("asset_content_id")
    elif change == "invalid-content":
        asset["asset_content_id"] = "sha256:invalid"
    elif change == "asset-id":
        asset["id"] = "other-asset"
    elif change == "type":
        asset["type"] = "video"
    elif change == "owner":
        row["creator_uid"] = "other-owner"
    elif change == "project":
        row["project_id"] = "other-project"
    elif change == "removed":
        row["assets"] = []
    else:
        def denied(*args):
            raise HTTPException(403, "source access revoked")
        monkeypatch.setattr(api.library, "get_generation", denied)
    async def forbidden(*args):
        raise AssertionError("changed or inaccessible source must not submit")
    monkeypatch.setattr(gen_requests, "create_gen_request", forbidden)
    response = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert response.status_code == (403 if change == "permission" else 409), response.text
    assert action(local, "get_plan", {"plan_id": plan["id"]}).json()["status"] == "planned"


def test_content_reference_ignores_unselected_output_and_preview_changes(local, content_source):
    row = content_source
    rid = action(local, "read_context", {"kind": "references"}).json()["references"][0]["id"]
    row["assets"][0]["thumbnail_path"] = "/media/new-preview.jpg"
    row["assets"].insert(0, {"id": "unselected", "type": "video", "file_path": "/media/other.mp4"})
    prepare(local, reference_ids=[rid])


@pytest.mark.parametrize("cid", [None, "sha256:invalid"])
def test_reference_without_valid_content_keeps_path_version_guard(local, content_source, cid):
    row = content_source
    row["assets"][0]["asset_content_id"] = cid
    rid = action(local, "read_context", {"kind": "references"}).json()["references"][0]["id"]
    plan = prepare(local, reference_ids=[rid])
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    assert "asset_content_id" not in store.get_reference(credential, rid)["reference"]
    row["assets"][0]["file_path"] = "/media/replaced.png"
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 409


def test_preupgrade_reference_keeps_original_version_guard(local, monkeypatch, content_source):
    row = content_source
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    rid = store.save_reference(credential, {"kind": "generation", "id": row["id"], "asset_id": row["assets"][0]["id"]},
        api.mcp.digest(store.encode(row["assets"])), {"file_path": "/media/source.png", "type": "image", "source_gen_id": row["id"]})
    plan = prepare(local, reference_ids=[rid])
    row["assets"][0]["file_path"] = "asset-sync:" + "b" * 32
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 409


def test_content_reference_promotion_reaches_real_queue_with_expected_digest(local, monkeypatch):
    from app.repo import asset_sync as ledger
    from app.usecases import gen_requests as usecase
    from app.shared_server_config import DEFAULT_SHARED_URL
    configure(local)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", lambda: None)
    monkeypatch.setattr(usecase, "_schedule_request_estimate", lambda *args: None)
    repo.ensure_default_worker()
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    owner, sha, location_id = credential["owner_uid"], "a" * 64, "b" * 32
    cid = "sha256:" + sha
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name) VALUES('source-project','Source')")
        conn.execute("INSERT INTO generation(id,worker_id,prompt,model,status,creator_uid,project_id,workspace_scope) "
                     "VALUES('source-gen','me','source','test_model','done',?,'source-project','personal')", (owner,))
        ledger.register_verified_blob(conn, sha, 123, "image")
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path,source_url,asset_content_id) "
                     "VALUES('source-asset','source-gen','image','/media/source.png','/media/source.png',?)", (cid,))
    response = action(local, "read_context", {"kind": "references"})
    assert response.status_code == 200, response.text
    rid = response.json()["references"][0]["id"]
    plan = prepare(local, reference_ids=[rid])
    with db.get_connection() as conn:
        ledger.register_local(conn, path="unused-local.png", file_path="/media/source.png", digest=sha,
            size=123, media_type="image", owner_uid=owner, project_id="source-project",
            server_origin=DEFAULT_SHARED_URL, account_key="fixture")
        receipt = {"state": "ready", "asset_content_id": cid, "owner_uid": owner, "project_id": "source-project",
                   "storage_id": "server-storage", "root_revision": "c" * 64, "server_origin": DEFAULT_SHARED_URL,
                   "location_id": location_id, "file_path": "asset-sync:" + location_id}
        conn.execute("UPDATE asset_sync_outbox SET state='ready',receipt_json=?,storage_id=?,root_revision=? WHERE asset_content_id=?",
                     (json.dumps(receipt), receipt["storage_id"], receipt["root_revision"], cid))
    response = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "submitted", response.text
    gen_id = response.json()["items"][0]["generation_id"]
    with db.get_connection() as conn:
        request = conn.execute("SELECT payload,status FROM gen_request WHERE gen_id=?", (gen_id,)).fetchone()
        assert request["status"] == "pending"
        reference = json.loads(request["payload"])["references"][0]
        assert reference["file_path"] == "/api/asset-sync/files/" + location_id
        assert reference["expected_asset_content_id"] == cid
        assert conn.execute("SELECT file_path FROM asset WHERE id='source-asset'").fetchone()[0] == "/media/source.png"


def test_real_normal_queue_no_canvas_and_status_observation(local, monkeypatch):
    from app.usecases import gen_requests as usecase
    configure(local)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", lambda: None)
    monkeypatch.setattr(usecase, "_schedule_request_estimate", lambda *args: None)
    repo.ensure_default_worker()
    plan = prepare(local)
    result = action(local, "execute_generation_plan", {"plan_id": plan["id"]})
    assert result.status_code == 200 and result.json()["status"] == "submitted", result.text
    gen_id = result.json()["items"][0]["generation_id"]
    with db.get_connection() as conn:
        row = conn.execute("SELECT * FROM gen_request WHERE gen_id=?", (gen_id,)).fetchone()
        assert row["account_email"] == local[2]["email"] and row["status"] == "pending"
        assert row["canvas_scene_id"] is None
        conn.execute("UPDATE generation SET status='failed' WHERE id=?", (gen_id,))
    observed = action(local, "get_plan", {"plan_id": plan["id"]}).json()
    assert observed["items"][0]["generation_status"] == "failed"


def test_real_asset_tree_issues_handle_and_detects_replacement(local, tmp_path, monkeypatch):
    configure(local)
    folder = tmp_path / "authorized-assets"
    folder.mkdir()
    image = folder / "image.png"
    image.write_bytes(b"fixture")
    monkeypatch.setattr(api.assets, "_owner_mounts", lambda owner: [{"name": "my-assets"}])
    monkeypatch.setattr(api.assets, "_mount_dir", lambda name, owner: folder if name == "my-assets" else None)
    monkeypatch.setattr(api.assets, "_auto_project_mounts", lambda *args: [])
    monkeypatch.setattr(api.assets.asset_watcher, "watch", lambda *args, **kwargs: None)
    response = action(local, "read_context", {"kind": "references", "asset_project": "my-assets"})
    assert response.status_code == 200, response.text
    references = response.json()["references"]
    assert len(references) == 1 and "file_path" not in references[0]
    plan = prepare(local, reference_ids=[references[0]["id"]])
    image.write_bytes(b"changed-version")
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 409
    assert action(local, "read_context", {"kind": "references", "asset_project": str(folder)}).status_code == 404


def test_plan_validation_scans_each_asset_project_once_per_pass(local, tmp_path, monkeypatch):
    # F-B-01 — 계획 검증이 참고 자료 하나마다 에셋 트리를 fresh 로 다시 훑었다(항목 20 × 자료 8 = 최대 160번, NAS).
    #  한 검증 회차 안에서는 프로젝트당 한 번, 계획 준비와 실행 직전 검증 사이에는 다시 훑는다.
    configure(local)
    folder = tmp_path / "authorized-assets"
    folder.mkdir()
    for name in ("a.png", "b.png"):
        (folder / name).write_bytes(name.encode())
    monkeypatch.setattr(api.assets, "_owner_mounts", lambda owner: [{"name": "my-assets"}])
    monkeypatch.setattr(api.assets, "_mount_dir", lambda name, owner: folder if name == "my-assets" else None)
    monkeypatch.setattr(api.assets, "_auto_project_mounts", lambda *args: [])
    monkeypatch.setattr(api.assets.asset_watcher, "watch", lambda *args, **kwargs: None)
    refs = action(local, "read_context", {"kind": "references", "asset_project": "my-assets"}).json()["references"]
    ids = [ref["id"] for ref in refs]
    assert len(ids) == 2
    real_tree, scans = api.assets.project_tree, []
    def counting(*args, **kwargs):
        scans.append(args[2])
        return real_tree(*args, **kwargs)
    monkeypatch.setattr(api.assets, "project_tree", counting)
    response = action(local, "prepare_generation_plan", {"title": "refs", "items": [
        {"label": str(i), "prompt": "hello", "model": "test_model", "params": {}, "reference_ids": ids} for i in range(3)]})
    assert response.status_code == 200, response.text
    assert scans == ["my-assets"]  # 3항목 × 자료 2 = 6번이던 것
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (response.json()["id"],)).fetchone()[0])
    for item in items:  # 순서·역할 번호는 그대로
        assert [(ref["role"], ref["name"]) for ref in item["references"]] == [("@Image1", refs[0]["name"]), ("@Image2", refs[1]["name"])]
    (folder / "b.png").write_bytes(b"changed-version")
    assert action(local, "execute_generation_plan", {"plan_id": response.json()["id"]}).status_code == 409
    assert scans == ["my-assets", "my-assets"]  # 실행 직전 검증은 준비 때 것을 다시 쓰지 않고 새로 한 번


def test_auth_off_upstream_account_required_and_pinned(local, monkeypatch):
    from starlette.requests import Request
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "_cache", [True, {"email": local[2]["email"], "uid": "local-uid"}])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://isolated.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "stored-test-token")
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    calls = []
    def probe(method, url, **kwargs):
        calls.append((url, kwargs["token"], active_account.capture_account_pin()))
        return 200, local[2]
    monkeypatch.setattr(_proxy, "raw_request", probe)
    ctx = api._capture(request)
    assert ctx.owner == config.DEFAULT_WORKER_ID
    assert calls == [("http://isolated.test/api/auth/me", "stored-test-token", (local[2]["email"], "local-uid"))]
    cid = store.create_client(api.mcp.digest("s" * 43), ctx.hub, ctx.owner, local[2]["email"], local[2]["password_changed_at"],
                              {"scope": "personal", "id": None, "name": None}, "codex", True)
    assert api._capture(request, "s" * 43).client["id"] == cid
    monkeypatch.setattr(active_account, "_cache", [True, {"email": "other@example.test", "uid": "other-uid"}])
    with pytest.raises(HTTPException):
        api._capture(request, "s" * 43)
    monkeypatch.setattr(_proxy, "_stored_token", lambda: None)
    with pytest.raises(HTTPException):
        api._capture(request, "s" * 43)


@pytest.mark.parametrize("answer", [(500, {"detail": "x"}), (503, "busy"), (200, "<html>portal</html>"), (200, {}), "unreachable"])
def test_capture_upstream_failure_is_not_permission_denied(local, monkeypatch, answer):
    # 공유 서버 장애(연결 실패·5xx·형식이 틀린 200)는 403 '로그인 확인 불가 → 다시 연결'이 아니라 502 '잠시 뒤'(Codex 리뷰 ②)
    from starlette.requests import Request
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "_cache", [True, {"email": local[2]["email"], "uid": "local-uid"}])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://isolated.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "stored-test-token")

    def probe(*args, **kwargs):
        if answer == "unreachable":
            raise HTTPException(502, "공유 서버 연결 실패: refused")
        return answer
    monkeypatch.setattr(_proxy, "raw_request", probe)
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    with pytest.raises(HTTPException) as caught:
        api._capture(request)
    assert (caught.value.status_code, caught.value.headers.get("X-MVHub-MCP-Error")) == (502, "upstream_unavailable")
    assert "refused" not in caught.value.detail  # 원문(주소·사유)을 내보내지 않는다


@pytest.mark.parametrize("answer", [(401, {}), (403, {"detail": "no"}), (200, {"email": "someone-else@example.test", "status": "approved"})])
def test_capture_real_auth_refusals_stay_permission_denied(local, monkeypatch, answer):
    from starlette.requests import Request
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "_cache", [True, {"email": local[2]["email"], "uid": "local-uid"}])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://isolated.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "stored-test-token")
    monkeypatch.setattr(_proxy, "raw_request", lambda *args, **kwargs: answer)
    request = Request({"type": "http", "method": "POST", "path": "/api/mcp/v2/client/action", "headers": [], "state": {}})
    with pytest.raises(HTTPException) as caught:
        api._capture(request)
    assert caught.value.status_code == 403


def test_empty_canvas_poll_skips_upstream_auth_but_pending_poll_authenticates(local, monkeypatch):
    configure(local)
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "_cache", [True, {"email": local[2]["email"], "uid": local[2]["creator_uid"]}])
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://isolated.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "test-token")
    probes = []
    def probe(*args, **kwargs):
        probes.append(1)
        return 200, local[2]
    monkeypatch.setattr(_proxy, "raw_request", probe)
    url = "/api/mcp/v2/app/canvas-tasks?workspace_scope=personal"
    response = local[0].get(url, headers=APP_HEADERS)
    assert response.status_code == 200 and response.json() == {"tasks": []}
    assert probes == []
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    plan = store.create_plan(client, "queued", [{"label": "item"}])
    _scene_row(client, "scene")
    store.add_canvas_task(client, plan["id"], "scene", ["generation"])
    response = local[0].get(url, headers=APP_HEADERS)
    assert response.status_code == 200 and len(response.json()["tasks"]) == 1, response.text
    assert probes == [1]
    monkeypatch.setattr(_proxy, "raw_request", lambda *args, **kwargs: (401, {}))
    assert local[0].get(url, headers=APP_HEADERS).status_code == 403


def test_empty_canvas_poll_still_requires_local_app_headers(local):
    url = "/api/mcp/v2/app/canvas-tasks?workspace_scope=personal"
    assert local[0].get(url).status_code == 403
    assert local[0].get(url, headers={**APP_HEADERS, "Origin": "https://external.test"}).status_code == 403


def test_auth_off_submit_matches_browser_local_creator_when_upstream_uid_differs(local, monkeypatch):
    from starlette.requests import Request
    monkeypatch.setattr(config, "AUTH_ENABLED", False)
    monkeypatch.setattr(deps, "AUTH_ENABLED", False)
    monkeypatch.setattr(gen_requests, "AUTH_ENABLED", False)
    monkeypatch.setattr(active_account, "_cache", [True, {"email": local[2]["email"], "uid": "pointer-uid"}])
    repo.set_setting("my_creator_uid", "local-creator")
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "_stored_base_url", lambda: "http://isolated.test")
    monkeypatch.setattr(_proxy, "_stored_token", lambda: "test-token")
    monkeypatch.setattr(_proxy, "raw_request", lambda *args, **kwargs: (200, {**local[2], "creator_uid": "different-upstream-creator"}))
    request = Request({"type": "http", "method": "POST", "path": "/api/gen-requests", "headers": [], "state": {}})
    ctx = api._capture(request)
    commands = []
    async def submit(command):
        commands.append(command)
        return {"id": str(uuid4())}
    monkeypatch.setattr(gen_requests, "submit_gen_request", submit)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", lambda: None)
    body = api.GenRequestIn.model_validate({"workspace": {"scope": "personal"}, "create": {"prompt": "same", "model": "test_model"}})
    async def run():
        with active_account.pinned_account_scope(ctx.pin):
            await gen_requests.create_gen_request(body, request)
            await gen_requests.create_gen_request(body, api._internal(ctx, "/api/gen-requests", submit=True))
    asyncio.run(run())
    assert len(commands) == 2
    assert [command.email for command in commands] == [local[2]["email"]] * 2
    assert [command.creator_uid for command in commands] == ["local-creator"] * 2


def test_auth_secret_unavailable_returns_retryable_service_error(local, monkeypatch):
    configure(local)
    def unavailable():
        raise api.auth.AuthSecretUnavailable()
    monkeypatch.setattr(api.auth, "get_secret", unavailable)
    response = action(local, "read_context")
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "5"


@pytest.fixture
def team_access(local, monkeypatch):
    allowed = {"team-a", "team-b"}
    def available(request):
        assert request.url.path == "/api/workspaces/available"
        return {"workspaces": [{"id": key, "name": key.upper()} for key in ("team-a", "team-b", "not-member")]}
    def policy(request, workspace_id):
        assert request.url.path == "/api/manage/credit-plan/my-models"
        if workspace_id not in allowed:
            raise HTTPException(403, "not a member")
        return {"workspace_id": workspace_id, "allowed_models": []}
    monkeypatch.setattr(api.generation, "available_workspaces", available)
    monkeypatch.setattr(api.manage, "credit_plan_my_models", policy)
    monkeypatch.setattr(repo, "list_workspace_registry", lambda *args, **kwargs: [
        {"id": key, "name": key.upper()} for key in allowed])
    return allowed


def scoped_plan(local, scope="personal", workspace_id=None, name="codex", **item):
    return action(local, "prepare_generation_plan", {"title": "scoped", "workspace_scope": scope,
        "workspace_id": workspace_id, "items": [{"label": "one", "prompt": "hello", "model": "test_model", **item}]}, name)


def test_account_grant_requires_explicit_scope_and_preserves_legacy(local, team_access):
    configure(local, ["claude"])
    configure(local, scope="account")
    for args in ({}, {"kind": "models"}, {"workspace_scope": "team"},
                 {"workspace_scope": "personal", "workspace_id": "team-a"}):
        assert action(local, "read_context", args).status_code == 422
    assert action(local, "read_context", {"workspace_scope": "personal"}).status_code == 200
    assert action(local, "read_context", name="claude").status_code == 200
    assert action(local, "read_context", {"workspace_scope": "team", "workspace_id": "team-a"}, "claude").status_code == 409
    response = local[0].post("/api/mcp/v2/app/configure", headers=APP_HEADERS,
        json={"clients": ["other"], "scope": "account", "workspace": {"scope": "personal"}})
    assert response.status_code == 422
    assert action(local, "prepare_generation_plan", {"title": "bad", "items": [
        {"label": "one", "prompt": "hello", "model": "test_model"}]}).status_code == 422
    discovered = action(local, "read_context", {"kind": "workspaces"}).json()["workspaces"]
    assert {ws["id"] for ws in discovered} == {None, "team-a", "team-b"}
    assert action(local, "read_context", {"kind": "workspaces"}, "claude").json()["workspaces"] == [
        {"scope": "personal", "id": None, "name": None}]


def test_unassigned_scenes_are_visible_from_every_workspace_like_the_app(local, team_access, monkeypatch):
    """지정 없는 씬은 앱 탭 줄처럼 어느 공간에서나 보이고 표시된다 · 지정된 씬은 그 팀에서만(Jay 11-10 '앱과 같게' — 화면 읽기 설계 3-2)."""
    configure(local, scope="account")
    owner = local[2]["creator_uid"] or "acct:" + local[2]["email"]
    repo.sync_scene_backups(owner, "", [
        {"id": "free", "name": "씬 7", "data": '{"id":"free"}'},
        {"id": "old-personal", "name": "옛", "data": '{"id":"old-personal","workspace":{"scope":"personal"}}'},
        {"id": "blank-id", "name": "빈", "data": '{"id":"blank-id","workspace":{"id":"  "}}'},  # 앱 규칙: 공백·글자 아닌 id = 지정 없음
        {"id": "number-id", "name": "숫자", "data": '{"id":"number-id","workspace":{"id":5}}'},
        {"id": "bom-id", "name": "BOM", "data": '{"id":"bom-id","workspace":{"id":"\\ufeff"}}'},  # 앱 trim 은 BOM 도 자른다
        {"id": "team-a-scene", "name": "a", "data": '{"id":"team-a-scene","workspace":{"scope":"team","id":" team-a "}}'},
        {"id": "team-b-scene", "name": "b", "data": '{"id":"team-b-scene","workspace":{"id":"team-b"}}'},
        {"id": "bk_free", "name": "씬 7 (옛 창 사본)", "data": '{"id":"bk_free","backupForkOf":{"id":"free","sum":"s"}}'}], [], restore_generation=restore_generation())

    def listed(scope, workspace_id=None):
        response = action(local, "read_context", {"kind": "scenes", "workspace_scope": scope, "workspace_id": workspace_id})
        assert response.status_code == 200, response.text
        return {row["id"]: row for row in response.json()["scenes"]}

    free = {"free", "old-personal", "blank-id", "number-id", "bom-id", "bk_free"}
    team_a = listed("team", "team-a")
    assert set(team_a) == free | {"team-a-scene"}
    assert all(team_a[key]["workspace_unassigned"] is True and "어느 공간에서나" in team_a[key]["workspace_note"] for key in free)
    assert "workspace_unassigned" not in team_a["team-a-scene"]
    assert team_a["bk_free"]["backup_copy"] is True and "원래 씬" in team_a["bk_free"]["note"]  # 사본 안내는 따로 그대로
    assert set(listed("personal")) == free

    async def submit(body, request):
        return {"id": "generation-" + body.workspace.id}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    plan = scoped_plan(local, "team", "team-a").json()
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 200
    placed = action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "free"})
    assert placed.status_code == 200, placed.text
    assert placed.json()["workspace"]["id"] == "team-a"  # 반영은 그 팀 공간을 연 앱에서(캔버스 작업 공간 = 계획 공간)
    assert action(local, "add_to_canvas", {"plan_id": plan["id"], "scene_id": "team-b-scene"}).status_code == 404
    # 앱이 그 팀 공간에서 받아 붙인 뒤 완료 — 씬은 지정 없음 그대로, 작업 공간(계획 공간)으로 완료된다. 다른 공간 완료는 404
    tasks = local[0].get("/api/mcp/v2/app/canvas-tasks?workspace_scope=team&workspace_id=team-a", headers=APP_HEADERS).json()["tasks"]
    assert [task["scene_id"] for task in tasks] == ["free"]
    url = f"/api/mcp/v2/app/canvas-tasks/{tasks[0]['id']}/complete"
    assert local[0].post(url, headers=APP_HEADERS, json={"workspace": {"scope": "personal"}}).status_code == 404
    for _ in range(2):  # 다시 받아 완료해도 같은 결과
        assert local[0].post(url, headers=APP_HEADERS, json={"workspace": {"scope": "team", "id": "team-a"}}).status_code == 200
    # 목록 확인 뒤 씬이 다른 팀으로 지정되면 쓰기 잠금 안 확인이 막는다(라우터 목록과 같은 규칙)
    client = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    repo.sync_scene_backups(owner, "", [{"id": "free", "name": "씬 7", "data": '{"id":"free","workspace":{"id":"team-b"}}'}], [], restore_generation=restore_generation())
    with pytest.raises(LookupError):
        store.add_canvas_task(client, plan["id"], "free", ["generation-team-a"], {"scope": "team", "id": "team-a"})


def test_general_connection_still_reports_its_own_execute_flag(local):
    """일반 연결은 실행 허용값 그대로 — 칸 연결만 칸 실행 규칙을 싣는다(화면 읽기 설계 3-3)."""
    for allowed in (False, True):
        configure(local, execute=allowed)
        connected = local[0].post("/api/mcp/v2/client/connect", headers=headers(local), json={}).json()
        seen = action(local, "read_context", {}).json()
        for result in (connected, seen):
            assert result["can_execute"] is allowed and "execute_rule" not in result
    configure(local, execute=False)
    assert action(local, "execute_generation_plan", {"plan_id": prepare(local)["id"]}).status_code == 403


def test_account_plans_remain_independent_across_workspaces(local, team_access, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    configure(local, ["codex", "claude"], scope="account")
    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(lambda wid: scoped_plan(local, "team", wid), ["team-a", "team-b"]))
    assert all(response.status_code == 200 for response in responses)
    plans = [response.json() for response in responses]
    calls = []
    async def submit(body, request):
        calls.append(body.workspace.id)
        return {"id": "generation-" + body.workspace.id}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    for plan in plans:
        assert action(local, "get_plan", {"plan_id": plan["id"]}, "claude").status_code == 404
        for _ in range(2):
            assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 200
    assert calls == ["team-a", "team-b"]
    owner = local[2]["creator_uid"] or "acct:" + local[2]["email"]
    repo.sync_scene_backups(owner, "", [{"id": "scene-a", "name": "a", "data":
        '{"id":"scene-a","workspace":{"scope":"team","id":"team-a"}}'}], [], restore_generation=restore_generation())
    attached = action(local, "add_to_canvas", {"plan_id": plans[0]["id"], "scene_id": "scene-a"})
    assert attached.status_code == 200 and attached.json()["workspace"]["id"] == "team-a"
    assert action(local, "add_to_canvas", {"plan_id": plans[1]["id"], "scene_id": "scene-a"}).status_code == 404
    team_access.remove("team-a")
    for method in ("get_plan", "execute_generation_plan", "get_result", "add_to_canvas"):
        args = {"plan_id": plans[0]["id"], **({"scene_id": "scene-a"} if method == "add_to_canvas" else {})}
        assert action(local, method, args).status_code == 403
    assert action(local, "get_plan", {"plan_id": plans[1]["id"]}).status_code == 200


def test_reference_handle_cannot_cross_account_grant_workspaces(local, team_access, monkeypatch):
    configure(local, scope="account")
    row = {"id": "gen-a", "workspace_scope": "team", "workspace_id": "team-a",
        "assets": [{"id": "asset-a", "type": "image", "file_path": "/media/a.jpg"}]}
    monkeypatch.setattr(api, "_generations", lambda *args: [row])
    monkeypatch.setattr(api.library, "get_generation", lambda *args: row)
    response = action(local, "read_context", {"kind": "references", "workspace_scope": "team", "workspace_id": "team-a"})
    rid = response.json()["references"][0]["id"]
    assert scoped_plan(local, "team", "team-a", reference_ids=[rid]).status_code == 200
    assert scoped_plan(local, "team", "team-b", reference_ids=[rid]).status_code == 404
    credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
    assert store.get_reference(credential, rid)["source"]["workspace"] == {"scope": "team", "id": "team-a"}


@pytest.fixture
def result_plan(local, monkeypatch):
    configure(local, ["codex", "claude"])
    plan = prepare(local)
    async def submit(*args):
        return {"id": "result-generation"}
    monkeypatch.setattr(gen_requests, "create_gen_request", submit)
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}).status_code == 200
    row = {"id": "result-generation", "status": "done", "creator_uid": local[2]["creator_uid"],
        "workspace_scope": "personal", "workspace_id": None,
        "assets": [{"type": "image", "file_path": "/media/original.png", "thumbnail_path": "/media/poster.jpg"}]}
    monkeypatch.setattr(api.library, "get_generation", lambda *args: row)
    return plan, row


def test_result_of_one_item_does_not_complete_three_item_plan(local, result_plan):
    import json
    plan, row = result_plan
    row["assets"] = []
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items[0]["generation_status"] = "done"
        items.extend({**items[0], "label": f"other-{index}", "generation_id": f"other-{index}",
                      "generation_status": "running", "idempotency_key": str(uuid4())} for index in (1, 2))
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    selected = action(local, "get_result", {"plan_id": plan["id"], "item_index": 0})
    whole = action(local, "get_plan", {"plan_id": plan["id"]})
    assert selected.status_code == whole.status_code == 200
    selected, whole = selected.json()["presentation"], whole.json()["presentation"]
    assert selected["stage"] == "completed" and selected["scope"] == "item"
    assert selected["details"]["total"] == 1 and "선택 항목 1" in selected["message"]
    assert whole["stage"] == "running" and whole["scope"] == "plan"
    assert whole["details"]["completed"] == 1 and whole["details"]["total"] == 3
    assert "전체 계획" in whole["message"] and "1/3" in whole["message"]


@pytest.mark.parametrize("wait_seconds", [0, 25])
def test_result_returns_bounded_jpeg_without_source_and_does_not_mutate_plan(local, result_plan, tmp_path, monkeypatch, wait_seconds):
    from PIL import Image
    import base64
    root = tmp_path / ".thumbs"
    root.mkdir()
    path = root / "thumb.jpg"
    Image.new("RGB", (1024, 576), "red").save(path)
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    calls = []
    async def thumbnail(src, w):
        calls.append((src, w))
        return api.FileResponse(path, media_type="image/jpeg")
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    plan, _ = result_plan
    before = action(local, "get_plan", {"plan_id": plan["id"]}).json()
    response = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": wait_seconds})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["generation_status"] == "done" and result["asset_type"] == "image"
    assert result["presentation"]["stage"] == "completed"
    assert result["presentation"]["scope"] == "item" and result["presentation"]["item_index"] == 0
    assert result["model"] == plan["items"][0]["model"]
    assert result["workspace"] == plan["workspace"]
    assert "prompt" not in result and "seed" not in result["params"]
    assert base64.b64decode(result["media"]["data_base64"]) == path.read_bytes()
    assert calls == [("/media/original.png", 1024)]
    assert "file_path" not in response.text and "original.png" not in response.text and str(root) not in response.text
    assert action(local, "get_plan", {"plan_id": plan["id"]}).json() == before
    assert action(local, "get_result", {"plan_id": plan["id"]}, "claude").status_code == 404
    assert action(local, "get_result", {"plan_id": plan["id"], "src": "http://unsafe"}).status_code == 422


def test_result_preview_falls_back_when_original_is_unavailable(local, result_plan, tmp_path, monkeypatch):
    from PIL import Image
    plan, _ = result_plan
    root = tmp_path / ".thumbs"
    root.mkdir()
    path = root / "poster.jpg"
    Image.new("RGB", (512, 286), "red").save(path)
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    calls = []
    async def thumbnail(src, w):
        calls.append((src, w))
        if src == "/media/original.png":
            raise HTTPException(404, "original expired")
        return api.FileResponse(path, media_type="image/jpeg")
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    result = action(local, "get_result", {"plan_id": plan["id"]}).json()
    assert result["media"] is not None
    assert calls == [("/media/original.png", 1024), ("/media/poster.jpg", 1024)]


def test_result_wait_observes_completion_and_previews_only_once(local, result_plan, tmp_path, monkeypatch):
    from PIL import Image
    import json
    import time
    plan, row = result_plan
    root = tmp_path / ".thumbs"
    root.mkdir()
    path = root / "result.jpg"
    Image.new("RGB", (32, 32), "blue").save(path)
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items.append({**items[0], "idempotency_key": str(uuid4()), "generation_id": None, "state": "pending"})
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    reads, previews = [], []
    def generation(*args):
        reads.append(1)
        # 첫 조회가 느려도 대기 -> 완료 경로를 빠뜨리지 않는다.
        return {**row, "status": "running" if len(reads) == 1 else "done"}
    async def thumbnail(src, w):
        previews.append(w)
        return api.FileResponse(path, media_type="image/jpeg")
    monkeypatch.setattr(api.library, "get_generation", generation)
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    before = action(local, "get_plan", {"plan_id": plan["id"]}).json()
    start = time.monotonic()
    response = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 5})
    elapsed = time.monotonic() - start
    print(f"MCP wait measurement: {elapsed:.3f}s total; one HTTP call; one preview; another item pending")
    assert response.status_code == 200, response.text
    assert response.json()["generation_status"] == "done" and response.json()["media"]
    assert len(reads) == 3 and previews == [1024]
    assert 1.9 <= elapsed < 5
    assert action(local, "get_plan", {"plan_id": plan["id"]}).json() == before


@pytest.mark.parametrize("status", ["failed", "cancelled", "unknown"])
def test_result_wait_stops_on_non_running_state(local, result_plan, monkeypatch, status):
    plan, row = result_plan
    row["status"] = status
    async def forbidden(*args):
        raise AssertionError("terminal or unknown state must not wait")
    monkeypatch.setattr(api.asyncio, "sleep", forbidden)
    result = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 25})
    assert result.status_code == 200 and result.json()["generation_status"] == status


@pytest.mark.parametrize("state", ["pending", "uncertain", "rejected"])
def test_result_wait_does_not_wait_for_unsubmitted_items(local, monkeypatch, state):
    import json
    configure(local)
    plan = prepare(local)
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items[0]["state"] = state
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    async def forbidden(*args):
        raise AssertionError("unsubmitted item must not wait or submit")
    monkeypatch.setattr(api.asyncio, "sleep", forbidden)
    monkeypatch.setattr(gen_requests, "create_gen_request", forbidden)
    response = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 25})
    assert response.status_code == 200 and response.json()["item_state"] == state


@pytest.mark.parametrize("wait_seconds", [-1, 26, 0.5, True, "1"])
def test_result_wait_rejects_invalid_budget(local, result_plan, wait_seconds):
    plan, _ = result_plan
    assert action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": wait_seconds}).status_code == 422


def test_result_wait_expires_without_resubmission(local, result_plan, monkeypatch):
    import time
    plan, row = result_plan
    row["status"] = "running"
    start = time.monotonic()
    response = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 1})
    assert 0.9 <= time.monotonic() - start < 3
    assert response.status_code == 200 and response.json()["generation_status"] == "running"


def test_result_wait_rechecks_revocation_and_releases_slot(local, result_plan, monkeypatch):
    import threading
    plan, row = result_plan
    row["status"] = "running"
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def revoke(_):
        with db.get_connection() as conn:
            conn.execute("UPDATE mcp_client SET revoked_at=CURRENT_TIMESTAMP")
    monkeypatch.setattr(api.asyncio, "sleep", revoke)
    response = action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 1})
    assert response.status_code == 403
    assert slots.acquire(blocking=False)
    slots.release()


def test_result_wait_capacity_does_not_block_immediate_reads(local, result_plan, monkeypatch):
    import threading
    plan, row = result_plan
    row["status"] = "running"
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    slots.acquire()
    try:
        assert action(local, "get_result", {"plan_id": plan["id"], "wait_seconds": 1}).status_code == 429
        assert action(local, "get_result", {"plan_id": plan["id"]}).status_code == 200
    finally:
        slots.release()


def test_result_wait_task_cancellation_releases_slot(monkeypatch):
    import threading
    from types import SimpleNamespace
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def cancelled(*args, **kwargs):
        raise asyncio.CancelledError()
    monkeypatch.setattr(api, "_result_once", cancelled)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(api._result(None, SimpleNamespace(wait_seconds=25)))
    assert slots.acquire(blocking=False)
    slots.release()


def test_result_wait_disconnect_releases_slot(monkeypatch):
    import threading
    from types import SimpleNamespace
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def pending(*args, **kwargs):
        return {"item_state": "submitted", "queue_status": "tracking", "generation_status": "running"}
    async def disconnected():
        return True
    monkeypatch.setattr(api, "_result_once", pending)
    ctx = SimpleNamespace(request=SimpleNamespace(is_disconnected=disconnected))
    with pytest.raises(HTTPException) as caught:
        asyncio.run(api._result(ctx, SimpleNamespace(wait_seconds=25)))
    assert caught.value.status_code == 499
    assert slots.acquire(blocking=False)
    slots.release()


@pytest.mark.parametrize("status", ["pending", "running", "failed"])
def test_result_never_previews_unfinished_generation(local, result_plan, monkeypatch, status):
    plan, row = result_plan
    row["status"] = status
    async def forbidden(*args, **kwargs):
        raise AssertionError("unfinished generation must not read media")
    monkeypatch.setattr(api.library, "media_thumb", forbidden)
    result = action(local, "get_result", {"plan_id": plan["id"]}).json()
    assert result["generation_status"] == status and result["media"] is None


@pytest.mark.parametrize("thumbnail", [None, "/media/original.mp4", "/media/original.mp4?different=1", "/media/other.mp4"])
def test_result_video_never_downloads_original(local, result_plan, monkeypatch, thumbnail):
    plan, row = result_plan
    row["assets"] = [{"type": "video", "file_path": "/media/original.mp4", "thumbnail_path": thumbnail}]
    async def forbidden(*args, **kwargs):
        raise AssertionError("video original must not be downloaded")
    monkeypatch.setattr(api.library, "media_thumb", forbidden)
    assert action(local, "get_result", {"plan_id": plan["id"]}).json()["media"] is None


@pytest.mark.parametrize("failure", ["outside", "invalid", "large", "ssrf"])
def test_result_preview_failures_return_metadata_only(local, result_plan, tmp_path, monkeypatch, failure):
    plan, row = result_plan
    row["assets"][0].pop("thumbnail_path")
    root = tmp_path / ".thumbs"
    root.mkdir()
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    path = (tmp_path if failure == "outside" else root) / "thumb.jpg"
    path.write_bytes(b"x" * (512 * 1024 + 1) if failure == "large" else b"not-a-jpeg")
    widths = []
    async def thumbnail(src, w):
        widths.append(w)
        if failure == "ssrf":
            raise HTTPException(400, "private address including sensitive path")
        return api.FileResponse(path, media_type="image/jpeg")
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    response = action(local, "get_result", {"plan_id": plan["id"]})
    assert response.status_code == 200 and response.json()["media"] is None
    assert widths == ([1024, 512, 256] if failure == "large" else [1024])
    assert "sensitive" not in response.text


@pytest.mark.parametrize("small_height", [910, 1200])
def test_result_portrait_jpeg_retries_smaller_thumbnail(local, result_plan, tmp_path, monkeypatch, small_height):
    from PIL import Image
    import base64
    plan, row = result_plan
    row["assets"][0]["type"] = "video"
    root = tmp_path / ".thumbs"
    root.mkdir()
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    for width, height in ((1024, 1820), (512, 1820), (256, small_height)):
        Image.new("RGB", (width, height), "red").save(root / f"poster-{width}.jpg")
    widths = []
    async def thumbnail(src, w):
        widths.append(w)
        return api.FileResponse(root / f"poster-{w}.jpg", media_type="image/jpeg")
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    response = action(local, "get_result", {"plan_id": plan["id"]})
    assert response.status_code == 200, response.text
    assert widths == [1024, 512, 256]
    media = response.json()["media"]
    if small_height <= 1024:
        assert base64.b64decode(media["data_base64"]) == (root / "poster-256.jpg").read_bytes()
    else:
        assert media is None


def test_result_rechecks_grant_after_thumbnail_read(local, result_plan, tmp_path, monkeypatch):
    plan, _ = result_plan
    async def thumbnail(src, w):
        cid = local[1]["codex"]["client_id"]
        credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
        store.revoke(cid, credential["owner_uid"], credential["account_email"])
        raise HTTPException(404, "missing")
    monkeypatch.setattr(api.library, "media_thumb", thumbnail)
    assert action(local, "get_result", {"plan_id": plan["id"]}).status_code == 403


def test_result_rejects_mismatched_generation_owner_or_workspace(local, result_plan):
    plan, row = result_plan
    row["workspace_scope"], row["workspace_id"] = "team", "other"
    assert action(local, "get_result", {"plan_id": plan["id"]}).status_code == 404
    row["workspace_scope"], row["workspace_id"] = "personal", None
    row["creator_uid"] = "another-owner"
    assert action(local, "get_result", {"plan_id": plan["id"]}).status_code == 404


def test_result_real_queue_supports_unlinked_account_creator(local, monkeypatch):
    from app.usecases import gen_requests as usecase
    configure(local)
    monkeypatch.setattr(gen_requests, "update_in_progress", lambda: False)
    monkeypatch.setattr(gen_requests, "schedule_telemetry_drain", lambda: None)
    monkeypatch.setattr(usecase, "_schedule_request_estimate", lambda *args: None)
    repo.ensure_default_worker()
    plan = prepare(local)
    queued = action(local, "execute_generation_plan", {"plan_id": plan["id"]}).json()
    gen_id = queued["items"][0]["generation_id"]
    with db.get_connection() as conn:
        row = conn.execute("SELECT creator_uid FROM generation WHERE id=?", (gen_id,)).fetchone()
        assert row["creator_uid"] == "acct:" + local[2]["email"]
    pending = action(local, "get_result", {"plan_id": plan["id"]})
    assert pending.status_code == 200 and pending.json()["media"] is None, pending.text
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET status='done' WHERE id=?", (gen_id,))
    done = action(local, "get_result", {"plan_id": plan["id"]})
    assert done.status_code == 200 and done.json()["generation_status"] == "done", done.text
    assert "완료되었지만" in done.json()["note"]


def test_account_connect_and_workspace_search(local, team_access):
    configure(local, scope="account")
    response = local[0].post("/api/mcp/v2/client/connect", headers=headers(local), json={})
    assert response.json()["scope"] == "account" and response.json()["workspace"] is None
    rows = action(local, "read_context", {"kind": "workspaces", "search": "TEAM-B", "limit": 1}).json()["workspaces"]
    assert [row["id"] for row in rows] == ["team-b"]


def test_result_real_thumbnail_route_blocks_private_remote_source(local, result_plan, monkeypatch):
    plan, row = result_plan
    row["assets"][0]["thumbnail_path"] = "http://127.0.0.1:9/private.jpg"
    response = action(local, "get_result", {"plan_id": plan["id"]})
    assert response.status_code == 200 and response.json()["media"] is None, response.text
    assert "127.0.0.1" not in response.text


def test_generation_can_be_read_by_other_client_without_plan_access(local, result_plan):
    plan, row = result_plan
    row.update(id=str(uuid4()), creator_uid="acct:" + local[2]["email"], assets=[])
    response = action(local, "get_generation", {"generation_id": row["id"], "workspace_scope": "personal"}, "claude")
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["source"] == "library" and result["plan_id"] is None
    assert result["presentation"]["scope"] == "generation"
    assert result["presentation"]["stage"] == "completed"
    assert action(local, "get_plan", {"plan_id": plan["id"]}, "claude").status_code == 404
    assert action(local, "execute_generation_plan", {"plan_id": plan["id"]}, "claude").status_code == 404


@pytest.mark.parametrize("owner", [None, "", "other"])
def test_generation_requires_explicit_matching_owner(local, result_plan, owner):
    _, row = result_plan
    row.update(id=str(uuid4()), creator_uid=owner)
    response = action(local, "get_generation", {"generation_id": row["id"], "workspace_scope": "personal"})
    assert response.status_code == 404
    assert response.headers["X-MVHub-MCP-Error"] == "not_found"


def test_generation_requires_workspace_and_rechecks_after_preview(local, result_plan, monkeypatch):
    _, row = result_plan
    row.update(id=str(uuid4()), creator_uid="acct:" + local[2]["email"])
    assert action(local, "get_generation", {"generation_id": row["id"]}).status_code == 422
    row.update(workspace_scope="team", workspace_id="another-team")
    args = {"generation_id": row["id"], "workspace_scope": "personal"}
    assert action(local, "get_generation", args).status_code == 404
    row.update(workspace_scope="personal", workspace_id=None)
    async def revoke(*args, **kwargs):
        credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
        store.revoke(credential["id"], credential["owner_uid"], credential["account_email"])
        raise HTTPException(404, "not available")
    monkeypatch.setattr(api.library, "media_thumb", revoke)
    assert action(local, "get_generation", args).status_code == 403


def test_generation_never_treats_missing_identity_as_ownership(local, result_plan, monkeypatch):
    _, row = result_plan
    row.update(id=str(uuid4()), creator_uid=None)
    monkeypatch.setattr(api, "account_actor_uid", lambda *_: None)
    response = action(local, "get_generation", {"generation_id": row["id"], "workspace_scope": "personal"})
    assert response.status_code == 404


@pytest.mark.parametrize("indexes", [[], [0, 0], [True], [0.5], list(range(9)), [1]])
def test_batch_rejects_all_bad_indexes_before_reading_results(local, result_plan, monkeypatch, indexes):
    plan, _ = result_plan
    async def forbidden(*args, **kwargs):
        raise AssertionError("invalid selection must not read a result")
    monkeypatch.setattr(api, "_result_once", forbidden)
    for method in ("wait_results", "show_results"):
        response = action(local, method, {"plan_id": plan["id"], "item_indexes": indexes})
        assert response.status_code == 422


def test_batch_wait_has_one_budget_and_no_preview(local, result_plan, monkeypatch):
    import json
    import threading
    import time
    plan, row = result_plan
    row["status"] = "running"
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items.append({**items[0], "label": "two", "generation_id": "another-generation", "idempotency_key": str(uuid4())})
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def forbidden(*args, **kwargs):
        raise AssertionError("wait must not render media")
    monkeypatch.setattr(api.library, "media_thumb", forbidden)
    start = time.monotonic()
    response = action(local, "wait_results", {"plan_id": plan["id"], "item_indexes": [0, 1], "wait_seconds": 1})
    elapsed = time.monotonic() - start
    assert response.status_code == 200, response.text
    assert 0.9 <= elapsed < 1.8
    result = response.json()
    assert not result["all_done"] and not result["all_terminal"] and len(result["items"]) == 2
    assert all(item["media"] is None for item in result["items"])
    assert slots.acquire(blocking=False)
    slots.release()


def test_batch_show_preserves_good_preview_next_to_failed_result(local, result_plan, monkeypatch):
    import json
    plan, _ = result_plan
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items.append({**items[0], "label": "two", "idempotency_key": str(uuid4())})
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    async def result(ctx, args, preview, plan=None):
        assert preview and plan is not None  # 묶음은 회마다 한 번 읽은 계획을 항목에 넘긴다
        done = args.item_index == 0
        return {"item_index": args.item_index, "item_state": "submitted", "queue_status": None,
                "generation_status": "done" if done else "failed", "media": {"data_base64": "jpeg"} if done else None,
                "presentation": {"stage": "completed" if done else "failed"}}
    monkeypatch.setattr(api, "_result_once", result)
    response = action(local, "show_results", {"plan_id": plan["id"], "item_indexes": [0, 1]})
    assert response.status_code == 200
    result = response.json()
    assert result["all_terminal"] and not result["all_done"]
    assert result["items"][0]["media"] and result["items"][1]["media"] is None


def test_batch_wait_rechecks_revoke_and_releases_slot(local, result_plan, monkeypatch):
    import threading
    plan, row = result_plan
    row["status"] = "running"
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def revoke(_):
        credential = store.client_for_secret(api.mcp.digest(local[1]["codex"]["secret"]))
        store.revoke(credential["id"], credential["owner_uid"], credential["account_email"])
    monkeypatch.setattr(api.asyncio, "sleep", revoke)
    response = action(local, "wait_results", {"plan_id": plan["id"], "item_indexes": [0], "wait_seconds": 1})
    assert response.status_code == 403
    assert slots.acquire(blocking=False)
    slots.release()


def _pending_batch(monkeypatch, count, checks):
    import threading
    from types import SimpleNamespace
    monkeypatch.setattr(api, "_result_wait_slots", threading.BoundedSemaphore(1))
    item = {"state": "submitted", "generation_id": None, "queue_status": None, "generation_status": "pending", "label": "x"}
    plan = {"id": "p", "title": "t", "workspace": {"scope": "personal"}, "items": [dict(item) for _ in range(count)]}
    monkeypatch.setattr(api.store, "get_plan", lambda client, plan_id: plan)
    monkeypatch.setattr(api, "_workspace", checks)
    monkeypatch.setattr(api, "_still_current", lambda ctx: None)
    async def connected():
        return False
    return SimpleNamespace(client={}, request=SimpleNamespace(is_disconnected=connected))


@pytest.mark.parametrize("count", [1, 8])
def test_batch_workspace_checks_are_constant_per_poll(monkeypatch, count):
    # Codex 리뷰 P2 ③ — 항목마다·2초마다 공간 확인(팀이면 공유 서버)을 다시 물었다(8개면 회당 17번). 회당 앞·뒤 두 번이면 된다
    seen = []
    ctx = _pending_batch(monkeypatch, count, lambda ctx, ws: seen.append(ws))
    polls = []
    class Stop(Exception):
        pass
    async def sleep(_):
        polls.append(len(seen))
        if len(polls) == 3:
            raise Stop()
    monkeypatch.setattr(api.asyncio, "sleep", sleep)
    with pytest.raises(Stop):
        asyncio.run(api._selected_results(ctx, api.WaitResultsIn(plan_id=uuid4(), item_indexes=list(range(count)), wait_seconds=25)))
    assert polls == [2, 4, 6]


def test_batch_permission_loss_discards_partial_results(monkeypatch):
    # 회의 끝 재확인에서 공간 권한이 사라졌으면 그 회에 모은 항목을 내보내지 않는다
    seen = []
    def checks(ctx, ws):
        seen.append(ws)
        if len(seen) == 2:
            raise HTTPException(403, "워크스페이스 권한을 확인할 수 없습니다.")
    ctx = _pending_batch(monkeypatch, 2, checks)
    with pytest.raises(HTTPException) as caught:
        asyncio.run(api._selected_results(ctx, api.WaitResultsIn(plan_id=uuid4(), item_indexes=[0, 1], wait_seconds=25)))
    assert caught.value.status_code == 403


@pytest.mark.parametrize("cancelled", [False, True])
def test_batch_disconnect_or_cancellation_releases_slot(monkeypatch, cancelled):
    import threading
    from types import SimpleNamespace
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(api, "_result_wait_slots", slots)
    async def authorized(*args):
        return {"items": [{}]}
    async def selected(*args, **kwargs):
        if cancelled:
            raise asyncio.CancelledError()
        return {"item_state": "submitted", "queue_status": None, "generation_status": "running"}
    async def disconnected():
        return True
    monkeypatch.setattr(api, "_authorized_plan", authorized)
    monkeypatch.setattr(api, "_result_once", selected)
    ctx = SimpleNamespace(request=SimpleNamespace(is_disconnected=disconnected))
    with pytest.raises(asyncio.CancelledError if cancelled else HTTPException) as error:
        asyncio.run(api._selected_results(ctx, api.WaitResultsIn(plan_id=uuid4(), item_indexes=[0])))
    if not cancelled:
        assert error.value.status_code == 499
    assert slots.acquire(blocking=False)
    slots.release()


@pytest.mark.parametrize("state", ["pending", "uncertain", "rejected"])
def test_batch_wait_stops_without_sleep_for_unsubmitted(local, monkeypatch, state):
    import json
    configure(local)
    plan = prepare(local)
    with db.get_connection() as conn:
        items = json.loads(conn.execute("SELECT items FROM mcp_generation_plan WHERE id=?", (plan["id"],)).fetchone()[0])
        items[0]["state"] = state
        conn.execute("UPDATE mcp_generation_plan SET items=? WHERE id=?", (json.dumps(items), plan["id"]))
    async def forbidden(*args):
        raise AssertionError("unsubmitted results must not sleep")
    monkeypatch.setattr(api.asyncio, "sleep", forbidden)
    response = action(local, "wait_results", {"plan_id": plan["id"], "item_indexes": [0]})
    assert response.status_code == 200
    assert response.json()["all_terminal"] and not response.json()["all_done"]


def test_generation_search_forwards_keyset_and_filters(local, monkeypatch):
    configure(local)
    calls = []
    def listing(request, background, **kwargs):
        calls.append(kwargs)
        return [{"id": "first", "sort_ts": 8.5, "assets": [{}, {}]}]
    monkeypatch.setattr(api.library, "list_generations", listing)
    args = {"kind": "generations", "limit": 1, "cursor_ts": 9.5, "cursor_id": "previous",
            "folder_path": "shot", "media_type": "video"}
    response = action(local, "read_context", args)
    assert response.status_code == 200
    assert response.json()["next_cursor"] == {"cursor_ts": 8.5, "cursor_id": "first"}
    assert response.json()["generations"][0]["asset_count"] == 2
    assert calls[0]["cursor_ts"] == 9.5 and calls[0]["cursor_id"] == "previous"
    assert calls[0]["folder_path"] == "shot" and calls[0]["media_type"] == "video"
    del args["cursor_id"]
    assert action(local, "read_context", args).status_code == 422


def test_reference_path_search_and_offset_follow_tree_order(local, tmp_path, monkeypatch):
    configure(local)
    root = tmp_path / "references"
    (root / "Matthew").mkdir(parents=True)
    for name in ("A_pose.png", "B_pose.png", "C_pose.png", "other.png"):
        (root / "Matthew" / name).write_bytes(b"fixture")
    monkeypatch.setattr(api.assets, "_owner_mounts", lambda owner: [{"name": "reference"}])
    monkeypatch.setattr(api.assets, "_mount_dir", lambda name, owner: root)
    monkeypatch.setattr(api.assets, "_auto_project_mounts", lambda *args: [])
    monkeypatch.setattr(api.assets.asset_watcher, "watch", lambda *args, **kwargs: None)
    args = {"kind": "references", "asset_project": "reference", "search": "mAtThEw POSE", "limit": 2}
    first = action(local, "read_context", args).json()
    assert [r["path"] for r in first["references"]] == ["Matthew/A_pose.png", "Matthew/B_pose.png"]
    assert first["next_offset"] == 2
    second = action(local, "read_context", {**args, "offset": first["next_offset"]}).json()
    assert [r["path"] for r in second["references"]] == ["Matthew/C_pose.png"]
    assert second["next_offset"] is None
    assert action(local, "read_context", {**args, "offset": 100000}).json()["references"] == []
    assert action(local, "read_context", {**args, "search": "A_pose"}).json()["references"][0]["name"] == "A_pose.png"


@pytest.mark.parametrize("args", [
    {"kind": "references", "offset": 0},
    {"kind": "generations", "asset_project": "x", "offset": 0},
    {"kind": "references", "asset_project": "x", "offset": -1},
    {"kind": "references", "asset_project": "x", "offset": 100001},
    {"kind": "references", "asset_project": "x", "offset": 0.5},
])
def test_reference_offset_rejects_invalid_input(local, args):
    configure(local)
    assert action(local, "read_context", args).status_code == 422


@pytest.mark.parametrize("timestamp", [None, "8.5", True, float("nan"), float("inf"), 10**400])
def test_generation_search_reports_unavailable_cursor(local, monkeypatch, timestamp):
    configure(local)
    monkeypatch.setattr(api, "_generations", lambda *args: [{"id": "last", "sort_ts": timestamp, "assets": []}])
    response = action(local, "read_context", {"kind": "generations", "limit": 1})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["next_cursor"] is None and result["pagination_unavailable"]
    assert "전체 검색이 끝난 것은 아닙니다" in result["note"]


@pytest.mark.parametrize("payload", [None, [], "private upstream body"])
def test_generation_results_reject_non_object_response(local, result_plan, monkeypatch, payload):
    plan, _ = result_plan
    monkeypatch.setattr(api.library, "get_generation", lambda *args: payload)
    for method, args in (("get_result", {"plan_id": plan["id"]}),
                         ("get_generation", {"generation_id": str(uuid4()), "workspace_scope": "personal"})):
        response = action(local, method, args)
        assert response.status_code == 502, response.text
        assert response.headers["X-MVHub-MCP-Error"] == "request_failed"
        assert "private upstream" not in response.text


@pytest.mark.parametrize("value", [0, 1.5, -1, True, "2", float("inf"), float("nan"), 10**400])
def test_estimate_plan_validates_money_and_does_not_execute(local, monkeypatch, value):
    configure(local, ["codex", "claude"])
    plan = prepare(local)
    async def estimate(model, params, prompt, timeout):
        assert model == "test_model" and params == {"seed": 3} and prompt == "hello"
        assert 0 < timeout <= 5
        return {"credits": value}
    async def forbidden(*args, **kwargs):
        raise AssertionError("estimate must not submit")
    monkeypatch.setattr(api.cli_bridge, "estimate_cost", estimate)
    monkeypatch.setattr(gen_requests, "create_gen_request", forbidden)
    response = action(local, "estimate_plan", {"plan_id": plan["id"]})
    assert response.status_code == 200, response.text
    expected = value if type(value) in (int, float) and value in (0, 1.5) else None
    assert response.json()["total_credits"] == expected and response.json()["is_estimate"]
    assert action(local, "get_plan", {"plan_id": plan["id"]}).json()["status"] == "planned"
    assert action(local, "estimate_plan", {"plan_id": plan["id"]}, "claude").status_code == 404


def test_estimate_timeout_does_not_cancel_shared_cost_follower(local, monkeypatch):
    from types import SimpleNamespace
    events = []
    async def authorized(*args):
        return {"items": [{"model": "test", "params": {}, "prompt": "hi"}]}
    monkeypatch.setattr(api, "_authorized_plan", authorized)
    monkeypatch.setattr(api, "_still_current", lambda *_: None)
    monkeypatch.setattr(api, "_ESTIMATE_BUDGET_SECONDS", 0.02)
    async def leader():
        await asyncio.sleep(0.06)
        events.append("completed")
        return {"credits": 3}
    async def estimate(*args, **kwargs):
        return await api.cli_bridge._single_flight("mcp-timeout-test", leader)
    monkeypatch.setattr(api.cli_bridge, "estimate_cost", estimate)
    async def run():
        follower = asyncio.create_task(estimate())
        result = await api._estimate_plan(SimpleNamespace(), str(uuid4()))
        assert result["total_credits"] is None
        assert await follower == {"credits": 3}
    asyncio.run(run())
    assert events == ["completed"]


@pytest.mark.parametrize("failure", [RuntimeError("catalog refresh is still running"), ValueError("private catalog content")])
def test_estimate_catalog_failures_are_unavailable(local, monkeypatch, failure):
    configure(local)
    plan = prepare(local)
    async def estimate(*args, **kwargs):
        raise failure
    monkeypatch.setattr(api.cli_bridge, "estimate_cost", estimate)
    response = action(local, "estimate_plan", {"plan_id": plan["id"]})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["total_credits"] is None
    assert result["items"] == [{"item_index": 0, "credits": None, "status": "unavailable"}]
    assert str(failure) not in response.text


def test_error_codes_preserve_existing_headers(local, monkeypatch):
    configure(local)
    async def unavailable(*args):
        raise HTTPException(503, "private upstream error", headers={"Retry-After": "5"})
    monkeypatch.setattr(api, "_read", unavailable)
    response = action(local, "read_context")
    assert response.headers["Retry-After"] == "5"
    assert response.headers["X-MVHub-MCP-Error"] == "request_failed"


@pytest.mark.parametrize("allowed", [True, False])
def test_sync_image_uses_authorized_file_without_stale_thumbnail_fallback(
        local, result_plan, tmp_path, monkeypatch, allowed):
    import base64
    import io
    from PIL import Image

    plan, row = result_plan
    location = "b" * 32
    row["assets"][0].update(file_path="asset-sync:" + location,
                            thumbnail_path="https://example.invalid/stale.jpg")
    root = tmp_path / "thumbs"
    root.mkdir()
    monkeypatch.setattr(api.thumbs, "THUMB_DIR", root)
    source = tmp_path / "authorized.png"
    Image.new("RGB", (16, 16), "blue").save(source)
    stale = root / "stale.jpg"
    Image.new("RGB", (16, 16), "red").save(stale)
    file_calls, resize_calls, fallback_calls = [], [], []

    def authorized_file(value, request):
        file_calls.append(value)
        assert value == location
        assert request.state.account["email"] == local[2]["email"]
        assert request.url.path == "/api/asset-sync/files/" + location
        if not allowed:
            raise HTTPException(403, "project access revoked")
        return api.FileResponse(source, media_type="image/png")

    monkeypatch.setattr(api.asset_sync, "get_file", authorized_file)
    original_thumb = api.thumbs.ensure_thumb

    def thumbnail(target, width):
        resize_calls.append((target, width))
        return original_thumb(target, width)

    monkeypatch.setattr(api.thumbs, "ensure_thumb", thumbnail)

    async def old_thumbnail(src, w):
        fallback_calls.append((src, w))
        return api.FileResponse(stale, media_type="image/jpeg")

    monkeypatch.setattr(api.library, "media_thumb", old_thumbnail)
    response = action(local, "get_result", {"plan_id": plan["id"]})
    assert response.status_code == 200
    result = response.json()
    assert file_calls == [location]
    assert fallback_calls == []
    if allowed:
        assert resize_calls == [(source, 1024)]
        raw = base64.b64decode(result["media"]["data_base64"], validate=True)
        with Image.open(io.BytesIO(raw)) as image:
            red, green, blue = image.convert("RGB").getpixel((0, 0))
        assert blue > 200 and red < 10
    else:
        assert result["media"] is None
        assert resize_calls == []


def test_batch_wait_transient_lookup_is_not_terminal_and_404_is_missing(monkeypatch):
    """조회가 잠깐 실패한 항목(502·503·504)은 끝이 아니다 · 404 는 끝이되 '결과 없음(missing)'(MV Agent 요리 설계 A2-4, 모든 연결 공통)."""
    from types import SimpleNamespace
    checks = []
    async def authorized(ctx, plan_id):
        checks.append(plan_id)
        return {"items": [{}, {}]}
    async def selected(ctx, args, preview=False, plan=None):
        raise HTTPException(503 if args.item_index == 0 else 404, "x")
    async def connected():
        return False
    monkeypatch.setattr(api, "_authorized_plan", authorized)
    monkeypatch.setattr(api, "_result_once", selected)
    ctx = SimpleNamespace(request=SimpleNamespace(is_disconnected=connected))
    both = asyncio.run(api._selected_results(ctx, api.WaitResultsIn(plan_id=uuid4(), item_indexes=[0, 1], wait_seconds=0)))
    transient, gone = both["items"]
    assert not both["all_terminal"] and not both["all_done"]
    assert transient["error"]["code"] == "request_failed" and "generation_status" not in transient
    assert gone["error"]["code"] == "not_found" and gone["generation_status"] == "missing"
    only_gone = asyncio.run(api._selected_results(ctx, api.WaitResultsIn(plan_id=uuid4(), item_indexes=[1], wait_seconds=0)))
    assert only_gone["all_terminal"] and not only_gone["all_done"]
    assert len(checks) == 4  # 회마다 앞뒤로 권한을 본다


def test_observed_at_is_strictly_increasing_decimal_text(monkeypatch):
    """스냅샷 순서 번호 — 같은 시각에 두 번 매겨도 다른 값, 10진 글자(JS 정수 정밀도 밖)."""
    monkeypatch.setattr(api.time, "time_ns", lambda: 1_800_000_000_000_000_000)
    first, second = api._observed(), api._observed()
    assert isinstance(first, str) and first.isdigit() and int(second) == int(first) + 1
