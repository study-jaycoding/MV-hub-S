"""Resident IPC and actual Windows data objects; never move the mouse or enter OLE drag."""
from contextlib import contextmanager
import ctypes as ct
import importlib.util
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
    '{"event":"result","id":1,"dropped":true}', '{"event":"result","id":2,"dropped":false}'])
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
    old = workers.children[0]
    waits = []
    def timed_out(timeout=None):
        waits.append(timeout)
        raise subprocess.TimeoutExpired("fake helper", timeout)
    monkeypatch.setattr(old, "wait", timed_out)
    helper.closed.set()
    wait_until(lambda: len(workers.children)>1 and native.ready())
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
def test_disconnects_remote_com_connections_before_freeing_callbacks(monkeypatch, failed):
    events = []
    class Object:
        ptr = native.PTR(123)
        def __init__(self, *args): pass
        def close(self): events.append("free")
    def disconnect(pointer, reserved):
        assert pointer.value == 123 and reserved == 0
        events.append("disconnect")
        return -1 if failed else 0
    api = SimpleNamespace(ole=SimpleNamespace(OleInitialize=lambda _:0, CoDisconnectObject=disconnect,
                                             OleUninitialize=lambda:events.append("uninitialize")))
    monkeypatch.setattr(native, "_api", lambda:api)
    monkeypatch.setattr(native, "DataObject", Object)
    def use():
        with native.data_object([],[]): events.append("use")
    if failed:
        with pytest.raises(RuntimeError, match="COM disconnect"): use()
    else: use()
    assert events == (["use","disconnect","uninitialize"] if failed else ["use","disconnect","free","uninitialize"])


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


@pytest.mark.parametrize("ending", ["normal", "error", "early_detach", "changed_after_attach"])
def test_input_queue_is_created_before_attach_and_always_detached(monkeypatch, ending):
    calls = []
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
            with native._input_queue(api, expected):
                pytest.fail("changed source must not enter the drag")
    elif ending == "error":
        with pytest.raises(RuntimeError, match="body failed"):
            with native._input_queue(api, expected):
                raise RuntimeError("body failed")
    else:
        with native._input_queue(api, expected) as detach:
            if ending == "early_detach":
                detach()
                detach()
    assert calls == ["queue", (77, 2, True), (77, 2, False)]


def test_input_queue_rejects_changed_source_before_attaching(monkeypatch):
    calls = []
    monkeypatch.setattr(native, "_source_window", lambda _api: (9, 8, 7))
    api = SimpleNamespace(kernel=SimpleNamespace(GetCurrentThreadId=lambda: 77), user=SimpleNamespace(
        PeekMessageW=lambda *_args: 0, AttachThreadInput=lambda *args: calls.append(args) or 1))
    with pytest.raises(InterruptedError):
        with native._input_queue(api, (1, 2, 3)):
            pytest.fail("changed source must not enter the drag")
    assert calls == []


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
