"""대시보드 길이·결과 수의 혼합 버전, 삭제와 재전송 계약."""

import json
import re
import sqlite3

import pytest

from app import db, manage_db, repo
from app.repo import manage_telemetry as telemetry, trash
from app.routers import manage
from app.services import telemetry_drain as delivery


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(manage_db, "MANAGE_DB_PATH", tmp_path / "manage.db")
    manage_db.init_manage_db()


@pytest.fixture
def content(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content.db"))
    db.init_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        telemetry._ensure_schema(conn)


def push(gid="g", **fields):
    assert manage_db.upsert_facts("a@x", "me", [{"local_gen_id": gid, **fields}]) == (1, [])


def results():
    with manage_db.get_connection() as conn:
        return {row[0]: tuple(row[1:]) for row in conn.execute(
            "SELECT local_gen_id,duration_seconds,result_count FROM team_generation_fact"
        )}


def test_legacy_schema_and_named_insert(tmp_path, monkeypatch):
    path = tmp_path / "legacy.db"
    monkeypatch.setattr(manage_db, "MANAGE_DB_PATH", path)
    old = "\n".join(line for line in manage_db._SCHEMA.splitlines()
                    if not line.strip().startswith(("duration_seconds ", "result_count ")))
    conn = sqlite3.connect(path)
    try:
        conn.executescript(old)
        columns = [r[1] for r in conn.execute("PRAGMA table_info(team_generation_fact)")]
        assert "result_count" not in columns and "duration_seconds" not in columns
    finally:
        conn.close()
    manage_db.init_manage_db()
    manage_db.init_manage_db()
    with manage_db.get_connection() as conn:
        values = dict(id="old", account_email="a@x", local_gen_id="g", workspace_scope="unknown")
        conn.execute(f"INSERT INTO team_generation_fact({','.join(columns)}) "
                     f"VALUES({','.join('?' for _ in columns)})", [values.get(c) for c in columns])
    assert results() == {"g": (None, None)}


def test_invalid_items_do_not_reject_batch(ledger, monkeypatch):
    monkeypatch.setattr(manage, "_push_acc", lambda _: dict(email="a@x", creator_uid="me"))
    invalid = [(True, False), (0, -1), (-1, 1.0), (86400.1, 10001), (float("inf"), []),
               (float("nan"), "1"), ({}, True), (10**400, 10**400)]
    items = [dict(local_gen_id=str(i), duration_seconds=d, result_count=c)
             for i, (d, c) in enumerate(invalid + [(86400, 10000), (None, 0), (0.25, 1)])]
    reply = manage.telemetry_push(manage.TelemetryPushIn(items=items), None)
    assert reply["fact_duration"] == 1 and reply["upserted"] == len(items)
    data = results()
    assert [data[str(i)] for i in range(len(items))] == (
        [(None, None)] * len(invalid) + [(86400, 10000), (None, 0), (0.25, 1)]
    )


def test_old_new_and_tombstone(ledger):
    push(duration_seconds=12, result_count=3)
    push()
    assert results()["g"] == (12, 3)
    push(duration_seconds=4, result_count=1)
    assert results()["g"] == (4, 1)
    push(duration_seconds=None, result_count=1)
    assert results()["g"] == (None, 1)
    push(duration_seconds=8, result_count=2, project_id="p", real_credits=7)
    push(is_deleted=True)
    assert results()["g"] == (8, 2)
    push(is_deleted=True, duration_seconds=3, result_count=1, project_id="other", real_credits=0)
    assert results()["g"] == (3, 1)
    push(is_deleted=True, duration_seconds=None, result_count=0)
    assert results()["g"] == (None, 0)
    with manage_db.get_connection() as conn:
        assert tuple(conn.execute("SELECT project_id,real_credits,is_deleted FROM team_generation_fact")
                     .fetchone()) == ("p", 7, 1)


def test_job_moves_keep_only_unambiguous_pairs(ledger):
    push(job_id="job", duration_seconds=9, result_count=2)
    push("new", job_id="job")
    assert results() == {"new": (9, 2)}
    push("image", job_id="job", result_count=1)
    assert results() == {"image": (None, 1)}
    push("other", duration_seconds=5, result_count=1)
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='job'")
    push("other", job_id="job")
    assert results() == {"other": (5, 1)}
    push("duplicate", duration_seconds=4, result_count=2)
    with manage_db.get_connection() as conn:
        conn.execute("UPDATE team_generation_fact SET job_id='job'")
    push("moved", job_id="job", is_deleted=True)
    assert results() == {"moved": (None, None)}


def generation(conn, gid, uid="me", params=None, types=()):
    conn.execute(
        "INSERT INTO generation(id,worker_id,prompt,status,created_at,creator_uid,params) "
        "VALUES(?,'me','private','done','2026-12-16',?,?)", (gid, uid, params),
    )
    conn.executemany("INSERT INTO asset(id,generation_id,type,file_path) VALUES(?,?,?,?)",
                     [(f"{gid}-{i}", gid, kind, f"/{gid}-{i}") for i, kind in enumerate(types)])


def test_payload_and_delete_snapshot(content):
    cases = [
        ("mixed", '{"duration":"4.25","other":"private"}', ["video", "image", "video"], 8.5),
        ("image", '{"duration":4}', ["image"], None),
        ("audio", '{"duration":4}', ["audio"], None),
        ("empty", '{"duration":4}', [], None),
        ("limit", '{"duration":3600}', ["video"] * 24, 86400),
        ("over", '{"duration":3600}', ["video"] * 25, None),
        ("video", '{"duration":2.5}', ["video"], 2.5),
    ]
    for i, raw in enumerate(["{}", "{", "[]", '{"duration":true}', '{"duration":NaN}',
                             '{"duration":"Infinity"}', '{"duration":3601}', '{"duration":0}',
                             '{"duration":-1}', '{"duration":"bad"}']):
        cases.append((str(i), raw, ["video"], None))
    with db.get_connection() as conn:
        for gid, raw, types, _ in cases:
            generation(conn, gid, params=raw, types=types)
        gen = conn.execute("SELECT * FROM generation WHERE id='mixed'").fetchone()
        snapshot = trash._telemetry_snapshot(conn, "mixed", gen)
    assert (snapshot["duration_seconds"], snapshot["result_count"]) == (8.5, 3)
    facts = {r["local_gen_id"]: r for r in telemetry.build_telemetry_facts(my_uid="me")}
    assert "private" not in json.dumps([facts, snapshot]) and "params" not in snapshot
    for gid, _, types, duration in cases:
        assert "params" not in facts[gid] and "_videos" not in facts[gid]
        assert (facts[gid]["duration_seconds"], facts[gid]["result_count"]) == (duration, len(types))


def marker():
    return repo.get_setting("telemetry_duration_backfill_origin")


def outbox():
    with db.get_connection() as conn:
        return {r["local_gen_id"]: dict(r) for r in conn.execute("SELECT * FROM telemetry_outbox")}


def test_backfill_preserves_queue_and_rolls_back_if_connection_changed(content):
    with db.get_connection() as conn:
        for gid in ("new", "sent", "pending", "failed", "deleted", "tomb"):
            generation(conn, gid)
        generation(conn, "foreign", uid="other")
        conn.execute("UPDATE generation SET deleted_at='x' WHERE id='deleted'")
    telemetry.mark_telemetry_dirty(["sent", "pending", "failed"])
    telemetry.mark_telemetry_tombstone("tomb", {"creator_uid": "me"})
    before = outbox()
    telemetry.mark_telemetry_failed([before["failed"]], "offline")
    telemetry.mark_telemetry_pushed([before["sent"], before["tomb"]])
    with db.get_connection() as conn:
        conn.execute("UPDATE telemetry_outbox SET dirty_at='old' WHERE local_gen_id='sent'")
    before = outbox()
    assert not telemetry.register_duration_backfill("A", "me", lambda: "B")
    assert outbox() == before and not marker()
    assert telemetry.register_duration_backfill("A", "me")
    after = outbox()
    assert set(after) == set(before) | {"new"}
    for gid in ("pending", "failed", "tomb"):
        assert after[gid] == before[gid]
    assert after["sent"]["dirty_rev"] == before["sent"]["dirty_rev"] + 1
    assert after["sent"]["pushed_at"] is None
    for gid in ("new", "sent"):
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", after[gid]["dirty_at"])
    assert not telemetry.register_duration_backfill("A", "me")
    assert outbox() == after


def test_marker_requires_support_uid_and_acceptance_then_repeats_per_origin(content):
    with db.get_connection() as conn:
        generation(conn, "recent")
        generation(conn, "old")
    calls = []

    def send(origin="A", uid="me", supported=True, skip=False):
        telemetry.mark_telemetry_dirty(["recent"])

        def accept(items):
            ids = sorted(item["local_gen_id"] for item in items)
            calls.append(ids)
            return dict(upserted=0 if skip else len(items), skipped=ids if skip else [],
                        **({"fact_duration": 1} if supported else {}))

        return delivery.drain_remote_telemetry(accept, my_uid=uid, target_origin=origin,
                                               current_origin=lambda: origin)

    send(supported=False)
    send(uid=None)
    assert send(skip=True)["failed"] == 1
    assert not marker() and "old" not in outbox()
    for origin, batches in [("A", 2), ("A", 1), ("B", 2), ("A", 2)]:
        calls.clear()
        send(origin)
        assert marker() == origin and len(calls) == batches
        assert calls[0] == ["recent"]
        if batches == 2:
            assert calls[1] == ["old", "recent"]


@pytest.mark.parametrize("mode,expected", [("full", 20), ("partial", 1), ("error", 1), ("short", 1)])
def test_remote_batch_limit_and_stop(monkeypatch, mode, expected):
    calls = []
    rows = [{"local_gen_id": "a"}, {"local_gen_id": "b"}]
    batch = dict(dirty=[{}] * (499 if mode == "short" else 500), facts=rows, sent=rows, non_sent=[])
    monkeypatch.setattr(delivery, "_prepare_batch", lambda **_: batch)
    monkeypatch.setattr(delivery.repo_manage, "mark_telemetry_pushed", lambda *a, **k: None)
    monkeypatch.setattr(delivery.repo_manage, "mark_telemetry_failed", lambda *a: None)

    def send(items):
        calls.append(items)
        if mode == "error":
            raise OSError("offline")
        return {"skipped": ["b"] if mode == "partial" else []}

    result = delivery.drain_remote_telemetry(send, my_uid="me")
    assert len(calls) == expected
    assert result["failed"] == {"error": 2, "partial": 1}.get(mode, 0)
    assert result["upserted"] == {"error": 0, "partial": 1}.get(mode, 2 * expected)


def test_pinned_success_rechecks_stored_connection_in_transaction(content, monkeypatch):
    from app.routers import _telemetry
    from app.services import hf_balance_delivery, shared_connection

    with db.get_connection() as conn:
        generation(conn, "ready", params='{"duration":"3"}', types=["video"])
    repo.set_setting(shared_connection.K_URL, "https://fixture.invalid")
    telemetry.mark_telemetry_dirty(["ready"])
    calls = []

    def post(method, path, *, base, body):
        calls.append((base, body["items"]))
        return {"fact_duration": 1, "upserted": 1, "skipped": []}

    monkeypatch.setattr(_telemetry, "MANAGE_ENABLED", True)
    monkeypatch.setattr(_telemetry._proxy, "proxying", lambda: True)
    monkeypatch.setattr(_telemetry._proxy, "proxy_json", post)
    monkeypatch.setattr(repo, "get_my_uid", lambda: "me")
    monkeypatch.setattr(_telemetry, "drain_remote_account_reports", lambda *a, **k: None)
    monkeypatch.setattr(hf_balance_delivery, "drain", lambda *a, **k: None)
    _telemetry._drain_once()
    assert len(calls) == 2 and marker() == "https://fixture.invalid"
    for origin, items in calls:
        assert origin == marker()
        item, = items
        assert (item["duration_seconds"], item["result_count"]) == (3, 1)
        assert "params" not in item and not any(key.startswith("_") for key in item)


@pytest.mark.parametrize("failed,expected", [(0, 20), (1, 1)])
def test_isolated_batch_limit_and_stop(monkeypatch, failed, expected):
    calls = []
    monkeypatch.setattr(delivery, "isolated_local_telemetry_enabled", lambda: True)
    monkeypatch.setattr(delivery, "init_manage_db", lambda: None)
    monkeypatch.setattr(delivery, "register_duration_backfill", lambda *a: True)
    monkeypatch.setattr(delivery, "_prepare_batch", lambda **_: {
        "dirty": [{}] * 500, "facts": [{}], "non_sent": [],
    })
    monkeypatch.setattr(delivery.repo_manage, "mark_telemetry_pushed", lambda *a, **k: None)

    def store(batch, uid):
        calls.append(uid)
        return 1, failed

    monkeypatch.setattr(delivery, "_store_isolated_batch", store)
    result = delivery._drain_isolated_telemetry(account_key=None, my_uid="me")
    assert len(calls) == expected and result["upserted"] == expected and result["failed"] == failed
