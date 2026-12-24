"""서로 다른 두 인증 계정의 실제 ASGI 요청과 /ws 큐를 함께 검사한다."""
import asyncio
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import db, deps, main, repo, ws
from app.routers import generation, projects, share
from app.services import auth


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "hub.db"))
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    for mod in (main, deps, projects, generation):
        monkeypatch.setattr(mod, "AUTH_ENABLED", True)
    monkeypatch.setattr(share, "MEDIA_PRESERVATION_ENABLED", False)
    monkeypatch.setattr(main, "manager", ws.ConnectionManager())
    monkeypatch.setattr(ws, "_NOTIFY_DEBOUNCE", 0.005)
    headers = []
    for email in ("a@example.test", "b@example.test"):
        repo.register(email, uuid4().hex)
        repo.set_account_status(email, "approved")
        stamp = repo.get_account(email)["password_changed_at"]
        headers.append({"Authorization": "Bearer " + auth.make_token(email, pwd_stamp=stamp)})
    repo.create_local_generation({"model": "test", "prompt": "fixture"}, "me", generation_id="g")
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name,kind) VALUES('p','Project','team')")
        conn.execute("UPDATE generation SET status='done', project_id='p', creator_uid='acct:a@example.test'")

    @asynccontextmanager
    async def isolated_lifespan(app):
        yield

    monkeypatch.setattr(main.app.router, "lifespan_context", isolated_lifespan)
    with TestClient(main.app, base_url="http://127.0.0.1", client=("127.0.0.1", 4000)) as client:
        with client.websocket_connect("/ws", headers=headers[1]) as other:
            async def flush():
                task = main.manager._pending_notify
                if task:
                    await asyncio.wait_for(task, 2)
                await main.manager.broadcast_all({"type": "end"})

            def call(method, path, body=None, expected=None, *, failure=False):
                response = client.request(method, "/api/" + path, headers=headers[0], json=body)
                assert (response.status_code >= 400) == failure, (path, response.status_code, response.text[:140])
                client.portal.call(flush)
                messages = list(iter(other.receive_json, {"type": "end"}))
                if main.AUTH_ENABLED:
                    assert not any(m["type"] == "synced" for m in messages)
                assert [m for m in messages if m["type"] in ws.TEAM_EVENTS] == (
                    [{"type": expected}] if expected else []
                ), (path, messages)
                return response.json()

            yield call
    db.flush_pool()


def test_two_authenticated_accounts(server):
    path = "generations/g/"
    server("POST", path + "comments", {"text": "unshared"})
    for operation in ("publish", "hold", "unhold", "finalize"):
        server("POST", path + operation, {}, "team_changed")
        server("POST", path + operation, {})
    server("POST", path + "unpublish", {}, failure=True)
    server("POST", path + "unfinalize", {}, "team_changed")
    server("PATCH", "projects/p", {"name": "Renamed"}, "team_changed")
    server("PATCH", "projects/p", {"name": "Renamed"})
    server("PUT", path + "comment", {"comment": "public"}, "team_changed")
    server("PUT", path + "comment", {"comment": "public"})
    member = {"creator_uid": "acct:b@example.test", "project_roles": ["creator"]}
    server("PATCH", "projects/p/members", member, "team_changed")
    server("PATCH", "projects/p/members", member)
    server("PATCH", "projects/p/members", {**member, "project_roles": ["supervisor"], "expected_roles": []}, failure=True)
    server("DELETE", "projects/p/members/acct:b@example.test?expected_roles=supervisor", failure=True)
    server("DELETE", "projects/p/members/acct:b@example.test", expected="team_changed")
    server("DELETE", "projects/p/members/acct:b@example.test")
    server("PUT", path + "color", {"color": "red"})
    server("PUT", path + "tags", {"tags": ["tag"]})
    server("POST", "generations/comment-counts", {"gen_ids": ["g"]})
    server("POST", path + "comments/read", {})
    private = repo.add_generation_comment("g", "acct:a@example.test", "private", is_private=True)
    server("PUT", "generation-comments/" + private, {"text": "private edit"})
    server("DELETE", "generation-comments/" + private)
    public = "team_comments_changed"
    cid = server("POST", path + "comments", {"text": "one"}, public)["id"]
    comment = "generation-comments/" + cid
    server("PUT", comment, {"text": "two"}, public)
    server("PUT", comment, {"text": "two"})
    server("DELETE", comment, expected=public)
    server("DELETE", comment)
    data = {"id": str(uuid4()), "text": "v2"}
    server("POST", path + "comments-v2", data, public)
    server("POST", path + "comments-v2", data)
    server("POST", path + "unpublish", {}, "team_changed")
    server("POST", path + "unpublish", {})


def test_resolve_usage_notifies_only_on_change(server):
    server("POST", "generations/g/publish", {}, "team_changed")
    scope = {"device_id": "a" * 32, "resolve_project_id": "r"}
    path = "share/resolve-usage"
    rejected = server("POST", path + "/state", {"device_id": "invalid-device", "resolve_project_ids": ["r"]}, failure=True)
    assert "invalid-device" not in str(rejected)
    state = server("POST", path + "/state", {"device_id": scope["device_id"], "resolve_project_ids": ["r"]})
    report = {**scope, "db_generation": state["db_generation"], "project_id": "p", "seq": 1, "generation_ids": ["g"]}
    server("POST", path, report, "team_changed")
    server("POST", path, report)
    server("POST", path, {**report, "seq": 2})
    server("POST", path, {**report, "seq": 3, "generation_ids": []}, "team_changed")


def test_receipt_rollback_replay_and_move(server, monkeypatch):
    from app.repo import share_commands as receipts
    state = server("GET", "share/command-state/g")
    command = dict(operation_id="publish-1", target_id="g", command_kind="publish", parameters={},
                   workspace_scope=state["workspace_scope"] or "unknown", workspace_id=state["workspace_id"],
                   expected_revision=state["share_revision"])
    with monkeypatch.context() as patch:
        def fail_receipt(*args):
            raise RuntimeError("receipt failure")

        patch.setattr(receipts, "complete", fail_receipt)
        with pytest.raises(RuntimeError, match="receipt failure"):
            server("POST", "share/commands", command)
    assert not repo.get_generation("g")["shared"]
    assert not server("POST", "share/commands", command, "team_changed")["replayed"]
    assert server("POST", "share/commands", command)["replayed"]
    changes = set()
    repo.assign_to_project(["g"], "p", changes=changes)
    assert not changes
    repo.assign_to_project(["g"], "p", folder_path="sub", changes=changes)
    assert changes == {"team_changed"}
    changes.clear()
    repo.assign_to_project(["g"], "p", folder_path="sub", changes=changes)
    assert not changes


def test_auth_off_does_not_promote_local_changes(server, monkeypatch):
    for mod in (main, deps, generation, projects):
        monkeypatch.setattr(mod, "AUTH_ENABLED", False)
    server("POST", "generations/g/publish", {})
    server("POST", "generations/g/comments", {"text": "private", "private": True})


def test_domain_burst():
    async def scenario():
        manager = ws.ConnectionManager()
        sent = []

        async def capture(message):
            sent.append(message)

        manager.broadcast_all = capture
        for _ in range(20):
            for event in ws.TEAM_EVENTS:
                manager.notify_domain(event, ("client", "mutation"))
        await manager._pending_notify
        assert sent == [{"type": event} for event in ws.TEAM_EVENTS]

    asyncio.run(scenario())


def test_bundle_overlay_and_enrollment(server):
    from app.repo.identity import ensure_worker
    with db.get_connection() as conn:
        ensure_worker(conn, "person", "Person", "team")
    item = {"generation": {"id": "job", "creator_uid": "person", "project_id": "p"}}
    changes = set()
    repo.import_bundle_item(item, "me", "person", changes=changes)
    assert changes == {"team_changed"}
    changes.clear()
    item["comments"] = [{"id": "c", "text": "text", "author": "person"}]
    assert repo.import_bundle_item(item, "me", "person", changes=changes) == "unchanged"
    assert changes == {"team_comments_changed"}
    changes.clear()
    repo.import_bundle_item(item, "me", "person", changes=changes)
    assert not changes
    with db.get_connection() as conn:
        conn.execute("UPDATE account SET creator_uid='person' WHERE email='a@example.test'")
        conn.execute("UPDATE project SET workspace_scope='team', workspace_id='w' WHERE id='p'")
    notes = {}
    status = {"workspaces": [{"id": "w", "name": "Workspace"}]}
    repo.record_account_status("a@example.test", status, notes=notes)
    assert notes == {"member_added": True}
    notes.clear()
    status["workspaces"][0]["credits"] = 12
    assert repo.record_account_status("a@example.test", status, notes=notes)
    assert not notes
