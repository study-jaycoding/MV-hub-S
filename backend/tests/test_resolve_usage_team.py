"""공유 서버의 권한·교체 범위와 로컬 기록 이후의 전송 경계."""
import asyncio
import itertools
from contextlib import closing
import sqlite3
from threading import Event, Thread
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import db, db_migrations, deps, repo
from app.routers import publish, share
from app.services import resolve_usage, resolve_usage_team, shared_connection, worker_backup
from app.services.backup_verify import create_sqlite_snapshot, verify_restore_drill
from app.services.resolve_selection_monitor import ResolveSelectionMonitor, selection_monitor
from app.services.resolve_usage_team import UsagePublisher, device_tag

URL = "/api/share/resolve-usage"
SCOPE = {"device_id": "a" * 32, "resolve_project_id": "r"}
BATCH = {"device_id": SCOPE["device_id"], "resolve_project_ids": ["r"]}
ORIGIN = "https://test.invalid"


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "server.db"))
    monkeypatch.setattr(deps, "AUTH_ENABLED", True)
    db.init_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name) VALUES('p','P'),('q','Q')")
        for uid, role in [("one", "member"), ("two", "member"), ("other", "member"),
                          ("director", "production_director"), ("admin", "admin")]:
            conn.execute("INSERT INTO account(email,creator_uid,global_role,password_hash,status) "
                         "VALUES(?,?,?,'test','approved')", (uid + "@example.invalid", uid, role))
        conn.execute("INSERT INTO project_member VALUES('p','one','creator'),('p','two','supervisor')")
        for gid, job, pid in [("server", "job", "p"), ("private", "hidden", "p"),
                              ("other-project", "job-q", "q"), ("second", None, "p")]:
            conn.execute("INSERT INTO generation(id,worker_id,project_id,prompt,job_id,status) "
                         "VALUES(?,'me',?,'test',?,'done')", (gid, pid, job))
            if gid != "private":
                conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES(?,?,'me')", (gid, gid))
    app = FastAPI()
    app.include_router(share.router)

    @app.middleware("http")
    async def authenticate(request, call_next):
        user = request.headers.get("x-test-user", "one")
        request.state.account = {"email": user + "@example.invalid"}
        response = await call_next(request)
        response.headers["x-changes"] = ",".join(getattr(request.state, "team_changes", ()))
        return response

    with TestClient(app) as client:
        yield client


def state(client, **scope):
    rid = scope.pop("resolve_project_id", "r")
    response = client.post(URL + "/state", json={**BATCH, **scope, "resolve_project_ids": [rid]})
    assert response.status_code == 200
    data = response.json()
    return {**data, "reports": data["reports"][rid]}


def send(client, seq, ids, user="one", **overrides):
    body = {**SCOPE, "db_generation": state(client)["db_generation"], "project_id": "p",
            "seq": seq, "generation_ids": ids, **overrides}
    return client.post(URL, json=body, headers={"x-test-user": user})


@pytest.mark.parametrize("user,allowed", [("one", True), ("other", False), ("director", True), ("admin", True)])
def test_http_read_and_report_require_project_access(server, user, allowed):
    assert server.get("/api/share/capabilities").json()["resolve_usage_v1"] == 1
    assert send(server, 1, ["server"]).status_code == 200
    headers = {"x-test-user": user}
    assert server.get(URL, headers=headers).json() == {"keys": [["p", "job"]] if allowed else [], "mine": [["p", "job"]] if user == "one" else []}
    result = server.post(URL + "/state", json=BATCH, headers=headers).json()
    assert ("p" in result["shared"]) == allowed
    assert "private" not in str(result) and "hidden" not in str(result)
    assert send(server, 2, ["second"], user).status_code == (200 if allowed else 403)


def test_atomic_scope_order_and_duplicate_events(server):
    assert send(server, 5, ["server", "second"]).headers["x-changes"] == "team_changed"
    duplicate = send(server, 5, ["second", "server", "server"])
    assert duplicate.status_code == 200 and not duplicate.headers["x-changes"]
    assert not send(server, 6, ["server", "second"]).headers["x-changes"]
    for seq, ids in [(5, ["server"]), (6, []), (7, ["server", "private"]), (7, ["other-project"]), (7, ["job"])]:
        response = send(server, seq, ids)
        assert response.status_code == 409 and not response.headers["x-changes"]
    assert send(server, 7, [], reporter="two").status_code == 422
    assert send(server, 7, [], db_generation="restored").status_code == 409
    assert server.get(URL).json()["keys"] == [["p", "job"], ["p", "second"]]
    assert state(server)["reports"]["p"]["seq"] == 6
    assert send(server, 1, ["server"], "two", device_id="c" * 32).status_code == 200
    assert send(server, 1, ["second"], device_id="b" * 32).status_code == 200
    assert send(server, 1, ["second"], resolve_project_id="r2").status_code == 200
    assert send(server, 7, []).headers["x-changes"] == "team_changed"
    assert send(server, 2, [], device_id="b" * 32).status_code == 200
    assert server.get(URL).json() == {"keys": [["p", "job"], ["p", "second"]], "mine": [["p", "second"]]}  # job 은 two 도 쓴다
    assert send(server, 2, [], resolve_project_id="r2").status_code == 200
    assert server.get(URL).json() == {"keys": [["p", "job"]], "mine": []}
    assert send(server, 2, [], "two", device_id="c" * 32).status_code == 200
    assert server.get(URL).json() == {"keys": [], "mine": []}
    with db.get_connection() as conn:
        rows = conn.execute("SELECT reporter,read_at FROM resolve_usage_team_report").fetchall()
        assert len(rows) == 4 and all("@" not in row[0] and row[1] for row in rows)


@pytest.mark.parametrize("change", ["revoke", "unshare", "move", "delete"])
def test_fresh_visibility_and_no_hidden_ids_in_state(server, change):
    assert send(server, 1, ["server"]).status_code == 200
    with db.get_connection() as conn:
        conn.execute({
            "revoke": "DELETE FROM project_member WHERE creator_uid='one'",
            "unshare": "DELETE FROM share WHERE generation_id='server'",
            "move": "UPDATE generation SET project_id='q' WHERE id='server'",
            "delete": "UPDATE generation SET deleted_at='now' WHERE id='server'",
        }[change])
    assert server.get(URL).json() == {"keys": [], "mine": []}
    assert "server" not in str(state(server))
    assert send(server, 2, ["server"]).status_code == (403 if change == "revoke" else 409)


def test_team_schema_rerun_and_backup(server, tmp_path):
    assert send(server, 1, ["server"]).status_code == 200
    with db.get_connection() as conn:
        conn.execute("DROP TABLE resolve_usage_team")
        conn.execute("DROP TABLE resolve_usage_team_report")
        db_migrations._migrate(conn)
    assert send(server, 9, ["server"]).status_code == 200
    with db.get_connection() as conn:
        db_migrations._migrate(conn)
    db.init_db()
    backup = create_sqlite_snapshot(db.get_db_path(), tmp_path / "backup.db")
    restored = tmp_path / "restored.db"
    assert verify_restore_drill(backup, restored)["ok"]
    with closing(sqlite3.connect(restored)) as conn:
        assert conn.execute("SELECT seq FROM resolve_usage_team_report").fetchone() == (9,)
        assert conn.execute("SELECT generation_id FROM resolve_usage_team").fetchone() == ("server",)


@pytest.fixture
def worker(server, monkeypatch, now):
    from app.services import resolve_selection_monitor

    monkeypatch.setattr(shared_connection, "stored_connection", lambda: (ORIGIN, "fake"))
    monkeypatch.setattr(resolve_usage_team, "device_tag", lambda: SCOPE["device_id"])
    monkeypatch.setattr(resolve_selection_monitor.manager, "broadcast", AsyncMock())
    monitor = ResolveSelectionMonitor()
    account = "one@example.invalid"
    monkeypatch.setattr(monitor, "_active_account_identity", lambda: (account, "one"))
    monkeypatch.setattr(monitor, "_active_account_projects", lambda: (account, "one", ["p", "q"], "one"))
    monkeypatch.setattr(monitor, "_run", AsyncMock())
    monitor.sent = []

    def request(method, url, **kwargs):
        assert url.startswith(ORIGIN + "/api/share/")
        path = url[len(ORIGIN):]
        body = kwargs["body"]
        monitor.sent.append((path, body))
        response = server.request(method, path, json=body)
        return response.status_code, response.json()

    monitor.transport = request
    monitor.remote = Mock(side_effect=request)

    async def start():
        monitor.start(monitor.remote)
        await monitor._task

    asyncio.run(start())
    wait_for_send(monitor)
    yield monitor
    wait_for_send(monitor)


def wait_for_send(monitor):
    thread = monitor._usage.publisher.thread
    if thread:
        thread.join(5)
        assert not thread.is_alive()


_scan = itertools.count(1)  # 정기 간격만큼 떨어진 읽기


def record(monitor, *ids, wait=True, name="편집", rid="r"):
    data = {"name": name, "resolve_project_id": rid, "items": [
        {"generation_id": gid, "project_id": "p", "file_path": "D:/secret/clip.mov"} for gid in ids]}
    n = next(_scan)
    asyncio.run(monitor._handle_usage(data, monitor._usage_epoch(), (n * 10.0, n * 10.0)))
    if wait:
        wait_for_send(monitor)


def reports(worker):
    return [body for path, body in worker.sent if path == URL]


def test_only_committed_shared_rows_and_confirmed_empty(worker, server):
    with db.get_connection() as conn:
        conn.execute("CREATE TRIGGER block BEFORE INSERT ON resolve_usage_report BEGIN SELECT RAISE(ABORT,'test'); END")
    record(worker, "server", "private")
    assert not worker.sent
    with db.get_connection() as conn:
        conn.execute("DROP TRIGGER block")
    record(worker, "server", "private", name="새 이름")
    assert resolve_usage.records.snapshot()["keys"] == [["p", "hidden"], ["p", "job"]]
    assert reports(worker) == [{**SCOPE, "db_generation": state(server)["db_generation"],
                                "project_id": "p", "seq": 1, "generation_ids": ["server"]}]
    assert all(word not in str(worker.sent) for word in ("secret", "private", "hidden", "@", "새 이름", "job"))
    record(worker, "server", "private", name="이름 변경")
    record(worker)
    assert len(reports(worker)) == 1
    record(worker)
    assert reports(worker)[1]["generation_ids"] == []
    assert server.get(URL).json() == {"keys": [], "mine": []}


def test_project_disappears_without_clearing_other_scopes(worker, server):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project_member VALUES('q','one','creator')")
    record(worker, "server", "other-project")
    assert server.get(URL).json()["keys"] == [["p", "job"], ["q", "job-q"]]
    record(worker, "other-project")
    record(worker, "other-project")
    assert [(row["project_id"], row["generation_ids"]) for row in reports(worker)] == [
        ("p", ["server"]), ("q", ["other-project"]), ("p", [])]
    assert server.get(URL).json()["keys"] == [["q", "job-q"]]


def test_unshared_id_does_not_leave_worker_again(worker, server, now):
    record(worker, "server")
    with db.get_connection() as conn:
        conn.execute("DELETE FROM share WHERE generation_id='server'")
    worker.sent.clear()
    now[0] += 900
    record(worker, "server")
    assert reports(worker)[0]["generation_ids"] == [] and "server" not in str(worker.sent)
    assert state(server)["reports"]["p"] == {"seq": 2, "ids": [], "stale": False, "other_account": False}


def test_restart_and_restore_follow_server_sequence(worker, server):
    assert send(server, 40, ["second"]).status_code == 200
    record(worker, "server")
    assert reports(worker)[0]["seq"] == 41
    with db.get_connection() as conn:
        conn.execute("UPDATE resolve_usage_team_report SET seq=2")
        conn.execute("UPDATE app_setting SET value='new-db' WHERE key='share_db_generation'")
    record(worker, "server", "second")
    assert reports(worker)[1]["seq"] == 3 and reports(worker)[1]["db_generation"] == "new-db"
    with db.get_connection() as conn:
        conn.execute("DELETE FROM resolve_usage_report")
        conn.execute("DELETE FROM resolve_usage")
    worker._usage = resolve_usage.UsageRecorder()
    worker._usage.publisher = UsagePublisher(worker.remote)
    record(worker, "second")
    assert reports(worker)[2]["seq"] == 4
    assert server.get(URL).json() == {"keys": [["p", "second"]], "mine": [["p", "second"]]}


@pytest.mark.parametrize("reply", [(404, {}), (200, {"share_command": 1})])
def test_old_server_uses_local_only_and_caches_capability(worker, reply):
    worker.remote.side_effect = None
    worker.remote.return_value = reply
    record(worker, "server")
    record(worker, "server", "second")
    assert worker.remote.call_count == 1
    assert worker.remote.call_args.args == ("GET", ORIGIN + "/api/share/capabilities")
    assert resolve_usage.records.snapshot()["keys"] == [["p", "job"], ["p", "second"]]


@pytest.mark.parametrize("lost", [False, True])
def test_next_due_scan_retries_without_duplicate_after_lost_reply(worker, server, lost, now):
    def fail(method, url, **kwargs):
        if url == ORIGIN + URL:
            if lost:
                worker.transport(method, url, **kwargs)
            raise TimeoutError
        return worker.transport(method, url, **kwargs)

    worker.remote.side_effect = fail
    record(worker, "server")
    assert resolve_usage.records.snapshot()["keys"] == [["p", "job"]]
    assert bool(server.get(URL).json()["keys"]) == lost
    worker.remote.side_effect = worker.transport
    now[0] += 5
    record(worker, "server")
    assert server.get(URL).json()["keys"] == [["p", "job"]]
    assert len(reports(worker)) == 1
    calls = worker.remote.call_count
    record(worker, "server")
    assert worker.remote.call_count == calls


@pytest.mark.parametrize("change", ["latest", "stop", "server", "account", "db"])
def test_blocked_remote_does_not_delay_record_or_shutdown(worker, monkeypatch, change):
    entered, release = Event(), Event()

    def slow(method, url, **kwargs):
        if url.endswith("/state"):
            entered.set()
            assert release.wait(5)
        return worker.transport(method, url, **kwargs)

    worker.remote.side_effect = slow
    try:
        record(worker, "server", wait=False)
        assert entered.wait(2)
        record(worker, "server", "second", wait=False)
        record(worker, "server", "second", "private", wait=False, name="마지막")
        assert resolve_usage.records.snapshot()["reports"][0]["name"] == "마지막"
        assert worker.remote.call_count == 2
        if change == "stop":
            asyncio.run(asyncio.wait_for(worker.stop(), 1))
        if change == "server":
            monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("https://other.invalid", "other"))
        if change == "account":
            monkeypatch.setattr(resolve_usage.active_account, "account_epoch", lambda: -1)
        if change == "db":
            db.flush_pool()
    finally:
        release.set()
        wait_for_send(worker)
    if change == "latest":
        assert [r["generation_ids"] for r in reports(worker)] == [["second", "server"]]
        assert sum(path.endswith("/state") for path, _ in worker.sent) == 2
    else:
        assert not reports(worker)


@pytest.fixture
def now(monkeypatch):
    clock = [0]
    monkeypatch.setattr(resolve_usage_team, "monotonic", lambda: clock[0])
    monkeypatch.setattr(resolve_usage, "monotonic", lambda: clock[0])
    return clock


@pytest.mark.parametrize("loss", ["role", "blocked", "global"])
def test_departed_reporter_disappears_for_others(server, loss):
    user = "director" if loss == "global" else "one"
    assert send(server, 1, ["server"], user).status_code == 200
    assert server.get(URL, headers={"x-test-user": "two"}).json()["keys"] == [["p", "job"]]
    if loss == "role":
        assert repo.remove_project_member("p", "one")
    else:
        with db.get_connection() as conn:
            conn.execute("UPDATE account SET global_role='member' WHERE creator_uid='director'" if loss == "global"
                         else "UPDATE account SET status='rejected' WHERE creator_uid='one'")
    assert server.get(URL, headers={"x-test-user": "two"}).json()["keys"] == []


def test_device_handoff_is_scoped_and_cannot_replay(server):
    assert send(server, 1, ["server"]).status_code == 200
    assert send(server, 1, ["second"], device_id="b" * 32).status_code == 200
    hidden = server.post(URL + "/state", json=BATCH, headers={"x-test-user": "other"})
    assert hidden.json()["reports"]["r"] == hidden.json()["shared"] == {}
    assert send(server, 2, [], "other").status_code == 403
    visible = server.post(URL + "/state", json=BATCH, headers={"x-test-user": "two"})
    assert SCOPE["device_id"] not in visible.text and "@" not in visible.text
    assert visible.json()["reports"]["r"]["p"] == {"seq": 1, "ids": [], "stale": False, "other_account": True}
    assert send(server, 2, [], "two").status_code == 200
    assert server.get(URL).json()["keys"] == [["p", "second"]]
    assert send(server, 1, ["server"]).status_code == 409


@pytest.mark.parametrize("target", ["project", "account"])
def test_deletion_removes_usage_rows(server, target):
    assert send(server, 1, ["server"]).status_code == 200
    if target == "project":
        assert repo.delete_project("p")
    else:
        with db.get_connection() as conn:
            conn.execute("DELETE FROM account WHERE creator_uid='one'")
    with db.get_connection() as conn:
        for table in ("resolve_usage_team", "resolve_usage_team_report"):
            assert not conn.execute("SELECT 1 FROM " + table).fetchone()


def test_pending_empty_survives_other_resolve_project(worker, server, now):
    record(worker, "server", rid="A")
    worker.remote.side_effect = TimeoutError
    record(worker, rid="A")
    record(worker, rid="A")
    worker.remote.side_effect = worker.transport
    record(worker, "second", rid="B")
    now[0] += 5
    record(worker, "second", rid="B")
    assert server.get(URL).json()["keys"] == [["p", "second"]]
    assert [(r["resolve_project_id"], r["generation_ids"]) for r in reports(worker)].count(("A", [])) == 1


def test_restart_reconciles_distinct_databases_without_resolve(worker, server, tmp_path, monkeypatch):
    hub = tmp_path / "hub.db"
    db.init_db(hub)
    with db.get_connection(hub) as conn:
        conn.execute("INSERT INTO worker(id,name) VALUES('local','PC')")
        conn.execute("INSERT INTO project(id,name) VALUES('p','P')")
        conn.execute("INSERT INTO generation(id,worker_id,project_id,prompt,job_id,status) "
                     "VALUES('local-id','local','p','test','job','done')")
    monkeypatch.setattr(resolve_usage.records, "get_connection", lambda: db.get_connection(hub))
    worker.remote.side_effect = TimeoutError
    record(worker, "local-id", rid="A")
    record(worker, rid="B")
    assert resolve_usage.records.snapshot()["keys"] == [["p", "job"]]
    assert send(server, 1, ["second"], resolve_project_id="B").status_code == 200
    worker.remote.side_effect = worker.transport

    async def restart():
        await worker.stop()
        worker.start(worker.remote)
        await worker._task

    asyncio.run(restart())
    wait_for_send(worker)
    assert server.get(URL).json()["keys"] == [["p", "job"]]
    assert "local-id" not in str(worker.sent)
    assert {r["resolve_project_id"] for r in reports(worker)} == {"A", "B"}


def test_backoff_and_no_minute_state_scan(worker, now):
    worker.remote.side_effect = TimeoutError
    for moment, count in [(0, 1), (3, 1), (5, 2), (19, 2), (20, 3), (79, 3), (80, 4)]:
        now[0] = moment
        record(worker, "server")
        assert worker.remote.call_count == count
    worker.remote.side_effect = worker.transport
    record(worker, "server", "second")
    assert len(reports(worker)) == 1
    calls = worker.remote.call_count
    for moment in (140, 200, 260):
        now[0] = moment
        record(worker, "server", "second")
    assert worker.remote.call_count == calls


def test_upgrade_from_pre_team_file_preserves_local_usage(tmp_path):
    path = tmp_path / "stage2.db"
    schema = db.SCHEMA_PATH.read_text(encoding="utf-8")
    before = schema.split("CREATE TABLE IF NOT EXISTS resolve_usage_team_report")[0]
    with closing(sqlite3.connect(path)) as conn:
        conn.executescript(before)
        conn.execute("INSERT INTO resolve_usage_report VALUES('r','old',7,'then',0)")
        conn.execute("INSERT INTO resolve_usage VALUES('r','p','job')")
        conn.commit()
        assert not conn.execute("PRAGMA table_info(resolve_usage_team)").fetchall()
    db.init_db(path)
    db.init_db(path)
    with db.get_connection(path) as conn:
        assert conn.execute("SELECT seq FROM resolve_usage_report").fetchone()[0] == 7
        assert conn.execute("SELECT generation_key FROM resolve_usage").fetchone()[0] == "job"
        assert any(row[2] == "account" for row in conn.execute("PRAGMA foreign_key_list(resolve_usage_team_report)"))
        assert conn.execute("PRAGMA table_info(resolve_usage_team)").fetchall()


def test_server_move_keeps_private_device_tag(worker, server, tmp_path, monkeypatch):
    monkeypatch.setattr(worker_backup, "DEVICE_IDENTITY_PATH", tmp_path / "device.json")
    monkeypatch.setattr(resolve_usage_team, "device_tag", device_tag)
    raw_id = worker_backup.device_identity()["device_id"]
    record(worker, "server")
    moved = "https://moved.invalid"
    monkeypatch.setattr(shared_connection, "stored_connection", lambda: (moved, "fake"))
    worker.remote.side_effect = lambda method, url, **kw: worker.transport(method, url.replace(moved, ORIGIN), **kw)
    record(worker, "second")
    record(worker, "second")
    before, after = reports(worker)
    assert raw_id != before["device_id"] == after["device_id"]
    assert after["seq"] == 2 and server.get(URL).json()["keys"] == [["p", "second"]]


@pytest.mark.parametrize("local", [(), ("server", "second")])
def test_login_preserves_other_account_until_same_complete_read(worker, server, monkeypatch, now, local):
    record(worker, *local)
    record(worker, "second", rid="closed")
    with db.get_connection() as conn:
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('private','private','me')")
    for rid in ("r", "closed"):
        assert send(server, 5, ["server", "private"], "two", resolve_project_id=rid).status_code == 200
    worker.sent.clear()
    monkeypatch.setattr(resolve_usage.active_account, "account_epoch", lambda: 55)
    for now[0] in (1, 901):
        worker._usage.publisher.tick(worker)
        wait_for_send(worker)
        assert not reports(worker)
        assert server.get(URL).json()["keys"] == [["p", "hidden"], ["p", "job"]]
    record(worker, *local)
    assert [(row["resolve_project_id"], row["seq"], row["generation_ids"]) for row in reports(worker)] == [
        ("r", 6, sorted(local))]
    assert state(server, resolve_project_id="closed")["reports"]["p"]["seq"] == 5


@pytest.mark.parametrize("periodic", [True, False])
def test_observed_handoff_requires_another_live_read(worker, server, now, periodic):
    record(worker, "server")
    assert send(server, 2, ["second"], "two").status_code == 200
    worker.sent.clear()
    if not periodic:
        worker._usage.publisher.share_changed()
    now[0] += 900 if periodic else 1
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert not reports(worker)
    record(worker, "server")
    assert [row["seq"] for row in reports(worker)] == [3]
    assert server.get(URL).json()["keys"] == [["p", "job"]]


@pytest.mark.parametrize("failure", ["team", "ledger"])
def test_handoff_respects_failed_read_retry(worker, server, monkeypatch, now, failure):
    record(worker, "server")
    assert send(server, 2, ["second"], "two").status_code == 200
    worker._usage.publisher.share_changed()
    now[0] = 1
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    worker.sent.clear()
    failed = Mock(side_effect=OSError)
    with monkeypatch.context() as patch:
        if failure == "team":
            patch.setattr(resolve_usage.records, "local_rows", lambda ids: [])
            patch.setattr(worker, "_usage_request", failed)
        else:
            patch.setattr(resolve_usage, "_ledger_paths", failed)
        for now[0] in (1, 4, 60):
            record(worker, "server")
        assert failed.call_count == 1
        assert not reports(worker)
    now[0] = 61
    record(worker, "server")
    assert [row["seq"] for row in reports(worker)] == [3]


def test_account_epoch_change_after_commit_does_not_poison_tick(worker, monkeypatch):
    replace = resolve_usage.records.replace
    epoch = resolve_usage.active_account.account_epoch()

    def switch_after_commit(*args):
        status = replace(*args)
        monkeypatch.setattr(resolve_usage.active_account, "account_epoch", lambda: epoch + 1)
        return status

    monkeypatch.setattr(resolve_usage.records, "replace", switch_after_commit)
    record(worker, "server")
    assert not worker.sent
    monkeypatch.setattr(resolve_usage.records, "committed_usage", lambda: {"new": {("p", "second")}})
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert [(row["resolve_project_id"], row["generation_ids"]) for row in reports(worker)] == [("new", ["second"])]


@pytest.mark.parametrize("before", ["same", "other"])
def test_busy_pool_right_after_commit_is_sent_on_the_next_tick(worker, server, monkeypatch, before):
    if before == "same":
        record(worker, "server")
    else:  # 같은 PC 에 앞 계정의 보고가 남아 있다. 이 프로젝트를 다시 읽지 않아도 바꿔야 한다.
        assert send(server, 1, ["server"], "two").status_code == 200
    replace, state = resolve_usage.records.replace, resolve_usage.db.pool_state_nowait
    busy = []

    def commit_then_busy(*args):
        status = replace(*args)
        busy.append(True)
        return status
    monkeypatch.setattr(resolve_usage.records, "replace", commit_then_busy)
    monkeypatch.setattr(resolve_usage.db, "pool_state_nowait", lambda: None if busy else state())
    record(worker, "server", "second")
    assert [row["generation_ids"] for row in reports(worker)] == ([["server"]] if before == "same" else [])
    busy.clear()
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert reports(worker)[-1]["generation_ids"] == ["second", "server"]


def test_result_missed_by_a_busy_pool_never_overwrites_a_newer_one(worker, monkeypatch):
    record(worker, "second")
    record(worker)
    publisher, tick = worker._usage.publisher, worker._usage.publisher.tick
    replace, state = resolve_usage.records.replace, resolve_usage.db.pool_state_nowait
    busy, depth, recording = [], [], [True]

    def commit_then_busy(*args):
        status = replace(*args)
        busy.append(True)
        return status

    def nested(*args, **kwargs):
        depth.append(True)
        try:
            tick(*args, **kwargs)
        finally:
            depth.pop()
    monkeypatch.setattr(publisher, "tick", nested)
    # 밀린 결과를 따로 받는 길이 있으면, 새 결과를 받는 동안 그 안에서 또 바쁘다.
    monkeypatch.setattr(resolve_usage.db, "pool_state_nowait", lambda: None if busy or recording and len(depth) > 1 else state())
    with monkeypatch.context() as patch:
        patch.setattr(resolve_usage.records, "replace", commit_then_busy)
        record(worker)
    assert "r" in publisher.missed
    busy.clear()
    record(worker, "server")
    recording.clear()
    for _ in range(2):
        publisher.tick(worker)
        wait_for_send(worker)
    assert [row["generation_ids"] for row in reports(worker)] == [["second"], ["server"]]


def test_tick_that_began_before_a_switched_account_keeps_the_new_result(worker, server, monkeypatch):
    from app import active_account

    # 같은 PC 에 남은 앞 계정의 보고는 방금 읽은 결과로만 바꿀 수 있다.
    assert send(server, 1, ["server"], "two").status_code == 200
    replace, state, epoch = resolve_usage.records.replace, resolve_usage.db.pool_state_nowait, worker._usage_epoch
    busy, threads = [], []

    def commit_then_busy(*args):
        status = replace(*args)
        busy.append(True)
        return status

    def switched():
        active_account.bump_account_epoch()
        record(worker, "server", "second")

    def read_epoch():
        found = epoch()
        if not threads:  # 앞 계정의 tick 이 세대를 읽은 바로 뒤에 계정이 바뀌고, 새 계정의 결과가 밀린다
            threads.append(Thread(target=switched, daemon=True))
            threads[0].start()
            threads[0].join(1)
        return found
    monkeypatch.setattr(resolve_usage.records, "replace", commit_then_busy)
    monkeypatch.setattr(resolve_usage.db, "pool_state_nowait", lambda: None if busy else state())
    monkeypatch.setattr(worker, "_usage_epoch", read_epoch)
    worker._usage.publisher.tick(worker)
    threads[0].join(20)
    assert not threads[0].is_alive() and busy
    busy.clear()
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert reports(worker)[-1]["generation_ids"] == ["second", "server"]


def test_reconnect_keeps_failed_live_handoff(worker, server):
    assert send(server, 1, ["server"], "two").status_code == 200
    worker.remote.side_effect = TimeoutError
    record(worker)
    worker.remote.side_effect = worker.transport
    worker._usage.publisher.reconnect = lambda: 2
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert [r["generation_ids"] for r in reports(worker)] == [[]]


def test_broken_device_key_recovers_atomically(worker, server, tmp_path, monkeypatch, caplog):
    from pathlib import Path
    import os

    monkeypatch.setattr(worker_backup, "DEVICE_IDENTITY_PATH", tmp_path / "device.json")
    monkeypatch.setattr(resolve_usage_team, "device_tag", device_tag)
    worker_backup.device_identity()
    path = tmp_path / "resolve_usage.key"
    path.write_bytes(b"partial-secret")
    replaced = []
    replace = os.replace

    def observe(source, target):
        if Path(target) == path:
            replaced.append(Path(source).parent == path.parent and Path(source).stat().st_size >= 32)
            if len(replaced) == 1:
                raise PermissionError("partial-secret")
        replace(source, target)

    monkeypatch.setattr(os, "replace", observe)
    record(worker, "server")
    assert path.read_bytes() == b"partial-secret" and not reports(worker)
    assert "PermissionError" in caplog.text and "partial-secret" not in caplog.text
    record(worker, "server", "second")
    assert replaced == [True, True] and len(reports(worker)) == 1
    assert server.get(URL).json()["keys"] == [["p", "job"], ["p", "second"]]


def test_share_success_wakes_failed_usage(worker, server, now):
    worker.remote.side_effect = TimeoutError
    record(worker, "private")
    worker.remote.side_effect = worker.transport
    with db.get_connection() as conn:
        conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('private','private','me')")
    worker._usage.publisher.share_changed()
    now[0] += 1
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert server.get(URL).json()["keys"] == [["p", "hidden"]]


def test_rejected_share_does_not_schedule_usage(worker, now, monkeypatch):
    monkeypatch.setattr(selection_monitor, "_usage", worker._usage)
    record(worker, "private")
    worker.sent.clear()
    with monkeypatch.context() as patch:
        patch.setattr(publish._proxy, "proxying", lambda: True)
        patch.setattr(publish, "publish_bundle_to_server",
                      lambda ids: publish.PublishBundleResult({"published": 0}, {}, 0))
        publish.publish_to_shared(publish.PublishToSharedIn(gen_ids=["private"]), None)
    now[0] += 2
    worker._usage.publisher.tick(worker)
    wait_for_send(worker)
    assert not worker.sent


@pytest.mark.parametrize("action", ["publish", "folder", "unpublish"])
def test_share_success_advances_one_usage_sync(worker, server, now, monkeypatch, action):
    monkeypatch.setattr(selection_monitor, "_usage", worker._usage)
    record(worker, "server" if action == "unpublish" else "private")
    monkeypatch.setattr(publish._proxy, "proxying", lambda: True)
    monkeypatch.setattr(publish._proxy, "base_url", lambda: ORIGIN)
    worker.sent.clear()
    if action == "unpublish":
        monkeypatch.setattr(share, "_prepare_proxy_intent", lambda **kwargs: kwargs)
        monkeypatch.setattr(share, "_transition_proxy_intent", lambda *a, **kw: False)
        monkeypatch.setattr(share, "kick_share_state_reconciler", lambda: None)
        monkeypatch.setattr(share.remote_commands, "send", lambda *a, **kw: {"shared": False})
        with db.get_connection() as conn:
            conn.execute("DELETE FROM share WHERE generation_id='server'")
        share.unpublish("server", None)
    else:
        monkeypatch.setattr(publish, "publish_bundle_to_server",
                            lambda ids: publish.PublishBundleResult({"published": len(ids)}, {}, len(ids)))
        with db.get_connection() as conn:
            conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES('private','private','me')")
        if action == "folder":
            monkeypatch.setattr(publish, "_FOLDER_SHARE_CHUNK", 1)
            monkeypatch.setattr(publish, "current_account", lambda req: {"creator_uid": "one"})
            monkeypatch.setattr(repo, "folder_share_candidates", lambda *args: ["private", "second"])
            assert publish._publish_folder_pinned("p", "folder", None)["accepted"] == 2
        else:
            for gid in ("private", "second"):
                publish.publish_to_shared(publish.PublishToSharedIn(gen_ids=[gid]), None)
    monkeypatch.setattr(publish._proxy, "proxying", lambda: False)
    for now[0] in (1, 2, 3):
        worker._usage.publisher.tick(worker)
        wait_for_send(worker)
    assert sum(path.endswith("/state") for path, _ in worker.sent) == 1
    assert [r["generation_ids"] for r in reports(worker)] == ([[]] if action == "unpublish" else [["private"]])


@pytest.mark.parametrize("event", ["retry", "login", "reconnect"])
def test_closed_resolve_syncs_once_per_event(worker, server, now, monkeypatch, event):
    record(worker, "server", rid="one")
    record(worker, "second", rid="two")
    worker.remote.side_effect = TimeoutError
    record(worker, rid="one")
    record(worker, rid="one")
    worker.remote.side_effect = worker.transport
    worker.sent.clear()
    if event == "retry":
        now[0] = 5
    elif event == "login":
        monkeypatch.setattr(resolve_usage.active_account, "account_epoch", lambda: 77)
    else:
        worker._usage.publisher.reconnect = lambda: 1
    for _ in range(3):
        worker._usage.publisher.tick(worker)
        wait_for_send(worker)
    assert server.get(URL).json()["keys"] == [["p", "second"]]
    states = [body for path, body in worker.sent if path.endswith("/state")]
    assert len(states) == 1
    assert set(states[0]["resolve_project_ids"]) == ({"one"} if event == "retry" else {"one", "two"})
    assert [row["resolve_project_id"] for row in reports(worker)] == ["one"]
