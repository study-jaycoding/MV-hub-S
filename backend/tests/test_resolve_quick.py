"""타임라인에서 넣고 뺀 것을 화면에 먼저 보이는 길. 가짜 Resolve 로 작업자 → 감시기 → 조회 주소까지 잇는다."""
import asyncio
import itertools
import json
import os
import random
from collections import Counter
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import BackgroundTasks

from app import active_account, db, repo
from app.routers import manage, resolve_integration, share
from app.services import resolve_edit_worker
from app.services import resolve_selection_monitor as monitors
from app.services import resolve_selection_worker as worker
from app.services.resolve_usage import QuickMarks
from tests.test_resolve_usage import FakeClip, clock, project_with_clips, store, usage  # noqa: F401

RID = "resolve-project-1"


@pytest.fixture
def stage(store, clock, monkeypatch):
    """돌려주는 값 = 화면이 다시 읽은 [(시각, 마크들)]. clips[n] 의 결과물은 names[n]."""
    monkeypatch.setattr(resolve_integration, "resolve_selection_monitor", store)
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO generation(id,worker_id,project_id,prompt,status) VALUES(?,'me','p','x','done')",
                         [(f"g{n}",) for n in range(6)])

    def run(plan, until, *, names=("g0", "g1", "g2", "g3", "g4", "g5"), extra=0, cost=0.0, item_cost=0.0, call_cost=0.0, late=0.0, poll=0.05, gate=None):
        resolve, project, folder = project_with_clips(len(names) + extra)
        now, plan, ids = [0.0], sorted(plan, key=lambda entry: entry[0]), itertools.count(1)
        world = SimpleNamespace(now=now, clips=folder.clips, project=project, tab="t1", tabs={"t1": [[], []], "t2": [[]]}, inside=[], wrong=set(),
                                manager=resolve.project_manager, resolve=resolve, history=[], store=store)

        def item(index):
            clip, uid = None if index is None else folder.clips[index], f"item-{next(ids)}"

            def unique():
                now[0] += item_cost
                return uid
            return SimpleNamespace(index=index, GetUniqueId=unique, GetMediaPoolItem=lambda: clip, GetClipEnabled=lambda: True)

        world.item = item
        world.used = lambda: {names[i] for i in [*world.inside, *(it.index for tab in world.tabs.values() for track in tab for it in track)]
                              if i is not None and i < len(names)}
        world.add = lambda index, tab="t1", track=0: world.tabs[tab][track].append(item(index))

        def remove(index, tab="t1"):
            for track in world.tabs[tab]:
                for entry in track:
                    if entry.index == index:
                        track.remove(entry)
                        return entry
        world.remove = remove
        original = FakeClip.GetClipProperty

        def read(clip, key=None):
            if key != "Usage":
                return original(clip, key)
            now[0] += cost
            index = folder.clips.index(clip)
            total = [*world.inside, *(it.index for tab in world.tabs.values() for track in tab for it in track)].count(index)
            return "0" if index in world.wrong else str(total)

        for index, name in enumerate(names):
            folder.clips[index].GetThirdPartyMetadata = lambda *_, name=name: json.dumps(
                {"version": 1, "generation_id": name, "project_id": "p"})
        def tracks(kind, tab):
            now[0] += call_cost
            return len(world.tabs[tab]) if kind == "video" else 0
        project.GetTimelineCount = lambda: len(world.tabs)
        timeline = lambda tab: SimpleNamespace(
            GetUniqueId=lambda: tab, GetName=lambda: "TL", GetIsTrackEnabled=lambda *_: True,
            GetTrackCount=lambda kind: tracks(kind, tab),
            GetItemListInTrack=lambda kind, index: list(world.tabs[tab][index - 1]))
        project.GetCurrentTimeline = lambda: timeline(world.tab)
        project.GetTimelineByIndex = lambda index: timeline(list(world.tabs)[index - 1])

        def sleep(seconds):
            now[0] += seconds + late
            while plan and plan[0][0] <= now[0]:
                plan.pop(0)[1](world)
            if now[0] > until:
                raise StopIteration

        async def broadcast(message, **_):
            assert message == {"type": "resolve_usage"}
            world.history.append((round(now[0], 2), {key for _, key in usage()["keys"]}))

        async def deliver(line):
            stream = asyncio.StreamReader()
            stream.feed_data((line + "\n").encode())
            stream.feed_eof()
            await store._read_selections(SimpleNamespace(stdout=stream))
            for task in (store._quick_task, store._usage_task):
                if task:
                    await task

        look, failures = worker.QuickUsage._look, []

        def watched(self, last):
            try:
                return (yield from look(self, last))
            except Exception as exc:  # 작업자는 삼키고 넘어간다
                failures.append(repr(exc))
                raise

        def output(line, **_):
            clock[0] = now[0]
            if line.startswith((worker.USAGE_PREFIX, worker.QUICK_PREFIX)):
                loop.run(deliver(line))

        with monkeypatch.context() as patch, asyncio.Runner() as loop:
            patch.setattr(FakeClip, "GetClipProperty", read)
            patch.setattr(monitors.manager, "broadcast", broadcast)
            patch.setattr(worker.QuickUsage, "_look", watched)
            patch.setattr(worker, "_connect_resolve", lambda: resolve)
            patch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=sleep))
            patch.setattr(worker, "POLL_SECONDS", poll)
            patch.setattr(worker, "print", output, raising=False)
            with pytest.raises(StopIteration):
                worker.main(gate(now) if gate else None)
        assert not failures
        assert {key for _, key in usage()["keys"]} == (world.history[-1][1] if world.history else set())  # 화면에 알리지 않은 변화가 없다
        return world.history
    return run


def add(*indexes, **where):
    return lambda world: [world.add(index, **where) for index in indexes]


def remove(*indexes, **where):
    return lambda world: [world.remove(index, **where) for index in indexes]


def stored():
    with db.get_connection() as conn:
        return {key for key, in conn.execute("SELECT generation_key FROM resolve_usage")}


def test_marks_follow_the_timeline_before_the_record_does(stage):
    history = stage([(1.0, add(1)), (8.1, add(0)), (16.1, remove(0))], 17)
    shown = next(at for at, marks in history if at > 8 and "g0" in marks)
    hidden = next(at for at, marks in history if at > 16 and "g0" not in marks)
    assert shown - 8.1 <= 0.2 and hidden - 16.1 <= 0.5, history
    assert all("g1" in marks for at, marks in history if at > 8)
    assert history[-1][1] == {"g1"}


def test_edit_and_final_save_right_after_the_quick_mark(stage, tmp_path, monkeypatch):
    """넣기 → 먼저 켜진 마크 → 편집 저장 → 최종 저장. 전체 읽기가 끝나기 전에 해도 다빈치에 놓인 그대로 저장한다."""
    request, render = SimpleNamespace(state=SimpleNamespace(account=None)), tmp_path / "Render"
    render.mkdir()
    with db.get_connection() as conn:
        for gid in ("g0", "g1"):
            (tmp_path / f"{gid}.mp4").write_bytes(gid.encode())
            conn.execute("UPDATE generation SET created_at='2026-01-01', folder_path='A' WHERE id=?", (gid,))
            conn.execute("INSERT INTO share(id,generation_id,shared_by) VALUES(?,?,'me')", ("s" + gid, gid))
            conn.execute("INSERT INTO asset(id,generation_id,type,file_path) VALUES(?,?,'video',?)", (gid, gid, f"/media/{gid}.mp4"))
    monkeypatch.setattr(resolve_integration, "_require_local_resolve", lambda _: None)
    monkeypatch.setattr(share, "MEDIA_PRESERVATION_ENABLED", False)
    for name in ("_touch_telemetry", "journal_audit_event", "kick_share_state_reconciler"):
        monkeypatch.setattr(share, name, Mock())
    monkeypatch.setattr(manage, "_SAVE_PROGRESS", {})
    monkeypatch.setattr(manage, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(manage.file_stamp, "stamp_file", Mock(return_value=True))
    monkeypatch.setattr(manage.project_folders, "render_root_state", lambda _: {"render_path": str(render)})
    body, seen = resolve_integration.EditPreviewIn(project_id="p", folder_path="A", timeline_id="t1"), []

    def preview(world):
        monkeypatch.setattr(resolve_integration, "read_edit_timeline",
                            lambda tab: resolve_edit_worker.read_timeline(lambda: world.resolve, tab, Mock()))
        view = resolve_integration.preview_edit_final(body, request)
        return view, [item["key"] for item in view["items"]]

    def save(world):
        view, keys = preview(world)
        seen.append((world.history[-1][1], stored(), keys))
        done = resolve_integration.save_edit_final(resolve_integration.EditFinalIn(
            **body.model_dump(), resolve_project_id=view["resolve_project_id"], preview=view["preview"], keys=["g1"],
            proofs={item["key"]: item["proof"] for item in view["items"]}), request, BackgroundTasks())["results"]
        assert done == [{"key": "g1", "status": "changed"}] and repo.get_generation("g1")["is_final"]
        out = asyncio.run(manage.save_finals("p", request, "A", "final"))
        assert (out["saved"], out["errors"]) == (1, []) and [f.read_bytes() for f in render.rglob("*.mp4")] == [b"g1"]
    stage([(1.0, add(0)), (20.0, add(1)), (20.3, save), (20.6, remove(1)),
           (21.4, lambda world: seen.append((world.history[-1][1], preview(world)[1])))], 21.5, extra=300, cost=0.005)
    assert seen == [({"g0", "g1"}, {"g0"}, ["g0", "g1"]), ({"g0"}, ["g0"])]


def test_edit_during_a_long_scan_is_shown_at_once(stage):
    # 400개 × 5ms = 읽기 한 번에 일만 2초.
    first = []
    history = stage([(1.0, add(1)), (60.0, add(0)), (61.0, lambda w: first.append(stored())), (61.0, add(2))], 62, extra=400, cost=0.005)
    assert first == [{"g1"}]  # 아직 전체 읽기는 끝나지 않았다
    for gid, at in (("g0", 60.0), ("g2", 61.0)):
        assert next(t for t, marks in history if t > 59 and gid in marks) - at <= 0.3, history


def replace(world):
    world.remove(0)
    world.add(None)
    world.inside.append(0)  # 복합 클립 안으로 들어갔다


def grouped_in_two_steps(world):
    world.remove(0)
    world.inside.append(0)
    world.wrong.add(0)


def cut(world):
    track = world.tabs["t1"][0]
    at = next(n for n, entry in enumerate(track) if entry.index == 0)
    track[at:at + 1] = [world.item(0), world.item(0)]


def wrong(*indexes):
    return lambda world: world.wrong.update(indexes)


def right(world):
    world.wrong.clear()


@pytest.mark.parametrize("names,before,edits", [
    (None, [add(0), add(0, tab="t2")], [(8.1, remove(0))]),
    (None, [add(0), add(0, tab="t2")], [(8.1, wrong(0)), (8.1, remove(0)), (10.3, right)]),  # 다른 타임라인에서 쓰는데 0 으로 읽힌다
    (None, [add(0), lambda w: w.inside.append(0)], [(8.1, wrong(0)), (8.1, remove(0)), (10.3, right)]),
    (None, [add(0, 0)], [(8.1, wrong(0)), (8.1, remove(0)), (10.3, right)]),  # 둘 중 하나만 뺀다
    (None, [add(0)], [(8.1, replace)]),
    (None, [add(0)], [(8.1, wrong(0)), (8.1, replace), (10.3, right)]),
    (None, [add(0)], [(8.1, grouped_in_two_steps), (8.25, add(None)), (10.3, right)]),
    (None, [add(0)], [(8.1, cut), (12.1, remove(0))]),
    (None, [add(0, 1)], [(8.1, lambda w: w.tabs["t1"][1].append(w.remove(0)))]),  # 다른 트랙으로 옮긴다
    (None, [add(0)], [(8.1, remove(0)), (8.3, add(0))]),  # 바로 되돌린다
    (["g0", "g0"], [add(0, 1)], [(8.1, remove(0))]),  # 같은 결과물의 다른 클립을 쓴다
    (["g0", "g0"], [add(0)], [(8.1, add(1)), (8.3, remove(0))]),  # 전체 읽기가 보기 전에 넣은 다른 클립
    (["g0", "g0"], [add(0)], [(8.1, add(1)), (8.3, remove(1))]),
    (["g0", "job-of-g0"], [add(0, 1)], [(8.1, remove(0))]),  # 이름표는 다른데 같은 결과물
    (["g0", "job-of-g0"], [add(0)], [(8.1, add(1)), (8.3, remove(0))]),
])
def test_a_used_result_never_loses_its_mark(stage, names, before, edits):
    if names and "job-of-g0" in names:
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id='job-of-g0' WHERE id='g0'")
    names = names or ["g0", "g1", "g2"]
    history = stage([(1.0, lambda world: [edit(world) for edit in before]), *edits], 9.2, names=names)
    seen = [marks for at, marks in history if at > 1.5 or marks]
    assert seen and all(marks & {"g0", "job-of-g0"} for marks in seen), history


def test_another_resolve_project_keeps_the_mark(stage):
    with db.get_connection() as conn:
        conn.execute("INSERT INTO resolve_usage VALUES('other','p','g0')")
    history = stage([(1.0, add(0)), (8.1, remove(0))], 9)
    assert history and all("g0" in marks for _, marks in history)


def test_switching_timelines_shows_and_hides_nothing(stage):
    def tab(name):
        return lambda world: setattr(world, "tab", name)
    history = stage([(1.0, add(0, 1)), (1.0, add(2, tab="t2")), (8.1, tab("t2")), (9.0, tab("t1")), (9.5, remove(1))], 18)
    assert all({"g0", "g2"} <= marks for at, marks in history if at > 7)
    assert "g1" not in history[-1][1]


@pytest.mark.parametrize("seed", range(int(os.environ.get("QUICK_SEEDS", 40))))
def test_random_edits(stage, seed):
    """쓰는 결과물은 한 번 보이면 꺼지지 않고, 넣은 것은 곧 보이며, 끝에는 타임라인과 같다."""
    rng, names, plan, used, wanted, errors = random.Random(seed), ["g0", "g1", "g2", "g0"], [], {}, {}, []

    def edit(world):
        before = world.used()
        for _ in range(rng.choice((1, 1, 1, 2))):
            rng.choice((world.add, world.remove))(rng.randrange(4), tab=world.tab)
        if rng.random() < 0.15:
            world.tab = rng.choice(("t1", "t2"))
        after, at = world.used(), world.now[0]
        for gid in after - before:
            used[gid] = at
        for gid in before - after:
            used.pop(gid, None)
            wanted.pop(gid, None)

    def look(world):
        marks = world.history[-1][1] if world.history else set()
        for gid in used:
            if gid in marks:
                wanted[gid] = True
            elif gid in wanted:
                errors.append((round(world.now[0], 2), gid))

    at = 4.0
    for _ in range(14):
        at += rng.choice((0.12, 0.3, 0.7, 2.0, 5.0))
        plan.append((at, edit))
    ends = []
    plan += [(n / 20, look) for n in range(80, int(at * 20) + 200)] + [(at + 14, lambda world: ends.append((world.used(), world.history[-1][1])))]
    stage(plan, at + 14.5, names=names)
    assert not errors, (seed, errors)
    assert ends[0][0] == ends[0][1], (seed, ends)


def test_long_timeline_is_read_in_short_holds(stage):
    held, began = [], []

    def gate(now):
        return SimpleNamespace(acquire=lambda *_: began.append(now[0]) or True, release=lambda: held.append(now[0] - began[-1]))
    history = stage([(1.0, add(*[1] * 400)), (30.0, add(0)), (40.0, remove(0))], 41.5, item_cost=0.0003, gate=gate)
    assert max(held) <= 0.1
    assert next(at for at, marks in history if at > 30 and "g0" in marks) - 30.0 <= 0.6, history
    assert next(at for at, marks in history if at > 40 and "g0" not in marks) - 40.0 <= 1.0, history


@pytest.mark.parametrize("moment", [20.0 + n / 4 for n in range(12)])
def test_removal_is_quick_whenever_it_happens(stage, moment):
    """전체 읽기(일만 0.5초)의 어느 때에 빼도 천천히 확인하는 길로 떨어지지 않는다."""
    history = stage([(1.0, add(1)), (moment - 0.6, add(0)), (moment, remove(0))], moment + 1.5, extra=100, cost=0.005)
    assert next(at for at, marks in history if at > moment and "g0" not in marks) - moment <= 0.8, history


def test_unknown_clip_of_the_same_result_keeps_the_mark(stage):
    """다른 타임라인에 다녀오는 사이 놓여, 무엇인지 아직 모르는 클립이 같은 결과물일 수 있다."""
    def back(world):
        world.tab = "t1"
        world.add(1)
    history = stage([(1.0, add(0)), (20.0, lambda world: setattr(world, "tab", "t2")), (20.3, back), (20.6, remove(0))], 21.5,
                    names=["g0", "g0"], extra=300, cost=0.005)
    assert history and all("g0" in marks for _, marks in history), history


def test_closing_the_project_drops_quick_marks(stage):
    seen = []

    def close(world):
        seen.append(world.history[-1][1])
        world.manager.GetCurrentProject = lambda: None
    history = stage([(20.0, add(0)), (20.3, close)], 25, extra=300, cost=0.005)
    assert seen == [{"g0"}] and history[-1][1] == set() and history[-1][0] < 21


@pytest.mark.parametrize("project", ["", "r"])
def test_disconnect_in_the_middle_of_a_quick_read_keeps_the_long_wait(monkeypatch, project):
    """읽다 만 것이 남아 있어도 끊긴 동안 0.5초씩 쉰다."""
    sleeps, lines, states = [], [], itertools.chain([None], itertools.repeat("no_project"))

    def step(self, gate, last):
        self.project, self.work = project, iter(())

    def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) > 4:
            raise StopIteration

    def snapshot(*_, **__):
        state = next(states)
        return (state or "r", "x"), {"connection_state": state} if state else {}
    monkeypatch.setattr(worker, "_connect_resolve", lambda: SimpleNamespace())
    monkeypatch.setattr(worker, "selected_snapshot", snapshot)
    monkeypatch.setattr(worker, "serialize_selection", lambda _: "")
    monkeypatch.setattr(worker.QuickUsage, "step", step)
    monkeypatch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: 0.0, sleep=sleep))
    monkeypatch.setattr(worker, "print", lambda line, **_: lines.append(line), raising=False)
    with pytest.raises(StopIteration):
        worker.main()
    assert sleeps[0] < 0.1 and all(seconds >= 0.5 for seconds in sleeps[1:]), sleeps
    assert sum(line.startswith(worker.QUICK_PREFIX) for line in lines) == bool(project)


def test_quick_read_yields_between_slow_calls():
    now, holds = [0.0], []

    def slow(value):
        def call(*_):
            now[0] += 0.034
            return value
        return call
    def placed(n):
        clip = SimpleNamespace(GetUniqueId=slow(f"c{n}"), GetThirdPartyMetadata=slow(None),
                               GetClipProperty=lambda key: slow("0" if key == "Usage" else f"C:/{n}.mp4")())
        return SimpleNamespace(GetUniqueId=slow(f"i{n}"), GetMediaPoolItem=slow(clip))
    items = [placed(n) for n in range(3)]
    last = SimpleNamespace(begun=0.0, laid=Counter(c0=1, c1=1, c2=1), used={f"c{n}": (1, None, {"file_path": f"C:/{n}.mp4"}) for n in range(3)})
    timeline = SimpleNamespace(GetUniqueId=slow("t"), GetTrackCount=slow(2), GetItemListInTrack=slow(items))
    project = SimpleNamespace(GetUniqueId=slow("r"), IsRenderingInProgress=slow(False), GetCurrentTimeline=slow(timeline))
    quick = worker.QuickUsage(SimpleNamespace(GetProjectManager=slow(SimpleNamespace(GetCurrentProject=slow(project)))))
    began = []
    gate = SimpleNamespace(acquire=lambda *_: began.append(now[0]) or True, release=lambda: holds.append(now[0] - began[-1]))
    original, worker.time = worker.time, SimpleNamespace(monotonic=lambda: now[0])
    try:
        found = []
        for change in (lambda: None, lambda: items.append(placed(3)), lambda: items.pop(0)):
            change()
            for _ in range(120):
                found.append(quick.step(gate, last))
                now[0] += 0.05
    finally:
        worker.time = original
    assert [(item["clip"], item["used"]) for line in found if line for item in line["items"]] == [("c3", True), ("c0", False)]
    assert max(holds) < 0.1, holds


@pytest.mark.parametrize("change", ["process", "account", "db"])
def test_marks_of_another_worker_or_account_are_not_shown(store, change):
    store._quick.reset(RID, store._usage_epoch())
    assert store._quick.add([{"clip": "c", "file_path": "", "used": True}], [("p", "g0")], 1.0)
    assert store.quick_usage()[1] == {("p", "g0")}
    if change == "process":
        store._process_epoch += 1
    elif change == "db":
        db.flush_pool()
    else:
        active_account.bump_account_epoch()
    assert store.quick_usage() is None


def test_late_lookup_from_before_a_project_round_trip_is_dropped(store, monkeypatch):
    line = worker.QUICK_PREFIX + json.dumps({"resolve_project_id": "a", "at": 1.0, "items": [{"clip": "c", "file_path": "", "generation_id": "local", "used": True}]})
    turns = []

    def slow(items, epoch, monitor):
        turns.append(monitor._quick.turn)
        monitor._quick.reset("b", epoch[:2])
        monitor._quick.reset("a", epoch[:2])
        return [("p", "job")], "uid"

    async def run():
        stream = asyncio.StreamReader()
        stream.feed_data((line + "\n").encode())
        stream.feed_eof()
        await store._read_selections(SimpleNamespace(stdout=stream))
        await store._quick_task
    monkeypatch.setattr(monitors, "identify_quick", slow)
    asyncio.run(run())
    assert turns and store.quick_usage() is None


def entry(clip, used, path=""):
    return {"clip": clip, "file_path": path or clip, "used": used}


def full(*names):
    return [({"file_path": name}, ("p", pair)) for name, pair in names]


def test_unconfirmed_loss_keeps_both_marks_until_it_is_recorded():
    marks = QuickMarks()
    marks.reset("r")
    marks.settle("r", 0.0, True, full(("a", "A")))
    assert marks.add([entry("a", False), entry("b", True)], [("p", "A"), ("p", "B")], 1.0)
    assert marks.view[2:] == ({("p", "B")}, {("p", "A")})
    assert not marks.settle("r", 2.0, False, full(("b", "B")))  # 기록기가 둘째 확인을 기다린다
    assert marks.view[2:] == ({("p", "B")}, {("p", "A")})
    assert marks.settle("r", 5.0, True, full(("b", "B"))) and marks.view is None


def test_wrong_quick_marks_end_with_the_next_full_read():
    marks = QuickMarks()
    marks.reset("r")
    marks.settle("r", 0.0, True, full(("a", "A")))
    marks.add([entry("a", False), entry("b", True)], [("p", "A"), ("p", "B")], 1.0)
    assert not marks.settle("other", 2.0, True, []) and marks.view
    assert marks.settle("r", 2.0, True, full(("a", "A"))) and marks.view is None
    assert not marks.add([entry("a", False)], [("p", "A")], 1.5)  # 늦게 온 옛 표시
    assert marks.view is None


def test_removal_without_a_full_read_to_compare_hides_nothing():
    marks = QuickMarks()
    marks.reset("r")
    assert not marks.add([entry("a", False)], [("p", "A")], 1.0) and marks.view is None


@pytest.mark.parametrize("poll", [0.05, 0.5])
@pytest.mark.parametrize("call_cost", [0.004, 0.008, 0.015, 0.03])
def test_slow_quick_reads_do_not_starve_the_full_read(stage, call_cost, poll):
    done = []
    stage([(1.0, add(0)), (30.0, lambda world: done.append(stored()))], 31, call_cost=call_cost, late=0.001, poll=poll)
    assert done == [{"g0"}]


def test_database_swapped_during_the_read_gets_no_quick_marks(store, monkeypatch):
    monkeypatch.setattr(resolve_integration, "resolve_selection_monitor", store)
    store._quick.reset(RID, store._usage_epoch())
    store._quick.add([entry("a", True)], [("p", "A")], 1.0)
    assert usage()["keys"] == [["p", "A"]]
    snapshot = resolve_integration.resolve_usage.snapshot

    def swapped(*quick):
        if quick:
            db.flush_pool()
        return snapshot(*quick)
    monkeypatch.setattr(resolve_integration.resolve_usage, "snapshot", swapped)
    assert usage()["keys"] == []


@pytest.mark.parametrize("how", ["project", "eof", "stop", "closed"])
def test_dropped_marks_are_announced_at_once(store, monkeypatch, how):
    told = []

    async def broadcast(message, **where):
        told.append((message, where, store.quick_usage()))
    monkeypatch.setattr(monitors.manager, "broadcast", broadcast)

    async def run():
        store._quick.reset(RID, store._usage_epoch())
        store._quick.add([entry("a", True)], [("p", "A")], 1.0)
        store._quick_scope = "uid"
        if how == "stop":
            await store._stop_process()
        else:
            stream = asyncio.StreamReader()
            process = SimpleNamespace(stdout=stream)
            if how == "closed":  # 닫은 신호가 올 때 DB 풀이 잠깐 바쁘다
                stream.feed_data((worker.QUICK_PREFIX + json.dumps({"resolve_project_id": "", "at": 2.0, "items": []}) + "\n").encode())
                monkeypatch.setattr(db, "pool_state_nowait", lambda: None)
            elif how == "project":  # 전체 읽기 전에 잇달아 두 번 바꾼다
                for rid in ("b", "c"):
                    stream.feed_data((worker.QUICK_PREFIX + json.dumps({"resolve_project_id": rid, "at": 2.0, "items": []}) + "\n").encode())
            else:
                store._process = process
            stream.feed_eof()
            await store._read_selections(process)
            store._process = None
        await store._quick_task
    asyncio.run(run())
    assert told == [({"type": "resolve_usage"}, {"account_uid": "uid"}, None)]


def test_interrupted_repeat_does_not_lose_the_settled_read(store, monkeypatch):
    """성공한 읽기와 같은 읽기가 도중에 끝나도, 그다음 같은 읽기가 먼저 보인 표시를 정리한다."""
    data, usage_recorder = {"resolve_project_id": RID, "name": "n", "items": []}, store._usage
    epoch = store._usage_epoch()
    usage_recorder.record(data, epoch, store, (0.0, 0.5))
    assert usage_recorder.outcome
    with monkeypatch.context() as patch:
        patch.setattr(store, "_usage_epoch", lambda: (*epoch[:2], None))
        usage_recorder.record(data, epoch, store, (4.0, 4.5))
    assert usage_recorder.outcome is None
    usage_recorder.record(data, epoch, store, (8.0, 8.5))
    assert usage_recorder.outcome


@pytest.mark.parametrize("change", [{"at": True}, {"at": "1"}, {"resolve_project_id": ""}, {"items": {}}, {"items": [1]},
                                    {"items": [{"clip": "c", "file_path": "x"}]}, {"items": [{"clip": "", "file_path": "x", "used": True}]},
                                    {"items": [{"clip": "c", "file_path": 1, "used": True}]}, {"items": [{"clip": "c", "file_path": "x", "used": True, "z": "z"}]}])
def test_bad_quick_lines_are_ignored(change):
    good = {"resolve_project_id": "r", "at": 1.0, "items": [{"clip": "c", "file_path": "x", "generation_id": "g", "used": True}]}
    encode = lambda data: (worker.QUICK_PREFIX + json.dumps(data) + "\n").encode()
    assert monitors._quick_line(encode(good)) == ("r", 1.0, good["items"])
    assert monitors._quick_line(encode({**good, **change})) is None
