"""Resident IPC and actual Windows data objects; never move the mouse or enter OLE drag."""
from contextlib import contextmanager
import ctypes as ct
import importlib.util
import io
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

import pytest

_SOURCE = Path(__file__).resolve().parents[1] / "app" / "services" / "windows_drag.py"
_SPEC = importlib.util.spec_from_file_location("windows_drag_worker_under_test", _SOURCE)
native = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(native)
_POPEN = subprocess.Popen


@pytest.mark.parametrize("interval", [0, 7, 9000])
def test_clock_sync_brackets_epoch_with_request_qpc_and_serializes_only_numbers(monkeypatch, interval):
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    before, epoch = 1234567000, 1797200000000123456
    qpc = iter([before, before + interval])
    calls, messages = [], []
    def perf_counter_ns():
        calls.append("qpc")
        return next(qpc)
    def time_ns():
        calls.append("epoch")
        return epoch
    monkeypatch.setattr(native.time, "perf_counter_ns", perf_counter_ns)
    monkeypatch.setattr(native.time, "time_ns", time_ns)
    # LogRecord itself can read time_ns; isolate the producer's exact samples.
    monkeypatch.setattr(native._log, "info", lambda template, *args, **_kwargs: messages.append(template % args))
    with native.trace_request() as request_id:
        assert request_id > 0 and native._trace_request.get() == request_id
    assert calls == ["qpc", "epoch", "qpc"]
    assert len(messages) == 1
    record = json.loads(messages[0].removeprefix("native_drag "))
    assert record == {"stage":"clock_sync", "request_id":request_id, "events":[{
        "qpc_before_ns":before, "epoch_ns":epoch, "qpc_after_ns":before + interval,
    }]}
    anchor = record["events"][0]
    assert all(type(value) is int for value in anchor.values())
    # If epoch was sampled at any QPC within the bracket, this range includes
    # the corresponding wall-clock instant of another server QPC timestamp.
    later_qpc = before + 10000
    lower = later_qpc + epoch - anchor["qpc_after_ns"]
    upper = later_qpc + epoch - anchor["qpc_before_ns"]
    for sampled_qpc in (before, before + interval // 2, before + interval):
        expected = epoch + later_qpc - sampled_qpc
        assert lower <= expected <= upper
    assert upper - lower == interval


def test_clock_sync_anchors_follow_nested_request_ids_and_restore_context(monkeypatch):
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    qpc, epochs = iter([100, 105, 200, 207]), iter([1000000, 1000100])
    monkeypatch.setattr(native.time, "perf_counter_ns", lambda: next(qpc))
    monkeypatch.setattr(native.time, "time_ns", lambda: next(epochs))
    messages = []
    monkeypatch.setattr(native._log, "info", lambda template, *args, **_kwargs: messages.append(template % args))
    previous_request, previous_parent = native._trace_request.get(), native._trace_parent.get()
    with native.trace_request() as outer:
        with native.trace_request() as inner:
            assert outer != inner and native._trace_request.get() == inner
        assert native._trace_request.get() == outer
    assert native._trace_request.get() == previous_request
    assert native._trace_parent.get() == previous_parent
    assert [json.loads(message.removeprefix("native_drag "))["request_id"] for message in messages] == [outer, inner]


@pytest.mark.parametrize("enabled", [None, "", "0", "true"])
def test_clock_sync_trace_off_has_no_clock_sequence_format_or_emission_work(monkeypatch, enabled):
    if enabled is None:
        monkeypatch.delenv("MVHUB_DRAG_TRACE", raising=False)
    else:
        monkeypatch.setenv("MVHUB_DRAG_TRACE", enabled)
    def forbidden(*_args, **_kwargs):
        pytest.fail("disabled clock synchronization performed work")
    class ForbiddenSequence:
        def __next__(self):
            forbidden()
    monkeypatch.setattr(native.time, "perf_counter_ns", forbidden)
    monkeypatch.setattr(native.time, "time_ns", forbidden)
    monkeypatch.setattr(native, "trace", forbidden)
    monkeypatch.setattr(native, "_trace_sequence", ForbiddenSequence())
    token = native._trace_request.set(91)
    parent = native._trace_parent.set(27)
    try:
        with native.trace_request() as request_id:
            assert request_id == 0
            assert native._trace_request.get() == 91 and native._trace_parent.get() == 27
    finally:
        native._trace_parent.reset(parent)
        native._trace_request.reset(token)


def read_child_events(events, request_id=None):
    frames = [{'event':'ready','initialized':True}]
    frames += [{'event':'trace','id':1,'trace':[entry],
                **({'request_id':request_id} if request_id is not None else {})} for entry in events]
    frames += [{'event':'result','id':1,'dropped':False}]
    helper = object.__new__(native._Helper)
    helper.process = SimpleNamespace(stdout=io.StringIO(''.join(json.dumps(frame)+'\n' for frame in frames)))
    helper.closed, helper.ready = threading.Event(), threading.Event()
    helper.wake = threading.Event()
    helper.messages = queue.Queue()
    helper._own_thread_handle = lambda:None
    helper._read()
    messages = []
    while not helper.messages.empty(): messages.append(helper.messages.get_nowait())
    return messages


def assert_child_events_reach_result(events):
    messages = read_child_events(events)
    assert messages[:-2] == [{'event':'trace','id':1,'trace':[entry]} for entry in events]
    assert messages[-2:] == [{'event':'result','id':1,'dropped':False},{'event':'closed'}]


@pytest.mark.parametrize('patch', [{'unknown':1},{'phase':'outside'},{'phase':None},{'reason':'arbitrary'},
    {'reason':None},{'reason':[]},{'cursor_valid':0},{'physical_escape':'false'},{'cancelled':1},
    {'event':[]},{'at_ms':'123'},{'result':None}])
def test_reader_rejects_unknown_trace_keys_and_values(patch):
    entry={'event':'InputChecked','at_ms':1.5,**patch}
    assert read_child_events([entry]) == [{'event':'closed'}]


def child_trace_examples():
    return ([{'event':'EarlyEnd','at_ms':1.5,'reason':reason} for reason in sorted(native._CHILD_REASONS)]
        + [{'event':'InputChecked','at_ms':1.5,'phase':phase,'buttons':1,
            'physical_escape':escape,'cursor_valid':cursor,'cancelled':cancelled}
            for phase in ('queue','ole') for escape,cursor,cancelled in ((False,True,False),(None,None,None),(True,False,None))]
        + [{'event':'OLEEnd','at_ms':1.5,'result':native.DRAGDROP_S_CANCEL,'effect':0,'reason':reason}
            for reason in ('ole_cancelled','ole_error','no_copy','dropped')]
        + [{'event':'QueueReady','at_ms':1.5}])


def test_reader_accepts_all_fixed_child_trace_values():
    assert_child_events_reach_result(child_trace_examples())


@pytest.mark.parametrize("ole_escape,physical,cancel", [(False, False, False), (True, False, False),
    (False, True, False), (False, False, True), (True, True, True)])
def test_child_escape_sources_are_ored(ole_escape, physical, cancel):
    cancelled = threading.Event()
    if cancel: cancelled.set()
    with native._drop_source(cancelled, lambda: True, escape_down=lambda: physical) as source:
        query = native._method(source, 3, native.HR, ct.c_int, native.DWORD)
        assert query(source, ole_escape, 1) == (native.DRAGDROP_S_CANCEL if ole_escape or physical or cancel else 0)


@pytest.mark.parametrize("press_at", [1, 2])
def test_physical_escape_before_shell_entry_never_starts_drag(monkeypatch, press_at):
    calls = []
    def key(key):
        if key == 27: calls.append(key)
        return 0x8000 if key == 1 or len(calls) >= press_at else 0
    api = SimpleNamespace(user=SimpleNamespace(GetSystemMetrics=lambda _: 0, GetAsyncKeyState=key,
        GetCursorPos=lambda _: True), shell=SimpleNamespace(SHDoDragDrop=lambda *_: pytest.fail("Esc started OLE")))
    @contextmanager
    def data(*_): yield api, native.PTR(1)
    @contextmanager
    def attached(*_): yield lambda: None
    monkeypatch.setattr(native, "data_object", data)
    monkeypatch.setattr(native, "_input_queue", attached)
    assert not native._drag_files_on_thread([], [], int(time.time()*1000), threading.Event(), [1,2,3], lambda: True)
    assert len(calls) == press_at


def test_button_released_while_constructing_drop_source_never_starts_ole(monkeypatch):
    held = [True]
    api = SimpleNamespace(user=SimpleNamespace(GetSystemMetrics=lambda _:0, GetCursorPos=lambda _:True,
        GetAsyncKeyState=lambda key:0x8000 if key == 1 and held[0] else 0),
        shell=SimpleNamespace(SHDoDragDrop=lambda *_:pytest.fail("released gesture started OLE")))
    @contextmanager
    def data(*_): yield api, native.PTR(1)
    @contextmanager
    def attached(*_): yield lambda:None
    @contextmanager
    def drop_source(*_, **__):
        held[0] = False
        yield native.PTR(2)
    monkeypatch.setattr(native,"data_object",data)
    monkeypatch.setattr(native,"_input_queue",attached)
    monkeypatch.setattr(native,"_drop_source",drop_source)
    assert not native._drag_files_on_thread([],[],int(time.time()*1000),threading.Event(),[1,2,3],lambda:True)


@pytest.mark.parametrize("held,cancel,effect,pos,target,now,expected", [
    (False, False, 0, (10,20), 7, 100, 0),
    (False, False, 1, (10,20), 7, 100, native.DRAGDROP_S_DROP),
    (False, False, 1, (12,20), 7, 249, native.DRAGDROP_S_DROP),
    (False, False, 0, (10,20), 7, 249, 0),
    (False, False, 0, (10,20), 7, 250, native.DRAGDROP_S_CANCEL),
    (False, False, 1, (10,20), 7, 250, native.DRAGDROP_S_CANCEL),
    (False, False, 1, (13,20), 7, 110, native.DRAGDROP_S_CANCEL),
    (False, False, 1, (12,21), 7, 110, native.DRAGDROP_S_CANCEL),
    (False, False, 1, (10,20), 8, 110, native.DRAGDROP_S_CANCEL),
    (True, False, 1, (10,20), 7, 110, native.DRAGDROP_S_CANCEL),
    (False, True, 1, (10,20), 7, 110, native.DRAGDROP_S_CANCEL),
    (False, False, 1, None, 7, 110, native.DRAGDROP_S_CANCEL),
    (False, False, 1, (10,20), 0, 110, native.DRAGDROP_S_CANCEL),
])
def test_deferred_release_has_fixed_deadline_and_fails_closed(held,cancel,effect,pos,target,now,expected):
    release = (100, (10,20), 7)
    result, unchanged = native._deferred_release(release, now, held, cancel, effect, pos, target)
    assert result == expected and unchanged == release


def test_deferred_release_starts_only_on_first_up_and_copy_has_no_wait():
    assert native._deferred_release(None, 90, True, False, 1, (10,20), 7) == (0, None)
    assert native._deferred_release(None, 100, False, False, 1, (10,20), 7) == (native.DRAGDROP_S_DROP, (100,(10,20),7))
    assert native._deferred_release(None, 100, False, False, 0, (10,20), 7) == (0, (100,(10,20),7))


@pytest.fixture
def deferred_drop(monkeypatch):
    monkeypatch.setenv("MVHUB_DRAG_DEFER_WAKE", "1")
    monkeypatch.setattr(native, "_wake_targets", {})
    state = SimpleNamespace(now=100, point=(10,20), target=7, held=False, escape=False, capture=23,
        timers=[], killed=[], posted=[], cursor=True, fail_post=False)
    def cursor(out):
        out._obj.x, out._obj.y = state.point
        return state.cursor
    def timer(window, ident, interval, callback):
        assert interval == 10 and callback
        state.timers.append((window, ident))
        return ident + 91
    def post(window, message, keys, point):
        assert window == 23 and message == 0x200 and keys == 0
        state.posted.append(point)
        return not state.fail_post
    def peek(*_):
        return bool(state.posted.pop()) if state.posted else False
    user = SimpleNamespace(GetCursorPos=cursor, WindowFromPoint=lambda _: state.target,
        GetCapture=lambda: state.capture, GetWindowThreadProcessId=lambda *_: 10, SetTimer=timer,
        KillTimer=lambda w,i: state.killed.append((w,i)) or True, ScreenToClient=lambda *_: True, PostMessageW=post, PeekMessageW=peek)
    api = SimpleNamespace(user=user, kernel=SimpleNamespace(GetCurrentThreadId=lambda:10, GetTickCount=lambda:100))
    monkeypatch.setattr(native.time, "monotonic_ns", lambda: int(state.now*1e6))
    state.drop = native._DeferredDrop(api, threading.Event(), lambda: state.held, lambda: state.escape)
    yield state
    state.drop.close()
    assert not native._wake_targets


@pytest.mark.parametrize("ending", ["copy", "deadline", "escape", "move", "window", "repress", "cursor", "error", "close"])
def test_deferred_timer_closes_on_every_exit_and_ignores_late_callbacks(deferred_drop, ending):
    state, drop = deferred_drop, deferred_drop.drop
    drop.give_feedback(0)
    assert drop.query(False, False) == 0
    timer = state.timers[0]
    native._dispatch_defer_wake(timer[0], 0x113, timer[1], 110)
    assert len(state.posted) == 1
    if ending == "copy": drop.give_feedback(1)
    elif ending == "deadline": state.now = 250
    elif ending == "escape": state.escape = True
    elif ending == "move": state.point = (13,20)
    elif ending == "window": state.target = 8
    elif ending == "repress": state.held = True
    elif ending == "cursor": state.cursor = False
    elif ending == "error":
        state.fail_post = True
        drop.wake()
    else: drop.close()
    result = drop.query(state.held, state.escape)
    assert result == (native.DRAGDROP_S_DROP if ending == "copy" else native.DRAGDROP_S_CANCEL)
    assert state.killed == [timer] and not state.posted
    state.cursor, state.target, state.held, state.escape, state.fail_post = True, 7, False, False, False
    next_drag = native._DeferredDrop(drop.api, threading.Event(), lambda:False, lambda:False)
    assert next_drag.query(False, False) == 0
    count = len(state.posted)
    native._dispatch_defer_wake(timer[0], 0x113, timer[1], 120)
    assert len(state.posted) == count and next_drag.release[0] == state.now
    next_drag.close()


@pytest.mark.parametrize('capture',[0,23])
def test_deferred_timer_uses_requested_id_only_for_window_timer(deferred_drop,capture):
    state=deferred_drop
    state.capture=capture
    state.drop.give_feedback(0)
    assert state.drop.query(False,False)==0
    requested=state.timers[0][1]
    expected=requested if capture else requested+91
    assert state.drop.timer==expected
    assert (capture,expected) in native._wake_targets
    state.drop.close()
    assert state.killed==[(capture,expected)]


def test_deferred_wake_is_opt_in_and_stale_timer_time_is_ignored(deferred_drop):
    state, drop = deferred_drop, deferred_drop.drop
    drop.wake_enabled = False
    assert drop.query(False, False) == 0 and not state.timers
    drop.wake_enabled = True
    assert drop.query(False, False) == 0
    window, timer = state.timers[0]
    native._dispatch_defer_wake(window, 0x113, timer, 99)
    assert not state.posted


def test_f2_disabled_keeps_original_drop_without_cursor_or_timer(monkeypatch):
    monkeypatch.delenv("MVHUB_DRAG_DEFER", raising=False)
    monkeypatch.setattr(native, "_DeferredDrop", lambda *_: pytest.fail("disabled F2 constructed"))
    approved = []
    with native._drop_source(threading.Event(), lambda:False, lambda:approved.append(True) or True,
                             escape_down=lambda:False) as source:
        assert native._method(source, 3, native.HR, ct.c_int, native.DWORD)(source, False, 0) == native.DRAGDROP_S_DROP
    assert approved == [True]


@pytest.mark.parametrize("enabled", [False, True])
def test_actual_child_trace_defaults_off(monkeypatch, enabled):
    if enabled: monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    else: monkeypatch.delenv("MVHUB_DRAG_TRACE", raising=False)
    with actual_worker() as (_, send, receive):
        send(request())
        response = receive()
        stages = []
        while response['event'] == 'trace':
            stages.extend(response['trace'])
            response = receive()
        assert ("trace" in response) is enabled
        if enabled:
            assert response["trace"] == []
            assert response["trace_dropped"] == 0
            assert {'WorkerReceived','DataObjectBegin','DataObjectReady','QueueBegin','QueueEnd','DataObjectEnd'} <= {entry['event'] for entry in stages}
        else: assert not stages


def test_child_stage_stream_survives_stuck_preparation_and_next_drag_is_not_blocked(workers,monkeypatch,caplog):
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(native,'CANCEL_SECONDS',2)
    # This child loads real Win32/COM; the fixture's 200ms readiness is for stub scripts.
    monkeypatch.setattr(native,'READY_SECONDS',2)
    caplog.set_level('INFO',logger=native.__name__)
    source = ("import importlib.util, os\n"
        + f"spec=importlib.util.spec_from_file_location('controlled_drag',{str(_SOURCE)!r})\n"
        + "worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)\n"
        + "def stalled(paths,payload,started,cancelled,source,approve_drop,events=None):\n"
        + "    worker._record_drag(events,'DataObjectBegin')\n"
        + "    with worker.data_object(paths,payload,cancelled):\n"
        + "        worker._record_drag(events,'DataObjectReady')\n"
        + "        worker._record_drag(events,'AttachBegin')\n"
        + "        time.sleep(30)\n"
        + "worker._drag_files_on_thread=stalled\nworker._run_worker(os.getppid())\n")
    workers.sources.extend([source,_SUCCESS]); workers.manager.start(); wait_until(native.ready)
    cancelled = threading.Event(); outcome = []
    def run():
        try:
            with native.trace_request(): drag(cancelled)
        except OSError as exc: outcome.append(str(exc))
    thread=threading.Thread(target=run); thread.start()
    try:
        wait_until(lambda:'AttachBegin' in caplog.text)
        started=time.perf_counter()
        cancelled.set(); thread.join(timeout=4)
        assert not thread.is_alive() and outcome
        elapsed_ms=(time.perf_counter()-started)*1000
        assert elapsed_ms < 3000
        assert 'CancelReceived' in caplog.text and 'DataObjectReady' in caplog.text
        assert 'OLEBegin' not in caplog.text and '"request_id":' in caplog.text
        assert not workers.manager.drag_lock.locked()
        assert workers.children[0].poll() is not None
        next_started=time.perf_counter()
        try: drag()
        except native.NotReadyError: pass
        next_ms=(time.perf_counter()-next_started)*1000
        assert next_ms<100
        print(json.dumps({'cancel_to_error_ms':round(elapsed_ms,3),'next_request_ms':round(next_ms,3),
                         'shared_drag_lock_released':not workers.manager.drag_lock.locked()}))
        wait_until(lambda:len(workers.children)>1 and native.ready())
        assert drag()
    finally:
        cancelled.set(); thread.join(timeout=2)


def test_child_trace_keeps_the_last_400_events_and_counts_discarded_entries():
    streamed=[]
    events=native._DragTrace(streamed.append)
    for _ in range(300):
        native._record_drag(events,'ButtonBegin')
        native._record_drag(events,'QueryContinueDrag',result=0)
    native._record_drag(events,'QueryContinueDrag',result=native.DRAGDROP_S_CANCEL,physical_escape=True)
    final,dropped=events.snapshot()
    assert len(final)==400 and dropped==201
    assert final[-1]['physical_escape'] and final[-1]['result']==native.DRAGDROP_S_CANCEL
    assert len(streamed)==300  # Progress checkpoints remain available even if the child later hangs.


@pytest.mark.parametrize("ending", ["rejected", "input_error"])
def test_failed_child_trace_sender_cannot_escape_query_continue_or_change_decision(monkeypatch, ending):
    monkeypatch.delenv("MVHUB_DRAG_DEFER", raising=False)
    unraisable, sent = [], []
    monkeypatch.setattr(sys, "unraisablehook", unraisable.append)
    def closed_reader(entry):
        sent.append(entry)
        raise BrokenPipeError("parent reader closed")
    events = native._DragTrace(closed_reader)
    def primary_down():
        if ending == "input_error":
            raise OSError("fixture button query failed")
        return False
    cancelled = threading.Event()
    with native._drop_source(cancelled, primary_down, lambda:False,
                             escape_down=lambda:False, events=events) as source:
        query = native._method(source, 3, native.HR, ct.c_int, native.DWORD)
        assert query(source, False, 1) == native.DRAGDROP_S_CANCEL
    assert not unraisable and not cancelled.is_set()
    reason = "query_error" if ending == "input_error" else "drop_not_approved"
    assert [entry["reason"] for entry in sent] == [reason]
    snapshot, discarded = events.snapshot()
    assert discarded == 0 and snapshot[-1]["result"] == native.DRAGDROP_S_CANCEL


def test_worst_query_trace_result_line_fits_the_parent_reader_limit():
    entry = {'at_ms':1797200000000.1235, 'event':'QueryContinueDrag', 'buttons':0xffffffff,
        'ole_buttons':0xffffffff, 'ole_escape':False, 'physical_escape':False, 'cancelled':False,
        'result':-2147483648}
    other = {'at_ms':1797200000000.1235,'event':'InputChecked','phase':'queue','buttons':1,
        'physical_escape':False,'cursor_valid':False,'cancelled':False}
    assert len(json.dumps(other)) <= len(json.dumps(entry))
    response = {'event':'result','id':2**63-1,'request_id':2**63-1,'dropped':False,'reason':'failed',
        'trace':[entry]*400,'trace_dropped':2**63-1}
    line = json.dumps(response)+'\n'  # Same serialization as the child's emit().
    assert native.MAX_RESPONSE_LINE == 128*1024
    assert len(line.encode('utf-8')) <= native.MAX_RESPONSE_LINE
    assert len(line) <= native.MAX_RESPONSE_LINE
    assert len(json.loads(line)['trace']) == 400
    print(json.dumps({'worst_trace_line_bytes':len(line.encode('utf-8')),'parent_limit_bytes':native.MAX_RESPONSE_LINE}))


def test_trace_keeps_legacy_json_and_adds_complete_structured_events(monkeypatch, caplog):
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    events = [{'event':'QueryContinueDrag','at_ms':1797200000000.1235,'buttons':1,'result':0} for _ in range(399)]
    events.append({'event':'QueryContinueDrag','at_ms':1797200000010.1235,'buttons':0,'physical_escape':True,
                   'result':native.DRAGDROP_S_CANCEL})
    caplog.set_level('INFO',logger=native.__name__)
    native.trace('ole',events,request_id=7,trace_dropped=23)
    record = caplog.records[-1]
    legacy = json.loads(record.message.removeprefix('native_drag '))
    assert len(record.message)>2000
    assert record.event_fields == {'drag_trace':legacy}
    assert len(legacy['events']) == 400 and legacy['events'][-1]['physical_escape'] is True
    assert legacy['request_id']==7 and legacy['trace_dropped']==23


def test_trace_off_skips_json_clock_and_logging_work(monkeypatch):
    monkeypatch.delenv('MVHUB_DRAG_TRACE',raising=False)
    fail = lambda *_args,**_kwargs: pytest.fail('trace-off performed diagnostic work')
    monkeypatch.setattr(native.time,'perf_counter_ns',fail)
    monkeypatch.setattr(native.time,'time_ns',fail)
    monkeypatch.setattr(native.json,'dumps',fail)
    monkeypatch.setattr(native._log,'info',fail)
    native.trace('off',[{'event':'GiveFeedback','effect':1}],request_id=0)
    native.trace('off')


def test_pre_ole_trace_records_all_stages_without_touching_browser(monkeypatch):
    events = []
    cancelled=threading.Event()
    fake_user=SimpleNamespace(GetSystemMetrics=lambda _:0,GetCursorPos=lambda _:True,
        GetAsyncKeyState=lambda key:0x8000 if key==1 else 0)
    def ole(_window,_obj,_source,_effects,effect):
        effect._obj.value=0
        return native.DRAGDROP_S_CANCEL
    @contextmanager
    def data(*_, **_kwargs): yield SimpleNamespace(user=fake_user,shell=SimpleNamespace(SHDoDragDrop=ole)),native.PTR(1)
    # The IDataObject lifetime is exercised in the real resident test above; these calls only probe stage order.
    @contextmanager
    def queue(_api,_expected,trace=None):
        native._record_drag(trace,'QueueBegin'); native._record_drag(trace,'AttachBegin'); native._record_drag(trace,'AttachReady')
        try: yield lambda:None
        finally: native._record_drag(trace,'QueueEnd')
    monkeypatch.setattr(native,'data_object',data); monkeypatch.setattr(native,'_input_queue',queue)
    assert not native._drag_files_on_thread([],[],int(time.time()*1000),cancelled,[1,2,3],lambda:True,events)
    stages=[entry['event'] for entry in events]
    assert stages==['DataObjectBegin','DataObjectReady','QueueBegin','AttachBegin','AttachReady',
        'ButtonBegin','ButtonChecked','InputChecked','ButtonBegin','ButtonChecked','InputChecked','OLEBegin','OLEEnd','QueueEnd','DataObjectEnd']
    assert next(entry for entry in events if entry['event']=='OLEEnd')['reason']=='ole_cancelled'


@pytest.mark.parametrize('ending', ['button_up','escape','cursor_unavailable','cancelled','source_changed',
                                  'button_up_late','escape_late','cursor_unavailable_late'])
def test_early_end_uses_original_input_samples_and_has_no_trace_off_work(monkeypatch, ending):
    def scenario(enabled):
        cancelled = threading.Event()
        calls, events = [], []
        late = ending.endswith('_late')
        reason = ending.removesuffix('_late')
        cursor_calls = escape_calls = 0
        def cursor(_):
            nonlocal cursor_calls
            cursor_calls += 1
            calls.append('cursor')
            return reason != 'cursor_unavailable' or late and cursor_calls < 2
        def key(code):
            nonlocal escape_calls
            calls.append(code)
            if code==27: escape_calls += 1
            return 0x8000 if (code==1 and (reason!='button_up' or late and cursor_calls<2)) or (
                code==27 and reason=='escape' and (not late or escape_calls>=2)) else 0
        api = SimpleNamespace(user=SimpleNamespace(GetCursorPos=cursor,GetAsyncKeyState=key,GetSystemMetrics=lambda _:0),
                              shell=SimpleNamespace(SHDoDragDrop=lambda *_:pytest.fail('unexpected OLE entry')))
        @contextmanager
        def data(*_, **_kwargs):
            if ending=='cancelled': cancelled.set()
            yield api,native.PTR(1)
        @contextmanager
        def attached(*_):
            if ending=='source_changed': raise InterruptedError('fixture source changed')
            yield lambda:None
        monkeypatch.setattr(native,'data_object',data)
        monkeypatch.setattr(native,'_input_queue',attached)
        assert not native._drag_files_on_thread([],[],int(time.time()*1000),cancelled,[1,2,3],lambda:True,
                                                events if enabled else None)
        return calls,events
    original_record = native._record_drag
    def off_record(events,event,**values):
        assert event not in {'InputChecked','EarlyEnd','DeferredCancel','OLEEnd'}
        return original_record(events,event,**values)
    monkeypatch.setattr(native,'_record_drag',off_record)
    off_calls,_ = scenario(False)
    monkeypatch.setattr(native,'_record_drag',original_record)
    on_calls,events = scenario(True)
    assert on_calls == off_calls
    assert_child_events_reach_result(events)
    reason=ending.removesuffix('_late')
    assert next(e for e in events if e['event']=='EarlyEnd')['reason']==reason
    if reason in ('button_up','escape','cursor_unavailable'):
        sample = [e for e in events if e['event']=='InputChecked'][-1]
        assert sample['buttons']==(0 if reason=='button_up' else 1)
        assert sample['cursor_valid']==(reason!='cursor_unavailable')
        assert sample['physical_escape']==(True if reason=='escape' else False if ending.endswith('_late') else None)


@pytest.mark.parametrize('ending', ['cursor_unavailable','target_missing','cursor_moved','window_changed',
                                  'repressed','escape','deadline','cancelled','timer_error','timer_cleanup_error'])
def test_f2_cancel_reasons_and_timer_cleanup(deferred_drop, monkeypatch, ending):
    state=deferred_drop
    events=[]
    state.drop.events=events
    assert state.drop.query(False,False)==0
    if ending=='cursor_unavailable': state.cursor=False
    elif ending=='target_missing': state.target=0
    elif ending=='cursor_moved': state.point=(13,20)
    elif ending=='window_changed': state.target=8
    elif ending=='repressed': state.held=True
    elif ending=='escape': state.escape=True
    elif ending=='deadline': state.now=250
    elif ending=='cancelled': state.drop.cancelled.set()
    elif ending=='timer_error':
        state.fail_post=True
        state.drop.wake()
    elif ending=='timer_cleanup_error':
        monkeypatch.setattr(state.drop.api.user,'KillTimer',lambda w,i:state.killed.append((w,i)) or False)
        state.drop.give_feedback(1)
    assert state.drop.query(state.held,state.escape)==native.DRAGDROP_S_CANCEL
    assert any(e.get('reason')==ending for e in events)
    assert_child_events_reach_result(events)
    assert len(state.killed)==1 and not native._wake_targets


def test_f2_timer_creation_failure_is_traced_and_cleans_up(deferred_drop, monkeypatch):
    state=deferred_drop
    events=[]
    state.drop.events=events
    monkeypatch.setattr(state.drop.api.user,'SetTimer',lambda *_:0)
    with pytest.raises(OSError): state.drop.query(False,False)
    state.drop.close()
    assert any(e.get('reason')=='timer_error' for e in events)
    assert_child_events_reach_result(events)
    assert not native._wake_targets and not state.killed


@pytest.mark.parametrize('result,effect,reason', [(native.DRAGDROP_S_CANCEL,0,'ole_cancelled'),
    (native.DRAGDROP_S_DROP,1,'dropped'),(native.DRAGDROP_S_DROP,0,'no_copy'),(-1,0,'ole_error')])
def test_ole_end_records_effect_and_reason_from_returned_values(monkeypatch,result,effect,reason):
    events=[]
    def ole(_window,_obj,_source,_effects,out):
        out._obj.value=effect
        return result
    api=SimpleNamespace(user=SimpleNamespace(GetSystemMetrics=lambda _:0,GetCursorPos=lambda _:True,
        GetAsyncKeyState=lambda key:0x8000 if key==1 else 0),shell=SimpleNamespace(SHDoDragDrop=ole))
    @contextmanager
    def data(*_, **_kwargs): yield api,native.PTR(1)
    @contextmanager
    def attached(*_): yield lambda:None
    monkeypatch.setattr(native,'data_object',data)
    monkeypatch.setattr(native,'_input_queue',attached)
    if result<0:
        with pytest.raises(OSError):
            native._drag_files_on_thread([],[],int(time.time()*1000),threading.Event(),[1,2,3],lambda:True,events)
    else:
        assert native._drag_files_on_thread([],[],int(time.time()*1000),threading.Event(),[1,2,3],lambda:True,events)==(reason=='dropped')
    end=next(e for e in events if e['event']=='OLEEnd')
    assert (end['effect'],end['reason'])==(effect,reason)
    assert_child_events_reach_result(events)


def test_deferred_feedback_does_not_reuse_copy_from_previous_window(deferred_drop):
    state, drop = deferred_drop, deferred_drop.drop
    drop.give_feedback(1)
    state.target = 8
    assert drop.query(False, False) == 0
    state.now += 10
    drop.give_feedback(1)
    assert drop.query(False, False) == native.DRAGDROP_S_DROP
    assert not state.drop.timer


def test_deferred_ordinary_copy_never_starts_timer(deferred_drop):
    drop = deferred_drop.drop
    drop.give_feedback(1)
    assert drop.query(False, False) == native.DRAGDROP_S_DROP
    assert not deferred_drop.timers


@pytest.mark.parametrize("ending", ["copy", "reject", "ole-escape", "physical-escape", "cancel", "error", "timer-error"])
def test_f2_com_callbacks_preserve_approval_and_cleanup(monkeypatch, deferred_drop, ending):
    state = deferred_drop
    monkeypatch.setenv("MVHUB_DRAG_DEFER", "1")
    approved = []
    event = threading.Event()
    def held():
        if state.held == "error": raise OSError("button query failed")
        return state.held
    with native._drop_source(event, held, lambda:approved.append(True) or ending != "reject",
            lambda:state.escape, api=state.drop.api) as source:
        query = native._method(source, 3, native.HR, ct.c_int, native.DWORD)
        feedback = native._method(source, 4, native.HR, native.DWORD)
        if ending == "timer-error": monkeypatch.setattr(state.drop.api.user,"SetTimer",lambda *_:0)
        feedback(source, 0)
        first = query(source, False, 0)
        assert not approved
        if ending == "timer-error": assert first == native.DRAGDROP_S_CANCEL
        else:
            assert first == 0 and len(state.timers) == 1
            if ending == "physical-escape": state.escape = True
            if ending == "cancel": event.set()
            if ending == "error": state.held = "error"
            feedback(source, 1)
            assert query(source, ending == "ole-escape", 0) == (native.DRAGDROP_S_DROP if ending == "copy" else native.DRAGDROP_S_CANCEL)
            assert approved == ([True] if ending in {"copy","reject"} else [])
    assert not native._wake_targets and len(state.killed) == len(state.timers)


@pytest.mark.parametrize("copy", [False, True])
def test_failed_timer_cleanup_retires_resident_instead_of_leaking_to_next_drag(monkeypatch, deferred_drop, copy):
    monkeypatch.setenv("MVHUB_DRAG_DEFER", "1")
    state = deferred_drop
    monkeypatch.setattr(state.drop.api.user,"KillTimer",lambda *_:False)
    approved = []
    with pytest.raises(RuntimeError,match="timer cleanup"):
        with native._drop_source(threading.Event(), lambda:False, lambda:approved.append(True) or True,
                                 escape_down=lambda:False, api=state.drop.api) as source:
            query = native._method(source, 3, native.HR, ct.c_int, native.DWORD)
            assert query(source, False, 0) == 0
            if copy: native._method(source, 4, native.HR, native.DWORD)(source, 1)
            assert query(source, not copy, 0) == native.DRAGDROP_S_CANCEL
    assert not native._wake_targets and not approved


def test_trace_is_bounded_fractional_epoch_and_contains_no_identity(monkeypatch):
    monkeypatch.setattr(native.time, "time_ns", lambda: 1797200000000123456)
    events = []
    with native._drop_source(threading.Event(), lambda:True, escape_down=lambda:False, events=events) as source:
        query = native._method(source, 3, native.HR, ct.c_int, native.DWORD)
        feedback = native._method(source, 4, native.HR, native.DWORD)
        for _ in range(250):
            assert query(source, False, 1) == 0
            feedback(source, 1)
    assert len(events) == 400
    assert events[0] == {"at_ms":1797200000000.1235, "event":"QueryContinueDrag", "buttons":1,
        "ole_buttons":1, "ole_escape":False, "physical_escape":False, "cancelled":False, "result":0}
    assert events[1] == {"at_ms":1797200000000.1235, "event":"GiveFeedback", "effect":1}


@pytest.mark.parametrize("enabled", [False, True])
def test_worker_trace_is_opt_in_and_parent_logs_one_json(workers, monkeypatch, caplog, enabled):
    if enabled: monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    else: monkeypatch.delenv("MVHUB_DRAG_TRACE", raising=False)
    events = [{"event":"GiveFeedback", "at_ms":1797200000000.25, "effect":1}]*400
    source = _SUCCESS.replace("'dropped':answer['event']=='drop'", "'dropped':answer['event']=='drop', 'trace':"+repr(events))
    launch_ready(workers, source)
    caplog.set_level("INFO", logger=native.__name__)
    assert drag()
    lines = [r.message for r in caplog.records if r.message.startswith("native_drag {")]
    assert len(lines) == (1 if enabled else 0)
    if enabled: assert json.loads(lines[0].removeprefix("native_drag ")) == {"stage":"ole", "events":events,"trace_dropped":0}


def test_parent_logs_tail_and_dropped_count_from_actual_child(workers,monkeypatch,caplog):
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(native,'READY_SECONDS',2)
    caplog.set_level('INFO',logger=native.__name__)
    source=("import importlib.util, os\n"
        +f"spec=importlib.util.spec_from_file_location('trace_tail',{str(_SOURCE)!r})\n"
        +"worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)\n"
        +"def record(*args,events=None):\n"
        +"    for i in range(650): worker._record_drag(events,'GiveFeedback',effect=i)\n"
        +"    worker._record_drag(events,'QueryContinueDrag',result=worker.DRAGDROP_S_CANCEL,physical_escape=True)\n"
        +"    return False\nworker._drag_files_on_thread=record\nworker._run_worker(os.getppid())\n")
    launch_ready(workers,source)
    assert not drag()
    logs=[json.loads(record.message.removeprefix('native_drag ')) for record in caplog.records
        if record.message.startswith('native_drag {')]
    result=next(record for record in logs if record['stage']=='ole')
    assert result['trace_dropped']==252 and len(result['events'])==400
    assert result['events'][0]['effect']==251
    assert result['events'][-1]['physical_escape'] is True


@pytest.mark.parametrize("inside", [False, True])
def test_actual_resident_traces_expired_early_end_only_once(workers, monkeypatch, caplog, inside):
    monkeypatch.setenv("MVHUB_DRAG_TRACE", "1")
    monkeypatch.setattr(native, "READY_SECONDS", 2)
    caplog.set_level("INFO", logger=native.__name__)
    # No input API/OLE entry: either the resident dispatch or the real drag
    # implementation's first expiry check rejects the request.
    source = ("import importlib.util, os\n"
        + f"spec=importlib.util.spec_from_file_location('expiry_trace',{str(_SOURCE)!r})\n"
        + "worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)\n"
        + f"checks=iter({[True, False] if inside else [False]!r})\n"
        + "worker.start_is_current=lambda *_:next(checks)\n"
        + "worker._run_worker(os.getppid())\n")
    launch_ready(workers, source)
    helper = workers.manager.current()
    with pytest.raises(TimeoutError, match="expired"):
        drag()
    events = [entry for record in caplog.records if record.message.startswith("native_drag {")
              for entry in json.loads(record.message.removeprefix("native_drag "))["events"]]
    expired = [entry for entry in events if entry["event"] == "EarlyEnd" and entry.get("reason") == "expired"]
    assert len(expired) == 1
    assert not helper.closed.is_set()


def wait_until(predicate, seconds=4):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate(): return
        time.sleep(.005)
    assert predicate()


@pytest.fixture
def workers(tmp_path, monkeypatch):
    sources, children = [], []
    monkeypatch.setattr(native, "RESTART_SECONDS", .05)
    monkeypatch.setattr(native, "READY_SECONDS", .2)
    monkeypatch.setattr(native, "CANCEL_SECONDS", .1)
    monkeypatch.setattr(native, "BROKEN_DROP_SECONDS", .25)
    monkeypatch.setattr(native, "_gesture_state", lambda: (True, False, True))
    monkeypatch.setattr(native, "capture_source", lambda: (1, 2, 3))
    manager = native.Resident()
    monkeypatch.setattr(native, "_resident", manager)
    def launch(command, **kwargs):
        assert command == [sys.executable, str(_SOURCE), "--resident", str(os.getpid())]
        script = tmp_path / f"worker-{len(children)}.py"
        source = sources[min(len(children), len(sources)-1)]
        script.write_text("import json, sys, time\nfrom pathlib import Path\n" + source, encoding="utf-8")
        child = _POPEN([sys._base_executable, "-u", str(script)], **kwargs)
        children.append(child)
        return child
    monkeypatch.setattr(native.subprocess, "Popen", launch)
    yield SimpleNamespace(manager=manager, sources=sources, children=children, directory=tmp_path)
    manager.stop()
    assert all(p.poll() is not None and p.stdin.closed and p.stdout.closed for p in children)


_READY = "print(json.dumps({'event':'ready','initialized':True}), flush=True)\n"
_SUCCESS = _READY + """for line in sys.stdin:
    request = json.loads(line)
    seq = request['id']
    print(json.dumps({'event':'drop','id':seq}), flush=True)
    answer = json.loads(sys.stdin.readline())
    print(json.dumps({'event':'result','id':seq,'dropped':answer['event']=='drop'}), flush=True)
"""


def launch_ready(workers, source=_SUCCESS):
    workers.sources.append(source)
    workers.manager.start()
    wait_until(native.ready)


def test_new_child_trace_frames_do_not_close_resident_reader(workers,monkeypatch):
    entries=child_trace_examples()
    source=_READY + "entries=" + repr(entries) + "\n" + """for line in sys.stdin:
    request=json.loads(line)
    for entry in entries:
        print(json.dumps({'event':'trace','id':request['id'],'trace':[entry]}),flush=True)
    print(json.dumps({'event':'result','id':request['id'],'dropped':False}),flush=True)
"""
    monkeypatch.setattr(native,'READY_SECONDS',2)
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    launch_ready(workers,source)
    helper=workers.manager.current()
    assert not drag()
    assert not helper.closed.is_set() and workers.manager.current() is helper
    assert not drag()  # The same reader/helper must remain usable for the next request.


@pytest.mark.parametrize('reason', ['cancelled','escape','cursor_unavailable','tracking_deadline','repressed','release_deadline'])
def test_parent_cancel_trace_uses_the_decision_samples(workers,monkeypatch,caplog,reason):
    source=_READY+"""request=json.loads(sys.stdin.readline())
assert json.loads(sys.stdin.readline())['event']=='cancel'
print(json.dumps({'event':'result','id':request['id'],'dropped':False}),flush=True)
time.sleep(3)
"""
    launch_ready(workers,source)
    cancelled=threading.Event()
    samples=[]
    def gesture():
        samples.append(True)
        if reason=='cancelled': cancelled.set()
        return (reason not in ('repressed','release_deadline') or reason=='repressed' and len(samples)>1,
                reason=='escape',reason!='cursor_unavailable')
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    monkeypatch.setattr(native,'_gesture_state',gesture)
    if reason=='tracking_deadline': monkeypatch.setattr(native,'TRACKING_SECONDS',-1)
    monkeypatch.setattr(native,'RELEASE_SECONDS',.03)
    caplog.set_level('INFO',logger=native.__name__)
    with native.trace_request(): assert not drag(cancelled)
    records=[json.loads(r.message.removeprefix('native_drag ')) for r in caplog.records
             if r.message.startswith('native_drag {')]
    event=next(r for r in records if r['stage']=='parent_cancel')
    assert event['events']==[{'reason':reason}]
    assert len(samples)<=3


def test_result_tracing_does_no_work_without_a_trace_request(monkeypatch):
    def forbidden(*_a,**_k): pytest.fail('disabled result tracing performed work')
    monkeypatch.setattr(native,'trace',forbidden)
    monkeypatch.setattr(native,'trace_span',forbidden)
    monkeypatch.setattr(native.time,'perf_counter_ns',forbidden)
    @native.traced_async('handler',trace_result=True)
    async def result(): return {'dropped':False,'reason':'not_ready'}
    import asyncio
    assert asyncio.run(result())=={'dropped':False,'reason':'not_ready'}


def drag(cancelled=None, **kwargs):
    return native.drag_files([str(_SOURCE)], [(native.ASSET_MIME, "[]"),
        ("application/x-mvhub-items", "{}")], int(time.time()*1000), cancelled or threading.Event(), **kwargs)


def test_reuses_one_ready_child_and_approves_only_after_check(workers):
    launch_ready(workers)
    checked = []
    for _ in range(3):
        assert drag(before_drop=lambda: checked.append(True))
    assert checked == [True]*3 and len(workers.children) == 1
    assert workers.children[0].poll() is None


def test_not_ready_is_immediate_and_never_starts_process(workers):
    started = time.monotonic()
    with pytest.raises(OSError, match="not ready"): drag()
    assert time.monotonic()-started < .1 and not workers.children
    workers.sources.append("time.sleep(3)\n")
    workers.manager.start()
    wait_until(lambda: workers.children)
    started = time.monotonic()
    with pytest.raises(OSError, match="not ready"): drag()
    assert time.monotonic()-started < .1


def test_dead_child_restarts_in_background_without_rearming_the_drag(workers):
    launch_ready(workers)
    old = workers.children[0]
    old.kill(); old.wait()
    with pytest.raises(OSError, match="not ready"): drag()
    wait_until(lambda: len(workers.children)>1 and native.ready())
    assert drag() and workers.children[1].pid != old.pid


def test_failed_startup_backs_off_and_stop_prevents_restart(workers):
    workers.sources.append("sys.exit(2)\n")
    workers.manager.start()
    wait_until(lambda: len(workers.children)>=2)
    workers.manager.stop()
    count = len(workers.children)
    time.sleep(.12)
    assert len(workers.children) == count and not native.ready()


def test_retry_delay_grows_on_failed_starts_and_resets_after_ready(workers):
    class Stop:
        def __init__(self):
            self.event, self.delays = threading.Event(), []
        def clear(self): self.event.clear()
        def set(self): self.event.set()
        def is_set(self): return self.event.is_set()
        def wait(self, seconds):
            if seconds >= native.RESTART_SECONDS: self.delays.append(seconds)
            return self.event.wait(seconds)
    stopped = workers.manager.stopped = Stop()
    workers.sources.extend(["sys.exit(2)\n", "sys.exit(2)\n", _SUCCESS])
    workers.manager.start()
    wait_until(lambda: len(workers.children) >= 3 and native.ready())
    workers.children[2].kill()
    workers.children[2].wait()
    wait_until(lambda: len(stopped.delays) >= 3)
    assert stopped.delays[:3] == [native.RESTART_SECONDS, native.RESTART_SECONDS*2, native.RESTART_SECONDS]


def test_one_drag_at_a_time_and_cancel_waits_for_worker(workers):
    launch_ready(workers, _READY + """for line in sys.stdin:
    r=json.loads(line)
    cmd=json.loads(sys.stdin.readline())
    assert cmd['event']=='cancel' and cmd['id']==r['id']
    print(json.dumps({'event':'result','id':r['id'],'dropped':False}), flush=True)
""")
    cancelled, done = threading.Event(), threading.Event()
    outcomes=[]
    def run():
        outcomes.append(drag(cancelled)); done.set()
    thread=threading.Thread(target=run); thread.start()
    wait_until(workers.manager.drag_lock.locked)
    with pytest.raises(OSError, match="busy"): drag()
    cancelled.set()
    assert done.wait(3)
    thread.join()
    assert outcomes == [False]
    assert workers.children[0].poll() is None


def test_before_drop_rejection_never_acknowledges_and_restarts(workers):
    acknowledged=workers.directory/'ack'
    launch_ready(workers, _READY + """r=json.loads(sys.stdin.readline())
print(json.dumps({'event':'drop','id':r['id']}),flush=True)
if sys.stdin.readline():
""" + f"    Path({str(acknowledged)!r}).write_text('unexpected')\n" + "time.sleep(3)\n")
    def reject(): raise ValueError('connection changed')
    with pytest.raises(ValueError, match='connection changed'): drag(before_drop=reject)
    assert not acknowledged.exists() and workers.children[0].poll() is not None


@pytest.mark.parametrize("message", ["[]", "null", "invalid", '{"event":"result","id":1,"dropped":"yes"}',
    '{"event":"result","id":1,"dropped":true}', '{"event":"result","id":2,"dropped":false}',
    '{"event":"result","id":1,"dropped":false,"trace_dropped":-1}'])
def test_invalid_or_unapproved_response_retires_child(workers, message):
    launch_ready(workers, _READY + "json.loads(sys.stdin.readline())\n" + f"print({message!r},flush=True)\n" + "time.sleep(3)\n")
    with pytest.raises(OSError, match="helper failed"): drag()
    assert workers.children[0].poll() is not None


def test_cancel_after_drop_approval_preserves_external_copy(workers):
    approved=threading.Event()
    launch_ready(workers, _SUCCESS.replace("    print(json.dumps({'event':'result'", "    time.sleep(.2)\n    print(json.dumps({'event':'result'"))
    cancelled=threading.Event()
    timer=threading.Thread(target=lambda: (approved.wait(3),cancelled.set()))
    timer.start()
    assert drag(cancelled, before_drop=approved.set)
    timer.join()
    assert cancelled.is_set() and workers.children[0].poll() is None


def test_stuck_cancel_is_killed_and_restarted(workers,monkeypatch):
    launch_ready(workers,_READY+"json.loads(sys.stdin.readline())\ntime.sleep(3)\n")
    monkeypatch.setattr(native,"TRACKING_SECONDS",.03)
    with pytest.raises(OSError,match="cancellation"): drag()
    assert workers.children[0].poll() is not None


def test_blocked_pipe_writer_is_reaped_without_holding_drag_forever(workers, monkeypatch):
    launch_ready(workers, _READY+"time.sleep(3)\n")
    monkeypatch.setattr(native, "TRACKING_SECONDS", .03)
    started = time.monotonic()
    with pytest.raises(OSError, match="cancellation"):
        native.drag_files([], "x"*200000, int(time.time()*1000), threading.Event())
    assert time.monotonic()-started < 1
    wait_until(lambda: workers.children[0].stdin.closed)


def test_protocol_failure_after_approval_waits_for_external_drop(workers):
    completed = workers.directory/"completed"
    source = _READY + "r=json.loads(sys.stdin.readline())\n" \
        + "print(json.dumps({'event':'drop','id':r['id']}),flush=True)\n" \
        + "assert json.loads(sys.stdin.readline())['event']=='drop'\n" \
        + "print('[]',flush=True)\ntime.sleep(.15)\n" \
        + f"Path({str(completed)!r}).write_text('complete')\n"
    launch_ready(workers, source)
    with pytest.raises(OSError, match="missing result"):
        drag()
    assert completed.read_text() == "complete" and workers.children[0].returncode == 0


def test_broken_output_after_approval_has_deadline_releases_lock_and_restarts(workers):
    source = _READY + "r=json.loads(sys.stdin.readline())\n" \
        + "print(json.dumps({'event':'drop','id':r['id']}),flush=True)\n" \
        + "assert json.loads(sys.stdin.readline())['event']=='drop'\n" \
        + "print('[]',flush=True)\ntime.sleep(30)\n"
    workers.sources.extend([source, _SUCCESS])
    workers.manager.start()
    wait_until(native.ready)
    old = workers.children[0]
    guard_stop, guard_fired = threading.Event(), threading.Event()
    def watchdog():
        if not guard_stop.wait(1.5):
            guard_fired.set()
            old.kill()
    guard = threading.Thread(target=watchdog, daemon=True)
    guard.start()
    started = time.monotonic()
    try:
        with pytest.raises(OSError, match="missing result"):
            drag()
    finally:
        guard_stop.set()
        guard.join(timeout=1)
    assert not guard_fired.is_set() and time.monotonic()-started < 1
    assert not workers.manager.drag_lock.locked() and old.poll() is not None
    wait_until(lambda: len(workers.children)>1 and native.ready())
    assert drag()


def test_supervisor_bounds_broken_drop_even_without_a_waiting_drag_caller(workers):
    source = _READY + "json.loads(sys.stdin.readline())\nprint('[]',flush=True)\ntime.sleep(30)\n"
    workers.sources.extend([source, _SUCCESS])
    workers.manager.start()
    wait_until(native.ready)
    helper = workers.manager.current()
    old = workers.children[0]
    helper.dropping.set()
    helper.outgoing.put({"event":"drag","id":1})
    wait_until(lambda: old.poll() is not None, seconds=1)
    wait_until(lambda: len(workers.children)>1 and native.ready())
    assert drag()


def test_termination_timeout_still_cleans_pipes_and_restarts(workers, monkeypatch, caplog):
    launch_ready(workers)
    helper = workers.manager.current()
    old = helper.process  # Startup may already have retried before readiness.
    waits = []
    def timed_out(timeout=None):
        waits.append(timeout)
        raise subprocess.TimeoutExpired("fake helper", timeout)
    monkeypatch.setattr(old, "wait", timed_out)
    helper.closed.set()
    wait_until(lambda: workers.manager.current() not in (None, helper))
    assert waits == [native.CANCEL_SECONDS]
    assert not helper.reader.is_alive() and not helper.writer.is_alive()
    assert helper.reader_handle is None and helper.writer_handle is None
    assert old.stdin.closed and old.stdout.closed
    assert "termination timed out" in caplog.text
    assert workers.manager.thread.is_alive() and drag()


@pytest.mark.parametrize("approved", [False, True])
def test_termination_timeout_preserves_drag_error_and_releases_lock(workers, monkeypatch, caplog, approved):
    waits, kills = [], []
    def timed_out(timeout=None):
        waits.append(timeout)
        raise subprocess.TimeoutExpired("fake helper", timeout)
    helper = SimpleNamespace(
        process=SimpleNamespace(poll=lambda: None, kill=lambda: kills.append(True), wait=timed_out),
        closed=threading.Event(), dropping=threading.Event(), outgoing=queue.Queue(),
        messages=queue.Queue(), usable=lambda: True,
    )
    if approved:
        helper.messages.put({"event": "drop", "id": 1})
    helper.messages.put({"event": "closed"})
    monkeypatch.setattr(workers.manager, "current", lambda: helper)
    with pytest.raises(OSError, match="missing result"):
        drag()
    assert waits == ([native.BROKEN_DROP_SECONDS] if approved else []) + [native.CANCEL_SECONDS]
    assert kills == [True] and helper.closed.is_set()
    assert not helper.dropping.is_set() and not workers.manager.drag_lock.locked()
    assert "termination timed out" in caplog.text


@pytest.mark.parametrize("ending", ["restart", "stop"])
def test_terminal_result_does_not_wait_for_an_unrelated_stdout_inheritor(workers, monkeypatch, ending):
    import io
    launch = native.subprocess.Popen
    inheritors = []
    def inherited(command, **kwargs):
        if inheritors:
            return launch(command, **kwargs)
        read_fd, write_fd = os.pipe()
        with os.fdopen(write_fd, "wb") as stream:
            kwargs["stdout"] = stream
            child = launch(command, **kwargs)
            child.stdout = io.TextIOWrapper(os.fdopen(read_fd, "rb"), encoding="utf-8")
            inheritors.append(_POPEN([sys._base_executable, "-c", "import sys; sys.stdin.buffer.read(1)"],
                stdin=subprocess.PIPE, stdout=stream, stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW))
        return child
    monkeypatch.setattr(native.subprocess, "Popen", inherited)
    workers.sources.append(_SUCCESS)
    workers.manager.start()
    wait_until(native.ready)
    old = workers.children[0]
    helper = workers.manager.current()
    stop_guard = threading.Event()
    guard_fired = threading.Event()
    def watchdog():
        if not stop_guard.wait(2):
            guard_fired.set()
            inheritors[0].stdin.close()
    guard = threading.Thread(target=watchdog, daemon=True)
    guard.start()
    try:
        assert drag()
        if ending == "restart":
            old.kill(); old.wait(timeout=1)
            wait_until(lambda: len(workers.children)>1 and native.ready())
            assert drag()
        started = time.monotonic()
        workers.manager.stop()
        assert time.monotonic()-started < 1
        assert not guard_fired.is_set() and inheritors[0].poll() is None
        assert not helper.reader.is_alive() and not helper.writer.is_alive()
        assert old.stdout.closed and old.stdin.closed
    finally:
        stop_guard.set(); guard.join(timeout=1)
        for child in inheritors:
            if not child.stdin.closed: child.stdin.close()
            child.wait(timeout=3)


def test_cancelled_expired_or_no_source_never_sends(workers,monkeypatch):
    c=threading.Event();c.set()
    assert drag(c) is False
    with pytest.raises(TimeoutError): native.drag_files([],[],0,threading.Event())
    launch_ready(workers)
    monkeypatch.setattr(native,"capture_source",lambda:None)
    assert drag() is False


@pytest.mark.parametrize("press_again", [False, True])
def test_release_cancels_and_pressing_again_cannot_rearm(workers, monkeypatch, press_again):
    launch_ready(workers, _READY + """r=json.loads(sys.stdin.readline())
assert json.loads(sys.stdin.readline())=={'event':'cancel','id':r['id']}
print(json.dumps({'event':'result','id':r['id'],'dropped':False}),flush=True)
time.sleep(3)
""")
    calls = []
    def gesture():
        calls.append(True)
        return (press_again and len(calls)>1, False, True)
    monkeypatch.setattr(native, "_gesture_state", gesture)
    monkeypatch.setattr(native, "RELEASE_SECONDS", .03)
    assert not drag()
    assert len(calls) < 10


def test_captured_source_is_forwarded_without_recapturing(workers, monkeypatch):
    output = workers.directory/"source"
    source = _SUCCESS.replace("    seq = request['id']", f"    Path({str(output)!r}).write_text(json.dumps(request['source']))\n    seq = request['id']")
    launch_ready(workers, source)
    monkeypatch.setattr(native, "capture_source", lambda: pytest.fail("recaptured source"))
    assert drag(source=(11,22,33))
    assert json.loads(output.read_text()) == [11,22,33]


@pytest.mark.parametrize("failed", [False, True])
@pytest.mark.parametrize("tracing", [False, True])
def test_disconnects_remote_com_connections_before_freeing_callbacks(monkeypatch, failed, tracing):
    events = []
    class Object:
        ptr = native.PTR(123)
        def __init__(self, *args): pass
        def close(self): events.append("free")
        def flush_trace(self): events.append("trace")
    def disconnect(pointer, reserved):
        assert pointer.value == 123 and reserved == 0
        events.append("disconnect")
        return -1 if failed else 0
    api = SimpleNamespace(ole=SimpleNamespace(OleInitialize=lambda _:0, CoDisconnectObject=disconnect,
                                             OleUninitialize=lambda:events.append("uninitialize")))
    monkeypatch.setattr(native, "_api", lambda:api)
    monkeypatch.setattr(native, "DataObject", Object)
    monkeypatch.setattr(native, "_TracedDataObject", Object)
    def use():
        with native.data_object([],[],events=[] if tracing else None): events.append("use")
    if failed:
        with pytest.raises(RuntimeError, match="COM disconnect"): use()
    else: use()
    assert events == ["use", "disconnect"] + (["trace"] if tracing else []) + ([] if failed else ["free"]) + ["uninitialize"]


@pytest.mark.parametrize("age,valid", [(-21,False),(-20,True),(-1,True),(0,True),(1500,True),(1501,False)])
def test_clock_skew_has_bounded_future_tolerance(monkeypatch,age,valid):
    monkeypatch.setattr(native.time,"time",lambda:10)
    assert native.start_is_current(10000-age) is valid


@contextmanager
def actual_worker(parent_pid=None, script=None):
    command = [sys.executable, "-u", str(script)] if script else [sys.executable, str(_SOURCE), "--resident", str(parent_pid or os.getpid())]
    child = _POPEN(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                   text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW)
    messages = queue.Queue()
    reader = threading.Thread(target=lambda: [messages.put(line) for line in child.stdout], daemon=True)
    reader.start()
    def receive():
        return json.loads(messages.get(timeout=5))
    def send(value):
        child.stdin.write(json.dumps(value, ensure_ascii=False)+"\n"); child.stdin.flush()
    try:
        assert receive() == {"event":"ready", "initialized":True}
        yield child, send, receive
    finally:
        if child.poll() is None: child.kill()
        child.wait(timeout=3)
        reader.join(timeout=3)
        for stream in (child.stdin, child.stdout, child.stderr): stream.close()


def request(seq=1, **values):
    return {"event":"drag", "id":seq, "paths":[], "payload":[[native.ASSET_MIME,"[]"],
        ["application/x-mvhub-items","{}"]], "started":int(time.time()*1000), "source":[0,0,0], **values}


@pytest.mark.skipif(sys.platform!="win32", reason="Actual resident STA")
def test_actual_worker_rejects_old_duplicate_future_requests_and_exits_on_eof():
    with actual_worker() as (child,send,receive):
        for value,expired in [(request(1),False),(request(1),True),(request(2,started=0),True),
                              (request(3,started=int(time.time()*1000)+1000),True),(request(4),False),(request(3),True)]:
            send(value)
            response=receive()
            assert response["event"]=="result" and not response["dropped"]
            assert response.get("reason")==("expired" if expired else None)
        child.stdin.close()
        child.wait(timeout=3)
        assert child.returncode == 0


@pytest.mark.skipif(sys.platform!="win32", reason="Actual resident STA and process handle")
def test_actual_helper_exits_when_owner_dies_even_with_stdin_open():
    owner=_POPEN([sys.executable,"-c","import time; time.sleep(30)"],creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        with actual_worker(owner.pid) as (child,_,__):
            owner.kill();owner.wait(timeout=3)
            child.wait(timeout=3)
            assert child.returncode==0 and not child.stdin.closed
    finally:
        if owner.poll() is None:owner.kill()
        owner.wait(timeout=3)


@pytest.mark.skipif(sys.platform!="win32", reason="Actual resident handshake with fake OLE")
@pytest.mark.parametrize("approve",[False,True])
def test_actual_worker_never_drops_without_matching_approval(tmp_path,approve):
    script=tmp_path/'handshake.py'
    script.write_text("import importlib.util, os\n"+
        f"spec=importlib.util.spec_from_file_location('native_worker',{str(_SOURCE)!r})\n"+
        "native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)\n"+
        "def controlled(paths,payload,started,cancelled,source,approve_drop):\n    return approve_drop()\n"+
        "native._drag_files_on_thread=controlled\nnative._run_worker(os.getppid())\n",encoding='utf-8')
    with actual_worker(script=script) as (child,send,receive):
        send(request())
        assert receive()=={"event":"drop","id":1}
        send({"event":"drop","id":99})
        if approve: send({"event":"drop","id":1})
        else: send({"event":"cancel","id":1})
        assert receive()=={"event":"result","id":1,"dropped":approve}
        assert child.poll() is None


@pytest.mark.skipif(sys.platform!="win32", reason="Actual resident handshake with fake OLE")
def test_fatal_cleanup_after_approved_drop_reports_uncertain_failure(tmp_path):
    script=tmp_path/'fatal_cleanup.py'
    script.write_text("import importlib.util, os\n"+
        f"spec=importlib.util.spec_from_file_location('native_worker',{str(_SOURCE)!r})\n"+
        "native=importlib.util.module_from_spec(spec);spec.loader.exec_module(native)\n"+
        "def controlled(paths,payload,started,cancelled,source,approve_drop):\n"+
        "    assert approve_drop()\n    raise RuntimeError('COM disconnect failed')\n"+
        "native._drag_files_on_thread=controlled\nnative._run_worker(os.getppid())\n",encoding='utf-8')
    with actual_worker(script=script) as (child,send,receive):
        send(request())
        assert receive()=={"event":"drop","id":1}
        send({"event":"drop","id":1})
        assert receive()=={"event":"result","id":1,"dropped":False,"reason":"failed"}
        child.wait(timeout=3)
        assert child.returncode != 0


@pytest.mark.skipif(sys.platform!="win32", reason="Actual IDataObject")
@pytest.mark.parametrize("paths", [[], [str(_SOURCE)]])
def test_actual_data_object_formats_and_bytes_match_one_bundle(paths):
    pairs = [(native.ASSET_MIME, "[]"), ("application/x-ch-gen", "g1"),
             ("application/x-mvhub-items", '{"v":1,"items":[]}')]
    with native.data_object(paths,pairs) as (api,obj):
        enum=native.PTR()
        native._check(native._method(obj,8,native.HR,native.DWORD,ct.POINTER(native.PTR))(obj,1,ct.byref(enum)))
        formats=[]
        try:
            while True:
                fmt,got=native.FormatEtc(),native.DWORD()
                hr=native._method(enum,3,native.HR,native.DWORD,ct.POINTER(native.FormatEtc),ct.POINTER(native.DWORD))(
                    enum,1,ct.byref(fmt),ct.byref(got))
                if hr==1:break
                native._check(hr);assert got.value==1
                formats.append(fmt.format)
        finally:native._method(enum,2,native.DWORD)(enum)
        custom=api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)
        assert set(formats)==({custom,15} if paths else {custom})
        assert len(formats)==len(set(formats))
        fmt=native.FormatEtc(custom,None,1,-1,1);medium=native.StorageMedium()
        native._check(native._method(obj,3,native.HR,ct.POINTER(native.FormatEtc),ct.POINTER(native.StorageMedium))(
            obj,ct.byref(fmt),ct.byref(medium)))
        address=api.kernel.GlobalLock(medium.handle)
        try:assert ct.string_at(address,len(native.custom_data(pairs)))==native.custom_data(pairs)
        finally:
            api.kernel.GlobalUnlock(medium.handle)
            api.ole.ReleaseStgMedium(ct.byref(medium))
    with pytest.raises(ValueError,match="Duplicate"):
        with native.data_object([],[(native.ASSET_MIME,"a"),(native.ASSET_MIME,"b")]): pass


def get_data_without_drag(api, obj, format_id):
    fmt, medium = native.FormatEtc(format_id, None, 1, -1, 1), native.StorageMedium()
    result = native._method(obj, 3, native.HR, ct.POINTER(native.FormatEtc), ct.POINTER(native.StorageMedium))(
        obj, ct.byref(fmt), ct.byref(medium))
    if result == 0:
        api.ole.ReleaseStgMedium(ct.byref(medium))
    return result


def enum_data_without_drag(obj, direction=1):
    enumerator = native.PTR()
    result = native._method(obj, 8, native.HR, native.DWORD, ct.POINTER(native.PTR))(
        obj, direction, ct.byref(enumerator))
    if result == 0:
        native._method(enumerator, 2, native.DWORD)(enumerator)
    return result


@pytest.mark.skipif(sys.platform != "win32", reason="Actual IDataObject callbacks; no OS drag")
def test_data_object_trace_off_constructs_no_diagnostics_and_reads_no_clocks(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("ordinary IDataObject performed diagnostic work")
    monkeypatch.setattr(native, '_TracedDataObject', forbidden)
    monkeypatch.setattr(native.time, 'perf_counter_ns', forbidden)
    monkeypatch.setattr(native.time, 'time_ns', forbidden)
    with native.data_object([], [(native.ASSET_MIME, '[]')]) as (api, obj):
        assert enum_data_without_drag(obj) == 0
        assert get_data_without_drag(api, obj, api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)) == 0
        assert get_data_without_drag(api, obj, 0) == -2147221404


@pytest.mark.skipif(sys.platform != "win32", reason="Actual IDataObject callbacks; no OS drag")
def test_data_object_trace_counts_all_calls_times_cloning_and_keeps_summary_after_tail_eviction(monkeypatch):
    streamed = []
    events = native._DragTrace(streamed.append)
    ticks = iter(range(1000000000, 2000000000, 10000))
    monkeypatch.setattr(native.time, 'perf_counter_ns', lambda: next(ticks))
    with native.data_object(['C:\\synthetic\\private-original.png'], [(native.ASSET_MIME, 'private-payload')],
                            events=events) as (api, obj):
        native._record_drag(events, 'OLEBegin')
        custom = api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)
        for _ in range(501):
            assert get_data_without_drag(api, obj, custom) == 0
        assert get_data_without_drag(api, obj, 15) == 0
        for _ in range(2):
            assert get_data_without_drag(api, obj, 0) == -2147221404
        for _ in range(7):
            assert enum_data_without_drag(obj) == 0
        assert enum_data_without_drag(obj, 2) == -2147467263
        for _ in range(450):
            native._record_drag(events, 'QueryContinueDrag', result=0)
        # Even the first four samples must not write to the parent while COM
        # is waiting for GetData/EnumFormatEtc to return.
        assert not any(entry['event'] in native._DATA_OBJECT_SAMPLES | native._DATA_OBJECT_SUMMARIES for entry in streamed)
    snapshot, dropped = events.snapshot()
    assert len(snapshot) == 400 and dropped > 0
    summaries = [entry for entry in streamed if entry['event'] in native._DATA_OBJECT_SUMMARIES]
    samples = [entry for entry in streamed if entry['event'] in native._DATA_OBJECT_SAMPLES]
    assert len(samples) == 11 and len(summaries) == 4
    assert all(entry in snapshot for entry in summaries)
    custom_summary = next(entry for entry in summaries if entry['format'] == custom)
    assert custom_summary['count'] == 501 and custom_summary['failures'] == 0
    assert custom_summary['clone_ms'] == pytest.approx(501 * .01)
    assert custom_summary['clone_max_ms'] == pytest.approx(.01)
    assert custom_summary['elapsed_ms'] >= custom_summary['clone_ms'] > 0
    first = next(entry for entry in samples if entry['format'] == custom)
    assert first['count'] == 1 and first['clone_ms'] == pytest.approx(.01)
    assert custom_summary['first_ms'] == first['since_ole_ms'] >= 0
    invalid = next(entry for entry in summaries if entry['event'] == 'DataObjectGetDataSummary' and entry['format'] == 0)
    assert invalid['count'] == invalid['failures'] == 2 and invalid['clone_ms'] == 0
    enum = next(entry for entry in summaries if entry['event'] == 'DataObjectEnumFormatEtcSummary')
    assert enum['count'] == 8 and enum['failures'] == 1 and enum['clone_ms'] == 0
    assert not any(secret in repr(streamed) for secret in ('private-original', 'private-payload', native.ASSET_MIME))
    received = read_child_events(samples + summaries, request_id=912)
    assert received[-2]['event'] == 'result'
    assert all(message.get('request_id') == 912 for message in received[:-2])
    response = {'event':'result','id':1,'dropped':False,'request_id':912,'trace_dropped':dropped,
                'trace':[entry for entry in snapshot if entry['event'] not in native._CHILD_STAGES]}
    assert not any(entry['event'] in native._DATA_OBJECT_SUMMARIES for entry in response['trace'])
    assert len((json.dumps(response)+'\n').encode()) <= native.MAX_RESPONSE_LINE
    assert all(len((json.dumps({'event':'trace','id':1,'request_id':912,'trace':[entry]})+'\n').encode())
               <= native.MAX_RESPONSE_LINE for entry in summaries)


@pytest.mark.skipif(sys.platform != "win32", reason="Actual IDataObject callbacks; no OS drag")
def test_data_object_samples_flush_after_ole_with_original_observation_times(monkeypatch):
    clock = [1_797_322_419_000_000_000]
    monkeypatch.setattr(native.time, 'time_ns', lambda: clock[0])
    streamed = []
    events = native._DragTrace(streamed.append)
    with native.data_object([], [(native.ASSET_MIME, '[]')], events=events) as (api, obj):
        native._record_drag(events, 'OLEBegin')
        begin = clock[0] / 1_000_000
        clock[0] += 25_000_000
        custom = api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)
        assert get_data_without_drag(api, obj, custom) == 0
        assert enum_data_without_drag(obj) == 0
        assert not any(entry['event'] in native._DATA_OBJECT_SAMPLES for entry in streamed)
        clock[0] += 25_000_000
        native._record_drag(events, 'OLEEnd', result=0, effect=0, reason='ole_cancelled')
        assert not any(entry['event'] in native._DATA_OBJECT_SAMPLES for entry in streamed)
        clock[0] += 1_000_000_000  # Emission must not replace the sample timestamps.
    samples = [entry for entry in streamed if entry['event'] in native._DATA_OBJECT_SAMPLES]
    assert len(samples) == 2
    assert all(entry['at_ms'] == begin + 25 and entry['since_ole_ms'] == 25 for entry in samples)
    ended = next(i for i, entry in enumerate(streamed) if entry['event'] == 'OLEEnd')
    assert all(streamed.index(entry) > ended for entry in samples)
    summaries = [entry for entry in streamed if entry['event'] in native._DATA_OBJECT_SUMMARIES]
    assert len(summaries) == 2 and all(entry['first_ms'] == 25 for entry in summaries)
    received = read_child_events(samples + summaries, request_id=913)
    assert received[-2]['event'] == 'result'
    assert all(message.get('request_id') == 913 for message in received[:-2])


@pytest.mark.parametrize('patch', [
    {'format':'15'}, {'format':-1}, {'format':65536}, {'count':True}, {'count':0},
    {'count':5}, {'elapsed_ms':-1}, {'elapsed_ms':float('inf')}, {'clone_ms':None},
    {'since_ole_ms':'1'}, {'result':None}, {'private_path':'hidden'},
])
def test_data_object_sample_reader_still_rejects_unknown_or_malformed_fields(patch):
    entry = {'event':'DataObjectGetData','at_ms':1.5,'format':15,'count':1,
             'elapsed_ms':.2,'clone_ms':.1,'since_ole_ms':.5,'result':0, **patch}
    assert read_child_events([entry]) == [{'event':'closed'}]


@pytest.mark.parametrize('patch', [
    {'count':0}, {'count':1.0}, {'max_ms':None}, {'clone_max_ms':-1}, {'failures':2},
    {'first_ms':float('nan')}, {'unknown':0},
])
def test_data_object_summary_reader_still_rejects_unknown_or_malformed_fields(patch):
    entry = {'event':'DataObjectEnumFormatEtcSummary','at_ms':1.5,'format':0,'count':1,
             'elapsed_ms':.2,'max_ms':.2,'clone_ms':0.,'clone_max_ms':0.,'first_ms':-.5,'failures':0, **patch}
    assert read_child_events([entry]) == [{'event':'closed'}]


@pytest.mark.skipif(sys.platform != "win32", reason="Actual IDataObject callbacks; no OS drag")
@pytest.mark.parametrize('failure', ['stream', 'clock'])
def test_data_object_diagnostic_errors_cannot_escape_com_callbacks_or_change_hresult(monkeypatch, failure):
    unraisable = []
    monkeypatch.setattr(sys, 'unraisablehook', unraisable.append)
    def broken(*args, **kwargs):
        raise BrokenPipeError('diagnostic sink closed')
    events = native._DragTrace(broken if failure == 'stream' else lambda _entry:None)
    with native.data_object([], [(native.ASSET_MIME, '[]')], events=events) as (api, obj):
        if failure == 'clock':
            monkeypatch.setattr(native.time, 'perf_counter_ns', broken)
        assert get_data_without_drag(api, obj, api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)) == 0
        assert get_data_without_drag(api, obj, 0) == -2147221404
        assert enum_data_without_drag(obj) == 0
        assert enum_data_without_drag(obj, 2) == -2147467263
    assert not unraisable


@pytest.mark.skipif(sys.platform != "win32", reason="Actual IDataObject callbacks; no OS drag")
def test_data_object_clone_failure_and_raising_body_keep_hresult_cleanup_and_final_summary(monkeypatch):
    events = native._DragTrace(lambda _entry:None)
    api = native._api()
    monkeypatch.setattr(api.ole, 'OleDuplicateData', lambda *_arguments:0)
    error = RuntimeError('synthetic OLE body failure')
    with pytest.raises(RuntimeError) as caught:
        with native.data_object([], [(native.ASSET_MIME, '[]')], events=events) as (_api, obj):
            native._record_drag(events, 'OLEBegin')
            custom = api.user.RegisterClipboardFormatW(native.CUSTOM_FORMAT)
            assert get_data_without_drag(api, obj, custom) == -2147024882
            raise error
    assert caught.value is error
    summary = next(entry for entry in events if entry['event'] == 'DataObjectGetDataSummary')
    assert summary['count'] == summary['failures'] == 1
    assert summary['elapsed_ms'] >= summary['clone_ms'] >= 0
    assert_child_events_reach_result([summary])


@pytest.mark.parametrize("ending", ["normal", "error", "early_detach", "changed_after_attach"])
@pytest.mark.parametrize("tracing", [False, True])
def test_input_queue_is_created_before_attach_and_always_detached(monkeypatch, ending, tracing):
    calls = []
    events = [] if tracing else None
    expected = (1, 2, 3)
    lookups = iter([expected, (9, 8, 7) if ending == "changed_after_attach" else expected])
    monkeypatch.setattr(native, "_source_window", lambda _api: next(lookups))
    api = SimpleNamespace(
        kernel=SimpleNamespace(GetCurrentThreadId=lambda: 77),
        user=SimpleNamespace(
            PeekMessageW=lambda *_args: calls.append("queue") or 0,
            AttachThreadInput=lambda *args: calls.append(args) or 1,
        ),
    )
    if ending == "changed_after_attach":
        with pytest.raises(InterruptedError, match="source changed"):
            with native._input_queue(api, expected, events):
                pytest.fail("changed source must not enter the drag")
    elif ending == "error":
        with pytest.raises(RuntimeError, match="body failed"):
            with native._input_queue(api, expected, events):
                raise RuntimeError("body failed")
    else:
        with native._input_queue(api, expected, events) as detach:
            if tracing:
                assert [entry['event'] for entry in events] == ['QueueBegin', 'AttachBegin', 'AttachReady', 'QueueReady']
            if ending == "early_detach":
                detach()
                detach()
    assert calls == ["queue", (77, 2, True), (77, 2, False)]
    if tracing:
        ready = [entry for entry in events if entry['event'] == 'QueueReady']
        assert len(ready) == (0 if ending == 'changed_after_attach' else 1)
        assert_child_events_reach_result(events)


def test_input_queue_rejects_changed_source_before_attaching(monkeypatch):
    calls = []
    monkeypatch.setattr(native, "_source_window", lambda _api: (9, 8, 7))
    api = SimpleNamespace(kernel=SimpleNamespace(GetCurrentThreadId=lambda: 77), user=SimpleNamespace(
        PeekMessageW=lambda *_args: 0, AttachThreadInput=lambda *args: calls.append(args) or 1))
    with pytest.raises(InterruptedError):
        with native._input_queue(api, (1, 2, 3)):
            pytest.fail("changed source must not enter the drag")
    assert calls == []


def test_parent_receives_terminal_result_while_trace_sink_is_blocked(workers, monkeypatch):
    import logging
    from app.services import operational_logging
    entered, release, completed = threading.Event(), threading.Event(), threading.Event()
    records, results = [], []
    class Sink(logging.Handler):
        def emit(self, record):
            entered.set()
            assert release.wait(4)
            records.append(record.getMessage())
    sink = Sink()
    root = logging.getLogger()
    monkeypatch.setattr(root, 'handlers', [sink])
    monkeypatch.setattr(root, 'level', logging.INFO)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    monkeypatch.setattr(native, 'READY_SECONDS', 2)
    source = _READY + '''for line in sys.stdin:
    request=json.loads(line)
    print(json.dumps({'event':'trace','id':request['id'],'trace':[{'event':'WorkerReceived','at_ms':1.5}]}),flush=True)
    print(json.dumps({'event':'result','id':request['id'],'dropped':False}),flush=True)
'''
    state = operational_logging.start_queued_logging()
    def run_drag():
        try:
            results.append(drag())
        finally:
            completed.set()
    thread = threading.Thread(target=run_drag)
    try:
        launch_ready(workers, source)
        thread.start()
        assert entered.wait(2) and completed.wait(1)
        assert results == [False] and records == []
    finally:
        release.set()
        thread.join(timeout=2)
        operational_logging.stop_queued_logging(state)
    assert any('"stage":"child"' in record for record in records)
    assert any('stage=response ' in record for record in records)


def test_supervisor_sleeps_until_ready_then_waits_for_pipe_or_poll(workers, monkeypatch):
    waits = []
    original = workers.manager.wake.wait
    def observed(timeout):
        waits.append(timeout)
        return original(timeout)
    monkeypatch.setattr(workers.manager.wake, "wait", observed)
    monkeypatch.setattr(native, "READY_SECONDS", 2)
    launch_ready(workers, "time.sleep(.08)\n" + _SUCCESS)
    wait_until(lambda: 1.0 in waits)
    assert waits[0] > 1 and waits[-1] == 1.0
    count = len(waits)
    time.sleep(.08)
    assert len(waits) == count
    workers.children[0].kill()
    wait_until(lambda: len(workers.children) >= 2 and native.ready())
    assert drag()


@pytest.mark.parametrize("mode", ["hung", "progress", "responsive", "unknown"])
def test_approved_drop_requires_confirmed_stall(workers, monkeypatch, mode):
    monkeypatch.setattr(native, "DROP_STALL_SECONDS", .08, raising=False)
    monkeypatch.setattr(native, "DROP_POLL_SECONDS", .02, raising=False)
    samples = []
    def sample(target):
        samples.append(target)
        if mode == "unknown":
            return None
        return mode != "responsive", len(samples) if mode == "progress" else 0
    monkeypatch.setattr(native, "_drop_sample", sample)
    monkeypatch.setattr(native, "_drop_target", lambda: (1, 2, 3))
    slow = _SUCCESS.replace(
        "    print(json.dumps({'event':'result'", "    time.sleep(.5)\n    print(json.dumps({'event':'result'")
    workers.sources.extend([slow, _SUCCESS])
    workers.manager.start()
    wait_until(native.ready)
    if mode == "hung":
        with pytest.raises(OSError, match="uncertain"):
            drag()
        assert not workers.manager.drag_lock.locked()
        wait_until(lambda: len(workers.children) > 1 and native.ready())
        assert drag()
    else:
        assert drag()
        assert len(samples) >= 2
