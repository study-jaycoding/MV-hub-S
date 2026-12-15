"""Copy-only Windows drag through a resident STA helper; no preparation on the drag path."""

from __future__ import annotations

import ctypes as ct
from ctypes import wintypes
from contextlib import contextmanager, suppress
from functools import lru_cache
import json
import logging
import os
from pathlib import Path
import queue
import struct
import subprocess
import sys
import time
import threading
from types import SimpleNamespace

ASSET_MIME = "application/x-ch-asset"
CUSTOM_FORMAT = "Chromium Web Custom MIME Data Format"
START_WINDOW_MS = 1500
TRACKING_SECONDS = 60
CANCEL_SECONDS = 2
RELEASE_SECONDS = 0.5
HR = ct.c_int32
PTR = ct.c_void_p
DWORD = ct.c_uint32
DRAGDROP_S_DROP = 0x40100
DRAGDROP_S_CANCEL = 0x40101
DRAGDROP_S_USEDEFAULTCURSORS = 0x40102


class FormatEtc(ct.Structure):
    _fields_ = [("format", ct.c_uint16), ("target", PTR), ("aspect", DWORD),
                ("index", ct.c_int32), ("medium", DWORD)]


class StorageMedium(ct.Structure):
    _fields_ = [("medium", DWORD), ("handle", PTR), ("release", PTR)]


def custom_data(payload: str | list[tuple[str, str]]) -> bytes:
    # Chromium custom_data_helper.cc: Pickle header, count, UTF-16 string pairs.
    pairs = [(ASSET_MIME, payload)] if isinstance(payload, str) else payload
    body = struct.pack("<I", len(pairs))
    for pair in pairs:
        for text in pair:
            raw = text.encode("utf-16-le")
            body += struct.pack("<i", len(raw) // 2) + raw + b"\0" * (-len(raw) % 4)
    return struct.pack("<I", len(body)) + body


def start_is_current(started_at_ms: int) -> bool:
    # Sender and receiver can differ by one Windows timer tick.
    return -20 <= time.time() * 1000 - started_at_ms <= START_WINDOW_MS


@lru_cache(maxsize=1)
def _api():
    if sys.platform != "win32":
        raise OSError("Windows file drag is unavailable")
    api = SimpleNamespace(**{
        name: ct.WinDLL(name + "32", use_last_error=True, winmode=0x800)
        for name in ("ole", "shell", "kernel", "user")
    })
    signatures = (
        (api.ole.OleInitialize, [PTR], HR),
        (api.ole.OleUninitialize, [], None),
        (api.ole.CoDisconnectObject, [PTR, DWORD], HR),
        (api.ole.OleDuplicateData, [PTR, ct.c_uint, ct.c_uint], PTR),
        (api.ole.ReleaseStgMedium, [ct.POINTER(StorageMedium)], None),
        (api.shell.SHCreateStdEnumFmtEtc, [ct.c_uint, ct.POINTER(FormatEtc), ct.POINTER(PTR)], HR),
        (api.shell.SHDoDragDrop, [PTR, PTR, PTR, DWORD, ct.POINTER(DWORD)], HR),
        (api.kernel.GlobalAlloc, [ct.c_uint, ct.c_size_t], PTR),
        (api.kernel.GlobalLock, [PTR], PTR),
        (api.kernel.GlobalUnlock, [PTR], ct.c_int),
        (api.kernel.GlobalFree, [PTR], PTR),
        (api.user.RegisterClipboardFormatW, [ct.c_wchar_p], ct.c_uint),
        (api.user.GetAsyncKeyState, [ct.c_int], ct.c_int16),
        (api.user.GetSystemMetrics, [ct.c_int], ct.c_int),
        (api.user.GetCursorPos, [ct.POINTER(wintypes.POINT)], ct.c_int),
        (api.user.GetForegroundWindow, [], PTR),
        (api.user.GetWindowThreadProcessId, [PTR, ct.POINTER(DWORD)], DWORD),
        (api.user.GetClassNameW, [PTR, ct.c_wchar_p, ct.c_int], ct.c_int),
        (api.user.PeekMessageW, [ct.POINTER(wintypes.MSG), PTR, ct.c_uint, ct.c_uint, ct.c_uint], ct.c_int),
        (api.user.AttachThreadInput, [DWORD, DWORD, ct.c_int], ct.c_int),
        (api.kernel.GetCurrentThreadId, [], DWORD),
        (api.kernel.OpenThread, [DWORD, ct.c_int, DWORD], PTR),
        (api.kernel.CancelSynchronousIo, [PTR], ct.c_int),
        (api.kernel.OpenProcess, [DWORD, ct.c_int, DWORD], PTR),
        (api.kernel.WaitForSingleObject, [PTR, DWORD], DWORD),
        (api.kernel.CloseHandle, [PTR], ct.c_int),
        (api.kernel.CreateEventW, [PTR, ct.c_int, ct.c_int, ct.c_wchar_p], PTR),
        (api.kernel.SetEvent, [PTR], ct.c_int),
        (api.kernel.ResetEvent, [PTR], ct.c_int),
        (api.user.TranslateMessage, [ct.POINTER(wintypes.MSG)], ct.c_int),
        (api.user.DispatchMessageW, [ct.POINTER(wintypes.MSG)], ct.c_ssize_t),
        (api.user.MsgWaitForMultipleObjects, [DWORD, ct.POINTER(PTR), ct.c_int, DWORD, DWORD], DWORD),
    )
    for function, arguments, result in signatures:
        function.argtypes, function.restype = arguments, result
    return api


def available() -> bool:
    try:
        _api()
        return True
    except (OSError, AttributeError):
        return False


def _check(result: int) -> None:
    if result < 0:
        raise OSError(f"Windows drag failed (0x{result & 0xffffffff:08x})")


def _method(obj, index, result, *arguments):
    table = ct.cast(obj, ct.POINTER(ct.POINTER(PTR))).contents
    return ct.WINFUNCTYPE(result, PTR, *arguments)(table[index])


def _continue_drag(escape_pressed: bool, key_state: int, cancelled: threading.Event) -> int:
    if cancelled.is_set() or escape_pressed:
        return DRAGDROP_S_CANCEL
    return 0 if key_state & 1 else DRAGDROP_S_DROP  # MK_LBUTTON


@contextmanager
def _drop_source(cancelled: threading.Event, primary_down=None, before_drop=None):
    references = [1]

    def add_ref(_this):
        references[0] += 1
        return references[0]

    def release(_this):
        references[0] -= 1
        return references[0]

    def query_interface(this, iid, output):
        if not output:
            return -2147467261  # E_POINTER
        output[0] = None
        try:
            if iid and ct.string_at(iid, 16) in (
                bytes.fromhex("0000000000000000c000000000000046"),  # IUnknown
                bytes.fromhex("2101000000000000c000000000000046"),  # IDropSource
            ):
                output[0] = this
                add_ref(this)
                return 0
            return -2147467262  # E_NOINTERFACE
        except BaseException:
            return -2147418113  # E_UNEXPECTED; never let Python escape a COM callback.

    def query_continue(_this, escape_pressed, key_state):
        try:
            # AttachThreadInput resets queued key state; use the physical button.
            if primary_down is not None:
                key_state = 1 if primary_down() else 0
            result = _continue_drag(bool(escape_pressed), key_state, cancelled)
            if result == DRAGDROP_S_DROP and before_drop is not None:
                return result if before_drop() else DRAGDROP_S_CANCEL
            return result
        except BaseException:
            return DRAGDROP_S_CANCEL

    callbacks = (
        ct.WINFUNCTYPE(HR, PTR, PTR, ct.POINTER(PTR))(query_interface),
        ct.WINFUNCTYPE(DWORD, PTR)(add_ref),
        ct.WINFUNCTYPE(DWORD, PTR)(release),
        ct.WINFUNCTYPE(HR, PTR, ct.c_int, DWORD)(query_continue),
        ct.WINFUNCTYPE(HR, PTR, DWORD)(lambda _this, _effect: DRAGDROP_S_USEDEFAULTCURSORS),
    )
    table = (PTR * len(callbacks))(*(ct.cast(callback, PTR).value for callback in callbacks))
    instance = (PTR * 1)(ct.cast(table, PTR).value)
    source = ct.cast(instance, PTR)
    try:
        # The generator retains callbacks/table/instance until SHDoDragDrop returns.
        yield source
    finally:
        release(source)


def _set_data(api, obj, format_id: int, data: bytes) -> None:
    handle = api.kernel.GlobalAlloc(0x42, len(data))  # moveable, zero-initialized
    if not handle:
        raise ct.WinError(ct.get_last_error())
    try:
        address = api.kernel.GlobalLock(handle)
        if not address:
            raise ct.WinError(ct.get_last_error())
        try:
            ct.memmove(address, data, len(data))
        finally:
            api.kernel.GlobalUnlock(handle)
        fmt = FormatEtc(format_id, None, 1, -1, 1)
        medium = StorageMedium(1, handle, None)
        _check(_method(obj, 7, HR, ct.POINTER(FormatEtc), ct.POINTER(StorageMedium), ct.c_int)(
            obj, ct.byref(fmt), ct.byref(medium), True))
        handle = None  # IDataObject owns the allocation after successful SetData.
    finally:
        if handle:
            api.kernel.GlobalFree(handle)


class DataObject:
    """HGLOBAL-only IDataObject; no PIDLs, disk access or implicit formats."""
    def __init__(self, api, pairs, paths):
        self.api, self.handles, self.refs = api, {}, 1
        self.callbacks = (
            ct.WINFUNCTYPE(HR, PTR, PTR, ct.POINTER(PTR))(self.query),
            ct.WINFUNCTYPE(DWORD, PTR)(self.addref),
            ct.WINFUNCTYPE(DWORD, PTR)(self.release),
            ct.WINFUNCTYPE(HR, PTR, ct.POINTER(FormatEtc), ct.POINTER(StorageMedium))(self.get),
            ct.WINFUNCTYPE(HR, PTR, PTR, PTR)(lambda *_: -2147467263),
            ct.WINFUNCTYPE(HR, PTR, ct.POINTER(FormatEtc))(self.can_get),
            ct.WINFUNCTYPE(HR, PTR, PTR, PTR)(lambda *_: -2147467263),
            ct.WINFUNCTYPE(HR, PTR, ct.POINTER(FormatEtc), ct.POINTER(StorageMedium), ct.c_int)(self.set),
            ct.WINFUNCTYPE(HR, PTR, DWORD, ct.POINTER(PTR))(self.enum),
            ct.WINFUNCTYPE(HR, PTR, PTR, DWORD, PTR, PTR)(lambda *_: -2147221501),
            ct.WINFUNCTYPE(HR, PTR, DWORD)(lambda *_: -2147221501),
            ct.WINFUNCTYPE(HR, PTR, PTR)(lambda *_: -2147221501),
        )
        self.table = (PTR * len(self.callbacks))(*(ct.cast(c, PTR).value for c in self.callbacks))
        self.instance = (PTR * 1)(ct.cast(self.table, PTR).value)
        self.ptr = ct.cast(self.instance, PTR)
        try:
            fmt = api.user.RegisterClipboardFormatW(CUSTOM_FORMAT)
            if not fmt:
                raise ct.WinError(ct.get_last_error())
            _set_data(api, self.ptr, fmt, custom_data(pairs))
            if paths:
                _set_data(api, self.ptr, 15, struct.pack("<IiiII", 20, 0, 0, 0, 1)
                              + ("\0".join(paths) + "\0\0").encode("utf-16-le"))
        except BaseException:
            self.close()
            raise

    def query(self, this, iid, out):
        if not out:
            return -2147467261
        out[0] = None
        if iid and ct.string_at(iid, 16) in (bytes.fromhex("0000000000000000c000000000000046"),
                                             bytes.fromhex("0e01000000000000c000000000000046")):
            out[0] = this
            self.addref(this)
            return 0
        return -2147467262

    def addref(self, _):
        self.refs += 1
        return self.refs

    def release(self, _):
        self.refs -= 1
        return self.refs

    def can_get(self, _, fmt):
        if not fmt:
            return -2147467261
        f = fmt.contents
        return 0 if (f.format in self.handles and f.aspect == 1 and f.index == -1
                     and f.medium & 1 and not f.target) else -2147221404

    def get(self, this, fmt, out):
        if not out:
            return -2147467261
        out[0] = StorageMedium()
        hr = self.can_get(this, fmt)
        if hr:
            return hr
        handle = self.api.ole.OleDuplicateData(self.handles[fmt.contents.format], fmt.contents.format, 0)
        if not handle:
            return -2147024882
        out[0] = StorageMedium(1, handle, None)
        return 0

    def set(self, _, fmt, medium, own):
        if not fmt or not medium:
            return -2147467261
        f, m = fmt.contents, medium.contents
        if f.aspect != 1 or f.index != -1 or f.target or not f.medium & 1 or m.medium != 1 or not m.handle or m.release:
            return -2147221404
        handle = m.handle if own else self.api.ole.OleDuplicateData(m.handle, f.format, 0)
        if not handle:
            return -2147024882
        previous = self.handles.get(f.format)
        self.handles[f.format] = handle
        if previous:
            self.api.kernel.GlobalFree(previous)
        return 0

    def enum(self, _, direction, out):
        if not out:
            return -2147467261
        out[0] = None
        if direction != 1:
            return -2147467263
        # Use OLE's standard FORMATETC enumerator, retaining no Python callbacks.
        formats = (FormatEtc * len(self.handles))(*(FormatEtc(f, None, 1, -1, 1) for f in self.handles))
        return self.api.shell.SHCreateStdEnumFmtEtc(len(formats), formats, out)

    def close(self):
        for handle in self.handles.values():
            self.api.kernel.GlobalFree(handle)
        self.handles.clear()


@contextmanager
def data_object(paths: list[str], payload: str | list[tuple[str, str]], cancelled: threading.Event | None = None):
    api = _api()
    _check(api.ole.OleInitialize(None))
    obj = None
    try:
        if cancelled is not None and cancelled.is_set():
            raise InterruptedError("Drag cancelled")
        pairs = [(ASSET_MIME, payload)] if isinstance(payload, str) else payload
        if len({pair[0] for pair in pairs}) != len(pairs):
            raise ValueError("Duplicate custom format")
        obj = DataObject(api, pairs, paths)
        yield api, obj.ptr
    finally:
        try:
            if obj is not None:
                # The resident STA must not dispatch a late proxy call into freed callbacks.
                if api.ole.CoDisconnectObject(obj.ptr, 0) < 0:
                    raise RuntimeError("Windows drag COM disconnect failed")
                obj.close()
        finally:
            api.ole.OleUninitialize()


def _source_window(api):
    window = api.user.GetForegroundWindow()
    process = DWORD()
    thread = api.user.GetWindowThreadProcessId(window, ct.byref(process)) if window else 0
    name = ct.create_unicode_buffer(128)
    if not thread or not api.user.GetClassNameW(window, name, len(name)) or not name.value.startswith("Chrome_WidgetWin_"):
        raise InterruptedError("Drag source is no longer the browser")
    return int(window), int(thread), process.value


def capture_source():
    try:
        return _source_window(_api())
    except InterruptedError:
        return None


def _gesture_state():
    api = _api()
    point = wintypes.POINT()
    valid = bool(api.user.GetCursorPos(ct.byref(point)))
    button = 2 if api.user.GetSystemMetrics(23) else 1
    return (bool(api.user.GetAsyncKeyState(button) & 0x8000),
            bool(api.user.GetAsyncKeyState(27) & 0x8000), valid)


@contextmanager
def _input_queue(api, expected):
    message = wintypes.MSG()
    api.user.PeekMessageW(ct.byref(message), None, 0, 0, 0)
    current = api.kernel.GetCurrentThreadId()
    if _source_window(api) != tuple(expected):
        raise InterruptedError("Drag source changed")
    if not api.user.AttachThreadInput(current, expected[1], True):
        raise ct.WinError(ct.get_last_error())
    attached = True

    def detach():
        nonlocal attached
        if attached:
            if not api.user.AttachThreadInput(current, expected[1], False):
                raise ct.WinError(ct.get_last_error())
            attached = False

    try:
        if _source_window(api) != tuple(expected):
            raise InterruptedError("Drag source changed")
        yield detach
    finally:
        detach()


def _drag_files_on_thread(paths, payload, started_at_ms, cancelled, source_window, approve_drop):
    if cancelled.is_set():
        return False
    if not start_is_current(started_at_ms):
        raise TimeoutError("Drag gesture expired")
    try:
        with data_object(paths, payload, cancelled) as (api, obj):
            button = 2 if api.user.GetSystemMetrics(23) else 1  # SM_SWAPBUTTON

            def primary_down():
                point = wintypes.POINT()
                if not api.user.GetCursorPos(ct.byref(point)):
                    cancelled.set()  # A different input desktop is not a release.
                return bool(api.user.GetAsyncKeyState(button) & 0x8000)

            with _input_queue(api, source_window) as detach:
                held = primary_down()
                if cancelled.is_set() or not held:
                    return False
                if not start_is_current(started_at_ms):
                    raise TimeoutError("Drag gesture expired")

                def before_drop():
                    detach()  # Do not tie browser input to a slow external Drop handler.
                    return approve_drop()

                with _drop_source(cancelled, primary_down, before_drop) as source:
                    effect = DWORD()
                    result = api.shell.SHDoDragDrop(None, obj, source, 1, ct.byref(effect))
                    _check(result)
                    return result == DRAGDROP_S_DROP and bool(effect.value & 1)
    except InterruptedError:
        return False


MAX_LINE = 2 * 1024 * 1024
RESTART_SECONDS = 1
READY_SECONDS = 10
BROKEN_DROP_SECONDS = 5
_log = logging.getLogger(__name__)


class NotReadyError(OSError):
    """No request reached a ready helper; the gesture can be retried safely."""


def trace(stage):
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        _log.info("native_drag stage=%s at_ns=%d", stage, time.perf_counter_ns())


class _Helper:
    def __init__(self, process, wake):
        self.wake = wake
        self.process = process
        self.messages, self.outgoing = queue.Queue(), queue.Queue()
        self.ready, self.closed, self.dropping = threading.Event(), threading.Event(), threading.Event()
        self.reader_handle, self.writer_handle = None, None
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.writer = threading.Thread(target=self._write, daemon=True)
        self.reader.start()
        self.writer.start()

    def _read(self):
        try:
            self.reader_handle = self._own_thread_handle()
            while not self.closed.is_set() and (line := self.process.stdout.readline(513)):
                if len(line) > 512:
                    break
                message = json.loads(line)
                if not isinstance(message, dict):
                    break
                event = message.get("event")
                if event == "ready" and not self.ready.is_set() and message.get("initialized") is True:
                    self.ready.set()
                    self.wake.set()
                    continue
                if (not self.ready.is_set() or event not in {"drop", "result"}
                        or type(message.get("id")) is not int
                        or event == "result" and type(message.get("dropped")) is not bool):
                    break
                self.messages.put(message)
        except (OSError, ValueError):
            pass
        finally:
            self.closed.set()
            self.wake.set()
            self.messages.put({"event": "closed"})
            with suppress(OSError, ValueError):
                self.process.stdout.close()

    def _write(self):
        try:
            self.writer_handle = self._own_thread_handle()
            while not self.closed.is_set() and (message := self.outgoing.get()) is not None:
                self.process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                self.process.stdin.flush()
        except (OSError, ValueError):
            self.closed.set()
            self.wake.set()
            self.messages.put({"event": "closed"})
        finally:
            with suppress(OSError, ValueError):
                self.process.stdin.close()

    @staticmethod
    def _own_thread_handle():
        api = _api()
        handle = api.kernel.OpenThread(0x0001, False, api.kernel.GetCurrentThreadId())  # THREAD_TERMINATE
        if not handle:
            raise ct.WinError(ct.get_last_error())
        return handle

    def usable(self):
        return self.ready.is_set() and not self.closed.is_set() and self.process.poll() is None

    def close(self):
        self.closed.set()
        self.wake.set()
        if self.process.poll() is None:
            self.process.kill()
        try:
            self.process.wait(timeout=CANCEL_SECONDS)
        except subprocess.TimeoutExpired:
            _log.warning("Native drag helper termination timed out")
        self.outgoing.put(None)
        api = _api()
        deadline = time.monotonic() + CANCEL_SECONDS
        for name, thread in (("writer_handle", self.writer), ("reader_handle", self.reader)):
            # Handles opened by the pipe threads cannot be confused with a reused thread ID.
            while thread.is_alive() and time.monotonic() < deadline:
                handle = getattr(self, name)
                if handle:
                    api.kernel.CancelSynchronousIo(handle)
                thread.join(timeout=min(.02, max(0, deadline - time.monotonic())))
            handle = getattr(self, name)
            if handle:
                api.kernel.CloseHandle(handle)
                setattr(self, name, None)
            if thread.is_alive():
                _log.warning("Native drag pipe did not finish cancellation")


class Resident:
    """The supervisor alone starts/reaps children; drag calls never wait for ready."""
    def __init__(self):
        self.lock, self.drag_lock = threading.Lock(), threading.Lock()
        self.helper, self.thread = None, None
        self.stopped = threading.Event()
        self.wake = threading.Event()
        self.sequence = 0

    def start(self):
        with self.lock:
            if self.thread is not None:
                return
            self.stopped.clear()
            self.thread = threading.Thread(target=self._supervise, daemon=True)
            self.thread.start()

    def _supervise(self):
        retry_delay = RESTART_SECONDS
        while not self.stopped.is_set():
            helper = None
            try:
                process = subprocess.Popen(
                    [sys.executable, str(Path(__file__).resolve()), "--resident", str(os.getpid())],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW,
                )
                helper = _Helper(process, self.wake)
                with self.lock:
                    self.helper = helper
                deadline = time.monotonic() + READY_SECONDS
                while True:
                    # 먼저 깨움 표식을 비우고 조건을 다시 본다. 검사와 wait 사이 신호는 남는다.
                    self.wake.clear()
                    ready = helper.ready.is_set()
                    if ready:
                        retry_delay = RESTART_SECONDS
                    if self.stopped.is_set() or helper.closed.is_set() or process.poll() is not None:
                        break
                    remaining = deadline - time.monotonic()
                    if not ready and remaining <= 0:
                        break
                    self.wake.wait(1.0 if ready else remaining)
                # Once Drop was approved, allow the external target to finish copying.
                if helper.dropping.is_set() and not self.stopped.is_set():
                    deadline = time.monotonic() + BROKEN_DROP_SECONDS
                    while process.poll() is None and time.monotonic() < deadline and not self.stopped.wait(.02):
                        pass
            except (OSError, ValueError):
                pass
            finally:
                with self.lock:
                    if self.helper is helper:
                        self.helper = None
                if helper is not None:
                    helper.close()
            if not self.stopped.is_set():
                _log.warning("Native drag helper stopped; retrying in %s seconds", retry_delay)
            self.stopped.wait(retry_delay)
            retry_delay = min(retry_delay * 2, 30)

    def current(self):
        with self.lock:
            helper = self.helper
            return helper if helper is not None and helper.usable() and not self.stopped.is_set() else None

    def stop(self):
        self.stopped.set()
        self.wake.set()
        with self.lock:
            thread = self.thread
        if thread is not None:
            thread.join()
        with self.lock:
            self.thread = None

    def drag(self, paths, payload, started_at_ms, cancelled, source, before_drop):
        if cancelled.is_set():
            return False
        if not start_is_current(started_at_ms):
            raise TimeoutError("Drag gesture expired")
        helper = self.current()
        if helper is None:
            raise NotReadyError("Windows drag helper is not ready")
        if not self.drag_lock.acquire(blocking=False):
            raise OSError("Windows drag is busy")
        dropping, cancel_at, released_at, terminal = False, None, None, False
        started = time.monotonic()
        try:
            # Recheck after acquiring the single-drag slot; no process is started here.
            if not helper.usable():
                raise NotReadyError("Windows drag helper is not ready")
            self.sequence += 1
            sequence = self.sequence
            source = source if source is not None else capture_source()
            if source is None:
                return False
            def send(event):
                helper.outgoing.put({"event": event, "id": sequence})
            helper.outgoing.put({"event": "drag", "id": sequence, "paths": paths, "payload": payload,
                                 "started": started_at_ms, "source": source})
            trace("request")
            while True:
                if not dropping and cancel_at is None:
                    held, escape, valid = _gesture_state()
                    if not held and released_at is None:
                        released_at = time.monotonic()
                    if (cancelled.is_set() or escape or not valid or time.monotonic() - started >= TRACKING_SECONDS
                            or released_at is not None and held
                            or released_at is not None and time.monotonic() - released_at >= RELEASE_SECONDS):
                        cancel_at = time.monotonic()
                        send("cancel")
                if not dropping and cancel_at is not None and time.monotonic() - cancel_at >= CANCEL_SECONDS:
                    raise OSError("Windows drag did not finish cancellation")
                try:
                    message = helper.messages.get(timeout=.02)
                except queue.Empty:
                    continue
                if message.get("event") == "closed":
                    raise OSError("Windows drag helper failed: missing result")
                if message.get("id") != sequence:
                    raise OSError("Windows drag helper failed: unexpected request id")
                if message["event"] == "drop":
                    if dropping:
                        continue
                    if cancel_at is None and not cancelled.is_set():
                        if before_drop is not None:
                            before_drop()
                        if not cancelled.is_set():
                            trace("drop_approved")
                            dropping = True
                            helper.dropping.set()
                            send("drop")
                            continue
                    send("cancel")
                else:
                    if message["dropped"] and not dropping:
                        raise OSError("Windows drag helper failed: unapproved drop result")
                    terminal = True
                    trace("response")
                    if message.get("reason") == "expired":
                        raise TimeoutError("Drag gesture expired")
                    if message.get("reason") in {"failed", "busy"}:
                        raise OSError("Windows drag failed")
                    return message["dropped"]
        finally:
            try:
                if not terminal and (cancel_at is not None or source is not None):
                    helper.closed.set()
                    self.wake.set()
                    if dropping:
                        # A broken protocol gets a bounded grace period for the external Drop.
                        try:
                            helper.process.wait(timeout=BROKEN_DROP_SECONDS)
                        except subprocess.TimeoutExpired:
                            helper.process.kill()
                            helper.process.wait(timeout=CANCEL_SECONDS)
                    elif helper.process.poll() is None:
                        helper.process.kill()
                        helper.process.wait(timeout=CANCEL_SECONDS)
            except subprocess.TimeoutExpired:
                _log.warning("Native drag helper termination timed out")
            finally:
                helper.dropping.clear()
                self.wake.set()
                self.drag_lock.release()


_resident = Resident()


def start_background():
    if available():
        _resident.start()


def stop():
    _resident.stop()


def ready():
    return _resident.current() is not None


def drag_files(paths: list[str], payload: str | list[tuple[str, str]], started_at_ms: int,
               cancelled: threading.Event, source=None, *, before_drop=None) -> bool:
    return _resident.drag(paths, payload, started_at_ms, cancelled, source, before_drop)


def _validate_request(request):
    if (not isinstance(request, dict) or request.get("event") != "drag"
            or type(request.get("id")) is not int or request["id"] < 1
            or type(request.get("started")) is not int):
        raise ValueError("Invalid drag request")
    paths, payload, source = request.get("paths"), request.get("payload"), request.get("source")
    if (not isinstance(paths, list) or len(paths) > 100
            or any(not isinstance(path, str) or "\0" in path or not os.path.isabs(path) for path in paths)):
        raise ValueError("Invalid paths")
    pairs = [(ASSET_MIME, payload)] if isinstance(payload, str) else payload
    if (not isinstance(pairs, list) or len(pairs) > 10
            or any(not isinstance(pair, (list, tuple)) or len(pair) != 2
                   or any(not isinstance(value, str) or "\0" in value for value in pair) for pair in pairs)
            or len({pair[0] for pair in pairs}) != len(pairs)
            or not isinstance(source, list) or len(source) != 3 or any(type(value) is not int for value in source)):
        raise ValueError("Invalid payload")


def _run_worker(parent_pid):
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    api = _api()
    parent = api.kernel.OpenProcess(0x100000, False, parent_pid)
    wake = api.kernel.CreateEventW(None, True, False, None)
    if not parent or not wake:
        raise ct.WinError(ct.get_last_error())
    requests, lock = queue.SimpleQueue(), threading.Condition()
    latest, active = [0], [None]
    output_lock = threading.Lock()

    def emit(value):
        with output_lock:
            print(json.dumps(value), flush=True)

    def read_commands():
        while True:
            line = sys.stdin.readline(MAX_LINE + 1)
            if not line or len(line) > MAX_LINE:
                os._exit(0)  # EOF also terminates a stuck OLE callback.
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError("Invalid command")
                with lock:
                    if request.get("event") in {"drop", "cancel"}:
                        current = active[0]
                        if current is not None and request.get("id") == current["id"]:
                            current["approved" if request["event"] == "drop" else "cancelled"].set()
                        continue
                    _validate_request(request)
                    old = request["id"] <= latest[0]
                    latest[0] = max(latest[0], request["id"])
                    if active[0] is not None:
                        emit({"event": "result", "id": request["id"], "dropped": False, "reason": "busy"})
                        continue
                    state = {"id": request["id"], "cancelled": threading.Event(), "approved": threading.Event(),
                             "phase": "tracking", "started": time.monotonic()}
                    active[0] = state
                    lock.notify()
                    requests.put((request, old, state))
                api.kernel.SetEvent(wake)
            except (ValueError, TypeError):
                os._exit(2)

    def watch_parent():
        if api.kernel.WaitForSingleObject(parent, 0xffffffff) == 0:
            os._exit(0)

    def watch_tracking():
        cancel_at = None
        previous = None
        while True:
            with lock:
                lock.wait_for(lambda: active[0] is not None and active[0]["phase"] == "tracking")
                state = active[0]
            if state is not previous:
                cancel_at, previous = None, state
            if state is not None and state["phase"] == "tracking":
                if time.monotonic() - state["started"] >= TRACKING_SECONDS:
                    state["cancelled"].set()
                if state["cancelled"].is_set():
                    cancel_at = cancel_at or time.monotonic()
                    if time.monotonic() - cancel_at >= CANCEL_SECONDS:
                        os._exit(2)
            time.sleep(.02)

    _check(api.ole.OleInitialize(None))
    try:
        threading.Thread(target=watch_parent, daemon=True).start()
        # Register formats and exercise both paths before advertising readiness.
        for paths in ([], [str(Path(__file__).resolve())]):
            with data_object(paths, [(ASSET_MIME, "[]")]):
                pass
        threading.Thread(target=read_commands, daemon=True).start()
        threading.Thread(target=watch_tracking, daemon=True).start()
        emit({"event": "ready", "initialized": True})
        while True:
            api.kernel.ResetEvent(wake)
            while not requests.empty():
                request, old, state = requests.get()
                response = {"event": "result", "id": request["id"], "dropped": False}
                def approve_drop():
                    if state["cancelled"].is_set():
                        return False
                    emit({"event": "drop", "id": request["id"]})
                    deadline = time.monotonic() + 1
                    while not state["cancelled"].is_set() and time.monotonic() < deadline:
                        if state["approved"].wait(.02):
                            with lock:
                                state["phase"] = "dropping"
                            return True
                    state["cancelled"].set()
                    return False
                try:
                    if old or not start_is_current(request["started"]):
                        response["reason"] = "expired"
                    else:
                        response["dropped"] = _drag_files_on_thread(
                            request["paths"], request["payload"], request["started"], state["cancelled"],
                            request["source"], approve_drop)
                except TimeoutError:
                    response["reason"] = "expired"
                except (OSError, ValueError, KeyError):
                    response["reason"] = "failed"
                except RuntimeError:
                    response["reason"] = "failed"
                    raise
                finally:
                    with lock:
                        active[0] = None
                    emit(response)
            message = wintypes.MSG()
            while api.user.PeekMessageW(ct.byref(message), None, 0, 0, 1):
                api.user.TranslateMessage(ct.byref(message))
                api.user.DispatchMessageW(ct.byref(message))
            api.user.MsgWaitForMultipleObjects(1, (PTR * 1)(wake), False, 0xffffffff, 0x4ff)
    finally:
        api.ole.OleUninitialize()
        api.kernel.CloseHandle(parent)
        api.kernel.CloseHandle(wake)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--resident":
        raise SystemExit(2)
    _run_worker(int(sys.argv[2]))
