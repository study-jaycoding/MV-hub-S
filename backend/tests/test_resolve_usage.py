"""가짜 Resolve와 격리한 계정 DB만 사용한다."""
import asyncio
import json
import sqlite3
import threading
from contextlib import closing, nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app import active_account, db, db_migrations, repo
from app.routers import resolve_integration
from app.services import export_names, project_folders, resolve_usage, shared_connection
from app.services import resolve_selection_worker as worker
from app.services.backup_verify import create_sqlite_snapshot, verify_restore_drill
from app.services.resolve_selection_monitor import ResolveSelectionMonitor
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
    assert expected - 0.001 <= rest <= expected + 0.251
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
        monkeypatch.setattr(worker, "MAX_LINE_BYTES", 400)
        payload = report(items=[{"file_path": "한" * 30 + str(i)} for i in range(12)])
        lines = worker.usage_lines(payload, 1)
        assert len(lines) > 2 and all(len(line.encode()) <= 400 for line in lines)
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


def accept(monitor, data):
    asyncio.run(monitor._handle_usage(data, monitor._usage_epoch()))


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
    assert usage() == {"keys": [], "reports": []}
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
            store._usage.record(data, store._usage_epoch(), store)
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
            store._usage.record(data, store._usage_epoch(), store)
        finally:
            conn.set_trace_callback(None)
    assert any("FROM generation " in sql for sql in queries)
    assert not any("BEGIN IMMEDIATE" in sql for sql in queries)


def test_pending_and_path_survive_worker_restart(store, tmp_path, monkeypatch):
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
    store._process_epoch += 1
    accept(store, report())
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
            stream.feed_data((worker.usage_lines(report(rid), n)[0] + "\n").encode())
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
        store._usage_task = asyncio.create_task(store._handle_usage(data, store._usage_epoch()))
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
