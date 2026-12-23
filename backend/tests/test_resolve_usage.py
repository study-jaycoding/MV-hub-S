"""가짜 Resolve와 격리한 계정 DB만 사용한다."""
import asyncio
import itertools
import json
import random
import sqlite3
import threading
from contextlib import closing, contextmanager, nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app import active_account, db, db_migrations, repo
from app.routers import resolve_integration
from app.services import export_names, project_folders, resolve_usage, shared_connection
from app.services import resolve_selection_worker as worker
from app.services.backup_verify import create_sqlite_snapshot, verify_restore_drill
from app.services.resolve_selection_monitor import ResolveSelectionMonitor, _UsageParts
from tests.test_resolve_bridge import FakeClip, FakeFolder, FakeMediaPool, FakeProject, FakeProjectManager, FakeResolve


def project_with_clips(count):
    pool = FakeMediaPool()
    project = FakeProject(pool)
    project.IsRenderingInProgress = lambda: False
    pool.GetSelectedClips = lambda: []
    folder = FakeFolder("cut")
    pool.root.children = [folder]
    folder.clips = [FakeClip(f"clip-{i}") for i in range(count)]
    folder.clips[0].usage = "1"
    return FakeResolve(FakeProjectManager(project)), project, folder


@pytest.mark.parametrize("fault", ["bin", "clips", "project", "render", "usage", "id", "list", "root", "busy", "metadata"])
def test_partial_scan_never_publishes(fault):
    resolve, project, folder = project_with_clips(150)
    gate = Mock()
    gate.acquire.return_value = True
    scan = worker.UsageScan(resolve)
    assert scan.step(gate) is None
    if fault == "bin":
        folder.children.append(FakeFolder("new"))
    elif fault == "clips":
        folder.clips[0] = FakeClip("other")
    elif fault == "project":
        project.unique_id = "switched"
    elif fault == "render":
        project.IsRenderingInProgress = lambda: True
    elif fault == "usage":
        folder.clips[-1].usage = ""
    elif fault == "id":
        folder.clips[-1].unique_id = ""
    elif fault == "list":
        folder.GetClipList = lambda: None
    elif fault == "root":
        project.media_pool.root = FakeFolder("Master")
    elif fault == "busy":
        gate.acquire.return_value = False
    else:
        folder.clips[-1].usage = "1"
        folder.clips[-1].GetThirdPartyMetadata = Mock(side_effect=OSError)
    with pytest.raises(RuntimeError):
        for _ in range(20):
            assert scan.step(gate) is None
    assert gate.release.call_count == gate.acquire.call_count - int(fault == "busy")


def test_poll_priority_gate_time_and_scan_interval(monkeypatch):
    resolve, project, folder = project_with_clips(500)
    now, held, reads, snapshots, beats, reports = [0.0], [], [], [], [], []
    started = [None]

    class Gate:
        def acquire(self, *_):
            assert started[0] is None
            started[0] = now[0]
            return True

        def release(self):
            held.append(now[0] - started[0])
            started[0] = None

    def read(clip, key=None):
        if key == "Usage":
            reads.append(now[0])
            now[0] += 0.001
        return original(clip, key)

    def sleep(seconds):
        now[0] += seconds
        if len(reports) == 2 or now[0] > 30:
            raise StopIteration

    def output(line, **_):
        assert started[0] is None
        if line == worker.BEAT_LINE:
            beats.append(now[0])
        elif line.startswith("MVHUB_RESOLVE_USAGE="):
            reports.append((now[0], json.loads(line.split("=", 1)[1])))

    original = FakeClip.GetClipProperty
    log = print
    monkeypatch.setattr(FakeClip, "GetClipProperty", read)
    monkeypatch.setattr(project.media_pool, "GetSelectedClips", lambda: snapshots.append(now[0]) or [])
    monkeypatch.setattr(worker, "_connect_resolve", lambda: resolve)
    monkeypatch.setattr(worker.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(worker.time, "sleep", sleep)
    monkeypatch.setattr(worker, "POLL_SECONDS", 0.05)
    monkeypatch.setattr("builtins.print", output)
    with pytest.raises(StopIteration):
        worker.main(Gate())
    assert len(reports) == 2 and len(reads) == 1000
    assert reports[0][1]["items"] == [{"file_path": "clip-0"}]
    scan_time = reports[0][0] - reads[0]
    work = sum(held) / 2
    assert work == pytest.approx(0.5)
    assert 10 * work - 0.001 <= reads[500] - reports[0][0] <= 10 * work + 0.251
    gaps = [b - a for a, b in zip(snapshots, snapshots[1:]) if reads[0] <= a < reports[0][0]]
    assert max(gaps) <= 0.051 and max(held) <= 0.1 and scan_time < 3
    assert len(beats) >= 3 and max(b - a for a, b in zip(beats, beats[1:])) < 2.3
    log(f"500 clips: selection={max(gaps):.3f}s gate={max(held):.3f}s scan={scan_time:.3f}s")


@pytest.mark.parametrize("cost,under_30", [(0.31 / 501, False), (0.0001, True)])
def test_5000_clip_removal_gate_cooldown(monkeypatch, store, cost, under_30):
    resolve, project, folder = project_with_clips(5000)
    folder.clips[0].usage = "0"
    rid = project.unique_id
    accept(store, report(rid, [{"generation_id": "local", "file_path": ""}]))
    assert usage()["keys"] == [["p", "job"]]
    now, starts, reports = [0.0], [], []
    original = FakeClip.GetClipProperty

    def read(clip, key=None):
        if key == "Usage":
            if clip is folder.clips[0]:
                starts.append(now[0])
            now[0] += cost
        return original(clip, key)

    def sleep(seconds):
        now[0] += seconds
        if len(reports) == 2 or now[0] > 100:
            raise StopIteration

    def output(line, **_):
        if line.startswith(worker.USAGE_PREFIX):
            reports.append((now[0], json.loads(line.removeprefix(worker.USAGE_PREFIX))))

    monkeypatch.setattr(FakeClip, "GetClipProperty", read)
    monkeypatch.setattr(worker, "_connect_resolve", lambda: resolve)
    monkeypatch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=sleep))
    monkeypatch.setattr(worker, "POLL_SECONDS", 0.05)
    monkeypatch.setattr(worker, "print", output, raising=False)
    with pytest.raises(StopIteration):
        worker.main()
    assert len(reports) == 2
    rest = starts[1] - reports[0][0]
    expected = max(3, 10 * 5000 * cost)
    # 이 가짜에는 타임라인이 없어 모양을 한 번 더 읽어 본다(SHAPE_SECONDS).
    assert expected - 0.001 <= rest <= expected + 0.251 + worker.SHAPE_SECONDS
    for index, (_, payload) in enumerate(reports):
        accept(store, report(rid, payload["items"]))
        assert usage()["keys"] == ([["p", "job"]] if index == 0 else [])
    elapsed = reports[1][0] - starts[0]
    print(f"5000 clips: work={5000 * cost:.3f}s rest={rest:.3f}s removal={elapsed:.3f}s")
    assert elapsed <= 45 and (elapsed < 30) is under_30


def test_slow_native_call_yields_to_beat_and_selection_and_ignores_unmarked_empty_path(monkeypatch):
    resolve, project, folder = project_with_clips(3)
    for clip in folder.clips:
        clip.path = ""
        clip.usage = "1"
    folder.clips[1].SetThirdPartyMetadata(worker.MVHUB_METADATA_KEY, json.dumps(
        {"version": 1, "generation_id": "local", "project_id": "p"}))
    folder.clips[2].usage = "0"
    events, reports, now = [], [], [0.0]
    original = FakeClip.GetClipProperty

    def read(clip, key=None):
        if key == "Usage":
            events.append("usage")
            if clip is folder.clips[0]:
                now[0] += 0.479
        return original(clip, key)

    def output(line, **_):
        if line == worker.BEAT_LINE:
            events.append("beat")
        if line.startswith(worker.USAGE_PREFIX):
            reports.append(json.loads(line.removeprefix(worker.USAGE_PREFIX)))

    def sleep(seconds):
        now[0] += seconds
        if reports or now[0] > 10:
            raise StopIteration

    monkeypatch.setattr(FakeClip, "GetClipProperty", read)
    monkeypatch.setattr(project.media_pool, "GetSelectedClips", lambda: events.append("selection") or [])
    monkeypatch.setattr(worker, "BEAT_SECONDS", 0.4)
    monkeypatch.setattr(worker, "_connect_resolve", lambda: resolve)
    monkeypatch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=sleep))
    monkeypatch.setattr(worker, "print", output, raising=False)
    with pytest.raises(StopIteration):
        worker.main()
    start = events.index("usage")
    assert events[start:start + 4] == ["usage", "beat", "selection", "usage"]
    assert reports[0]["items"] == [{"file_path": "", "generation_id": "local", "project_id": "p"}]


def test_empty_and_full_scans_are_complete_with_at_most_100_clips_per_gate(monkeypatch):
    resolve, project, folder = project_with_clips(500)
    gate = Mock()
    gate.acquire.return_value = True
    calls = []
    original = FakeClip.GetUniqueId

    def read(clip):
        calls[-1] += 1
        return original(clip)

    monkeypatch.setattr(FakeClip, "GetUniqueId", read)
    for count in (500, 0):
        folder.clips = folder.clips[:count]
        scan = worker.UsageScan(resolve)
        for _ in range(100):
            calls.append(0)
            result = scan.step(gate)
            if result:
                break
        assert result["resolve_project_id"] == project.unique_id
        assert len(result["items"]) == int(bool(count))
    assert sum(calls) == 1000 and max(calls) <= 100
    assert gate.release.call_count == gate.acquire.call_count


def report(rid="r", items=None):
    return {"resolve_project_id": rid, "name": "편집", "items": [] if items is None else items}


def test_fragment_order_and_selection(monkeypatch):
    async def run():
        monitor = ResolveSelectionMonitor()
        monitor._priming = True
        monitor._reader_closed = False
        stream = asyncio.StreamReader()
        process = Mock(stdout=stream)
        monitor._process = process
        seen = []
        monkeypatch.setattr(monitor, "_handle_usage", AsyncMock(side_effect=lambda data, *_: seen.append(data)))
        monkeypatch.setattr(worker, "MAX_LINE_BYTES", 500)
        payload = report(items=[{"file_path": "한" * 30 + str(i)} for i in range(12)])
        lines = worker.usage_lines(payload, 1)
        assert len(lines) > 2 and all(len(line.encode()) <= 500 for line in lines)
        task = asyncio.create_task(monitor._read_selections(process))

        def put(line):
            stream.feed_data((line + "\n").encode())

        put(lines[0])
        put(worker.RESULT_PREFIX + '{"selected_count":0}')
        put(worker.BEAT_LINE)
        put(worker.RESULT_PREFIX + '{"selected_count":1,"generation_id":"a"}')
        put(lines[-1])
        for line in worker.usage_lines(payload, 2):
            put(line)
        put(worker.RESULT_PREFIX + '{"selected_count":1,"generation_id":"b"}')
        for _ in range(10):
            await asyncio.sleep(0)
        assert seen == [payload] and monitor._worker_had_snapshot and not monitor._priming
        revision, raw = monitor._latest_line
        assert revision == 2 and monitor._parse_line(raw)["generation_id"] == "b"
        assert monitor._last_output > 0
        stream.feed_eof()
        await task

    asyncio.run(run())


def test_silence_watch_remains_live_during_usage_mapping(monkeypatch):
    from app.services import resolve_selection_monitor
    from tests.test_resolve_selection_monitor import ControlledProcess

    async def run():
        process = ControlledProcess()
        monitor = ResolveSelectionMonitor()
        monitor._process = process
        monitor._priming = True
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow(*_):
            entered.set()
            await release.wait()

        monkeypatch.setattr(monitor, "_handle_usage", slow)
        monkeypatch.setattr(resolve_selection_monitor, "_WORKER_SILENT_SECONDS", 0.3)
        monitor._reader_task = asyncio.create_task(monitor._read_selections(process))
        process.stdout.feed_data((worker.usage_lines(report(), 1)[0] + "\n").encode())
        await asyncio.wait_for(entered.wait(), 1)
        monitor._silence_task = asyncio.create_task(monitor._watch_silence(process))
        try:
            for _ in range(5):
                process.stdout.feed_data((worker.BEAT_LINE + "\n").encode())
                await asyncio.sleep(0.1)
            assert monitor._priming and not process.terminated.is_set()
            await asyncio.wait_for(process.terminated.wait(), 2)
        finally:
            release.set()
            await monitor.stop()

    asyncio.run(run())


@pytest.fixture
def store(tmp_path, monkeypatch):
    source = tmp_path / "source.db"
    monkeypatch.setenv("CONTENT_HUB_DB", str(source))
    db.init_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO project(id,name) VALUES('p','P'),('q','Q')")
        conn.execute("INSERT INTO generation(id,worker_id,project_id,prompt,job_id,status) "
                     "VALUES('local','me','p','prompt','job','done')")
    monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("https://test.invalid", "fake"))
    monitor = ResolveSelectionMonitor()
    monkeypatch.setattr(monitor, "_active_account_projects", lambda: ("test", "uid", ["p", "q"], "uid"))
    monkeypatch.setattr(monitor, "_active_account_identity", lambda: ("test", "uid"))
    monkeypatch.setattr(resolve_integration, "_require_local_resolve", Mock())
    from app.services import resolve_selection_monitor
    monkeypatch.setattr(resolve_selection_monitor.manager, "broadcast", AsyncMock())
    return monitor


def usage():
    return resolve_integration.get_resolve_usage(Mock())


_scan = itertools.count(1)


def spaced():
    """정기 간격만큼 떨어진 다음 읽기 (번호, 시작, 끝)."""
    n = next(_scan)
    return n, n * 10.0, n * 10.0


def accept(monitor, data, read=None):
    asyncio.run(monitor._handle_usage(data, monitor._usage_epoch(), read or spaced()[1:]))


@pytest.fixture
def clock(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(resolve_usage, "monotonic", lambda: now[0])
    return now


def test_union_shrink_confirmation_rollback_and_retry(store, clock):
    from app.services.resolve_selection_monitor import manager
    item = {"generation_id": "local", "project_id": "p", "file_path": ""}
    for rid in ("one", "two"):
        accept(store, report(rid, [item]))
        accept(store, report(rid, [item]))
    assert usage()["keys"] == [["p", "job"]]
    assert len(usage()["reports"]) == 2 and manager.broadcast.await_count == 2
    assert manager.broadcast.await_args.args[0]["type"] == "resolve_usage"
    accept(store, report("one"))
    assert all(row["seq"] == 1 for row in usage()["reports"])
    accept(store, report("one", [item]))
    accept(store, report("one"))
    assert all(row["seq"] == 1 for row in usage()["reports"])
    accept(store, report("one"))
    assert usage()["keys"] == [["p", "job"]]
    assert {row["resolve_project_id"]: row["seq"] for row in usage()["reports"]} == {"one": 2, "two": 1}
    with db.get_connection() as conn:
        conn.execute("CREATE TRIGGER fail BEFORE UPDATE ON resolve_usage_report BEGIN SELECT RAISE(ABORT,'test'); END")
    accept(store, report("two"))
    accept(store, report("two"))
    assert usage()["keys"] == [["p", "job"]]
    with db.get_connection() as conn:
        conn.execute("DROP TRIGGER fail")
    clock[0] += 60
    accept(store, report("two"))
    accept(store, report("two"))
    assert usage()["keys"] == []


@pytest.mark.parametrize("change", ["account", "server", "db", "worker"])
def test_stale_lookup_cannot_commit(store, monkeypatch, change):
    def remote(*args, **kwargs):
        if change == "account":
            active_account.bump_account_epoch()
        elif change == "server":
            monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("https://other.invalid", "fake"))
        elif change == "db":
            db.flush_pool()
        else:
            store._process_epoch += 1
        return 200, {"authority": "team", "items": {"s": {"id": "s", "project_id": "p", "job_id": "j", "shared": True}}}

    store._usage_request = Mock(side_effect=remote)
    accept(store, report(items=[{"project_id": "p", "generation_id": "s", "file_path": ""}]))
    store._usage_request.assert_called_once()
    assert usage() == {"keys": [], "removed": [], "reports": []}
    if change == "worker":
        store._usage_request = Mock(return_value=(200, {"authority": "team", "items": {}, "missing": ["s"]}))
        accept(store, report(items=[{"project_id": "p", "generation_id": "s", "file_path": ""}]))
        store._usage_request.assert_called_once()
        assert usage()["keys"] == []


def test_missing_token_defers_whole_report_but_standalone_can_remove(store, monkeypatch):
    card = {"id": "server", "project_id": "p", "job_id": "team-job", "shared": True}
    store._usage_request = Mock(return_value=(200, {"authority": "team", "items": {"server": card}}))
    remote = {"file_path": "", "generation_id": "server"}
    accept(store, report(items=[remote, {"file_path": "", "generation_id": "local"}]))
    before = usage()
    assert before["keys"] == [["p", "job"], ["p", "team-job"]]
    monkeypatch.setattr(shared_connection, "stored_connection", lambda: ("https://test.invalid", None))
    for _ in range(2):
        accept(store, report(items=[remote]))
    store._usage_request.assert_called_once()
    assert usage() == before
    store._usage_request = None
    for _ in range(2):
        accept(store, report(items=[remote]))
    assert usage()["keys"] == []


def test_local_move_refreshes_stamp_and_original_at_60s(store, clock, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    root.mkdir()
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook2(root, "")
    ident = export_names.Ident("p", "P", "job", "local", "worker")
    name = book.allocate(ident, "davinci", ".mp4", [root])
    book.mark_done(ident, "davinci")
    data = report(items=[{"file_path": str(root / name), "generation_id": "local", "project_id": "p"}])
    accept(store, data)
    assert usage()["keys"] == [["p", "job"]]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET project_id='q' WHERE id='local'")
    clock[0] = 60
    accept(store, data)
    assert usage()["keys"] == [["q", "job"]]
    assert usage()["reports"][0]["unknown_count"] == 0


def test_local_generation_id_wins_over_stale_job(store, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    root.mkdir()
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook(root, "", "fin")
    name = book.allocate("old-job", ".mp4", root)
    book.mark_done("old-job")
    accept(store, report(items=[{"file_path": path, "generation_id": "local", "job_id": "old-job"}
                                for path in ("", str(root / name))]))
    assert usage()["keys"] == [["p", "job"]]
    assert usage()["reports"][0]["unknown_count"] == 0


def test_unknown_debounce_changed_data_and_team_unshare(store, clock, monkeypatch):
    card = {"id": "s", "project_id": "p", "job_id": "team-job", "shared": True}
    store._usage_request = Mock(return_value=(200, {"authority": "team", "items": {"s": card}}))
    projects = Mock(wraps=store._active_account_projects)
    monkeypatch.setattr(store, "_active_account_projects", projects)
    known = {"file_path": "", "generation_id": "s"}
    first = report(items=[known, {"file_path": "audio.wav"}])
    accept(store, first)
    clock[0] = 30
    accept(store, first)
    assert projects.call_count == store._usage_request.call_count == 1
    changed = report(items=[*first["items"], {"file_path": "video.mp4"}])
    accept(store, changed)
    assert usage()["reports"][0]["unknown_count"] == 2
    store._usage_request.assert_called_once()
    store._usage_request.return_value = (200, {"authority": "team", "items": {}, "missing": ["s"]})
    clock[0] = 60
    accept(store, changed)
    assert store._usage_request.call_count == 2
    assert usage()["keys"] == [["p", "team-job"]]
    accept(store, changed)
    assert usage()["keys"] == []


def test_changed_report_reuses_successful_batch_after_error(store):
    ids = [f"id-{i:03}" for i in range(501)]
    data = report(items=[{"generation_id": key, "file_path": ""} for key in ids])
    first = {key: {"id": key, "project_id": "p", "shared": True} for key in ids[:500]}
    store._usage_request = Mock(side_effect=[
        (200, {"authority": "team", "items": first}), (503, {}),
        (200, {"authority": "team", "items": {}, "missing": ids[500:]}),
    ])
    accept(store, data)
    assert usage()["reports"] == []
    accept(store, report(items=[*data["items"], {"file_path": "music.wav"}]))
    assert store._usage_request.call_args.kwargs["body"]["gen_ids"] == ids[500:]
    assert len(usage()["keys"]) == 500


def test_team_unshare_cannot_be_undone_by_cached_ledger(store, clock, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    root.mkdir()
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook(root, "", "fin")
    name = book.allocate("team-job", ".mp4", root)
    book.mark_done("team-job")
    data = report(items=[{"file_path": str(root / name)}])
    card = {"id": "s", "project_id": "p", "job_id": "team-job", "shared": True}
    store._usage_request = Mock(return_value=(200, {"authority": "team", "items": {"team-job": card}}))
    accept(store, data)
    assert usage()["keys"] == [["p", "team-job"]]
    clock[0] = 60
    store._usage_request.return_value = (200, {"authority": "team", "items": {}, "missing": ["team-job"]})
    accept(store, data)
    assert usage()["keys"] == [["p", "team-job"]]
    accept(store, data)
    assert usage()["keys"] == []


@pytest.mark.parametrize("interruption", ["ledger", "replace", "busy"])
def test_interrupted_report_retries_immediately(store, clock, tmp_path, monkeypatch, interruption):
    data = report(items=[{"file_path": str(tmp_path / "Render" / "clip.mp4"), "generation_id": "local"}])
    monkeypatch.setattr(project_folders, "effective_root_path", lambda _: "")
    replace = resolve_usage.records.replace

    def interrupt(*args):
        if interruption == "busy":
            state = db.pool_state_nowait()
            patch.setattr(db, "pool_state_nowait", Mock(side_effect=[None, state]))
        else:
            store._process_epoch += 1
        if interruption == "ledger":
            raise RuntimeError
        return replace(*args)

    with monkeypatch.context() as patch:
        if interruption == "ledger":
            patch.setattr(resolve_usage, "_ledger_paths", interrupt)
        else:
            patch.setattr(resolve_usage.records, "replace", interrupt)
        with pytest.raises(RuntimeError):
            store._usage.record(data, store._usage_epoch(), store, spaced()[1:])
    assert usage()["reports"] == []
    accept(store, data)
    assert usage()["keys"] == [["p", "job"]]


def test_replace_rechecks_after_concurrent_commit(store, monkeypatch):
    keys = {("p", "job")}
    with (db.get_connection() as conn, closing(sqlite3.connect(db.get_db_path(), timeout=0)) as other,
          monkeypatch.context() as patch):
        patch.setattr(resolve_usage.records, "get_connection", lambda: nullcontext(conn))
        queries = []

        def commit_between_reads(sql):
            queries.append(sql)
            if sql.startswith(("BEGIN IMMEDIATE", "DELETE FROM resolve_usage")) and not other.total_changes:
                other.execute("UPDATE project SET name='moved' WHERE id='p'")
                other.commit()

        conn.set_trace_callback(commit_between_reads)
        try:
            assert resolve_usage.records.replace("r", "편집", keys, 0, False, lambda: True) == "changed"
        finally:
            conn.set_trace_callback(None)
        assert other.total_changes == 1 and not other.in_transaction
        lock = queries.index("BEGIN IMMEDIATE")
        assert all(any("FROM resolve_usage_report" in sql for sql in part)
                   for part in (queries[:lock], queries[lock:]))
    assert usage()["keys"] == [["p", "job"]]


def test_no_write_lock_on_identical_refresh(store, clock, monkeypatch):
    data = report(items=[{"file_path": "", "generation_id": "local"}])
    accept(store, data)
    queries = []
    with db.get_connection() as conn:
        conn.set_trace_callback(queries.append)
        try:
            monkeypatch.setattr(resolve_usage.records, "get_connection", lambda: nullcontext(conn))
            clock[0] = 60
            store._usage.record(data, store._usage_epoch(), store, spaced()[1:])
        finally:
            conn.set_trace_callback(None)
    assert any("FROM generation " in sql for sql in queries)
    assert not any("BEGIN IMMEDIATE" in sql for sql in queries)


def test_worker_restart_counts_again_but_keeps_paths(store, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    root.mkdir()
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook(root, "", "fin")
    name = book.allocate("job", ".mp4", root)
    book.mark_done("job")
    read = Mock(wraps=export_names.NameBook)
    monkeypatch.setattr(export_names, "NameBook", read)
    data = report(items=[{"file_path": str(root / name)}])
    accept(store, data)
    assert usage()["keys"] == [["p", "job"]]
    accept(store, report())

    async def restarted(n):  # 새 작업자의 줄을 진짜 길로 읽는다. 번호는 1부터 다시 센다.
        stream = asyncio.StreamReader()
        stream.feed_data((worker.usage_lines(report(), n, *spaced()[1:])[0] + "\n").encode())
        stream.feed_eof()
        await store._read_selections(Mock(stdout=stream))
        await store._usage_task
    store._process_epoch += 1
    # 앞 작업자가 끝나며 잃은 결과가 있을 수 있어 처음부터 다시 센다.
    asyncio.run(restarted(1))
    assert usage()["keys"] == [["p", "job"]]
    asyncio.run(restarted(2))
    assert usage()["keys"] == []
    accept(store, data)
    read.assert_called_once()


def test_busy_pool_does_not_discard_next_report(monkeypatch):
    async def run():
        monitor = ResolveSelectionMonitor()
        stream = asyncio.StreamReader()
        monkeypatch.setattr(monitor, "_handle_usage", AsyncMock())
        monkeypatch.setattr(db, "pool_state_nowait", Mock(side_effect=[(1, False), None, (1, False)]))
        for n in (1, 2):
            stream.feed_data((worker.usage_lines(report(str(n)), n)[0] + "\n").encode())
        stream.feed_eof()
        await monitor._read_selections(Mock(stdout=stream))
        await asyncio.sleep(0)
        monitor._handle_usage.assert_awaited_once()
        assert monitor._handle_usage.await_args.args[0] == report("2")

    asyncio.run(run())


def test_slow_identical_queue_keeps_only_valid_confirmation(store):
    accept(store, report(items=[{"file_path": "", "generation_id": "local"}]))
    accept(store, report())

    async def run(queued):
        stream = asyncio.StreamReader()
        for n, rid in enumerate(queued, 1):
            stream.feed_data((worker.usage_lines(report(rid), *spaced())[0] + "\n").encode())
        stream.feed_eof()
        await store._read_selections(Mock(stdout=stream))
        await store._usage_task

    asyncio.run(run(["other", "r", "r"]))
    assert usage()["keys"] == [["p", "job"]]
    asyncio.run(run(["r", "r"]))
    assert usage()["keys"] == []


def test_stop_interrupts_ledger_before_next_folder(store, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    root.mkdir()
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    entered, release = threading.Event(), threading.Event()

    def read(*_):
        entered.set()
        assert release.wait(3)
        return {}

    names = Mock(side_effect=read)
    monkeypatch.setattr(export_names.NameBook2, "confirmed_keys", names)
    data = report(items=[{"file_path": str(root / folder / "x.mp4")} for folder in ("a", "b", "c")])

    async def run():
        store._usage_task = asyncio.create_task(store._handle_usage(data, store._usage_epoch(), spaced()[1:]))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            stop = asyncio.create_task(store.stop())
            await asyncio.wait_for(store._selection_ready.wait(), 2)
        finally:
            release.set()
        await asyncio.wait_for(stop, 2)

    asyncio.run(run())
    names.assert_called_once()
    assert usage()["reports"] == []


def test_account_pointer_switch_discards_late_team_result_and_requeries(store, tmp_path, monkeypatch):
    monkeypatch.setattr(active_account, "_POINTER", tmp_path / "active.json")
    monkeypatch.setattr(active_account, "_cache", [False, None])
    active_account.set_active("one@example.invalid", "one")
    monitor = ResolveSelectionMonitor()
    data = report(items=[{"file_path": "", "generation_id": "s"}])
    card = {"id": "s", "project_id": "p", "job_id": "team-job", "shared": True}

    def remote(*_, **kwargs):
        if monitor._usage_request.call_count == 1:
            active_account.set_active("two@example.invalid", "two")
        return 200, {"authority": "team", "items": {"s": card}}

    monitor._usage_request = Mock(side_effect=remote)
    accept(monitor, data)
    assert active_account.active_uid() == "two"
    assert usage()["reports"] == []
    accept(monitor, data)
    assert monitor._usage_request.call_count == 2
    assert usage()["keys"] == [["p", "team-job"]]
    accept(monitor, report(items=[*data["items"], {"file_path": "music.wav"}]))
    assert monitor._usage_request.call_count == 2


def test_ledger_alias_old_number_conflict_missing_and_error(store, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    folder = root / "cut"
    folder.mkdir(parents=True)
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook2(root, "cut")

    def assign(job, gen, kind):
        ident = export_names.Ident("p", "P", job, gen, "worker")
        name = book.allocate(ident, kind, ".mp4", [folder])
        book.mark_done(ident, kind)
        return name

    old = assign(None, "foreign", "davinci")
    assign("remote-job", "server", "fin")
    book.link(export_names.Ident("p", "P", "remote-job", "foreign", "worker"))
    share = assign("remote-job", "server", "share")
    def remote(method, url, *, body, **_):
        assert method == "POST" and url.endswith("/api/generations/batch")
        assert body["authority"] == "team" and len(body["gen_ids"]) <= 500
        ids = body["gen_ids"]
        card = {"id": "server", "job_id": "remote-job", "project_id": "p", "shared": True}
        return 200, {"authority": "team", "items": {"server": card} if "server" in ids else {},
                     "missing": [key for key in ids if key != "server"]}

    store._usage_request = Mock(side_effect=remote)
    data = report(items=[{"project_id": "p", "generation_id": "foreign", "file_path": str(folder / old)},
                         {"project_id": "p", "generation_id": "server", "file_path": str(folder / "shared" / share)},
                         {"project_id": "p", "generation_id": "local", "file_path": str(folder / old)},
                         {"file_path": str(folder / "cut_fin_123.mp4")}])
    accept(store, data)
    assert usage()["keys"] == [["p", "remote-job"]]
    assert usage()["reports"][0]["unknown_count"] == 2
    before = usage()
    monkeypatch.setattr(project_folders, "render_root_state", lambda _: {"error": "NAS"})
    for _ in range(2):
        accept(store, report(items=[{"file_path": str(folder / "other.mp4")}]))
    assert usage() == before


def test_job_conflicting_with_confirmed_original_is_not_an_old_uuid(store, tmp_path, monkeypatch):
    root = tmp_path / "Render"
    folder = root / "cut"
    folder.mkdir(parents=True)
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    book = export_names.NameBook2(root, "cut")
    ident = export_names.Ident("p", "P", "job", "local", "worker")
    name = book.allocate(ident, "davinci", ".mp4", [folder])
    book.mark_done(ident, "davinci")
    item = {"file_path": str(folder / name), "generation_id": "foreign", "project_id": "p"}
    accept(store, report(items=[dict(item, job_id="other")]))
    assert not usage()["keys"] and usage()["reports"][0]["unknown_count"] == 1
    accept(store, report(items=[item]))
    assert usage()["keys"] == [["p", "job"]]


def test_remote_500_boundary_server_id_job_id_and_retry(store, clock):
    def remote(method, url, *, body, **_):
        assert body["authority"] == "team"
        return 200, {"authority": "team", "items": {
            key: {"id": key, "project_id": "p", "job_id": "job-" + key, "shared": True}
            for key in body["gen_ids"]}}

    data = report(items=[{"file_path": "", "generation_id": str(i), "project_id": "p"} for i in range(501)])
    store._usage_request = Mock(return_value=(200, {"authority": "team", "items": {}}))
    accept(store, data)
    assert usage()["reports"] == []
    clock[0] = 59
    accept(store, data)
    store._usage_request.assert_called_once()
    clock[0] = 60
    store._usage_request = Mock(side_effect=remote)
    accept(store, data)
    assert [len(call.kwargs["body"]["gen_ids"]) for call in store._usage_request.call_args_list] == [500, 1]
    assert usage()["keys"] == sorted([["p", f"job-{i}"] for i in range(501)])
    accept(store, data)
    assert store._usage_request.call_count == 2
    accept(store, report("other", [{"file_path": "", "generation_id": "foreign", "job_id": "job", "project_id": "p"}]))
    assert ["p", "job"] in usage()["keys"] and store._usage_request.call_count == 2


def test_ledger_confirmed_names_only_read_once_and_recheck_missing(store, tmp_path, monkeypatch, clock):
    root = tmp_path / "Render"
    folder = root / "cut"
    folder.mkdir(parents=True)
    monkeypatch.setattr(project_folders, "effective_root_path", lambda pid: str(root) if pid == "p" else "")
    legacy = export_names.NameBook(root, "cut", "fin")
    old = legacy.allocate("job", ".mp4", folder)
    legacy.mark_done("job")
    book = export_names.NameBook2(root, "cut")
    ident = export_names.Ident("p", "P", "job", "foreign", "worker")
    name = book.allocate(ident, "davinci", ".mp4", [folder])
    read = Mock(wraps=export_names.NameBook2)
    monkeypatch.setattr(export_names, "NameBook2", read)
    data = report(items=[{"file_path": str(folder / old)}, {"file_path": str(folder / name)}])
    accept(store, data)
    assert usage()["keys"] == [["p", "job"]] and usage()["reports"][0]["unknown_count"] == 1
    assert read.call_count == 1
    book.mark_done(ident, "davinci")
    clock[0] = 59
    accept(store, data)
    assert read.call_count == 1
    clock[0] = 60
    accept(store, data)
    accept(store, data)
    assert usage()["reports"][0]["unknown_count"] == 0 and read.call_count == 2
    before = usage()
    read.side_effect = export_names.RegistryError("unreadable")
    for _ in range(2):
        accept(store, report(items=[{"file_path": str(folder / "other.mp4")}]))
    assert usage() == before


def test_usage_route_is_local_and_cannot_bypass_guard(store, monkeypatch):
    from fastapi import HTTPException
    from app.routers import _proxy

    assert _proxy.is_local_path("/api/resolve/usage")
    assert any(route.path == "/api/resolve/usage" and route.methods == {"GET"}
               for route in resolve_integration.router.routes)
    monkeypatch.setattr(resolve_integration, "_require_local_resolve", Mock(side_effect=HTTPException(403)))
    with pytest.raises(HTTPException):
        usage()


def test_schema_upgrade_rerun_and_restore(store, tmp_path):
    with db.get_connection() as conn:
        assert not conn.execute("PRAGMA foreign_key_list(resolve_usage)").fetchall()
        assert [r[1] for r in conn.execute("PRAGMA table_info(resolve_usage)") if r[5]] == [
            "resolve_project_id", "project_id", "generation_key"]
        conn.execute("DROP TABLE resolve_usage")
        conn.execute("DROP TABLE resolve_usage_report")
        db_migrations._migrate(conn)
        conn.execute("INSERT INTO resolve_usage VALUES ('r','p','remote'),('r','q','remote')")
        conn.execute("INSERT INTO resolve_usage_report VALUES ('r','name',2,'now',0)")
        db_migrations._migrate(conn)
    db.init_db()
    backup = create_sqlite_snapshot(db.get_db_path(), tmp_path / "backup.db")
    restored = tmp_path / "restored.db"
    assert verify_restore_drill(backup, restored)["ok"]
    with closing(sqlite3.connect(restored)) as conn:
        assert conn.execute("SELECT count(*) FROM resolve_usage").fetchone()[0] == 2
        assert conn.execute("SELECT seq FROM resolve_usage_report").fetchone()[0] == 2

@pytest.fixture
def live(monkeypatch):
    """가짜 시계로 작업자를 돌린다. plan = [(시각, 할 일)], 돌려주는 값 = [(시각, 쓴 클립 수)].

    시각 3.0 = 두 번째 정기 스캔이 시작할 때로 맞추고 첫 결과는 뺀다. first=True 면 켠 때부터 그대로.
    """
    def run(plan, until, *, count=3, cost=0.0, gate=None, first=False, sink=None):
        resolve, project, folder = project_with_clips(count)
        folder.clips[0].usage = "0"
        now, reports, plan = [0.0], [], sorted(plan, key=lambda row: row[0])
        shift = [0.0 if first else None]
        world = SimpleNamespace(manager=resolve.project_manager, project=project, clips=folder.clips, now=now, id="t1", total=1, tracks={"video": [0, 0], "audio": [0]}, placed=None)
        world.at = lambda: now[0] - (shift[0] or 0.0)
        timeline = SimpleNamespace(
            GetUniqueId=lambda: world.id, GetTrackCount=lambda kind: len(world.tracks[kind]),
            GetItemListInTrack=lambda kind, index: (
                [SimpleNamespace(GetMediaPoolItem=lambda clip=clip: None if isinstance(clip, str) else clip, GetUniqueId=lambda clip=clip: f"item-{clip}")
                 for clip in world.placed]
                if world.placed is not None and (kind, index) == ("video", 1) else [None] * world.tracks[kind][index - 1]))
        project.GetCurrentTimeline = lambda: timeline
        project.GetTimelineCount = lambda: world.total
        original = FakeClip.GetClipProperty

        def read(clip, key=None):
            if key == "Usage":
                now[0] += cost
            return original(clip, key)

        def sleep(seconds):
            now[0] += seconds
            while shift[0] is not None and plan and plan[0][0] <= now[0] - shift[0]:
                plan.pop(0)[1](world)
            if now[0] - (shift[0] or 0.0) > until:
                raise StopIteration

        def output(line, **_):
            if line.startswith(worker.USAGE_PREFIX):
                if sink:
                    sink(line, world)
                if shift[0] is None:
                    shift[0] = now[0] + max(3.0, count * cost * 10) - 3.0
                else:
                    reports.append((now[0] - shift[0], len(json.loads(line.removeprefix(worker.USAGE_PREFIX))["items"])))

        with monkeypatch.context() as patch:
            patch.setattr(FakeClip, "GetClipProperty", read)
            patch.setattr(worker, "_connect_resolve", lambda: resolve)
            patch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=sleep))
            patch.setattr(worker, "POLL_SECONDS", 0.05)
            patch.setattr(worker, "print", output, raising=False)
            with pytest.raises(StopIteration):
                worker.main(gate)
        return reports
    return run


def put(index, usage="1", change=1):
    def edit(world):
        world.clips[index].usage = usage
        world.tracks["video"][0] += change
    return edit


def after(reports, moment):
    return [(round(at - moment, 2), used) for at, used in reports if at > moment]


def test_edit_starts_a_scan_and_removal_is_read_again_after_the_normal_rest(live):
    reports = after(live([(4.1, put(0)), (8.1, put(0, "0", -1))], 13), 4.1)
    assert reports[0][1] == 1 and reports[0][0] <= 0.4
    gone = [row for row in reports if row[0] > 4.0]
    assert [used for _, used in gone[:2]] == [0, 0]
    assert gone[0][0] <= 4.4 and 3.0 <= gone[1][0] - gone[0][0] <= 3.3


def test_edit_during_a_scan_is_read_again_right_after_it(live):
    # 200개 × 5ms = 스캔 1초. 첫 클립을 이미 읽은 뒤 넣는다.
    reports = after(live([(40.0, put(1)), (41.6, put(0))], 48, count=200, cost=0.005), 40.0)
    assert [used for _, used in reports[:2]] == [1, 2]
    assert reports[1][0] - reports[0][0] <= 5.5  # 쉬는 시간 3배 + 스캔. 앞당기지 않으면 11초 넘게 걸린다


def test_continuous_edits_rest_three_times_the_work(live):
    edits = [(30 + n * 0.3, put(n)) for n in range(60)]
    times = [at for at, _ in live(edits, 48, count=100, cost=0.005) if at > 30]
    gaps = [b - a for a, b in zip(times, times[1:])]
    assert len(gaps) >= 4 and min(gaps) >= 0.5 * 4


@pytest.mark.parametrize("fault", ["render", "list", "busy"])
def test_unreadable_shape_never_starts_a_scan(live, fault):
    gate = Mock()
    gate.acquire.return_value = True

    def broken(world):
        put(0)(world)
        if fault == "render":
            world.project.IsRenderingInProgress = lambda: True
        elif fault == "list":
            world.project.GetCurrentTimeline = Mock(side_effect=OSError)
        else:
            gate.acquire.return_value = False
    reports = live([(3.6, broken)], 30, gate=gate)
    if fault == "list":  # 정기 스캔은 그대로 돈다
        assert all(b[0] - a[0] >= 3.0 for a, b in zip(reports, reports[1:])) and len(reports) >= 8
    else:
        assert len(reports) == 1


def test_switching_timeline_or_project_is_not_an_edit(live):
    def tab(world):
        world.id = "t2" if world.id == "t1" else "t1"
        world.tracks["video"][0] += 5
    def switch(world):
        world.project.unique_id = "other"
        world.tracks["video"][0] += 5
    reports = live([(3.6 + n * 0.7, tab) for n in range(10)] + [(14.0, switch)], 25)
    assert all(b[0] - a[0] >= 3.0 for a, b in zip(reports, reports[1:])) and len(reports) >= 5


def test_failed_quick_scan_falls_back_to_the_normal_rest(live):
    calls = []

    def broken(world):
        put(0)(world)
        world.project.media_pool.GetRootFolder = lambda: calls.append(world.now[0]) or (_ for _ in ()).throw(OSError())
    live([(4.0, broken)], 15)
    assert len(calls) >= 3 and all(b - a >= 2.999 for a, b in zip(calls, calls[1:]))


def losing(world):
    world.clips[0].usage = "0"


def project(name, used, items):
    def switch(world):
        world.project.unique_id = name
        world.clips[0].usage = used
        world.tracks["video"][0] = items
    return switch


def test_edit_during_the_first_scan_is_not_lost(live):
    reports = live([(3.1, put(0))], 12, count=200, cost=0.005, first=True)
    assert reports[0][0] > 3.9 and reports[0][1] == 0  # 첫 읽기는 3초부터 1초쯤 걸리고, 이미 지나간 클립이라 못 본다
    assert next(at for at, used in reports if used == 1) <= 6.5


@pytest.mark.parametrize("name,value", [("GetTimelineCount", None), ("GetTimelineCount", True), ("GetTrackCount", False), ("GetTrackCount", -1)])
def test_bad_counts_are_not_edits(live, name, value):
    def bad(world):
        owner = world.project if name == "GetTimelineCount" else world.project.GetCurrentTimeline()
        good = getattr(owner, name)
        setattr(owner, name, lambda *_: value)
        world.heal = lambda: setattr(owner, name, good)
        losing(world)
    reports = live([(3.5, put(0)), (4.6, bad), (9.0, lambda world: world.heal())], 8.9)
    assert all(b[0] - a[0] >= 3.0 for a, b in zip(reports[1:], reports[2:])) and len(reports) >= 3
    resolve, owner, _ = project_with_clips(1)
    timeline = SimpleNamespace(GetUniqueId=lambda: "t", GetTrackCount=lambda _: 1, GetItemListInTrack=lambda *_: [])
    owner.GetCurrentTimeline, owner.GetTimelineCount = lambda: timeline, lambda: 1
    assert worker.timeline_shape(resolve, worker._NoGate())
    setattr(owner if name == "GetTimelineCount" else timeline, name, lambda *_: value)
    assert worker.timeline_shape(resolve, worker._NoGate()) is None


@pytest.mark.parametrize("tracks,cost", [(24, 0.04), (1, 0.024)])
def test_slow_reads_release_the_gate(tracks, cost):
    now, held = [0.0], Mock()
    held.acquire.return_value = True
    def slow(value):
        def read(*_):
            now[0] += cost
            return value
        return read
    timeline = SimpleNamespace(GetUniqueId=slow("t"), GetTrackCount=slow(tracks), GetItemListInTrack=slow([]))
    resolve, owner, _ = project_with_clips(1)
    owner.GetCurrentTimeline, owner.GetTimelineCount = slow(timeline), slow(1)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now[0]))
        assert worker.timeline_shape(resolve, held) is None
    assert now[0] <= 0.15 and held.release.call_count == 1


def test_reopened_project_waits_for_the_normal_scan(live):
    kept = {}

    def close(world):
        put(0, "0", -1)(world)
        manager = kept["manager"] = world.manager
        kept["project"], manager.project = manager.project, None

    def reopen(_world):
        kept["manager"].project = kept["project"]
    times = [at for at, _ in live([(3.5, put(0)), (5.0, close), (9.0, reopen)], 16) if at > 5.0]
    assert times[0] >= 12.0
    # 다시 열자마자 넣은 것도 앞당기지 않는다
    times = [at for at, _ in live([(3.5, put(0)), (5.0, close), (9.0, reopen), (9.8, put(1))], 16) if at > 5.0]
    assert times[0] >= 12.0


@pytest.mark.parametrize("back", [8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8])
@pytest.mark.parametrize("unreadable", [False, True])
def test_removal_before_a_project_round_trip_waits_for_the_normal_scan(live, back, unreadable):
    def returned(world):
        project("resolve-project-1", "0", 1)(world)
        if unreadable:
            world.total = None
    reports = live([(3.5, put(0)), (4.6, project("b", "1", 2)), (8.0, put(0, "0", -1)), (back, returned)], 20)
    assert next(at for at, _ in reports if at > back + 0.1) >= back + 3.0


def test_scan_of_a_project_opened_after_the_selection_read_is_dropped(live, monkeypatch):
    # 선택은 앞 프로젝트에서 읽고 스캔은 새 프로젝트에서 시작한 경우
    switched, original = [], worker.UsageScan

    def scan(resolve, last=None):
        if not switched:
            switched.append(True)
            resolve.project_manager.project.unique_id = "b"
        return original(resolve, last)
    monkeypatch.setattr(worker, "UsageScan", scan)
    assert live([], 9, first=True)[0][0] >= 6.0


def test_one_unreadable_shape_does_not_swallow_the_next_edit(live):
    # 정기 스캔을 시작하려는 바퀴에서 모양을 한 번만 못 읽고, 바로 뒤에 편집한다.
    def hide(world):
        world.total = None
    def edit(world):
        world.total = 1
        put(0)(world)
    reports = after(live([(8.9, hide), (9.1, edit)], 14), 9.1)
    assert reports[0][1] == 1 and reports[0][0] <= 0.5


def test_unreadable_first_shape_does_not_swallow_the_next_edit(live):
    # 켠 뒤 첫 스캔을 시작하려는 바퀴에서 모양을 한 번 못 읽고, 바로 뒤에 편집한다.
    def heal(world):
        world.total = 1
    reports = live([(0.0, lambda world: setattr(world, "total", None)), (3.1, heal), (3.2, put(0))], 5, first=True)
    assert reports[0][1] == 1 and reports[0][0] <= 3.6


def test_project_changed_between_selection_and_shape_starts_no_scan(live, monkeypatch):
    starts, moved, shape, original = [], [], worker.timeline_shape, worker.UsageScan

    def changed(resolve, gate):
        now = worker.time.monotonic()
        if starts and now >= starts[0] + 2.999 and not moved:  # 정기 스캔이 예정된 바로 그 바퀴
            moved.append(now)
            resolve.project_manager.project.unique_id = "b"
        return shape(resolve, gate)
    monkeypatch.setattr(worker, "timeline_shape", changed)
    monkeypatch.setattr(worker, "UsageScan", lambda resolve, last=None: starts.append(worker.time.monotonic()) or original(resolve, last))
    live([], 14, first=True)
    assert next(at for at in starts if at >= moved[0]) >= moved[0] + 3.0


@pytest.mark.parametrize("busy,expected", [(0.04, True), (0.2, False)])
def test_scan_waits_out_a_short_gate_conflict(live, busy, expected):
    gate = SimpleNamespace(acquire=lambda wait: wait == 0.0 or wait >= busy, release=lambda: None)
    assert bool(live([(3.5, put(0))], 12, gate=gate)) is expected


@pytest.fixture
def starts(monkeypatch):
    """스캔을 시작한 시각들."""
    times, original = [], worker.UsageScan
    monkeypatch.setattr(worker, "UsageScan", lambda resolve, last=None: times.append(worker.time.monotonic()) or original(resolve, last))
    return times


def test_switching_projects_during_a_scan_keeps_the_rest(live, starts):
    # 200개 × 5ms = 스캔 1초. 거의 다 읽었을 때 프로젝트를 바꾼다.
    live([(4.2, project("b", "0", 0))], 20, count=200, cost=0.005, first=True)
    assert starts[0] < 4.2 and starts[1] >= 4.2 + 9.0


def test_edit_at_the_scheduled_moment_keeps_the_rest(live, starts):
    live([], 20, count=200, cost=0.005, first=True)
    due = starts[1]
    starts.clear()
    # 정기 스캔을 시작하는 바로 그 바퀴에 편집이 보인다.
    live([(due - 0.01, put(5, "0"))], 40, count=200, cost=0.005, first=True)
    assert starts[1] == pytest.approx(due) and starts[2] - starts[1] >= 10.0


def test_removal_in_a_big_project_is_read_again_after_three_times_the_work(live, starts):
    # 200개 × 5ms = 읽기 1초. 하나를 빼면 다음 한 번만 3배, 그 뒤는 다시 10배를 쉰다.
    live([(1.0, lambda world: put(5)(world)), (6.0, put(5, "0", -1))], 40, count=200, cost=0.005, first=True)
    gaps = [b - a for a, b in zip(starts, starts[1:])]
    assert 6.0 <= starts[1] <= 6.4 and 4.0 <= gaps[1] <= 5.0 and gaps[2] >= 10.0


def test_gate_conflict_during_a_scan_keeps_the_rest(live, starts):
    gate = SimpleNamespace(busy=False, release=lambda: None)
    gate.acquire = lambda wait: not gate.busy
    live([(4.0, lambda _: setattr(gate, "busy", True)), (4.1, lambda _: setattr(gate, "busy", False)), (5.5, put(0))],
         20, count=200, cost=0.005, first=True, gate=gate)
    assert starts[0] < 4.0 and starts[1] >= 4.0 + 7.0


@pytest.fixture
def saved(live, store, clock):
    """작업자의 줄을 진짜 기록기에 넣는다. 돌려주는 값 = 저장된 마크가 바뀐 [(시각, 마크들)]. clip-0 → "g0"."""
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO generation(id,worker_id,project_id,prompt,status) VALUES(?,'me','p','x','done')",
                         [(f"g{n}",) for n in range(5)])

    def run(plan, until, *, before=(), fail=(), aliases=None, **options):
        store._usage = resolve_usage.UsageRecorder()
        rid = "resolve-project-1"
        with db.get_connection() as conn:
            conn.execute("DELETE FROM resolve_usage")
            conn.execute("DELETE FROM resolve_usage_report")
        if before:
            accept(store, report(rid, [{"generation_id": gid, "file_path": ""} for gid in before]))
        parts, history, count, lookup, number = _UsageParts(), [], itertools.count(1), resolve_usage._lookup, [0]

        def marks():
            with db.get_connection() as conn:
                return {row[0] for row in conn.execute("SELECT generation_key FROM resolve_usage WHERE resolve_project_id=?", (rid,))}

        def sink(line, world):
            data, read = parts.feed(line.encode(), 0)
            if parts.scan != number[0] + 1:  # 감시기와 같다: 번호가 끊기면 확인을 처음부터 다시 한다
                store._usage.pending.clear()
            number[0] = parts.scan
            clock[0] = world.now[0]
            failing = next(count) in fail
            resolve_usage._lookup = Mock(side_effect=OSError) if failing else lookup
            try:
                accept(store, data, read)
            finally:
                resolve_usage._lookup = lookup
            if not history or history[-1][1] != marks():
                history.append((round(world.at(), 2), marks()))

        def label(world):
            for n, clip in enumerate(world.clips[:5]):
                gid = (aliases or {}).get(n, f"g{n}")
                clip.GetThirdPartyMetadata = lambda *_, gid=gid: json.dumps({"version": 1, "generation_id": gid, "project_id": "p"})
                clip.usage = "0"
            world.tracks["video"][0] = 9
        live([(-1e9, label), *plan], until, count=5, first=True, sink=sink, **options)
        return history
    return run


def use(*indexes, usage="1"):
    """타임라인은 그대로 두고 사용 값만 바꾼다(잘못 읽은 0 을 흉내 낸다)."""
    def edit(world):
        for n in indexes:
            world.clips[n].usage = usage
    return edit


def lose(*indexes):
    return use(*indexes, usage="0")


def test_marks_follow_edits_quickly(saved):
    assert saved([(8.1, put(0)), (12.1, put(0, "0", -1))], 18)[1:] == [(pytest.approx(8.25, abs=0.2), {"g0"}), (pytest.approx(15.4, abs=0.3), set())]


def test_unrelated_edit_does_not_delay_a_removal(saved):
    # g0 을 빼고 확인을 기다리는 동안 이미 쓰는 g1 을 한 번 더 넣는다.
    history = saved([(1.0, use(0, 1)), (5.9, put(0, "0", -1)), (8.4, put(1))], 14)
    assert history[-1][1] == {"g1"} and history[-1][0] <= 9.8


def test_late_usage_value_is_read_by_the_scheduled_scan(saved):
    # 타임라인 모양이 먼저 바뀌고 사용 값은 0.2초 뒤에 바뀐다.
    history = saved([(5.7, put(0, "0")), (5.9, use(0))], 10)
    assert history[-1][1] == {"g0"} and history[-1][0] <= 6.6


def test_two_quick_wrong_reads_never_remove_a_mark(saved):
    used = [(1.0, use(0, 1))]
    # 프로젝트를 여는 중 첫 결과가 덜 읽히고, 그때 다른 항목을 넣는다.
    assert {"g0", "g1"} == saved([(3.3, put(4, "0")), (5.0, use(0, 1))], 14, before=("g0", "g1"))[-1][1]
    assert len(saved([(3.3, put(4, "0")), (5.0, use(0, 1))], 14, before=("g0", "g1"))) == 1
    # 덜 읽은 결과가 {} → {g0} 로 늘어난다.
    assert len(saved([(5.0, use(0)), (6.2, put(4, "0")), (8.0, use(1))], 14, before=("g0", "g1"))) == 1
    # 타임라인은 그대로인데 사용만 0 이고, 곧이어 다른 항목을 넣는다.
    assert len(saved([*used, (8.9, lose(0)), (9.3, put(4, "0")), (11.0, use(0))], 20)) == 1
    # 다른 항목을 뺀 것은 이미 담겼다. 뒤의 까닭 모를 감소에 그 근거를 쓰지 않는다.
    assert len(saved([*used, (7.0, put(4, "0", -1)), (8.9, lose(0)), (9.3, put(4, "0")), (11.0, use(0))], 20)) == 1
    # 하나를 뺐는데 다른 것까지 0 으로 읽는다 — 뺀 것과 함께 지우지 않는다.
    both = saved([*used, (7.0, lambda world: (put(1, "0", -1)(world), lose(0)(world))), (8.5, use(0))], 16)
    assert all("g0" in marks for _, marks in both) and both[-1][1] == {"g0"}
    # 먼저 둘을 0 으로 읽고, 곧이어 다른 하나를 실제로 뺀다.
    three = saved([(1.0, use(0, 1, 2)), (5.9, lose(1, 2)), (6.5, put(0, "0", -1)), (8.8, use(1, 2))], 16)
    assert all({"g1", "g2"} <= marks for _, marks in three) and three[-1][1] == {"g1", "g2"}
    # 두 번 쓰인 g0 에서 하나만 빼고, 그때 g1 을 0 으로 읽는다. 줄어든 수와 사라진 수가 같다.
    assert len(saved([*used, (6.5, put(0, "1", -1)), (6.8, lose(1)), (9.2, use(1))], 16)) == 1


def test_changed_confirmation_does_not_leave_a_weak_spot(saved):
    # g1 을 실제로 뺀 뒤 확인 전에 g2 를 넣고, 다시 넣은 g1 을 한동안 0 으로 읽는다(10-A).
    history = saved([(1.0, use(0, 1)), (7.0, put(1, "0", -1)), (7.45, put(2)), (10.4, put(3)), (10.7, put(4, "0")), (13.0, use(1))], 20)
    seen = [marks for at, marks in history if at >= 10.4]
    assert all("g0" in marks for _, marks in history) and history[-1][1] == {"g0", "g1", "g2", "g3"}
    assert not any({"g0", "g2", "g3"} == marks for marks in seen)


def test_failed_lookup_does_not_count_as_a_read(saved):
    # 저장된 것은 g0·g1, 타임라인에는 g0 만. 첫 조회가 실패한 뒤 g1·g2 를 넣고 g1 만 0 으로 읽는다(10-B).
    plan = [(1.0, use(0)), (6.8, put(2)), (7.05, put(4, "0")), (9.0, use(1))]
    assert all("g1" in marks for _, marks in saved(plan, 14, before=("g0", "g1"), fail={1}))
    # 확인 도중 실패하면 처음부터 다시 센다.
    plan = [(1.0, use(0, 1)), (8.9, lose(1)), (9.3, put(2, "0")), (9.7, put(4, "0")), (11.5, use(1))]
    assert all("g1" in marks for _, marks in saved(plan, 14, fail={4}))


def test_second_clip_of_the_same_result_is_not_a_second_read(saved):
    # clip-2 는 g0 과 같은 결과물이다. 작업자에게는 새 클립이지만 기록기에는 같은 후보다.
    plan = [(1.0, use(0)), (3.3, put(2)), (5.0, use(1))]
    assert len(saved(plan, 14, before=("g0", "g1"), aliases={2: "g0"})) == 1


@pytest.mark.parametrize("read,removed", [((1.6, 1.7), False), ((3.8, 3.9), False), ((4.1, 4.2), True)])
def test_recorder_decides_when_a_loss_counts(store, clock, read, removed):
    accept(store, report(items=[{"file_path": "", "generation_id": "local"}]), (0.0, 0.1))
    accept(store, report(), (1.0, 1.1))
    accept(store, report(), read)
    assert usage()["keys"] == ([] if removed else [["p", "job"]])


def test_early_repeats_do_not_push_the_confirmation_away(store, clock):
    accept(store, report(items=[{"file_path": "", "generation_id": "local"}]), (0.0, 0.1))
    for n in range(1, 5):
        accept(store, report(), (float(n), n + 0.1))
    assert usage()["keys"] == [] and store._usage.pending == {}


def test_failed_lookup_between_two_losses_starts_over(store, clock, monkeypatch):
    item = {"file_path": "", "generation_id": "local"}
    accept(store, report(items=[item]), (0.0, 0.1))
    accept(store, report(), (3.0, 3.1))
    # 가운데 읽기에는 다시 있었는데 조회가 실패해 기록하지 못했다.
    with monkeypatch.context() as patch:
        patch.setattr(resolve_usage, "_lookup", Mock(side_effect=OSError))
        accept(store, report(items=[item]), (6.0, 6.1))
    accept(store, report(), (9.0, 9.1))
    assert usage()["keys"] == [["p", "job"]]
    accept(store, report(), (12.0, 12.1))
    assert usage()["keys"] == []


@pytest.fixture
def ends(monkeypatch):
    """읽기 끝의 모양 조회만 골라 실패시킨다. ends.fail(n) = n 번째로 마친 읽기의 끝을 못 읽는가."""
    state = SimpleNamespace(done=0, now=False, at=[], fail=lambda n: False)
    shape, step = worker.timeline_shape, worker.UsageScan.step

    def stepped(scan, gate):
        found = step(scan, gate)
        if found is not None:
            state.done, state.now = state.done + 1, True
            state.at.append(worker.time.monotonic())
        return found

    def seen(*args):
        ending, state.now = state.now, False
        return None if ending and state.fail(state.done) else shape(*args)
    monkeypatch.setattr(worker.UsageScan, "step", stepped)
    monkeypatch.setattr(worker, "timeline_shape", seen)
    return state


@pytest.mark.parametrize("late", [False, True])
def test_dropped_report_between_two_losses_starts_over(store, clock, monkeypatch, late):
    item = {"file_path": "", "generation_id": "local", "project_id": "p"}

    def feed(items):
        async def run():
            stream = asyncio.StreamReader()
            stream.feed_data((worker.usage_lines(report(items=items), *spaced())[0] + "\n").encode())
            stream.feed_eof()
            await store._read_selections(Mock(stdout=stream))
            if store._usage_task:
                await store._usage_task
            store._usage_task = None
        asyncio.run(run())
    feed([item])
    feed([])
    # 가운데 읽기에는 다시 있었는데 DB 가 바빠 버렸다(받을 때 또는 기록하려 할 때).
    if late:
        asyncio.run(store._handle_usage(report(items=[item]), (0, 0, None), spaced()[1:]))
        store._usage_scan = (store._process_epoch, next(_scan))
    else:
        with monkeypatch.context() as patch:
            patch.setattr(db, "pool_state_nowait", lambda: None)
            feed([item])
    feed([])
    assert usage()["keys"] == [["p", "job"]]
    feed([])
    assert usage()["keys"] == []


def test_busy_pool_right_after_commit_still_notifies(store, monkeypatch):
    from app.services.resolve_selection_monitor import manager
    replace = resolve_usage.records.replace

    def commit_then_busy(*args):
        status = replace(*args)
        monkeypatch.setattr(db, "pool_state_nowait", lambda: None)
        return status
    monkeypatch.setattr(resolve_usage.records, "replace", commit_then_busy)
    accept(store, report(items=[{"file_path": "", "generation_id": "local"}]))
    manager.broadcast.assert_awaited_once()


@pytest.mark.parametrize("field,value", [("started", None), ("started", True), ("started", -1.0), ("finished", 0.5),
                                         ("finished", float("nan")), ("finished", float("inf"))])
def test_bad_read_times_are_rejected(field, value):
    line = worker.usage_lines(report(), 1, 1.0, 2.0)[0]
    data = json.loads(line.removeprefix(worker.USAGE_PREFIX))
    assert _UsageParts().feed(line.encode(), 0)[1] == (1.0, 2.0)
    assert _UsageParts().feed((worker.USAGE_PREFIX + json.dumps({**data, field: value})).encode(), 0) is None
    del data[field]
    assert _UsageParts().feed((worker.USAGE_PREFIX + json.dumps(data)).encode(), 0) is None


def random_plan(seed):
    """g0·g1 은 계속 쓰인다. 넣기·탭·프로젝트 전환·모양 실패·문 바쁨·조회 실패 사이에 한 번 2.5초까지 0 으로 잘못 읽힌다."""
    pick = random.Random(seed)
    gate = SimpleNamespace(busy=False, release=lambda: None)
    gate.acquire = lambda wait: not gate.busy
    wrong = pick.uniform(2.0, 20.0)
    plan = [(1.0, use(0, 1)), (wrong, lose(*pick.choice([(0,), (1,), (0, 1)]))), (wrong + pick.uniform(0.1, 2.5), use(0, 1))]
    def switch(name):
        return lambda world: setattr(world.project, "unique_id", name)
    for _ in range(pick.randint(3, 14)):
        at = pick.choice([wrong, pick.uniform(2.0, 24.0)]) + pick.uniform(-0.5, 2.5)
        kind = pick.choice(["add", "add", "add", "mark", "tab", "shape", "busy", "project"])
        if kind == "add":
            plan.append((at, put(4, "0")))
        elif kind == "mark":
            plan.append((at, put(pick.choice([2, 3]))))
        elif kind == "tab":
            plan.append((at, lambda world, name=str(at): setattr(world, "id", name)))
        elif kind == "shape":
            plan += [(at, lambda world: setattr(world, "total", None)), (at + pick.uniform(0.1, 1.5), lambda world: setattr(world, "total", 1))]
        elif kind == "busy":
            plan += [(at, lambda _: setattr(gate, "busy", True)), (at + pick.uniform(0.1, 1.0), lambda _: setattr(gate, "busy", False))]
        else:
            plan += [(at, switch("other")), (at + pick.uniform(0.1, 3.0), switch("resolve-project-1"))]
    return plan, dict(before=("g0", "g1"), gate=gate, cost=pick.choice([0.0, 0.002, 0.03]), fail=set(pick.sample(range(1, 12), pick.randint(0, 2))))


def test_random_edits_never_remove_a_used_mark(saved):
    for seed in range(40):
        plan, options = random_plan(seed)
        assert all({"g0", "g1"} <= marks for _, marks in saved(plan, 27, **options)), seed


def lay(here, elsewhere=(), wrong=()):
    """지금 타임라인에 놓인 클립(None·글자 = 자막 같은 항목)과 다른 곳에서 쓰는 클립. wrong = 사용을 0 으로 잘못 읽는 클립."""
    def edit(world):
        world.placed = [world.clips[n] if isinstance(n, int) else n for n in here]
        for n, clip in enumerate(world.clips[:5]):
            clip.usage = "0" if n in wrong else str([*here, *elsewhere].count(n))
    return edit


def test_a_clearly_removed_clip_loses_its_mark_quickly(saved):
    history = saved([(1.0, lay([0, 0, 1, None])), (8.1, lay([1, None]))], 9.6)
    assert history[-1][1] == {"g1"} and 8.4 <= history[-1][0] <= 9.1
    # 여러 개를 함께 빼도, 마지막 하나를 빼도 같다.
    assert saved([(1.0, lay([0, 1, 2])), (8.1, lay([]))], 9.6)[-1][1] == set()


@pytest.mark.parametrize("before,edits", [
    (lay([0, 1], [0]), [(8.1, lay([1], [0]))]),  # 다른 타임라인에서도 쓴다
    (lay([0, 1], [0]), [(8.1, lay([1], [0], wrong=[0])), (10.3, lay([1], [0]))]),
    (lay([0, 0, 1]), [(8.1, lay([0, 1]))]),  # 두 번 놓은 것 중 하나만 뺀다
    (lay([0, 0, 1]), [(8.1, lay([0, 1], wrong=[0])), (10.3, lay([0, 1]))]),
    (lay([0, 1]), [(8.1, lay([1, 4], [0]))]),  # 복합 클립으로 묶는다
    (lay([0, 1]), [(8.1, lay([1, 4], [0], wrong=[0])), (10.3, lay([1, 4], [0]))]),
    (lay([0, 1]), [(8.1, lay([1, None], [0], wrong=[0])), (10.3, lay([1, None], [0]))]),
    (lay([0, 1, 2]), [(8.1, lay([0, 1], wrong=[0])), (10.3, lay([0, 1]))]),  # 다른 것을 뺄 때 0 으로 잘못 읽는다
    (lay([0, 1, "a"]), [(8.1, lay([1, "b"], [0], wrong=[0])), (10.3, lay([1, "b"], [0]))]),  # 풀에 없는 항목도 다른 것으로 바뀌었다
    (lay([0, 1]), [(8.1, lay([1])), (8.35, lay([0, 1]))]),  # 바로 되돌린다
    (lay([0, 1]), [(8.1, lay([1], [0], wrong=[0])), (8.35, lay([1], [0]))]),
    (lay([0, 1]), [(8.1, lay([1])), (8.35, lay([0, 1], wrong=[0])), (10.3, lay([0, 1]))]),  # 되돌렸는데 사용은 아직 0
])
def test_a_used_clip_never_loses_its_mark(saved, before, edits):
    history = saved([(1.0, before), *edits], 20)
    assert len(history) >= 1 and all({"g0", "g1"} <= marks for at, marks in history if at > 1.5), history


@pytest.mark.parametrize("change", ["project", "tab"])
def test_removal_around_a_switch_is_read_again_slowly(saved, change):
    def switched(world):
        lay([1])(world)
        if change == "tab":
            world.id = "t2"
        else:
            world.project.unique_id = "other"
    history = saved([(1.0, lay([0, 1])), (8.1, switched),
                     (8.6, lambda world: setattr(world.project, "unique_id", "resolve-project-1"))], 24)
    assert history[-1][1] == {"g1"} and history[-1][0] >= 8.1 + 2.9


def test_removed_clip_of_a_still_used_result_keeps_the_mark(saved):
    history = saved([(1.0, lay([0, 2])), (8.1, lay([2]))], 16, aliases={2: "g0"})
    assert history[-1][1] == {"g0"} and history[-1][0] < 8


def test_result_is_kept_when_its_other_clip_was_just_misread(saved):
    # clip-2 도 g0 이다. 0 으로 잘못 읽힌 채 다른 편집이 이어지고, 그동안 clip-0 을 뺀다.
    history = saved([(1.0, lay([0, 2])), (7.0, lay([0, 2, None], wrong=[2])), (7.8, lay([0, 2, None, None], wrong=[2])),
                     (8.6, lay([2, None, None], wrong=[2])), (9.6, lay([2, None, None]))], 20, aliases={2: "g0"})
    assert history[-1][1] == {"g0"} and history[-1][0] < 7


def test_scan_that_saw_a_switch_is_not_the_first_confirmation(saved):
    # 뺀 것을 읽은 바로 뒤 같은 읽기 안에서 다른 타임라인에 다녀오며 다시 놓는다. 다음 읽기에서만 그 사용이 0 으로 잘못 읽힌다.
    for wait in range(12):
        away, zero = 8.6 + wait * 0.1, 10.6 + wait * 0.1
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1])), (away, tab("t2", lay([0], [1]))), (away + 0.3, tab("t1", lay([1], [0]))),
                         (zero, lay([1], [0], wrong=[0])), (zero + 2.6, lay([1], [0]))], 40, cost=0.2)
        assert history[-1][1] == {"g0", "g1"} and history[-1][0] < 8, (away, history)


def test_switch_seen_only_at_the_end_of_a_scan_without_a_baseline(saved, monkeypatch):
    # 뺀 뒤의 읽기가 모양을 모른 채 시작하고, 끝에 본 모양은 다른 타임라인의 것이다. 거기 다시 놓고 바로 돌아온다.
    shape, step, state = worker.timeline_shape, worker.UsageScan.step, {}

    def stepped(scan, gate):
        if "world" in state:
            state.setdefault("scan", scan)
        return step(scan, gate)

    def seen(*args):
        if "world" not in state or "away" in state:
            return shape(*args)
        if "scan" not in state:
            return None
        state["away"] = True
        tab("t2", lay([0], [1]))(state["world"])
        found = shape(*args)
        tab("t1", lay([1], [0]))(state["world"])
        return found

    def cut(world):
        lay([1])(world)
        state["world"] = world
    monkeypatch.setattr(worker.UsageScan, "step", stepped)
    monkeypatch.setattr(worker, "timeline_shape", seen)
    for wait in range(15):
        state.clear()
        zero = 9.5 + wait * 0.2
        history = saved([(1.0, lay([0, 1])), (8.1, cut), (zero, lay([1], [0], wrong=[0])), (zero + 2.6, lay([1], [0]))], 30)
        assert "away" in state and history[-1][1] == {"g0", "g1"} and history[-1][0] < 8, (zero, history)


def test_doubt_is_measured_from_the_start_of_a_slow_scan(saved):
    # 다른 타임라인에서 쓰는 clip-1 도 g0 이고 2초쯤 0 으로 잘못 읽힌다. 뒤쪽 클립의 조회가 느려 읽기를 마칠 때는 의심한 지 3초가 넘는다.
    def slow(world):
        lay([0], [1], wrong=[1])(world)
        read = world.clips[4].GetClipProperty

        def late(key=None):
            world.now[0] += 2.5 if key == "Usage" and world.at() > 9.8 else 0.0
            return read(key)
        world.clips[4].GetClipProperty = late
    for wait in range(10):
        cut = 9.8 + wait * 0.1
        history = saved([(1.0, lay([0], [1])), (8.9, slow), (cut, lay([], [1], wrong=[1])), (cut + 0.6, lay([], [1]))], 24, aliases={1: "g0"})
        assert history[-1][1] == {"g0"} and history[-1][0] < 7, (cut, history)


def test_result_is_kept_when_its_new_clip_reads_zero_from_the_start(saved):
    history = saved([(1.0, lay([0])), (7.0, lay([0, 2], wrong=[2])), (8.1, lay([2], wrong=[2])), (9.6, lay([2]))], 20, aliases={2: "g0"})
    assert history[-1][1] == {"g0"} and history[-1][0] < 7


def test_clip_that_was_not_read_as_unused_is_not_a_removal(saved):
    # 다른 타임라인에서 쓰는 clip-0 을 첫 읽기는 알아보지 못하고(사용 1), 다시 볼 때만 0 으로 잘못 읽는다.
    def blank(world):
        lay([1], [0])(world)
        world.clips[0].GetThirdPartyMetadata = lambda *_: ""
        world.clips[0].path = ""
    history = saved([(1.0, lay([0, 1])), (8.1, blank), (8.4, lay([1], [0], wrong=[0]))], 10)
    assert history[-1][1] == {"g0", "g1"}


def test_scan_dropped_before_its_first_read_still_spends_the_baseline(live, monkeypatch):
    # 타임라인 조회가 느리면 첫 조각은 탭만 보고 끝난다. 거기서 스캔을 버려도 앞 기준을 다시 쓰지 않아야 한다.
    made, original, step = [], worker.UsageScan, worker.UsageScan.step

    def scan(resolve, last=None):
        made.append((last, last and last.held, original(resolve, last)))
        return made[-1][2]
    monkeypatch.setattr(worker, "UsageScan", scan)
    live([], 12, first=True)
    assert made[1][1] and all(last.held is None for last, _, _ in made[1:])
    made.clear()
    monkeypatch.setattr(original, "step", lambda self, gate: (_ for _ in ()).throw(RuntimeError) if len(made) == 2 else step(self, gate))
    live([], 9, first=True)
    assert made[1][1] and made[1][0].held is None


def test_clip_still_on_the_timeline_is_not_a_removal(saved):
    # clip-1 만 뺀다. 그 순간 남은 clip-0 은 사용 0 이고 이름표와 경로도 비어 보인다.
    kept = {}

    def blank(world):
        lay([0], wrong=[0])(world)
        clip = world.clips[0]
        kept.update(label=clip.GetThirdPartyMetadata, path=clip.path)
        clip.GetThirdPartyMetadata, clip.path = lambda *_: "", ""

    def back(world):
        lay([0])(world)
        world.clips[0].GetThirdPartyMetadata, world.clips[0].path = kept["label"], kept["path"]
    history = saved([(1.0, lay([0, 1])), (8.1, blank), (9.0, back)], 20)
    assert all("g0" in marks for at, marks in history if at > 5) and history[-1][1] == {"g0"}, history


def test_clip_put_back_but_not_yet_recognizable_keeps_its_mark(saved):
    # 느린 확인을 기다리는 사이 다시 놓는다. 사용 값은 아직 0 이고 이름표와 경로도 2초쯤 비어 보인다.
    kept = {}

    def blank(world):
        lay([0, 1, None], wrong=[0])(world)
        clip = world.clips[0]
        kept.update(label=clip.GetThirdPartyMetadata, path=clip.path)
        clip.GetThirdPartyMetadata, clip.path = lambda *_: "", ""

    def back(world):
        lay([0, 1, None])(world)
        world.clips[0].GetThirdPartyMetadata, world.clips[0].path = kept["label"], kept["path"]
    for wait in range(15):
        at = 10.0 + wait * 0.1
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (at, blank), (at + 2.0, back)], 24)
        assert all("g0" in marks for when, marks in history if when > at + 0.05), (at, history)


@pytest.mark.parametrize("name", ["{}.mp4", "same.mp4"])  # 두 클립의 경로가 같아도 다른 클립이다
def test_clip_put_back_in_place_of_an_unknown_one_keeps_its_mark(saved, name):
    # g0 을 알 수 없는 클립으로 바꿨다가 확인 전에 되돌린다. g0 은 2초쯤 이름표 없이 경로만 보여, 알 수 없는 항목의 수는 그대로다.
    kept = {}

    def unknown(world, n):
        world.clips[n].GetThirdPartyMetadata, world.clips[n].path = lambda *_: "", "C:/elsewhere/" + name.format(n)

    def swap(world):
        lay([1, 4])(world)
        unknown(world, 4)

    def back(world):
        lay([0, 1])(world)
        kept.update(label=world.clips[0].GetThirdPartyMetadata, path=world.clips[0].path)
        unknown(world, 0)

    def known(world):
        world.clips[0].GetThirdPartyMetadata, world.clips[0].path = kept["label"], kept["path"]
    for wait in range(15):
        at = 9.5 + wait * 0.2
        history = saved([(1.0, lay([0, 1])), (7.1, swap), (at, back), (at + 2.5, known)], 26)
        assert all("g0" in marks for when, marks in history if when > at + 0.05), (at, history)


def test_clip_moved_to_another_timeline_is_not_a_removal(saved):
    def moved(world):
        lay([1], [0], wrong=[0])(world)
        world.id = "t1"
    history = saved([(1.0, lay([0, 1])), (7.0, lambda world: setattr(world, "id", "t2")), (7.6, moved), (9.6, lay([1], [0]))], 20)
    assert history[-1][1] == {"g0", "g1"} and history[-1][0] < 7


def tab(name, *then):
    def edit(world):
        world.id = name
        for step in then:
            step(world)
    return edit


@pytest.mark.parametrize("aliases,cost,edits", [
    # 읽는 도중 다른 타임라인에 다녀오며 같은 클립을 놓고, 돌아와 뺀다.
    ({}, 0.2, [(14.3, tab("t2")), (14.5, lay([0, 1], [0])), (14.7, tab("t1")), (15.3, lay([1], [0], wrong=[0])), (17.5, lay([1], [0]))]),
    # 다녀온 타임라인에 놓은 같은 결과물의 다른 클립이 처음부터 0 으로 읽힌다.
    ({2: "g0"}, 0.0, [(8.3, tab("t2", lay([0, 1], [2], wrong=[2]))), (8.8, tab("t1")), (9.55, lay([1], [2], wrong=[2])), (10.8, lay([1], [2]))]),
    # 큰 프로젝트에서 다음 읽기를 쉬는 동안 다녀오고, 3초 넘게 지나 뺀다.
    ({}, 0.2, [(6.4, tab("t2", lay([0, 1], [0]))), (6.8, tab("t1")), (10.0, lay([1], [0], wrong=[0])), (12.2, lay([1], [0]))]),
    # 읽는 도중 다녀왔는데 그 읽기가 실패한다.
    ({}, 0.2, [(14.3, tab("t2", lay([0, 1], [0]))), (14.7, tab("t1", use(3, usage=""))), (15.5, use(3, usage="0")),
               (22.4, lay([1], [0], wrong=[0])), (24.5, lay([1], [0]))]),
    # 그렇게 실패한 다음 읽기에서는 사라진 것이 없었고, 곧이어 뺀다. 다녀온 타임라인의 같은 결과물은 0 으로 잘못 읽힌다.
    ({2: "g0"}, 0.2, [(14.35, tab("t2", lay([0, 1], [2]))), (15.0, tab("t1", use(4, usage=""))), (15.5, use(4, usage="0")),
                      (25.5, use(2, usage="0")), (26.6, lay([1], [2], wrong=[2])), (27.9, lay([1], [2]))]),
    # 편집 뒤 쉬는 동안 새 타임라인을 만들어 옮기고 돌아온다(타임라인 수가 달라진다).
    ({}, 0.2, [(4.5, lay([0, 1, None])), (6.0, tab("t2", lambda world: setattr(world, "total", 2))), (6.5, tab("t1")),
               (6.8, lay([1, None], [0], wrong=[0])), (10.6, lay([1, None], [0]))]),
])
def test_visit_to_another_timeline_is_never_a_removal(saved, aliases, cost, edits):
    history = saved([(1.0, lay([0, 1])), *edits], 30, aliases=aliases, cost=cost)
    assert all({"g0", "g1"} <= marks for at, marks in history if at > 5), history


def test_many_short_tracks_release_the_gate():
    resolve, project, _ = project_with_clips(1)
    clock, held, longest = [0.0], [0.0], [0.0]

    def slow(*_):
        clock[0] += 0.04
        return []
    project.GetCurrentTimeline = lambda: SimpleNamespace(GetUniqueId=lambda: "t", GetTrackCount=lambda _: 24, GetItemListInTrack=slow)
    gate = SimpleNamespace(acquire=lambda _: held.__setitem__(0, clock[0]) or True,
                           release=lambda: longest.__setitem__(0, max(longest[0], clock[0] - held[0])))
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        scan = worker.UsageScan(resolve)
        while scan.step(gate) is None:
            pass
    assert longest[0] <= 0.081


@pytest.mark.parametrize("path", ["", "other.png"])
@pytest.mark.parametrize("others", [[], [3]])
def test_result_is_not_dropped_at_once_when_its_other_clip_becomes_unknown(saved, path, others):
    def unmark(world, n=2):
        world.clips[n].GetThirdPartyMetadata = lambda *_: ""
        world.clips[n].path = path

    def first(world):  # clip-3 은 처음부터 알 수 없는 클립이다. 함께 빼면 알 수 없는 수는 그대로다.
        lay([0, 2, *others])(world)
        unmark(world, 3)

    def cut(world):
        lay([2])(world)
        unmark(world)
    history = saved([(1.0, first), (8.1, cut)], 16, aliases={2: "g0"})
    assert not [at for at, marks in history if not marks and 8.1 < at < 11.0]


def test_unreadable_timeline_items_fall_back_to_the_slow_check(saved):
    def broken(world):
        world.placed = [SimpleNamespace(GetUniqueId=Mock(side_effect=OSError))]
        world.clips[0].usage = "0"
    history = saved([(1.0, lay([0, 1])), (8.1, broken)], 16)
    assert history[-1][1] == {"g1"} and history[-1][0] >= 8.1 + 2.9


def test_timeline_unreadable_during_the_confirmation_starts_it_again(saved):
    def broken(*args, **kwargs):
        def edit(world):
            lay(*args, **kwargs)(world)
            world.placed.append(SimpleNamespace(GetMediaPoolItem=Mock(side_effect=OSError)))
        return edit
    # 확인을 기다리는 사이 다시 놓았는데, 두 번째 읽기에서 놓인 항목을 못 읽고 사용도 잠깐 0 이다.
    for n in range(12):
        back = 10.2 + n * 0.1
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (back, broken([0, 1], wrong=[0])), (back + 3.0, lay([0, 1]))], 24)
        assert all("g0" in marks for at, marks in history if at > 5), (back, history)
    # 정말 뺐으면, 놓인 항목을 읽다 말다 해도 끝내 사라진다.
    flicker = [(9.0 + n * 3.25, (broken if n % 2 else lay)([1, None])) for n in range(8)]
    history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), *flicker], 34)
    assert history[-1][1] == {"g1"}, history


def test_change_seen_by_the_recheck_starts_the_confirmation_again(saved):
    # 확인을 기다리는 사이 같은 결과물의 다른 클립을 뺀다. 0.3초 뒤 다시 보는 사이 앞의 클립을 다시 놓는다.
    for n in range(40):
        cut = 10.8 + n * 0.05
        history = saved([(1.0, lay([0, 1, 2])), (8.1, lay([1, 2, None, None])), (cut, lay([1, None, None])), (cut + 0.4, lay([0, 1, None, None]))], 24, aliases={2: "g1"})
        gone = [at for at, marks in history if at > 5 and "g0" not in marks]
        assert not gone or gone[0] <= cut + 0.4, (cut, history)  # 다시 놓기 전에 지운 것은 맞다


def test_edit_during_a_scan_is_not_a_basis_for_a_quick_removal(saved):
    # 다른 타임라인에서도 쓰는 클립을 읽는 도중에 뺀다. 놓인 수와 사용 횟수가 우연히 맞고, 다음에 읽을 때 사용이 잠깐 0 이다.
    for n in range(45):
        cut = 8.0 + n * 0.1
        history = saved([(1.0, lay([4, 1], [4])), (cut, lay([1], [4])), (cut + 0.35, lay([1], [4], wrong=[4])), (cut + 2.4, lay([1], [4]))], 20, cost=0.05)
        assert all("g4" in marks for at, marks in history if at > 5), (cut, history)


def test_put_back_during_the_second_read_keeps_its_mark(saved):
    # 확인하는 둘째 읽기가 놓인 항목을 지나간 뒤 다시 놓는다. 그때 사용이 잠깐 0 이다.
    for n in range(45):
        back = 11.0 + n * 0.05
        history = saved([(1.0, lay([4, 1])), (8.1, lay([1, None])), (back, lay([4, 1, None], wrong=[4])), (back + 0.6, lay([4, 1, None]))], 24, cost=0.05)
        gone = [at for at, marks in history if at > 5 and "g4" not in marks]
        assert not gone or gone[0] <= back, (back, history)


def test_locked_gate_hides_edits_so_the_old_basis_is_dropped(saved):
    span = [0.0, 0.0]
    gate = SimpleNamespace(acquire=lambda wait=0.0: not span[0] <= worker.time.monotonic() < span[1], release=lambda: None)
    for n in range(10):
        span[:] = 7.5 + n * 0.1, 11.5 + n * 0.1
        # 문이 막힌 사이 다른 타임라인에도 놓고 돌아와 뺀다. 풀린 뒤 사용이 잠깐 0 이다.
        history = saved([(1.0, lay([0, 1])), (9.0, tab("t2", lay([0, 1], [0]))), (10.0, tab("t1", lay([1], [0], wrong=[0]))), (14.0, lay([1], [0]))], 24, gate=gate)
        assert all("g0" in marks for at, marks in history if at > 5), (span, history)
    # 정말 뺐으면 끝내 사라진다.
    assert saved([(1.0, lay([0, 1])), (9.0, lay([1]))], 24, gate=gate)[-1][1] == {"g1"}


def test_another_hub_reading_at_the_same_time_does_not_slow_a_removal(saved):
    # 같은 PC 의 다른 허브가 같은 편집을 읽느라 문을 0.05초마다 0.035초씩 쥔다. 기다리면 곧 열린다.
    gate = SimpleNamespace(acquire=lambda wait=0.0: wait >= 0.035 or not 6.0 <= worker.time.monotonic() < 9.5, release=lambda: None)
    history = saved([(1.0, lay([0, 1])), (8.1, lay([1]))], 10, gate=gate)
    assert history[-1][1] == {"g1"} and history[-1][0] <= 9.1, history


def test_clip_added_during_a_scan_can_be_removed_quickly(saved):
    # 넣은 때가 정기 읽기와 겹쳐도, 사라진 것이 없었으면 바로 뒤의 빼기는 분명하다.
    for n in range(40):
        add = 6.0 + n * 0.1
        history = saved([(1.0, lay([0, 1])), (add, lay([0, 1, 4])), (add + 2.5, lay([0, 1]))], add + 4.6, cost=0.05)
        assert [marks for at, marks in history][-2:] == [{"g0", "g1", "g4"}, {"g0", "g1"}], (add, history)


def test_put_back_while_the_other_removed_clips_are_checked_keeps_its_mark(saved):
    # 둘을 함께 빼고, 0.3초 뒤 하나씩 다시 보는 사이 먼저 본 것을 다시 놓는다.
    for n in range(60):
        back = 8.3 + n * 0.02
        history = saved([(1.0, lay([0, 1, 2])), (8.1, lay([1])), (back, lay([0, 1]))], 13, cost=0.05)
        assert all("g0" in marks for at, marks in history if at > back), (back, history)


def test_shape_unreadable_after_the_second_read_starts_the_confirmation_again(saved):
    def unread(then, total=None):
        def edit(world):
            then(world)
            world.total = total
        return edit
    for n in range(45):
        back = 11.0 + n * 0.05
        history = saved([(1.0, lay([4, 1])), (8.1, lay([1, None])), (back, unread(lay([4, 1, None], wrong=[4]))), (back + 0.6, unread(lay([4, 1, None]), 1))], 24, cost=0.05)
        assert all("g4" in marks for at, marks in history if at > back), (back, history)
    # 모양을 계속 못 읽어도, 정말 뺀 것은 끝내 사라진다.
    assert saved([(1.0, lay([0, 1])), (6.0, unread(lay([0, 1]))), (8.1, lay([1]))], 24)[-1][1] == {"g1"}


def test_items_that_do_not_match_the_shape_start_the_confirmation_again(saved, monkeypatch):
    # 다시 놓은 클립이 읽는 사이에만 잠깐 빠진다. 앞뒤의 모양은 같고 놓인 항목 수만 다르다.
    worlds, shape = [], worker.timeline_shape

    def flicker(*args):
        if not worlds:
            return shape(*args)
        lay([0, 1, None])(worlds[0])
        found = shape(*args)
        lay([1, None])(worlds[0])
        return found

    def stop(world):
        worlds.clear()
        lay([0, 1, None])(world)
    monkeypatch.setattr(worker, "timeline_shape", flicker)
    history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (10.5, worlds.append), (16.0, stop)], 24)
    assert all("g0" in marks for at, marks in history if at > 5), history


def test_label_lost_before_the_removal_is_still_doubted(saved):
    # 같은 결과물의 다른 클립이 이름표를 먼저 잃고(경로는 남아 못 알아본 항목이 된다), 조금 뒤 이름표 있는 클립을 뺀다.
    def unlabelled(world):
        world.clips[2].GetThirdPartyMetadata = lambda *_: ""
        world.clips[2].path = "C:/elsewhere/other.mp4"
    for n in range(35):
        at = 5.5 + n * 0.1
        history = saved([(1.0, lay([0, 1, 2])), (at, unlabelled), (at + 1.0, lay([1, 2]))], 20, aliases={2: "g0"})
        lost = [t for t, marks in history if "g0" not in marks]
        assert not lost or lost[0] >= at + 1.0 + 2.9, (at, history)


def test_slow_timeline_items_do_not_hold_the_gate(live):
    # 한 트랙에 100개, 하나 읽는 데 15ms. 문은 시간 한도(35ms)에 하나 더 읽은 만큼만 쥔다.
    taken, holds = [0.0], []
    gate = SimpleNamespace(acquire=lambda wait=0.0: taken.__setitem__(0, worker.time.monotonic()) or True,
                           release=lambda: holds.append(worker.time.monotonic() - taken[0]))

    def slow(world):
        class Item:
            def GetMediaPoolItem(self):
                world.now[0] += 0.015
                return world.clips[1]
        world.placed = [Item()] * 100
        world.project.GetCurrentTimeline().GetItemListInTrack = lambda kind, index: world.placed if (kind, index) == ("video", 1) else []
    live([(1.0, slow)], 8, gate=gate, first=True)
    assert max(holds) <= 0.06, max(holds)


def test_another_project_seen_only_at_the_end_of_a_scan_starts_over(saved, monkeypatch):
    # 감소를 읽은 바로 뒤의 모양에서만 다른 프로젝트가 보이고, 다음 선택 조회 전에 돌아온다.
    ended, seen, shape, step = [], [], worker.timeline_shape, worker.UsageScan.step

    def stepped(scan, gate):
        found = step(scan, gate)
        if found is not None and len(scan.items) == 1 and not seen:
            ended.append(True)
        return found

    def elsewhere(*args):
        found = shape(*args)
        if ended:
            ended.clear()
            seen.append(True)
            return ("other", *found[1:])
        return found
    monkeypatch.setattr(worker.UsageScan, "step", stepped)
    monkeypatch.setattr(worker, "timeline_shape", elsewhere)
    for n in range(12):
        seen.clear()
        zero = 9.6 + n * 0.1
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (zero, lay([1, None], [0], wrong=[0])), (zero + 2.6, lay([1, None], [0]))], 24)
        assert seen and all("g0" in marks for at, marks in history if at > 5), (zero, history)


def test_removal_is_saved_even_if_newer_reads_keep_waiting(store, clock):
    one = {"file_path": "", "generation_id": "local"}
    accept(store, report(items=[one]), (0.0, 0.1))
    for waiting in (report(items=[]), report("other", [one])):  # 기록이 읽기보다 느려 늘 더 새 읽기가 와 있다
        accept(store, report(items=[one]), (0.0, 0.1))
        store._usage_waiting = {waiting["resolve_project_id"]: (waiting, None, False, None)}
        for n in range(1, 3):
            accept(store, report(items=[]), (n * 3.1, n * 3.1 + 0.1))
        assert usage()["keys"] == []


def test_put_back_waiting_behind_repeated_removals_keeps_the_mark(store, clock):
    one = {"file_path": "", "generation_id": "local"}
    accept(store, report(items=[one]), (0.0, 0.1))
    store._usage_waiting = {"r": (report(items=[one]), None, False, None)}
    for n in range(1, 4):  # 몇 번을 미뤘어도 다시 놓은 것이 기다리면 지우지 않는다
        accept(store, report(items=[]), (n * 3.1, n * 3.1 + 0.1))
    assert usage()["keys"] == [["p", "job"]]


def busy(store, reports, start=1):
    """기록 하나가 도는 사이에 줄들이 온다. 감시기의 진짜 길로 받는다."""
    async def arrive():
        stream = asyncio.StreamReader()
        for n, data in enumerate(reports, start):
            stream.feed_data((worker.usage_lines(data, n, *spaced()[1:])[0] + "\n").encode())
        stream.feed_eof()
        await store._read_selections(Mock(stdout=stream))
    store._usage_task, store._usage_scan = Mock(done=lambda: False), (store._process_epoch, 0)
    asyncio.run(arrive())


@pytest.mark.parametrize("back,start", [(True, 1), (False, 1), (False, 2)])  # start 2 = 작업자가 번호를 건너뛰어 처음부터 다시 세라고 알린다
def test_put_back_followed_by_another_project_keeps_the_mark(store, clock, back, start):
    # 기록이 도는 사이 다시 놓은 결과가 오고, 이어서 다른 프로젝트의 결과가 온다. 그냥 같은 감소면 그대로 지운다.
    one = {"file_path": "", "project_id": "p", "generation_id": "local"}
    accept(store, report(items=[one]), (0.0, 0.1))
    accept(store, report(items=[]), (3.1, 3.2))
    busy(store, (report(items=[one] if back else []), report("other")), start)
    accept(store, report(items=[]), (6.2, 6.3))
    assert usage()["keys"] == ([["p", "job"]] if back or start == 2 else [])


def test_another_project_does_not_discard_a_waiting_result(store, clock):
    one = {"file_path": "", "project_id": "p", "generation_id": "local"}
    accept(store, report(items=[]), (0.0, 0.1))
    busy(store, (report(items=[]), report(items=[one]), report("other")))
    asyncio.run(store._drain_usage())
    assert usage()["keys"] == [["p", "job"]] and len(usage()["reports"]) == 2


def test_waiting_read_that_restarts_the_confirmation_keeps_the_mark(store, clock):
    # 다시 놓은 클립이 뺀 자리의 못 알아본 항목과 똑같아 보여도, 작업자는 다른 클립인 것을 알고 번호를 건너뛴다.
    one, unknown = {"file_path": "", "generation_id": "local"}, {"file_path": "C:/x/a.mp4"}
    accept(store, report(items=[one]), (0.0, 0.1))
    accept(store, report(items=[unknown]), (3.1, 3.2))
    store._usage_waiting = {"r": (report(items=[unknown]), None, True, None)}
    accept(store, report(items=[unknown]), (6.2, 6.3))
    assert usage()["keys"] == [["p", "job"]]


def test_put_back_that_only_adds_another_unknown_item_keeps_the_mark(store, clock):
    # 다시 놓은 클립의 이름표가 아직 안 읽혀, 이미 있던 못 알아본 항목과 같은 경로로 하나 더 보인다.
    one, unknown = {"file_path": "", "generation_id": "local"}, {"file_path": "C:/x/a.mp4"}
    accept(store, report(items=[one, unknown]), (0.0, 0.1))
    accept(store, report(items=[unknown]), (3.1, 3.2))
    store._usage_waiting = {"r": (report(items=[unknown, unknown]), None, False, None)}
    accept(store, report(items=[unknown]), (6.2, 6.3))
    assert usage()["keys"] == [["p", "job"]]


def test_recorder_drops_only_confirmed_removals_at_once(store, clock):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO generation(id,worker_id,project_id,prompt,status) VALUES('g9','me','p','x','done')")
    one, two = ({"file_path": "", "generation_id": gid} for gid in ("local", "g9"))
    gone = {**one, "removed": True}

    def keys():
        return sorted(key for _, key in usage()["keys"])
    accept(store, report(items=[one, two]), (0.0, 0.1))
    accept(store, report(items=[gone]), (1.0, 1.1))  # two 는 설명 없이 함께 사라졌다
    assert keys() == ["g9", "job"]
    accept(store, report(items=[two, gone]), (1.5, 1.6))  # 다른 감소를 확인하는 중에 왔다
    assert keys() == ["g9", "job"]
    accept(store, report(items=[one, two]), (2.0, 2.1))
    accept(store, report(items=[two, gone]), (2.5, 2.6))
    assert keys() == ["g9"] and usage()["reports"][0]["unknown_count"] == 0


@pytest.mark.parametrize("doubt", ["newer", "unknown", "locked", "slow"])
def test_recorder_doubts_a_confirmed_removal(store, clock, monkeypatch, doubt):
    one = {"file_path": "", "generation_id": "local"}
    accept(store, report(items=[one]), (0.0, 0.1))
    if doubt == "slow":  # 천천히 확인한 감소도 같다
        accept(store, report(items=[]), (1.0, 1.1))
    back = report(items=[one]), None, False, None  # 다시 놓은 것을 읽은 결과가 기다린다
    if doubt == "newer":
        store._usage_waiting = {"r": back}
    elif doubt in ("locked", "slow"):  # 쓰기 잠금을 기다리는 동안 더 새로운 읽기가 왔다
        connect = resolve_usage.records.get_connection

        class Waiting:
            def __init__(self, conn):
                self.conn = conn

            def execute(self, sql, *args):
                if sql == "BEGIN IMMEDIATE":
                    store._usage_waiting = {"r": back}
                return self.conn.execute(sql, *args)

            def __getattr__(self, name):
                return getattr(self.conn, name)

        @contextmanager
        def waiting():
            with connect() as conn:
                yield Waiting(conn)
        monkeypatch.setattr(resolve_usage.records, "get_connection", waiting)
    if doubt == "slow":
        accept(store, report(items=[]), (5.0, 5.1))
    else:
        accept(store, report(items=[{"file_path": "none.png"}] * (doubt == "unknown") + [{**one, "removed": True}]), (1.0, 1.1))
    assert usage()["keys"] == [["p", "job"]]


@pytest.mark.parametrize("value", [False, "true", 1, None])
def test_bad_removed_flags_are_rejected(value):
    def feed(item):
        return _UsageParts().feed(worker.usage_lines(report(items=[item]), 1, 1.0, 2.0)[0].encode(), 0)
    assert feed({"file_path": "a", "removed": True})[0]["items"] == [{"file_path": "a", "removed": True}]
    assert feed({"file_path": "a", "removed": value}) is None


def test_random_timeline_edits_never_remove_a_used_mark(saved):
    """g0·g1 은 늘 어딘가에서 쓰인다. 넣기·빼기·옮기기·묶기·되돌리기 사이에 한 번 2.5초까지 0 으로 잘못 읽힌다."""
    quick = 0
    for seed in [*range(60), 787]:  # 787 = 놓인 클립의 사용이 0 이면 믿지 않아야 하는 순서
        pick = random.Random(seed)
        here, there, plan, cuts = [0, 1, 2, 3], [], [(1.0, lay([0, 1, 2, 3]))], []
        start, misread = pick.uniform(5.0, 18.0), pick.choice([[0], [1], [0, 1]])
        end = start + pick.uniform(0.1, 2.5)
        times = sorted([pick.uniform(4.0, 22.0) for _ in range(pick.randint(2, 6))] + [start + pick.uniform(-0.4, 0.4) for _ in range(2)])
        steps = {start: None, end: None, **{at: pick.choice(["cut", "cut", "cut", "add", "group", "move"]) for at in times}}
        for at in sorted(steps):
            here, there = list(here), list(there)
            if steps[at] == "move":  # 다른 타임라인으로 옮기려면 탭을 바꿨다가 돌아온다
                plan += [(at - 0.6, lambda world: setattr(world, "id", "t2")), (at, lambda world: setattr(world, "id", "t1"))]
            if steps[at] == "add":
                here.append(pick.choice([0, 1, 2, 3, None]))
            elif steps[at] and here:
                index = pick.randrange(len(here))
                clip = here[index]
                if steps[at] == "cut":
                    # 묶자마자 복합 클립까지 빼면서 사용을 잘못 읽는 것은 클립을 뺀 것과 구별할 수 없다(받아들인 한계).
                    if not (clip is None and there) and clip not in (0, 1) or [*here, *there].count(clip) > 1:
                        here.pop(index)
                        if clip is not None and clip not in [*here, *there]:
                            cuts.append((at, f"g{clip}"))
                elif clip is not None:
                    here.pop(index)
                    there.append(clip)
                    if steps[at] == "group":
                        here.append(None)
            plan.append((at, lay(here, there, wrong=misread if start <= at < end else ())))
        history = saved(plan, 34, cost=pick.choice([0.0, 0.002, 0.03]))
        assert all({"g0", "g1"} <= marks for at, marks in history if at > 3), (seed, history)
        assert history[-1][1] == {f"g{n}" for n in {*here, *there} - {None}}, (seed, history)
        quick += sum(any(at < seen <= at + 1.5 and key not in marks for seen, marks in history) for at, key in cuts)
    assert quick >= 15  # 빠른 길이 살아 있는지만 본다


def test_switching_timelines_starts_the_confirmation_again(saved):
    # 확인을 기다리는 사이 다시 넣고 다른 타임라인으로 간다. 거기서 읽는 순간 사용이 잠깐 0 이다.
    for n in range(12):
        away = 10.8 + n * 0.05
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (away - 0.1, lay([0, 1, None], wrong=[0])),
                         (away, tab("t2", lay([1], [0], wrong=[0]))), (away + 1.5, lay([1], [0]))], 24)
        assert all("g0" in marks for at, marks in history if at > 5), (away, history)
    # 정말 뺐으면 옮겨 간 타임라인에서도 끝내 사라진다.
    history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (10.8, tab("t2", lay([1])))], 30)
    assert history[-1][1] == {"g1"}


def test_project_round_trip_starts_the_confirmation_again(saved):
    def opened(name, then):
        def switch(world):
            world.project.unique_id = name
            then(world)
        return switch
    # 확인을 기다리는 사이 다른 프로젝트에 잠깐 다녀온다. 돌아와 처음 읽을 때 사용이 잠깐 0 이다.
    for n in range(12):
        back = 9.5 + n * 0.1
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None])), (9.2, opened("other", lay([1]))),
                         (back, opened("resolve-project-1", lay([1], [0], wrong=[0]))), (back + 3.6, lay([1], [0]))], 24)
        assert all("g0" in marks for at, marks in history if at > 5), (back, history)


def test_slow_timeline_calls_do_not_stop_the_scan(saved):
    def slow(world):
        real = world.project.GetCurrentTimeline

        def read():
            world.now[0] += 0.04
            return real()
        world.project.GetCurrentTimeline = read
    history = saved([(1.0, lay([0, 1])), (6.5, slow), (8.1, lay([0, 1, 2])), (30.0, lay([1, 2]))], 60)
    assert {"g0", "g1", "g2"} in [marks for at, marks in history if at < 20] and history[-1][1] == {"g1", "g2"}, history


def test_scheduled_read_does_not_shorten_the_rest_after_a_quick_one(live, starts):
    # 200개 × 5ms = 읽기 1초. 앞당긴 읽기와 정기 읽기가 잇따른 뒤 또 편집한다.
    live([], 60, count=200, cost=0.005, first=True)
    due = starts[2]
    starts.clear()
    live([(due - 1.5, put(50, "0")), (due + 1.5, put(50, "0"))], 60, count=200, cost=0.005, first=True)
    quick, _, again = [at for at in starts if at > due - 1.6][:3]
    assert quick < due and 4.0 <= again - quick <= 6.0, (due, starts)


def test_failed_scheduled_read_does_not_shorten_the_rest_after_a_quick_one(live, starts):
    # 200개 × 20ms = 읽기 4초. 앞당긴 읽기 뒤의 정기 읽기가 바로 실패하고, 그다음 정기 읽기는 금방 끝난다.
    live([], 120, count=200, cost=0.02, first=True)
    due, good = starts[2], []

    def broken(world):
        good.append(world.project.media_pool.GetRootFolder)
        world.project.media_pool.GetRootFolder = lambda: (_ for _ in ()).throw(OSError())
        del world.clips[60:]
        for clip in world.clips:
            clip.GetClipProperty = lambda key=None: "0" if key == "Usage" else "C:/a.mp4"
    starts.clear()
    live([(due - 6.0, put(50, "0")), (due + 1.5, broken), (due + 3.5, lambda world: setattr(world.project.media_pool, "GetRootFolder", good[0])),
          (due + 6.2, put(50, "0"))], due + 20, count=200, cost=0.02, first=True)
    late = [round(at - due, 2) for at in starts if at > due - 6.5]
    assert late[0] < -5 and 1.5 < late[1] < 3.5 and 5.0 < late[2] < 6.6
    assert late[3] >= late[2] + 3.0, late


@pytest.mark.parametrize("blind", [False, True])
def test_edit_right_after_a_scan_is_compared_with_what_the_scan_saw(live, starts, blind):
    # 200개 × 5ms = 읽기 1초(다음 정기 읽기는 10초 뒤). blind = 읽기를 시작할 때 모양을 두 번 다 못 읽고 도는 사이 나아진다.
    size = dict(count=200, cost=0.005, first=True)
    live([], 20, **size)
    due = starts[1]
    if blind:
        plan, edit = [(due - 0.1, lambda world: setattr(world, "total", None)), (due + 0.6, lambda world: setattr(world, "total", 1))], put(150)
    else:  # 읽는 도중 넣고, 읽기가 끝나자마자 도로 뺀다
        plan, edit = [(due + 0.3, put(150))], put(150, "0", -1)
    ended = next(at for at, used in live(plan, 20, **size) if at > due and used == (not blind))
    for wait in (0.01, 0.1, 0.2):
        reports = live([*plan, (ended + wait, edit)], 40, **size)
        assert next(at for at, used in reports if at > ended + wait and used == blind) <= ended + 6.0, (wait, ended, reports)


@pytest.mark.parametrize("late", [False, True])
def test_edit_during_a_scan_whose_end_was_not_seen_is_read_again(live, ends, starts, late):
    # 읽기 끝의 모양을 못 읽는다. late = 시작 때는 읽었고, 읽는 도중 넣은 것을 끝나자마자 도로 뺀다. 아니면 시작 때도 못 읽었고, 이미 지나간 클립을 넣는다.
    size = dict(count=200, cost=0.005, first=True)
    live([], 20, **size)
    due = starts[1]
    hide, heal = lambda world: setattr(world, "total", None), lambda world: setattr(world, "total", 1)
    plan = [(due + 0.4, hide), (due + 0.5, put(150))] if late else [(due - 0.1, hide), (due + 0.9, put(5))]
    ends.at.clear()
    live(plan, 20, **size)
    ended = next(at for at in ends.at if at > due)
    for wait in (0.01, 0.1, 0.2):
        reports = live([*plan, (ended + wait, put(150, "0", -1) if late else put(6, "0", 0)), (ended + wait, heal)], 40, **size)
        assert next(at for at, used in reports if at > ended + wait and used == (not late)) <= ended + 6.0, (wait, ended, reports)


@pytest.mark.parametrize("pattern", ["U", "SU", "US", "UUS", "UUUS", "UUUUS", "UUSS", "UUUSS", "USS"])
def test_unseen_ends_never_block_a_removal(saved, ends, pattern):
    # U = 끝의 모양을 못 읽은 읽기. 어떤 순서로 되풀이돼도 뺀 표시는 사라진다.
    ends.fail = lambda n: pattern[n % len(pattern)] == "U"
    for wait in range(6):
        ends.done = 0
        cut = 8.1 + wait * 0.5
        history = saved([(1.0, lay([0, 1])), (cut, lay([1, None]))], 40)
        assert history[-1][1] == {"g1"} and history[-1][0] <= cut + 14, (cut, history)


@pytest.mark.parametrize("pattern", ["U", "US", "UUS"])
def test_unseen_ends_do_not_make_an_idle_timeline_busy(live, ends, starts, pattern):
    ends.fail = lambda n: pattern[n % len(pattern)] == "U"
    live([], 60, first=True)
    assert len(starts) <= 60 / 3 * 2 + 2, len(starts)


def test_clip_put_back_just_before_the_second_read_keeps_its_mark(saved):
    # 뺀 것이 분명하지 않아 두 번 읽는 사이에 다시 넣는다. 항목은 바로 늘지만 사용 값은 0.2초 늦다.
    for n in range(20):
        back = 10.6 + n * 0.05
        history = saved([(1.0, lay([0, 1])), (8.1, lay([1, None, None])), (back, lay([0, 1, None, None], wrong=[0])), (back + 0.2, lay([0, 1, None, None]))], 16)
        late = [marks for at, marks in history if at > back + 0.05]  # 다시 넣기 전에 읽은 결과는 그 바퀴에 나온다
        assert all("g0" in marks for marks in late) and "g0" in history[-1][1], (back, history)


@pytest.mark.parametrize("turn", [False, True])  # 다빈치가 같은 클립들을 다른 순서로 돌려줘도 같은 결과다
def test_quick_read_does_not_delay_the_scheduled_read(live, starts, turn):
    # 100개 × 5ms = 읽기 0.5초. 정기 읽기 앞에서 결과가 같은 편집을 한다. 읽은 만큼(0.5초)만 쉬고 정기 읽기를 한다.
    live([], 40, count=100, cost=0.005, first=True)
    due = starts[2]
    for early in (1.3, 1.5, 2.0, 3.0):
        starts.clear()
        lines = []

        def edit(world):
            put(50, "0")(world)
            if turn:
                world.clips.reverse()
        live([(1.0, use(3, 7)), (due - early, edit)], 40, count=100, cost=0.005, first=True, sink=lambda line, _: lines.append(line.partition('"items"')[2]))
        assert len(set(lines)) == 1 and '"file_path"' in lines[0]
        assert len([at for at in starts if at < due - 0.2]) == 3 and any(-0.2 <= at - due <= 0.5 for at in starts), (early, due, starts[:6])
