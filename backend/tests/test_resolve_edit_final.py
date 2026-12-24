"""임시 DB의 서버와 인증을 끈 작업자 허브 사이에서만 편집 저장을 시험한다."""
import asyncio
import json
import subprocess
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from fastapi import BackgroundTasks, HTTPException

from app import db, deps, rbac, repo
from app.mutation_notify import notification_domains
from app.routers import _proxy, library, manage, resolve_integration as edit, share
from app.services import resolve_bridge, resolve_edit_worker as worker, resolve_status_runner as runner
from app.services import share_commands, share_state_reconciler, shared_connection
from tests.test_resolve_usage import project_with_clips


def timeline(ident, video, audio=()):
    return SimpleNamespace(GetUniqueId=lambda: ident, GetName=lambda: "TL-" + ident,
                           GetTrackCount=lambda kind: 1, GetIsTrackEnabled=lambda kind, index: True,
                           GetItemListInTrack=lambda kind, index: video if kind == "video" else audio)


def clip_item(clip, enabled=True):
    return SimpleNamespace(GetMediaPoolItem=lambda: clip, GetClipEnabled=lambda: enabled)


@pytest.fixture
def scene(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "isolated.db"))
    db.init_db()
    repo.ensure_default_worker()
    resolve, project, folder = project_with_clips(11)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name,kind) VALUES('p','Test','team')")
        for n, clip in enumerate(folder.clips):
            gid = f"g{n}"
            clip.path = f"shot{n}.mp4"
            clip.usage = "1"
            if n >= 9:
                continue
            clip.SetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY,
                                       resolve_bridge.mvhub_clip_metadata(gid, "p", f"job{n}"))
            conn.execute("INSERT INTO generation(id,worker_id,prompt,status,created_at,project_id,folder_path,"
                         "job_id,is_final,is_held) VALUES(?,'me','test',?,'2026-01-01','p',?,?,?,?)",
                         (gid, "queued" if n == 8 else "done", "A/010" if n == 4 else "A/01/c1",
                          f"job{n}", int(n == 7), int(n == 6)))
            if n != 5:
                conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES(?,?,'me')", ("s" + gid, gid))
    clips = folder.clips
    clips[10].GetClipProperty = lambda key: {"Type": "Compound", "Usage": "1"}.get(key, "")
    video = [clip_item(clips[n]) for n in (0, 4, 5, 6, 7, 8, 9, 10)] + [clip_item(clips[1], False)]
    a = timeline("a", video, [clip_item(clips[0])])
    b = timeline("b", [clip_item(clips[2])])
    project.GetTimelineCount = lambda: 2
    project.GetTimelineByIndex = lambda index: [a, b][index - 1]
    project.GetCurrentTimeline = lambda: b
    monkeypatch.setattr(edit, "_require_local_resolve", lambda req: None)
    gate = Mock()
    monkeypatch.setattr(edit, "read_edit_timeline", lambda tid: worker.read_timeline(lambda: resolve, tid, gate))
    monkeypatch.setattr(share, "MEDIA_PRESERVATION_ENABLED", False)
    monkeypatch.setattr(share, "_touch_telemetry", Mock())
    monkeypatch.setattr(share, "journal_audit_event", Mock())
    monkeypatch.setattr(share, "kick_share_state_reconciler", Mock())
    monkeypatch.setattr(manage, "_SAVE_PROGRESS", {})
    monkeypatch.setattr(manage.project_folders, "render_root_state", lambda pid: {"render_path": str(tmp_path)})
    return SimpleNamespace(project=project, video=video, gate=gate, request=SimpleNamespace(state=SimpleNamespace(account=None)),
                           body=edit.EditPreviewIn(project_id="p", folder_path="A/01", timeline_id="a"))


def preview(scene):
    return edit.preview_edit_final(scene.body, scene.request)


def save_edit(scene, view, keys, **changes):
    args = {**scene.body.model_dump(), "resolve_project_id": view["resolve_project_id"],
            "timeline_id": view["timeline_id"], "preview": view["preview"], "keys": keys,
            "proofs": {i["key"]: i["proof"] for i in view["items"]}, **changes}
    return edit.save_edit_final(edit.EditFinalIn(**args), scene.request, BackgroundTasks())


def execute(scene, view, keys, **changes):
    return save_edit(scene, view, keys, **changes)["results"]


def test_scope_compound_disabled_unknown_and_existing_final(scene):
    view = preview(scene)
    assert [(i["key"], i["compound"]) for i in view["items"]] == [("job0", False), ("job3", True)]
    assert [view[k] for k in ("already", "outside", "excluded", "unknown")] == [1, 1, 3, 0]  # shot9는 허브 표식 없는 일반 파일
    assert execute(scene, view, ["job0", "job0", "job1", "job2", "job4"])[0]["status"] == "changed"
    assert repo.get_generation("g0")["is_final"]
    assert all(not repo.get_generation(f"g{n}")["is_final"] for n in [1, 2, 3, 4, 5, 6, 8])
    assert not repo.get_generation("g5")["shared"] and repo.get_generation("g6")["is_held"]
    assert repo.get_generation("g7")["is_final"]
    assert execute(scene, preview(scene), ["job3"]) == [{"key": "job3", "status": "changed"}]
    assert repo.get_generation("g3")["is_final"]


@pytest.mark.parametrize("change", ["disabled", "compound", "folder", "timeline", "project", "render", "account"])
def test_preview_cannot_follow_changes(scene, change, monkeypatch):
    view = preview(scene)
    if change == "disabled":
        scene.video[0].GetClipEnabled = lambda: False
        scene.project.GetTimelineByIndex(1).GetItemListInTrack = lambda kind, index: scene.video if kind == "video" else []
    if change == "compound":
        scene.video.pop(0)
        scene.project.GetTimelineByIndex(1).GetItemListInTrack = lambda kind, index: scene.video if kind == "video" else []
    if change == "project":
        scene.project.unique_id = "changed"
    if change == "render":
        scene.project.IsRenderingInProgress = lambda: True
    if change == "account":
        monkeypatch.setattr(edit.active_account, "account_epoch", lambda: -99)
    if change in {"disabled", "compound"}:
        assert execute(scene, view, ["job0"])[0]["status"] == "skipped"
    else:
        args = {"folder_path": "A"} if change == "folder" else {"timeline_id": "b"} if change == "timeline" else {}
        with pytest.raises(HTTPException) as error:
            execute(scene, view, ["job0"], **args)
        assert error.value.status_code == 409
    assert not repo.get_generation("g0")["is_final"]


def test_long_timeline_releases_gate_and_stops_on_contention(scene):
    scene.video.extend([scene.video[0]] * 500)
    assert preview(scene)["items"]
    assert scene.gate.acquire.call_count == scene.gate.release.call_count >= 6
    scene.gate.acquire.side_effect = [True, False]
    with pytest.raises(HTTPException, match="다른 작업"):
        preview(scene)
    assert scene.gate.acquire.call_count == scene.gate.release.call_count + 1


def test_read_worker_uses_isolated_job_and_never_imports(monkeypatch):
    child = Mock(return_value=subprocess.CompletedProcess([], 0, worker.RESULT_PREFIX + '{"timeline_id":"a"}'))
    monkeypatch.setattr(runner, "resolve_compatible_interpreter", lambda: ("fake", ""))
    monkeypatch.setattr(runner, "run_in_job", child)
    assert runner.read_edit_timeline("a")["timeline_id"] == "a"
    assert child.call_args.args[0] == ["fake", "-m", "app.services.resolve_edit_worker"]
    assert child.call_args.kwargs["timeout"] > 3 and child.call_args.kwargs["kill_on_close"]
    assert child.call_args.kwargs["timeout"] == 30
    child.side_effect = subprocess.TimeoutExpired("fake", 60)
    assert "늦습니다" in runner.read_edit_timeline("a")["error"]
    monkeypatch.setattr(runner, "resolve_compatible_interpreter", lambda: (None, ""))
    assert "연결" in runner.read_edit_timeline("a")["error"]


def as_role(scene, monkeypatch, role, delegated):
    account = {"email": "test@example.invalid", "creator_uid": "tester",
               "global_role": role if role in ("admin", "product_manager", "production_director") else "member"}
    with db.get_connection() as conn:
        conn.execute("INSERT INTO account(email,creator_uid,global_role,password_hash,status) "
                     "VALUES(:email,:creator_uid,:global_role,'test','approved')", account)
        if role in rbac.PROJECT_ROLES:
            conn.execute("INSERT INTO project_member VALUES('p','tester',?)", (role,))
    server = SimpleNamespace(state=SimpleNamespace(account=account))
    scene.server = server
    if not delegated:
        scene.request = server
    monkeypatch.setattr(deps, "AUTH_ENABLED", not delegated)
    monkeypatch.setattr(manage, "AUTH_ENABLED", not delegated)
    monkeypatch.setattr(_proxy, "proxying", lambda: delegated)
    monkeypatch.setattr(_proxy, "base_url", lambda: "https://test.invalid")
    monkeypatch.setattr(_proxy, "token", lambda: "fake")
    monkeypatch.setattr(shared_connection, "stored_connection", _proxy._connection_pair)
    scene.sent = []

    def send(method, path, params=None, body=None, **kwargs):
        with patch.object(_proxy, "proxying", return_value=False), patch.object(deps, "AUTH_ENABLED", True), patch.object(manage, "AUTH_ENABLED", True):
            if path == "/api/share/edit-finals":
                return share.edit_finals(request=server, **params)
            if path == "/api/share/capabilities":
                return share.share_capabilities()
            if path == "/api/manage/save-finals/targets":
                return manage.save_finals_targets(request=server, **params)
            if path == "/api/generations/batch":
                return library.get_generations_batch(library.GenerationBatchIn(**body), server)
            if path.startswith("/api/share/command-state/"):
                return share.share_command_state(path.split("/")[-1], server)
            if path == "/api/share/commands":
                scene.sent.append(body)
                response = share.share_command(share.ShareCommandIn(**body), server)
                if getattr(scene, "lost", False):
                    raise HTTPException(503, "lost")
                return response
            if path.startswith("/api/generations/") and method == "GET":
                return repo.get_generation(path.split("/")[-1])
            raise AssertionError((method, path))
    monkeypatch.setattr(_proxy, "proxy_json", send)
    monkeypatch.setattr(_proxy, "raw_request", lambda method, url, **kw: (200, send(method, url.removeprefix("https://test.invalid"), **kw)))
    monkeypatch.setattr(_proxy, "stream_download", Mock(side_effect=AssertionError("unexpected download")))


def denied(action):
    with pytest.raises(HTTPException) as e:
        action()
    assert e.value.status_code == 403


@pytest.mark.parametrize("delegated", [False, True])
@pytest.mark.parametrize("role", ["admin", "supervisor", "creator", "project_manager", "outsider", "product_manager", "production_director"])
def test_roles_at_both_ends(scene, monkeypatch, role, delegated):
    as_role(scene, monkeypatch, role, delegated)
    req = scene.request
    can_final = role in (*rbac.PROJECT_ROLES, "admin", "product_manager", "production_director")
    manager = role in ("admin", "product_manager")  # 프로젝트 역할로는 관리 저장을 못 한다(Jay 2026-12-22)
    reviewer = role in ("admin", "supervisor", "project_manager")
    can_edit = reviewer or role in ("product_manager", "production_director")
    if can_final:
        perms = manage.save_finals_status("p", req)["permissions"]
        assert perms == {"final": True, "edit": can_edit, "manage": manager}
        if can_edit:
            assert execute(scene, preview(scene), ["job0"])[0]["status"] == "changed"
        else:
            denied(lambda: preview(scene))
        if delegated:
            assert [c["command_kind"] for c in scene.sent] == (["edit_finalize"] if can_edit else [])
        assert asyncio.run(manage.save_finals("p", req, "A/010", "final"))["errors"] == []
        run = manage._progress_start("p", "final")
        assert asyncio.run(manage.save_finals_progress("p", req))["progress"]["run"] == run["run"]
        assert asyncio.run(manage.save_finals_cancel("p", manage.SaveFinalsCancelIn(run=run["run"]), req))["ok"]
    else:
        denied(lambda: preview(scene))
        denied(lambda: asyncio.run(manage.save_finals("p", req)))
    if not manager:
        for kind in (["shared"] if can_edit else ["shared", "all", "update"]):
            denied(lambda: asyncio.run(manage.save_finals("p", req, kind=kind)))
        if can_edit:
            assert manage.save_finals_compare("p", req)["final_only"]
        else:
            denied(lambda: manage.save_finals_compare("p", req))
        denied(lambda: asyncio.run(manage.save_finals_mirror("p", manage.MirrorIn(confirm=[]), req)))
        for kind in (["shared", "mirror"] if can_edit else ["shared", "all", "update", "mirror"]):
            run = manage._progress_start("p", kind)
            denied(lambda: asyncio.run(manage.save_finals_progress("p", req)))
            denied(lambda: asyncio.run(manage.save_finals_cancel("p", manage.SaveFinalsCancelIn(run=run["run"]), req)))
            assert not run["cancelled"]
    with patch.object(_proxy, "proxying", return_value=False), patch.object(deps, "AUTH_ENABLED", True), patch.object(manage, "AUTH_ENABLED", True):
        if not reviewer:
            denied(lambda: share.finalize("g3", scene.server, BackgroundTasks()))
        if not can_final:
            denied(lambda: manage.save_finals_content("g7", scene.server))


def test_save_checks_membership_after_waiting_for_previous_run(scene, monkeypatch):
    as_role(scene, monkeypatch, "creator", False)

    async def wait_then_revoke():
        async with manage._save_finals_lock("p"):
            task = asyncio.create_task(manage.save_finals("p", scene.request, kind="final"))
            while manage._SAVE_FINALS_LOCKS["p"][1] == 1:
                if task.done():
                    await task
                    pytest.fail("잠금을 기다리지 않음")
                await asyncio.sleep(0.01)
            with db.get_connection() as conn:
                conn.execute("DELETE FROM project_member WHERE project_id='p'")
        await task

    denied(lambda: asyncio.run(wait_then_revoke()))
    assert not manage._SAVE_PROGRESS


def command():
    state = share.share_capabilities()
    row = repo.get_generation("g0")
    return share.ShareCommandIn(**share_commands.build_command("edit-test", "job0", "edit_finalize",
        {**row, "db_generation": state["db_generation"]}, {"project_id": "p", "folder_path": "A/01/c1"}))


@pytest.mark.parametrize("change", ["role", "folder", "unshare", "held", "deleted", "status", "project", "revision"])
def test_server_transaction_rechecks_scope_and_state(scene, monkeypatch, change):
    as_role(scene, monkeypatch, "supervisor", False)
    cmd = command()
    sql = {"role": "DELETE FROM project_member", "folder": "UPDATE generation SET folder_path='A/01/c2'",
           "unshare": "DELETE FROM share", "held": "UPDATE generation SET is_held=1",
           "deleted": "UPDATE generation SET deleted_at='now'", "status": "UPDATE generation SET status='queued'",
           "project": "UPDATE generation SET project_id=NULL", "revision": "UPDATE generation SET share_revision=share_revision+1"}
    with db.get_connection() as conn:
        conn.execute(sql[change])
        if change != "revision":
            cmd.expected_revision = conn.execute("SELECT share_revision FROM generation WHERE id='g0'").fetchone()[0]
    with pytest.raises(HTTPException) as error:
        share.share_command(cmd, scene.request)
    assert error.value.status_code in (403, 409)
    with db.get_connection() as conn:
        assert not conn.execute("SELECT is_final FROM generation WHERE id='g0'").fetchone()[0]
        assert not conn.execute("SELECT * FROM share_command_receipt").fetchone()


def test_lost_response_replays_only_exact_edit_command(scene, monkeypatch):
    as_role(scene, monkeypatch, "supervisor", True)
    scene.lost = True
    assert execute(scene, preview(scene), ["job0"])[0]["status"] == "unknown"
    with db.get_connection() as conn:
        intent = dict(conn.execute("SELECT * FROM share_state_intent").fetchone())
        conn.execute("UPDATE generation SET is_final=0,is_held=1 WHERE id='g0'")
    scene.lost = False
    assert intent["operation_kind"] == "edit_finalize" and not intent["desired_held"]
    monkeypatch.setattr(share_state_reconciler, "_proxy", _proxy)
    monkeypatch.setattr(share_state_reconciler, "touch_generation_telemetry", Mock())
    claimed, = repo.claim_due_share_state_intents("claim")
    outcome = asyncio.run(share_state_reconciler._process_claimed_intent(
        claimed, "claim", _proxy.base_url(), "fake", repo.get_generation("g0")))
    assert outcome == "superseded"
    saved = repo.get_share_state_intent(intent["intent_id"])
    assert json.loads(saved["remote_result_json"])["is_final"]
    assert repo.get_generation("g0")["is_held"]
    assert scene.sent[0] == scene.sent[1] == json.loads(intent["remote_command_json"])
    assert scene.sent[1]["command_kind"] == "edit_finalize"
    assert not repo.get_generation("g0")["is_final"]


def test_old_server_has_no_fallback(scene, monkeypatch):
    as_role(scene, monkeypatch, "supervisor", True)
    view = preview(scene)
    monkeypatch.setattr(_proxy, "proxy_json", Mock(return_value={"share_command": 1, "receipt_replay": True}))
    with pytest.raises(HTTPException, match="공유 서버 업데이트"):
        execute(scene, view, ["job0"])
    assert _proxy.proxy_json.call_count == 1
    with db.get_connection() as conn:
        assert not conn.execute("SELECT * FROM share_state_intent").fetchone()


def test_final_content_only_and_already_final_unchanged(scene, tmp_path, monkeypatch):
    as_role(scene, monkeypatch, "supervisor", False)
    monkeypatch.setattr(manage, "MEDIA_DIR", tmp_path)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1, final_by='first', final_at='then' WHERE id='g0'")
        for gid in ("g0", "g3"):
            conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES(?,?,'video','/media/file.mp4')", (gid, gid))
    (tmp_path / "file.mp4").write_bytes(b"test")
    manage.repo_manage.list_tasks("p", include_archived=True)
    receipt = share.share_command(command(), scene.request)["receipt"]
    assert not receipt["changed"] and (receipt["final_by"], receipt["final_at"]) == ("first", "then")
    assert manage.save_finals_content("g0", scene.request).path == tmp_path / "file.mp4"
    with pytest.raises(HTTPException) as e:
        manage.save_finals_content("g3", scene.request)
    assert e.value.status_code == 404


def test_preview_is_read_only_for_other_windows():
    assert notification_domains("POST", "/api/resolve/edit-final/preview", 200) == ()
    assert notification_domains("POST", "/api/resolve/edit-final", 200) == ("library",)


def test_legacy_worker_refuses_member_even_when_local_auth_is_off(scene, monkeypatch):
    as_role(scene, monkeypatch, "creator", True)

    def legacy(method, path, **kwargs):
        return {"/api/manage/save-finals/targets": {"targets": []},
                "/api/auth/me": {"global_role": "member", "creator_uid": "tester"},
                "/api/projects/p/members": [{"uid": "tester", "roles": ["creator"]}]}[path]

    monkeypatch.setattr(_proxy, "proxy_json", legacy)
    denied(lambda: asyncio.run(manage.save_finals("p", scene.request)))


@pytest.mark.parametrize("change", ["role", "folder", "server", "unshared", "held", "deleted"])
def test_delegated_change_after_preview_never_promotes(scene, monkeypatch, change):
    as_role(scene, monkeypatch, "supervisor", True)
    view = preview(scene)
    if change == "server":
        monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("https://other.invalid", "fake"))
    else:
        sql = {"role": "DELETE FROM project_member", "folder": "UPDATE generation SET folder_path='A/01/c2'",
               "unshared": "DELETE FROM share", "held": "UPDATE generation SET is_held=1",
               "deleted": "UPDATE generation SET deleted_at='now'"}
        with db.get_connection() as conn:
            conn.execute(sql[change])
    if change in {"server", "role"}:
        with pytest.raises(HTTPException) as e:
            execute(scene, view, ["job0"])
        assert e.value.status_code == (403 if change == "role" else 409)
    else:
        assert execute(scene, view, ["job0"])[0]["status"] == "skipped"
    assert scene.sent == []


def export_files(scene, tmp_path, monkeypatch, ids):
    render = tmp_path / "Render"
    render.mkdir()
    (render / "A" / "01" / "c1").mkdir(parents=True)
    (render / "A" / "010").mkdir()
    monkeypatch.setattr(manage.project_folders, "render_root_state", lambda pid: {"render_path": str(render)})
    monkeypatch.setattr(manage, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(manage.file_stamp, "stamp_file", Mock(return_value=True))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g4'")
        for gid in ids:
            (tmp_path / (gid + ".mp4")).write_bytes(gid.encode())
            conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES(?,?,'video',?)",
                         (gid, gid, "/media/" + gid + ".mp4"))
    manage.repo_manage.list_tasks("p", include_archived=True)

    def download(path, dest):
        with patch.object(_proxy, "proxying", return_value=False), patch.object(deps, "AUTH_ENABLED", True), patch.object(manage, "AUTH_ENABLED", True):
            response = manage.save_finals_content(path.split("/")[-1], scene.server)
            dest.write_bytes(response.path.read_bytes())

    monkeypatch.setattr(_proxy, "stream_download", download)
    return render


@pytest.mark.parametrize("delegated", [True, False])
def test_member_exports_only_selected_final_bytes(scene, tmp_path, monkeypatch, delegated):
    as_role(scene, monkeypatch, "creator", delegated)
    render = export_files(scene, tmp_path, monkeypatch, ("g0", "g4", "g7"))
    out = asyncio.run(manage.save_finals("p", scene.request, "A/01", "final"))
    assert (out["saved"], out["errors"]) == (1, [])
    assert [f.read_bytes() for f in render.rglob("*.mp4")] == [b"g7"]


@pytest.mark.parametrize("delegated", [True, False])
def test_edit_export_cannot_follow_reused_job(scene, tmp_path, monkeypatch, delegated):
    as_role(scene, monkeypatch, "production_director", delegated)
    render = export_files(scene, tmp_path, monkeypatch, ("g0", "g1", "g3"))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET job_id='job0' WHERE id='g1'")
    keys = ["job0", "job3"]
    marked = save_edit(scene, preview(scene), keys)
    assert [r["status"] for r in marked["results"]] == ["changed", "changed"]
    session = marked["edit_session"]
    assert "test@example.invalid" not in session and "test.invalid" not in session and "fake" not in session
    with db.get_connection() as conn:
        assert conn.execute("SELECT sum(is_final) FROM generation WHERE job_id='job0'").fetchone()[0] == 1
        conn.execute("UPDATE generation SET is_final=1-is_final WHERE job_id='job0'")
    selection = manage.SaveFinalsSelection(keys=keys, edit_session=session)
    result = asyncio.run(manage.save_finals("p", scene.request, "A/01", body=selection))
    assert [path.read_bytes() for path in render.rglob("*.mp4")] == [b"g3"]
    assert result["saved"] == 1


@pytest.mark.parametrize("delegated", [True, False])
def test_selected_edit_export_http(scene, tmp_path, monkeypatch, delegated):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    as_role(scene, monkeypatch, "production_director", delegated)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name,kind) VALUES('other','Other','team')")
        conn.execute("UPDATE generation SET project_id='other', is_final=1 WHERE id='g2'")
        conn.execute("UPDATE generation SET is_final=1, job_id=NULL WHERE id='g1'")
    render = export_files(scene, tmp_path, monkeypatch, ("g0", "g1", "g2", "g3", "g4", "g7"))
    app = FastAPI()
    app.include_router(edit.router)
    app.include_router(manage.router)

    @app.middleware("http")
    async def signed_in(request, call_next):
        request.state.account = scene.request.state.account
        return await call_next(request)

    path = "/api/manage/save-finals"
    params = {"project_id": "p", "folder_path": "A/01"}
    with TestClient(app) as client:
        view = preview(scene)
        marked = client.post("/api/resolve/edit-final", json={
            **scene.body.model_dump(), "resolve_project_id": view["resolve_project_id"],
            "preview": view["preview"], "keys": ["job0"], "proofs": {i["key"]: i["proof"] for i in view["items"]}})
        assert marked.status_code == 200, marked.text
        assert marked.json()["results"] == [{"key": "job0", "status": "changed"}]
        session = marked.json()["edit_session"]
        assert not list(render.rglob("*.mp4"))  # 옛 앱의 표시만 하는 요청
        for kind in ("shared", "all"):
            assert client.post(path, params={**params, "kind": kind}, json={"keys": []}).status_code == 400
        assert client.post(path, params=params, json={}).status_code == 422
        assert client.post(path, params=params, json={"keys": []}).json() == {
            "saved": 0, "skipped": 0, "errors": [], "cancelled": False}
        assert manage._SAVE_PROGRESS["p"]["total"] == 0
        selection = {"keys": ["job0", "job0", "g1", "job2", "job3", "job4"], "edit_session": session}
        with patch.object(manage.active_account, "account_epoch", return_value=-1):
            assert client.post(path, params=params, json=selection).status_code == 409
        assert client.post(path, params=params, json={**selection, "edit_session": session + " "}).status_code == 409
        assert not list(render.rglob("*.mp4"))
        result = client.post(path, params=params, json=selection)
        assert result.json() == {"saved": 1, "skipped": 0, "errors": [], "cancelled": False}
        assert manage._SAVE_PROGRESS["p"]["total"] == 1
        assert [f.read_bytes() for f in render.rglob("*.mp4")] == [b"g0"]  # g1은 이번 지정에 없는 최종
        assert client.post(path, params=params, json={"keys": ["g0"]}).json()["skipped"] == 1
        assert client.post(path, params=params, json={"keys": ["g1"]}).json()["saved"] == 1
        assert client.post(path, params=params).json() == {
            "saved": 1, "skipped": 2, "errors": [], "cancelled": False}
        assert sorted(f.read_bytes() for f in render.rglob("*.mp4")) == [b"g0", b"g1", b"g7"]


@pytest.mark.parametrize("state", [{"render_path": ""}, {"render_path": "fake", "error": "접근 오류"}])
def test_no_mark_without_render(scene, monkeypatch, state):
    view = preview(scene)
    monkeypatch.setattr(manage.project_folders, "render_root_state", lambda pid: state)
    with pytest.raises(HTTPException) as error:
        execute(scene, view, ["job0"])
    assert error.value.status_code == 400
    assert not repo.get_generation("g0")["is_final"]


def test_switch_during_selected_direct_copy(scene, tmp_path, monkeypatch):
    as_role(scene, monkeypatch, "production_director", False)
    render = export_files(scene, tmp_path, monkeypatch, ("g0",))
    marked = save_edit(scene, preview(scene), ["job0"])
    body = manage.SaveFinalsSelection(keys=["job0"], edit_session=marked["edit_session"])

    def switch(*args):
        monkeypatch.setattr(manage.active_account, "account_epoch", lambda: -1)
        return True

    monkeypatch.setattr(manage.file_stamp, "stamp_file", switch)
    result = asyncio.run(manage.save_finals("p", scene.request, body=body))
    assert result["cancelled"] and result["saved"] == 0
    assert not list(render.rglob("*.mp4")) and not list(render.rglob("*.part"))
    assert not manage.repo_manage.list_exports("p")


@pytest.mark.parametrize("role", ["product_manager", "production_director"])
def test_edit_command_rechecks_revoked_global_role(scene, monkeypatch, role):
    as_role(scene, monkeypatch, role, False)
    cmd = command()
    with db.get_connection() as conn:
        conn.execute("UPDATE account SET global_role='member' WHERE creator_uid='tester'")
    denied(lambda: share.share_command(cmd, scene.request))
    assert not repo.get_generation("g0")["is_final"]


def test_old_permissions_take_precedence(scene, monkeypatch):
    as_role(scene, monkeypatch, "production_director", True)
    original = _proxy.proxy_json

    def old_server(method, path, **kwargs):
        if path == "/api/manage/save-finals/targets":
            return {"permissions": {"manage": False, "final": False, "edit": False}, "targets": []}
        return original(method, path, **kwargs)

    monkeypatch.setattr(_proxy, "proxy_json", old_server)
    denied(lambda: preview(scene))
    denied(lambda: asyncio.run(manage.save_finals("p", scene.request, body=manage.SaveFinalsSelection(keys=["job7"]))))
    assert not scene.sent


def test_disabled_track_and_generator_are_not_sources(scene):
    tl = scene.project.GetTimelineByIndex(1)
    tl.GetIsTrackEnabled = lambda kind, i: kind != "audio"
    scene.video[0] = clip_item(None)
    view = preview(scene)
    assert [i["key"] for i in view["items"]] == ["job3"]
    assert view["unknown"] == 0
    tl.GetIsTrackEnabled = lambda kind, i: False
    assert preview(scene)["items"] == []


def test_nested_timeline_counts_same_pool_id_once_across_tracks(scene):
    from tests.test_resolve_bridge import FakeClip

    video, audio = FakeClip(""), FakeClip("")
    audio.unique_id = video.unique_id
    video.GetTimeline = audio.GetTimeline = lambda: scene.project.GetTimelineByIndex(2)
    scene.video.extend([clip_item(video), clip_item(video)])
    tl = scene.project.GetTimelineByIndex(1)
    tl.GetItemListInTrack = lambda kind, index: scene.video if kind == "video" else [clip_item(audio)]
    assert preview(scene)["nested"] == 1


def test_nested_timeline_and_localized_compound(scene):
    from tests.test_resolve_bridge import FakeClip

    nested = FakeClip("")
    nested.GetTimeline = lambda: scene.project.GetTimelineByIndex(2)
    other = FakeClip("")
    other.GetClipProperty = lambda prop: "Timeline" if prop == "Type" else ""
    scene.video.extend([clip_item(nested), clip_item(other), clip_item(nested, False), clip_item(None)])
    compound = scene.video[7].GetMediaPoolItem()
    compound.GetClipProperty = lambda prop: {"Type": "복합 클립", "Usage": "1"}.get(prop, "")
    view = preview(scene)
    assert (view["nested"], view["unknown"]) == (2, 0)
    assert [(i["key"], i["compound"]) for i in view["items"]] == [("job0", False), ("job3", True)]
    compound.GetClipProperty = lambda prop: {"Type": "?", "Usage": "1"}.get(prop, "")
    assert preview(scene)["items"] == view["items"]


def test_unreadable_usage_and_foreign_project_counts(scene):
    scene.project.media_pool.root.children[0].clips[3].usage = "?"
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name,kind) VALUES('q','Other','team')")
        conn.execute("UPDATE generation SET project_id='q' WHERE id='g4'")
    view = preview(scene)
    assert (view["unknown"], view["other_project"], view["outside"]) == (0, 1, 0)  # Usage와 별개로 g3의 표식은 확인됨
    assert [item["key"] for item in view["items"]] == ["job0"]


def test_3000_items_yield_between_gate_slices(scene, monkeypatch):
    clock = [0.0]
    slices, pauses = [], []
    def tick():
        clock[0] += .0005
        return clock[0]
    def pause(delay):
        assert scene.gate.acquire.call_count == scene.gate.release.call_count
        pauses.append(delay)
        clock[0] += delay
    scene.gate.acquire.side_effect = lambda timeout: slices.append(clock[0]) or True
    scene.gate.release.side_effect = lambda: slices.__setitem__(-1, clock[0] - slices[-1])
    monkeypatch.setattr(worker, "time", SimpleNamespace(monotonic=tick, sleep=pause))
    scene.video[:] = [scene.video[0]] * 3000
    assert preview(scene)["items"][0]["key"] == "job0"
    assert 30 <= len(slices) < 60 and max(slices) < .1
    assert len(pauses) == len(slices) - 1 and all(.005 <= d <= .01 for d in pauses)


@pytest.mark.parametrize("failure", [401, 403, 503, "network", "account", "server", 409])
def test_partial_edit_stops_only_on_global_failure(scene, monkeypatch, failure):
    as_role(scene, monkeypatch, "supervisor", True)
    scene.body.folder_path = "A"
    view = preview(scene)
    original = share.edit_finalize
    calls = []
    def finalize(req, background, key, *args):
        calls.append(key)
        if key == "job4":
            if failure == "network":
                raise ConnectionError
            raise HTTPException(failure, "failure")
        changed = original(req, background, key, *args)
        if failure == "account":
            monkeypatch.setattr(edit.active_account, "account_epoch", lambda: -1)
        if failure == "server":
            monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("other", None))
        return changed
    monkeypatch.setattr(share, "edit_finalize", finalize)
    result = execute(scene, view, ["job0", "job4", "job3"])
    assert result[0]["status"] == "changed" and repo.get_generation("g0")["is_final"]
    if failure == 409:
        assert [r["status"] for r in result] == ["changed", "failed", "changed"]
        assert calls == ["job0", "job4", "job3"]
    elif failure in ("account", "server"):
        assert calls == ["job0"] and [r["status"] for r in result[1:]] == ["not_run", "not_run"]
    else:
        assert calls == ["job0", "job4"]
        assert result[1]["status"] == ("unknown" if failure in (503, "network") else "failed")
        assert result[2]["status"] == "not_run"


def test_legacy_folder_matches_ui_and_rechecks_exact_path(scene):
    with db.get_connection() as conn:
        conn.execute(r"UPDATE generation SET folder_path=' A \ 01 \\ c1 ' WHERE id='g0'")
    assert manage._in_folder(r" A \ 01 \\ c1 ", "A/01")
    assert not manage._in_folder(r"A\010", "A/01")
    assert manage._only_in_folder([{"folder_path": "A/01"}], "..") == []
    assert execute(scene, preview(scene), ["job0"])[0]["status"] == "changed"


@pytest.mark.parametrize("expired", [False, True])
def test_logged_out_status_only(scene, monkeypatch, expired):
    monkeypatch.setattr(_proxy, "is_worker_hub", lambda: True)
    monkeypatch.setattr(_proxy, "proxying", lambda: expired)
    monkeypatch.setattr(_proxy, "proxy_json", Mock(side_effect=HTTPException(401, "expired")))
    monkeypatch.setattr(manage, "AUTH_ENABLED", False)
    status = manage.save_finals_status("p", scene.request)
    assert status["permissions"] == dict(manage=False, final=False, edit=False)
    assert not status["edit_supported"] and "로그인" in status["edit_error"]
    with pytest.raises(HTTPException) as e:
        asyncio.run(manage.save_finals("p", scene.request))
    assert e.value.status_code == 401


@pytest.mark.parametrize("legacy", [False, True])
def test_offline_progress_and_cancel_are_bound_to_worker_run(scene, monkeypatch, legacy):
    as_role(scene, monkeypatch, "admin", True)
    remote = _proxy.proxy_json
    def serve(method, path, **kwargs):
        if legacy and path == "/api/auth/me":
            return {"global_role": "admin"}
        result = remote(method, path, **kwargs)
        if legacy:
            result.pop("permissions", None)
        return result
    proxy = Mock(side_effect=serve)
    monkeypatch.setattr(_proxy, "proxy_json", proxy)
    async def saving(pid, req, render, folder, kind, run, books):
        proxy.reset_mock()
        proxy.side_effect = HTTPException(503, "offline")
        progress = (await manage.save_finals_progress(pid, req))["progress"]
        assert progress["running"] and set(progress) == {"run", "kind", "total", "done", "saved", "skipped",
                                                         "failed", "running", "cancelled", "started_at", "ended_at"}
        cancel = manage.SaveFinalsCancelIn(run=progress["run"])
        with patch.object(manage.active_account, "account_epoch", return_value=-1):
            for action in [manage.save_finals_progress(pid, req), manage.save_finals_cancel(pid, cancel, req)]:
                with pytest.raises(HTTPException) as error:
                    await action
                assert error.value.status_code == 403
        with patch.object(_proxy, "token", return_value="other"):
            with pytest.raises(HTTPException) as denied_cancel:
                await manage.save_finals_cancel(pid, cancel, req)
            assert denied_cancel.value.status_code == 403
        assert not run["cancelled"]
        assert (await manage.save_finals_cancel(pid, cancel, req))["ok"]
        proxy.assert_not_called()
        return {"saved": 0, "skipped": 0, "errors": []}
    monkeypatch.setattr(manage, "_save_finals_locked", saving)
    assert asyncio.run(manage.save_finals("p", scene.request))["cancelled"]


@pytest.mark.parametrize("delegated", [False, True])
@pytest.mark.parametrize("role", ["admin", "supervisor", "project_manager", "creator", "outsider", "product_manager", "production_director"])
def test_edit_and_export_http_roles(scene, monkeypatch, role, delegated):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    as_role(scene, monkeypatch, role, delegated)
    app = FastAPI()
    app.include_router(edit.router)
    app.include_router(manage.router)
    app.include_router(share.router)

    @app.middleware("http")
    async def authenticated(request, call_next):
        request.state.account = scene.request.state.account
        return await call_next(request)

    can_final = role in (*rbac.PROJECT_ROLES, "admin", "product_manager", "production_director")
    reviewer = role in ("admin", "supervisor", "project_manager")
    can_edit = reviewer or role in ("product_manager", "production_director")
    with TestClient(app) as client:
        body = scene.body.model_dump()
        view = client.post("/api/resolve/edit-final/preview", json=body)
        assert view.status_code == (200 if can_edit else 403)
        target = view.json() if can_edit else {"preview": "", "resolve_project_id": "x", "items": []}
        response = client.post("/api/resolve/edit-final", json={
            **body, "resolve_project_id": target["resolve_project_id"], "keys": ["job0"],
            "preview": target["preview"], "proofs": {i["key"]: i["proof"] for i in target["items"]}})
        assert response.status_code == (200 if can_edit else 403)
        assert bool(repo.get_generation("g0")["is_final"]) == can_edit
        path = "/api/manage/save-finals"
        for kind in ("final", "shared", "all", "update"):
            allowed = role in ("admin", "product_manager") or (can_final and kind == "final") or (can_edit and kind in ("all", "update"))
            response = client.post(path, params={"project_id": "p", "folder_path": "no-files", "kind": kind})
            assert response.status_code == (200 if allowed else 403)
        run = manage._progress_start("p", "shared")
        assert client.get(path + "/progress?project_id=p").status_code == (200 if role in ("admin", "product_manager") else 403)
        assert client.post(path + "/cancel?project_id=p", json={"run": run["run"]}).status_code == (200 if role in ("admin", "product_manager") else 403)
        if not delegated:
            response = client.post("/api/generations/g3/finalize?source=edit")
            assert response.status_code == (200 if reviewer else 403)


def test_server_rechecks_progress_permissions_after_revocation(scene, monkeypatch):
    as_role(scene, monkeypatch, "creator", False)
    asyncio.run(manage.save_finals("p", scene.request, "A/010"))
    with db.get_connection() as conn:
        conn.execute("DELETE FROM project_member")
    denied(lambda: asyncio.run(manage.save_finals_progress("p", scene.request)))


def test_switch_during_download_never_commits_file(scene, tmp_path, monkeypatch):
    as_role(scene, monkeypatch, "creator", True)
    folder = tmp_path / "A" / "01" / "c1"
    folder.mkdir(parents=True)
    with db.get_connection() as conn:
        conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES('g7','g7','video','/media/g7.mp4')")
    (tmp_path / "g7.mp4").write_bytes(b"test")
    monkeypatch.setattr(manage, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(manage.file_stamp, "stamp_file", Mock(return_value=True))
    manage.repo_manage.list_tasks("p", include_archived=True)
    def switch(path, dest):
        dest.write_bytes(b"download")
        monkeypatch.setattr(_proxy, "token", lambda: "changed")
    monkeypatch.setattr(_proxy, "stream_download", switch)
    out = asyncio.run(manage.save_finals("p", scene.request, "A/01", "final"))
    assert out["cancelled"] and out["saved"] == 0
    assert not list(folder.glob("*.mp4")) and not list(folder.glob("*.part"))
    assert not manage.repo_manage.list_exports("p")


def clean_edit(scene):
    scene.video[:] = scene.video[:1]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id IN ('g2','g4')")


def checked_releases(view):
    return {item["key"]: item["proof"] for item in view["releases"]}


@pytest.mark.parametrize("delegated", [False, True])
@pytest.mark.parametrize("case", ["replace", "already", "unchecked", "failed", "revision", "partial"])
def test_edit_replaces_only_confirmed_unused_finals(scene, monkeypatch, delegated, case):
    as_role(scene, monkeypatch, "production_director", delegated)
    clean_edit(scene)
    scene.body.folder_path = "A"  # g4는 범위 안이지만 사용한 것이 없는 컷, g2는 다른 타임라인에 있다.
    with db.get_connection() as conn:
        if case == "already":
            conn.execute("UPDATE generation SET is_final=1 WHERE id='g0'")
        if case == "partial":
            conn.execute("UPDATE generation SET is_final=1 WHERE id='g3'")
    view = preview(scene)
    release = checked_releases(view)
    assert set(release) == ({"job7", "job3"} if case == "partial" else {"job7"})
    if case in ("revision", "partial"):
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET share_revision=share_revision+1 WHERE id='g7'")
    if case == "failed":
        monkeypatch.setattr(share, "edit_finalize", Mock(side_effect=HTTPException(409, "changed")))
    result = execute(scene, view, [] if case == "already" else ["job0"],
                     release={} if case == "unchecked" else release)
    assert [r["status"] for r in result] == {
        "replace": ["changed", "released"], "already": ["released"], "unchecked": ["changed"],
        "failed": ["failed", "not_run"], "revision": ["changed", "stale"],
        "partial": ["changed", "released", "stale"]}[case]
    assert bool(repo.get_generation("g0")["is_final"]) == (case != "failed")
    assert all(repo.get_generation(gid)["is_final"] for gid in ("g2", "g4"))
    old = repo.get_generation("g7")
    assert bool(old["is_final"]) == (case not in ("replace", "already"))
    assert old["shared"] and not old["is_held"]
    if case == "partial":
        assert not repo.get_generation("g3")["is_final"]
    if delegated and case == "replace":
        assert [c["command_kind"] for c in scene.sent] == ["edit_finalize", "edit_release"]


@pytest.mark.parametrize("case", ["unreadable", "team_failed", "local", "team", "invisible", "other_failed", "pool_failed"])
def test_edit_keeps_previous_final_when_usage_uncertain(scene, monkeypatch, case):
    as_role(scene, monkeypatch, "supervisor", False)
    clean_edit(scene)
    if case == "other_failed":
        scene.project.GetTimelineByIndex(2).GetTrackCount = Mock(side_effect=RuntimeError)
    if case == "pool_failed":
        scene.video.append(clip_item(scene.project.media_pool.root.children[0].clips[10]))
        scene.project.media_pool.root.GetClipList = Mock(return_value=None)
    if case == "unreadable":
        monkeypatch.setattr(edit.resolve_usage, "snapshot", Mock(side_effect=OSError))
    if case == "team_failed":
        monkeypatch.setattr(share, "edit_finals", Mock(side_effect=HTTPException(503)))
    if case == "local":
        edit.resolve_usage.replace("elsewhere", "Other", {("p", "job7")}, 0, True, lambda: True)
    if case == "team":
        with db.get_connection() as conn:
            edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "other", "p", 1, {"g7"})
    if case == "invisible":
        visible = deps.can_view_generation_with_member_projects
        monkeypatch.setattr(deps, "can_view_generation_with_member_projects",
                            lambda req, row, projects=None: row["id"] != "g7" and visible(req, row, projects))
    view = preview(scene)
    assert not view["releases"]
    if case in ("unreadable", "team_failed", "other_failed", "pool_failed"):
        assert view["release_warning"]
    assert execute(scene, view, ["job0"])[0]["status"] == "changed"
    assert repo.get_generation("g7")["is_final"]


@pytest.mark.parametrize("case", ["stale", "team_stale"])
def test_days_old_unchanged_report_protects_only_listed_final(scene, monkeypatch, case):
    as_role(scene, monkeypatch, "supervisor", case == "team_stale")
    clean_edit(scene)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g3'")
        if case == "team_stale":
            edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "other", "p", 1, {"g3"})
            conn.execute("UPDATE resolve_usage_team_report SET read_at='2000-01-01T00:00:00+00:00'")
    if case == "stale":
        args = ("elsewhere", "Other", {("p", "job3")}, 2, True, lambda: True)
        assert edit.resolve_usage.replace(*args) == "changed"
        with db.get_connection() as conn:
            conn.execute("UPDATE resolve_usage_report SET read_at='2000-01-01T00:00:00+00:00'")
        assert edit.resolve_usage.replace(*args) == "same"
    view = preview(scene)
    assert set(checked_releases(view)) == {"job7"}
    assert not view["release_warning"]
    assert [r["status"] for r in execute(scene, view, ["job0"], release=checked_releases(view))] == ["changed", "released"]
    assert repo.get_generation("g3")["is_final"] and not repo.get_generation("g7")["is_final"]


def test_music_title_camera_and_nested_timeline_do_not_block_release(scene):
    from tests.test_resolve_bridge import FakeClip

    clean_edit(scene)
    nested = FakeClip("")
    nested.GetTimeline = lambda: scene.project.GetTimelineByIndex(2)
    title = FakeClip("")
    title.GetClipProperty = lambda key: {"Type": "Fusion Title", "Usage": "1"}.get(key, "")
    scene.video.extend([clip_item(FakeClip("song.wav")), clip_item(FakeClip("song_instrumental.wav")),
                        clip_item(None), clip_item(title), clip_item(nested),
                        clip_item(FakeClip("camera.mov"), False)])
    scene.project.GetTimelineByIndex(2).GetItemListInTrack("video", 1).extend([clip_item(None), clip_item(FakeClip("cam.mxf"))])
    view = preview(scene)
    assert view["unknown"] == 0 and view["nested"] == 1
    assert set(checked_releases(view)) == {"job7"} and not view["release_warning"]


@pytest.mark.parametrize("case", ["name", "v2", "path", "mark", "no_cut", "clip_name", "legacy", "legacy_transfer"])
def test_unresolved_hub_clip_limits_previous_finals_by_cut(scene, case):
    from tests.test_resolve_bridge import FakeClip

    clean_edit(scene)
    scene.body.folder_path = "A"
    clips = scene.project.media_pool.root.children[0].clips
    scene.video.append(clip_item(clips[3]))
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET folder_path='A/010' WHERE id='g3'")
    # 옛 저장과 보내기에 같은 ID 12345678-ab12-4cde-8f01-23456789abcd를 썼을 때의 이름.
    path = {"name": "A_01_c1_fin_001.mp4", "v2": "Test_A_01_c1_davinci_jay_001.mov",
            "legacy": "c1_12345678-ab1.png", "legacy_transfer": "c1_00ea716d1fd3.mp4",
            "path": "D:/missing/Render/A/01/c1/shared/lost.mov",
            "no_cut": "lost_fin_003.mov"}.get(case, "lost.mov")
    clip = FakeClip(path)
    if case == "path":
        clip.SetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY, resolve_bridge.mvhub_clip_metadata("gone", "p"))
    if case == "mark":
        clip.SetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY, "broken")
    if case == "clip_name":
        clip.name = "A_01_c1_share_003.mov"
    scene.video.append(clip_item(clip))
    view = preview(scene)
    assert view["unknown"] == 1 and "컷" in view["release_warning"]
    assert set(checked_releases(view)) == (set() if case in ("no_cut", "mark") else {"job4"})


@pytest.mark.parametrize(("kind", "protect"), [
    ("Multicam", True), ("이름 모를 묶음", True),
    ("Fusion Title", False), ("Generator", False), ("제목", False), ("생성기", False),
])
def test_pathless_compound_by_usage_keeps_titles_and_generators_separate(scene, kind, protect):
    clean_edit(scene)
    clip = scene.project.media_pool.root.children[0].clips[10]
    clip.GetClipProperty = lambda prop: {"Type": kind, "Usage": "1"}.get(prop, "")
    scene.video.append(clip_item(clip))
    view = preview(scene)
    assert set(checked_releases(view)) == (set() if protect else {"job7"})
    assert bool(view["release_warning"]) == protect


@pytest.mark.parametrize("where", ["selected", "other", "disabled"])
def test_compound_only_protects_media_pool_finals(scene, where):
    clean_edit(scene)
    clips = scene.project.media_pool.root.children[0].clips
    clips[7].usage = "0"
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g3'")
    clips.pop(3)  # g3는 미디어 풀에도 없다.
    assert set(checked_releases(preview(scene))) == {"job3", "job7"}
    items = scene.project.GetTimelineByIndex(2).GetItemListInTrack("video", 1) if where == "other" else scene.video
    items.append(clip_item(clips[-1], where != "disabled"))
    view = preview(scene)
    assert set(checked_releases(view)) == {"job3"}
    assert "복합" in view["release_warning"]
    assert [r["status"] for r in execute(scene, view, ["job0"], release=checked_releases(view))] == ["changed", "released"]
    assert repo.get_generation("g7")["is_final"]


@pytest.mark.parametrize("source", ["local", "track"])
def test_release_only_rechecks_usage_after_fetching_candidates(scene, monkeypatch, source):
    as_role(scene, monkeypatch, "supervisor", True)
    clean_edit(scene)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_final=1 WHERE id='g0'")
    view = preview(scene)
    assert set(checked_releases(view)) == {"job7"}
    fetch = share.edit_finals

    def start_using(*args, **kwargs):
        candidates = fetch(*args, **kwargs)
        if _proxy.proxying():  # 서버 응답을 받는 사이 이 PC에서 사용을 시작했다
            if source == "local":
                monkeypatch.setattr(edit.resolve_usage, "snapshot", lambda: {"keys": [("p", "job7")]})
            else:
                clips = scene.project.media_pool.root.children[0].clips
                scene.project.GetTimelineByIndex(2).GetItemListInTrack("video", 1).append(clip_item(clips[7]))
        return candidates

    monkeypatch.setattr(share, "edit_finals", start_using)
    result = execute(scene, view, [], release=checked_releases(view))
    assert [r["status"] for r in result] == ["stale"]
    assert not scene.sent and repo.get_generation("g7")["is_final"]


@pytest.mark.parametrize("where", ["selected", "other", "disabled", "compound", "local", "team", "after_mark", "after_local", "after_track", "unknown"])
def test_new_usage_after_confirmation_keeps_previous_final(scene, monkeypatch, where):
    as_role(scene, monkeypatch, "supervisor", where in ("team", "after_mark", "after_local", "after_track"))
    clean_edit(scene)
    view = preview(scene)
    assert set(checked_releases(view)) == {"job7"}
    clips = scene.project.media_pool.root.children[0].clips
    if where == "local":
        edit.resolve_usage.replace("elsewhere", "Other", {("p", "g7")}, 0, True, lambda: True)
    elif where == "team":
        with db.get_connection() as conn:
            edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "other", "p", 1, {"g7"})
    elif where.startswith("after_"):
        mark = share.edit_finalize
        def start_using(*args):
            changed = mark(*args)
            if where == "after_track":
                scene.project.GetTimelineByIndex(2).GetItemListInTrack("video", 1).append(clip_item(clips[7]))
            elif where == "after_local":
                edit.resolve_usage.replace("elsewhere", "Other", {("p", "job7")}, 0, True, lambda: True)
            else:
                with db.get_connection() as conn:
                    edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "other", "p", 1, {"g7"})
            return changed
        monkeypatch.setattr(share, "edit_finalize", start_using)
    elif where == "unknown":
        clips[9].path = "A_01_c1_fin_008.mp4"
        scene.video.append(clip_item(clips[9]))
    else:
        items = scene.project.GetTimelineByIndex(2).GetItemListInTrack("video", 1) if where == "other" else scene.video
        items.append(clip_item(clips[10 if where == "compound" else 7], where != "disabled"))
    result = execute(scene, view, ["job0"], release=checked_releases(view))
    assert [r["status"] for r in result] == ["changed", "stale"]
    assert repo.get_generation("g7")["is_final"]


def test_unknown_hub_clip_in_unrelated_render_cut_does_not_block(scene):
    from tests.test_resolve_bridge import FakeClip

    clean_edit(scene)
    missing = FakeClip("X:/missing/Render/elsewhere/c2/offline.mov")
    missing.SetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY, "unreadable")
    scene.video.append(clip_item(missing, False))
    view = preview(scene)
    assert view["unknown"] == 1 and set(checked_releases(view)) == {"job7"}


def test_read_failure_after_mark_does_not_lose_success_or_release_previous(scene, monkeypatch):
    clean_edit(scene)
    view = preview(scene)
    read = edit.read_edit_timeline
    monkeypatch.setattr(edit, "read_edit_timeline", Mock(side_effect=[read("a"), {"error": "disconnected"}]))
    results = execute(scene, view, ["job0"], release=checked_releases(view))
    assert [item["status"] for item in results] == ["changed", "stale"]
    assert repo.get_generation("g7")["is_final"] and repo.get_generation("g0")["is_final"]


@pytest.mark.parametrize("when", ["preview", "execute", "after_mark", "server", "team"])
def test_quick_off_never_makes_a_recorded_final_releasable(scene, monkeypatch, when):
    """화면에 먼저 보인 '꺼짐'은 잠정이다. 완전히 읽은 기록이 쓴다고 하면(오래된 다른 PC 의 기록도) 내리지 않는다."""
    as_role(scene, monkeypatch, "supervisor", when != "server")
    clean_edit(scene)
    if when != "server":  # 이 시험은 DB 하나를 같이 쓴다. 위임한 서버는 이 PC 의 사용 기록을 볼 수 없다.
        with db.get_connection() as conn:
            rows = [dict(row) for row in edit.resolve_usage.unused_finals(conn, "p")]
        if when != "team":
            monkeypatch.setattr(edit.resolve_usage, "unused_finals", lambda conn, pid: rows)
            monkeypatch.setattr(edit.resolve_usage, "used_for_edit", lambda conn, gen: False)
    monitor = edit.resolve_selection_monitor

    def turn_off():
        if when == "team":
            with db.get_connection() as conn:
                edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "elsewhere", "p", 1, {"g7"})
                conn.execute("UPDATE resolve_usage_team_report SET read_at='2000-01-01T00:00:00+00:00'")
        else:
            edit.resolve_usage.replace("elsewhere", "Other", {("p", "job7")}, 0, True, lambda: True)
        context = monitor._process_epoch, edit.active_account.account_epoch(), (db.pool_epoch(), False)
        monkeypatch.setattr(monitor._quick, "view", (context, "elsewhere", frozenset(), frozenset({("p", "job7")})))
        shown = edit.get_resolve_usage(SimpleNamespace(state=SimpleNamespace(account=None)))
        assert shown["keys"] == [] and shown["removed"] == [["p", "job7"]]  # 카드에서는 꺼져 있다

    if when in ("preview", "team"):
        turn_off()
        assert not preview(scene)["releases"]
        return
    if when == "execute":  # 이미 최종이면 새로 지정하지 않아 '지정 뒤 재확인'이 대신 막아 주지 않는다
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET is_final=1 WHERE id='g0'")
    view = preview(scene)
    release = checked_releases(view)
    assert set(release) == {"job7"}
    if when == "after_mark":
        mark = share.edit_finalize
        monkeypatch.setattr(share, "edit_finalize", lambda *args: (mark(*args), turn_off())[0])
    elif when == "server":  # 허브의 판정을 모두 지나도 쓰기 직전 검사가 막는다
        send = share.edit_release
        monkeypatch.setattr(share, "edit_release", lambda *args: (turn_off(), send(*args))[1])
    else:
        turn_off()
    results = execute(scene, view, [] if when == "execute" else ["job0"], release=release)
    assert [r["status"] for r in results] == (["stale"] if when == "execute" else ["changed", "stale"])
    assert repo.get_generation("g7")["is_final"]


def test_unrelated_stale_report_does_not_block_confirmed_cut(scene, monkeypatch):
    as_role(scene, monkeypatch, "supervisor", False)
    clean_edit(scene)
    edit.resolve_usage.replace("other", "Other", {("q", "job7")}, 0, True, lambda: True)
    with db.get_connection() as conn:
        conn.execute("UPDATE resolve_usage_report SET read_at='2000-01-01T00:00:00+00:00'")
    assert set(checked_releases(preview(scene))) == {"job7"}


def test_old_server_warns_but_still_marks_final(scene, monkeypatch):
    as_role(scene, monkeypatch, "supervisor", True)
    clean_edit(scene)
    view = preview(scene)
    caps = share.share_capabilities()
    caps.pop("edit_release_v1")
    monkeypatch.setattr(share, "share_capabilities", lambda: caps)
    old = preview(scene)
    assert not old["releases"] and "서버 업데이트" in old["release_warning"]
    result = execute(scene, view, ["job0"], release=checked_releases(view))
    assert [r["status"] for r in result] == ["changed", "stale"]
    assert repo.get_generation("g7")["is_final"]
    assert [c["command_kind"] for c in scene.sent] == ["edit_finalize"]


@pytest.mark.parametrize("change", ["same", "different_cut", "not_final", "used", "unshared", "revision", "moved"])
def test_server_refuses_arbitrary_edit_release(scene, monkeypatch, change):
    as_role(scene, monkeypatch, "production_director", False)
    clean_edit(scene)
    caps = share.share_capabilities()
    old = repo.get_generation("g7")
    scope = {"project_id": "p", "folder_path": "A/01/c1", "generation_id": "g7",
             "replacement_id": {"same": "g7", "different_cut": "g4", "not_final": "g0"}.get(change, "g2")}
    cmd = share.ShareCommandIn(**share_commands.build_command("test", "job7", "edit_release",
        {**old, "db_generation": caps["db_generation"]}, scope))
    with db.get_connection() as conn:
        if change == "used":
            edit.resolve_usage.replace_team(conn, "pc", "test@example.invalid", "other", "p", 1, {"g7"})
        if change == "unshared":
            conn.execute("DELETE FROM share WHERE generation_id='g2'")
        if change == "revision":
            conn.execute("UPDATE generation SET share_revision=share_revision+1 WHERE id='g7'")
        if change == "moved":
            conn.execute("UPDATE generation SET folder_path='A/01/c2' WHERE id='g2'")
    with pytest.raises(HTTPException) as error:
        share.share_command(cmd, scene.request)
    assert error.value.status_code == 409
    assert repo.get_generation("g7")["is_final"]
