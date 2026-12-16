"""Copy-only Windows drag through a resident STA helper; no preparation on the drag path."""

from __future__ import annotations

import ctypes as ct
from ctypes import wintypes
from contextlib import contextmanager, suppress
from functools import lru_cache
from functools import wraps
from contextvars import ContextVar
from itertools import count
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
        (api.user.WindowFromPoint, [wintypes.POINT], PTR),
        (api.user.IsHungAppWindow, [PTR], ct.c_int),
        (api.kernel.GetProcessIoCounters, [PTR, ct.POINTER(ct.c_uint64)], ct.c_int),
        (api.user.GetCapture, [], PTR),
        (api.user.ScreenToClient, [PTR, ct.POINTER(wintypes.POINT)], ct.c_int),
        (api.user.PostMessageW, [PTR, ct.c_uint, ct.c_size_t, ct.c_ssize_t], ct.c_int),
        (api.user.SetTimer, [PTR, ct.c_size_t, ct.c_uint, PTR], ct.c_size_t),
        (api.user.KillTimer, [PTR, ct.c_size_t], ct.c_int),
        (api.kernel.GetTickCount, [], DWORD),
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


# F2 is experimental and isolated here; the ordinary path never constructs it.
def _deferred_release(release, now_ms, held, cancelled, effect, position, target):
    """Pure release decision; release=(first-up time, position, receiving window)."""
    if cancelled or position is None or not target:
        return DRAGDROP_S_CANCEL, release
    if release is not None:
        started, origin, window = release
        if (held or target != window or (position[0]-origin[0])**2 + (position[1]-origin[1])**2 > 4
                or now_ms - started >= 150):
            return DRAGDROP_S_CANCEL, release
    elif held:
        return 0, None
    else:
        release = (now_ms, position, target)
    return (DRAGDROP_S_DROP if effect & 1 else 0), release


def _deferred_cancel_reason(release, now_ms, held, escape, cancelled, position, target):
    """Explain an already-made CANCEL using its original samples; trace-only."""
    if escape: return "escape"
    if cancelled: return "cancelled"
    if position is None: return "cursor_unavailable"
    if not target: return "target_missing"
    if release is not None:
        started, origin, window = release
        if held: return "repressed"
        if target != window: return "window_changed"
        if (position[0]-origin[0])**2 + (position[1]-origin[1])**2 > 4: return "cursor_moved"
        if now_ms - started >= 150: return "deadline"
    return "cancelled"


_wake_targets = {}
_wake_callback = None
_wake_sequence = 0


def _dispatch_defer_wake(window, _message, timer, tick):
    entry = _wake_targets.get((window or 0, timer))
    # KillTimer does not remove queued WM_TIMERs; never invoke an old drag.
    if entry is not None and ((tick - entry[0]) & 0xffffffff) < 0x80000000:
        entry[1]()


class _DeferredDrop:
    def __init__(self, api, cancelled, primary_down, escape_down, events=None):
        self.api, self.cancelled = api, cancelled
        self.primary_down, self.escape_down = primary_down, escape_down
        self.release, self.feedback = None, (0, 0)
        self.timer, self.capture, self.closed = 0, 0, False
        self.cleanup_failed = False
        self.events = events
        self.wake_enabled = os.environ.get("MVHUB_DRAG_DEFER_WAKE") == "1"

    def snapshot(self):
        point = wintypes.POINT()
        if not self.api.user.GetCursorPos(ct.byref(point)):
            return None, 0
        window = self.api.user.WindowFromPoint(point)
        return (point.x, point.y), window or 0

    def give_feedback(self, effect):
        _, target = self.snapshot()
        self.feedback = (target, effect)

    def query(self, held, escape):
        if self.closed:
            return DRAGDROP_S_CANCEL
        position, target = self.snapshot()
        effect = self.feedback[1] if target == self.feedback[0] else 0
        now = time.monotonic_ns()/1e6
        stopped = escape or self.cancelled.is_set()
        previous = self.release
        result, self.release = _deferred_release(previous, now, held, stopped, effect, position, target)
        if result == DRAGDROP_S_CANCEL and self.events is not None:
            _record_drag(self.events, "DeferredCancel", reason=_deferred_cancel_reason(
                previous, now, held, escape, stopped, position, target))
        if result:
            self.close()
            if self.cleanup_failed:
                if self.events is not None:
                    _record_drag(self.events, "DeferredCancel", reason="timer_cleanup_error")
                return DRAGDROP_S_CANCEL
        elif self.release is not None and self.wake_enabled and not self.timer:
            try:
                self.start_timer()
            except BaseException:
                if self.events is not None:
                    _record_drag(self.events, "DeferredCancel", reason="timer_error")
                raise
        return result

    def start_timer(self):
        global _wake_callback, _wake_sequence
        api = self.api
        capture = api.user.GetCapture()
        if capture and api.user.GetWindowThreadProcessId(capture, None) == api.kernel.GetCurrentThreadId():
            self.capture = capture
        if _wake_callback is None:
            _wake_callback = ct.WINFUNCTYPE(None, PTR, ct.c_uint, ct.c_size_t, DWORD)(_dispatch_defer_wake)
        _wake_sequence += 1
        tick = api.kernel.GetTickCount()
        ident = 0x4d560000 + _wake_sequence
        result = api.user.SetTimer(self.capture, ident, 10, ct.cast(_wake_callback, PTR))
        if not result:
            raise ct.WinError(ct.get_last_error())
        self.timer = ident if self.capture else result
        _wake_targets[(self.capture, self.timer)] = (tick, self.wake)

    def wake(self):
        if self.closed or not self.timer:
            return
        try:
            # This only wakes OLE; QueryContinueDrag remains the sole Drop path.
            position, target = self.snapshot()
            now, held = time.monotonic_ns()/1e6, self.primary_down()
            escape = self.escape_down()
            stopped = escape or self.cancelled.is_set()
            result, _ = _deferred_release(self.release, now, held, stopped, 0, position, target)
            if result == DRAGDROP_S_CANCEL:
                if self.events is not None:
                    _record_drag(self.events, "DeferredCancel", reason=_deferred_cancel_reason(
                        self.release, now, held, escape, stopped, position, target))
                self.cancelled.set()
            if self.capture and self.api.user.GetCapture() == self.capture:
                point = wintypes.POINT(*position) if position is not None else None
                if point is None or not self.api.user.ScreenToClient(self.capture, ct.byref(point)):
                    raise OSError("Drag cursor unavailable")
                if not self.api.user.PostMessageW(self.capture, 0x200, 0, (point.x & 0xffff) | ((point.y & 0xffff) << 16)):
                    raise OSError("Drag wake failed")
        except BaseException:
            if self.events is not None:
                _record_drag(self.events, "DeferredCancel", reason="timer_error")
            self.cancelled.set()
            self.close()

    def close(self):
        if self.closed:
            return
        self.closed = True
        if self.timer:
            timer, self.timer = self.timer, 0
            _wake_targets.pop((self.capture, timer), None)
            try:
                self.cleanup_failed = not bool(self.api.user.KillTimer(self.capture, timer))
            except BaseException:
                self.cleanup_failed = True
        try:
            if self.capture:
                message = wintypes.MSG()
                while self.api.user.PeekMessageW(ct.byref(message), self.capture, 0x200, 0x200, 1):
                    pass  # Remove our queued wake moves before this resident STA handles another drag.
        except BaseException:
            self.cleanup_failed = True


_DATA_OBJECT_SAMPLES = frozenset({"DataObjectGetData", "DataObjectEnumFormatEtc"})
_DATA_OBJECT_SUMMARIES = frozenset({"DataObjectGetDataSummary", "DataObjectEnumFormatEtcSummary"})
_CHILD_STAGES = frozenset({"WorkerReceived", "DataObjectBegin", "DataObjectReady", "DataObjectEnd",
    "QueueBegin", "AttachBegin", "AttachReady", "QueueReady", "DetachBegin", "DetachReady", "QueueEnd",
    "ButtonBegin", "ButtonChecked", "InputChecked", "EarlyEnd", "DeferredCancel", "OLEBegin", "OLEEnd", "CancelReceived"}) | _DATA_OBJECT_SAMPLES | _DATA_OBJECT_SUMMARIES

_CHILD_REASONS = frozenset({"escape", "cancelled", "cursor_unavailable", "target_missing", "repressed",
    "window_changed", "cursor_moved", "deadline", "timer_error", "timer_cleanup_error", "drop_not_approved",
    "query_error", "expired", "button_up", "source_changed", "ole_error", "dropped", "no_copy", "ole_cancelled", "failed"})


def _valid_child_trace(entry):
    if (not isinstance(entry, dict) or type(entry.get("event")) is not str
            or entry["event"] not in {"QueryContinueDrag", "GiveFeedback"} | _CHILD_STAGES):
        return False
    if entry["event"] in _DATA_OBJECT_SAMPLES | _DATA_OBJECT_SUMMARIES:
        summary = entry["event"] in _DATA_OBJECT_SUMMARIES
        required = {"event", "at_ms", "format", "count", "elapsed_ms", "clone_ms"}
        allowed = required | ({"max_ms", "clone_max_ms", "first_ms", "failures"} if summary else {"since_ole_ms", "result"})
        if not required <= entry.keys() or not entry.keys() <= allowed:
            return False
        if summary and not {"max_ms", "clone_max_ms", "failures"} <= entry.keys():
            return False
        for key, value in entry.items():
            if key == "event": continue
            if type(value) not in {int, float} or not (-float("inf") < value < float("inf")):
                return False
            if key in {"format", "count", "failures", "result"} and type(value) is not int:
                return False
            if key not in {"first_ms", "since_ole_ms", "result"} and value < 0:
                return False
        return (entry["format"] <= 65535 and entry["count"] >= 1
                and (summary or entry["count"] <= 4)
                and (not summary or entry["failures"] <= entry["count"]))
    numeric = {"at_ms", "buttons", "ole_buttons", "ole_escape", "result", "effect"}
    for key, value in entry.items():
        if key == "event":
            continue
        if key == "phase":
            if type(value) is not str or value not in {"queue", "ole"}: return False
        elif key == "reason":
            if type(value) is not str or value not in _CHILD_REASONS: return False
        elif key in {"cursor_valid", "physical_escape", "cancelled"}:
            if value is not None and type(value) is not bool: return False
        elif key not in numeric or type(value) not in {int, float, bool}:
            return False
    return True


class _DragTrace(list):
    def __init__(self, progress):
        super().__init__()
        self.progress, self.lock = progress, threading.Lock()
        self.dropped = 0
        self.ole_begin_ms = None

    def append(self, entry):
        with self.lock:
            if entry["event"] == "OLEBegin":
                self.ole_begin_ms = entry["at_ms"]
            if len(self) >= 400:
                del self[0]
                self.dropped += 1
            super().append(entry)
        if entry["event"] in _CHILD_STAGES:
            try:
                self.progress(entry)
            except BaseException:
                # Tracing must never change OLE decisions or escape a COM callback
                # when the parent has closed its stdout reader.
                pass

    def snapshot(self):
        with self.lock:
            return list(self), self.dropped


def _record_drag(events, event, **values):
    if events is not None:
        if not isinstance(events, _DragTrace) and len(events) >= 400:
            del events[0]
        events.append({"at_ms": time.time_ns()/1_000_000, "event": event, **values})


@contextmanager
def _drop_source(cancelled: threading.Event, primary_down=None, before_drop=None, escape_down=None, *, api=None, events=None):
    references = [1]
    deferred = (_DeferredDrop(api or _api(), cancelled, primary_down, escape_down, events)
                if os.environ.get("MVHUB_DRAG_DEFER") == "1" else None)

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
        called_ms = time.time_ns()/1_000_000 if events is not None else None
        ole_buttons = int(key_state)
        result, physical_escape = DRAGDROP_S_CANCEL, False
        try:
            # AttachThreadInput resets queued key state; use the physical button.
            if primary_down is not None:
                key_state = 1 if primary_down() else 0
            physical_escape = (escape_down() if escape_down is not None
                               else bool(_api().user.GetAsyncKeyState(27) & 0x8000))
            result = _continue_drag(bool(escape_pressed) or physical_escape, key_state, cancelled)
            if deferred is not None:
                result = deferred.query(bool(key_state & 1), bool(escape_pressed) or physical_escape)
            if result == DRAGDROP_S_DROP and before_drop is not None:
                if not before_drop():
                    result = DRAGDROP_S_CANCEL
                    if events is not None:
                        _record_drag(events, "EarlyEnd", reason="drop_not_approved")
            return result
        except BaseException:
            if events is not None:
                _record_drag(events, "EarlyEnd", reason="query_error")
            result = DRAGDROP_S_CANCEL
            return DRAGDROP_S_CANCEL
        finally:
            if result and deferred is not None:
                deferred.close()
            _record_drag(events, "QueryContinueDrag", at_ms=called_ms, buttons=int(key_state), ole_buttons=ole_buttons, ole_escape=bool(escape_pressed),
                         physical_escape=bool(physical_escape), cancelled=cancelled.is_set(), result=result)

    def give_feedback(_this, effect):
        try:
            _record_drag(events, "GiveFeedback", effect=int(effect))
            if deferred is not None:
                deferred.give_feedback(effect)
            return DRAGDROP_S_USEDEFAULTCURSORS
        except BaseException:
            cancelled.set()
            if deferred is not None:
                deferred.close()
            return DRAGDROP_S_CANCEL

    callbacks = (
        ct.WINFUNCTYPE(HR, PTR, PTR, ct.POINTER(PTR))(query_interface),
        ct.WINFUNCTYPE(DWORD, PTR)(add_ref),
        ct.WINFUNCTYPE(DWORD, PTR)(release),
        ct.WINFUNCTYPE(HR, PTR, ct.c_int, DWORD)(query_continue),
        ct.WINFUNCTYPE(HR, PTR, DWORD)(give_feedback),
    )
    table = (PTR * len(callbacks))(*(ct.cast(callback, PTR).value for callback in callbacks))
    instance = (PTR * 1)(ct.cast(table, PTR).value)
    source = ct.cast(instance, PTR)
    try:
        # The generator retains callbacks/table/instance until SHDoDragDrop returns.
        yield source
    finally:
        if deferred is not None:
            deferred.close()
        release(source)
        if deferred is not None and deferred.cleanup_failed:
            raise RuntimeError("Windows drag timer cleanup failed")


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


class _TracedDataObject(DataObject):
    """Diagnostic-only callbacks; the ordinary IDataObject is unchanged."""
    def __init__(self, api, pairs, paths, events):
        self.events, self.totals, self.samples, self.clone_ms = events, {}, [], 0.0
        self.original_api = api
        super().__init__(api, pairs, paths)
        # Only this diagnostic instance wraps cloning. GetData and SetData keep
        # their original validation, ownership, HRESULT and exception behavior.
        self.api = SimpleNamespace(kernel=api.kernel, shell=api.shell, user=api.user,
                                   ole=SimpleNamespace(OleDuplicateData=self._duplicate))

    @staticmethod
    def _clock():
        try:
            return time.perf_counter_ns()
        except BaseException:
            return None

    def _duplicate(self, *arguments):
        started = self._clock()
        try:
            return self.original_api.ole.OleDuplicateData(*arguments)
        finally:
            try:
                ended = self._clock()
                if started is not None and ended is not None:
                    self.clone_ms += max(0, ended - started) / 1_000_000
            except BaseException:
                pass

    def _ole_begin(self):
        if isinstance(self.events, _DragTrace):
            return self.events.ole_begin_ms
        return next((entry["at_ms"] for entry in reversed(self.events) if entry["event"] == "OLEBegin"), None)

    def _call(self, event, format_id, operation, arguments):
        try:
            started, at_ms = time.perf_counter_ns(), time.time_ns() / 1_000_000
        except BaseException:
            return operation(*arguments)
        cloned, result = self.clone_ms, None
        try:
            result = operation(*arguments)
            return result
        finally:
            # No tracing failure may cross a COM callback or replace its result.
            try:
                elapsed = max(0, time.perf_counter_ns() - started) / 1_000_000
                clone = max(0, self.clone_ms - cloned)
                total = self.totals.setdefault((event, format_id), [0, 0.0, 0.0, 0.0, 0.0, at_ms, 0])
                total[0] += 1
                total[1] += elapsed
                total[2] = max(total[2], elapsed)
                total[3] += clone
                total[4] = max(total[4], clone)
                total[6] += int(result is None or result < 0)
                if total[0] <= 4:
                    begin = self._ole_begin()
                    fields = {"format": format_id, "count": total[0], "elapsed_ms": elapsed, "clone_ms": clone}
                    if result is not None: fields["result"] = int(result)
                    if begin is not None: fields["since_ole_ms"] = at_ms - begin
                    # Keep COM callbacks off the pipe. Preserve the observation
                    # time now; flush_trace sends the bounded samples after OLE.
                    fields["at_ms"] = time.time_ns() / 1_000_000
                    self.samples.append((event, fields))
            except BaseException:
                pass

    def get(self, this, fmt, out):
        # Unknown/invalid formats share bucket 0: no unbounded dictionary growth
        # from arbitrary receiving applications, and no format names are logged.
        format_id = fmt.contents.format if fmt and out else 0
        return self._call("DataObjectGetData", format_id if format_id in self.handles else 0,
                          super().get, (this, fmt, out))

    def enum(self, this, direction, out):
        return self._call("DataObjectEnumFormatEtc", 0, super().enum, (this, direction, out))

    def flush_trace(self):
        try:
            samples, self.samples = self.samples, []
            for event, fields in samples:
                _record_drag(self.events, event, **fields)
            begin = self._ole_begin()
            for (event, format_id), total in self.totals.items():
                fields = {"format": format_id, "count": total[0], "elapsed_ms": total[1], "max_ms": total[2],
                          "clone_ms": total[3], "clone_max_ms": total[4], "failures": total[6]}
                if begin is not None: fields["first_ms"] = total[5] - begin
                _record_drag(self.events, event + "Summary", **fields)
        except BaseException:
            pass


@contextmanager
def data_object(paths: list[str], payload: str | list[tuple[str, str]], cancelled: threading.Event | None = None, *, events=None):
    api = _api()
    _check(api.ole.OleInitialize(None))
    obj = None
    try:
        if cancelled is not None and cancelled.is_set():
            raise InterruptedError("Drag cancelled")
        pairs = [(ASSET_MIME, payload)] if isinstance(payload, str) else payload
        if len({pair[0] for pair in pairs}) != len(pairs):
            raise ValueError("Duplicate custom format")
        obj = DataObject(api, pairs, paths) if events is None else _TracedDataObject(api, pairs, paths, events)
        yield api, obj.ptr
    finally:
        try:
            if obj is not None:
                # The resident STA must not dispatch a late proxy call into freed callbacks.
                try:
                    if api.ole.CoDisconnectObject(obj.ptr, 0) < 0:
                        raise RuntimeError("Windows drag COM disconnect failed")
                finally:
                    if events is not None:
                        obj.flush_trace()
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
def _input_queue(api, expected, events=None):
    _record_drag(events, "QueueBegin")
    try:
        message = wintypes.MSG()
        api.user.PeekMessageW(ct.byref(message), None, 0, 0, 0)
        current = api.kernel.GetCurrentThreadId()
        if _source_window(api) != tuple(expected):
            raise InterruptedError("Drag source changed")
        _record_drag(events, "AttachBegin")
        if not api.user.AttachThreadInput(current, expected[1], True):
            raise ct.WinError(ct.get_last_error())
        _record_drag(events, "AttachReady")
        attached = True

        def detach():
            nonlocal attached
            if attached:
                _record_drag(events, "DetachBegin")
                if not api.user.AttachThreadInput(current, expected[1], False):
                    raise ct.WinError(ct.get_last_error())
                attached = False
                _record_drag(events, "DetachReady")

        try:
            if _source_window(api) != tuple(expected):
                raise InterruptedError("Drag source changed")
            if events is not None:
                _record_drag(events, "QueueReady")
            yield detach
        finally:
            detach()
    finally:
        _record_drag(events, "QueueEnd")


def _drag_files_on_thread(paths, payload, started_at_ms, cancelled, source_window, approve_drop, events=None):
    if cancelled.is_set():
        if events is not None:
            _record_drag(events, "EarlyEnd", reason="cancelled")
        return False
    if not start_is_current(started_at_ms):
        if events is not None:
            _record_drag(events, "EarlyEnd", reason="expired")
        raise TimeoutError("Drag gesture expired")
    _record_drag(events, "DataObjectBegin")
    try:
        object_context = (data_object(paths, payload, cancelled, events=events) if events is not None
                          else data_object(paths, payload, cancelled))
        with object_context as (api, obj):
            _record_drag(events, "DataObjectReady")
            if cancelled.is_set():
                if events is not None:
                    _record_drag(events, "EarlyEnd", reason="cancelled")
                return False
            button = 2 if api.user.GetSystemMetrics(23) else 1  # SM_SWAPBUTTON
            escape_down = lambda: bool(api.user.GetAsyncKeyState(27) & 0x8000)

            cursor_valid = None
            def primary_down():
                nonlocal cursor_valid
                point = wintypes.POINT()
                valid = bool(api.user.GetCursorPos(ct.byref(point)))
                if not valid:
                    cancelled.set()  # A different input desktop is not a release.
                held = bool(api.user.GetAsyncKeyState(button) & 0x8000)
                if events is not None:
                    cursor_valid = valid
                return held

            queue_context = _input_queue(api, source_window, events) if events is not None else _input_queue(api, source_window)
            with queue_context as detach:
                _record_drag(events, "ButtonBegin")
                held = primary_down()
                _record_drag(events, "ButtonChecked", buttons=int(held))
                escaped = None
                stopped = cancelled.is_set()
                if stopped or not held or (escaped := escape_down()):
                    if events is not None:
                        _record_drag(events, "InputChecked", phase="queue", buttons=int(held), physical_escape=escaped,
                                     cursor_valid=cursor_valid, cancelled=stopped)
                        _record_drag(events, "EarlyEnd", reason=("cursor_unavailable" if not cursor_valid else
                            "cancelled" if stopped else "button_up" if not held else "escape"))
                    return False
                if events is not None:
                    _record_drag(events, "InputChecked", phase="queue", buttons=int(held), physical_escape=escaped,
                                 cursor_valid=cursor_valid, cancelled=stopped)
                if not start_is_current(started_at_ms):
                    if events is not None:
                        _record_drag(events, "EarlyEnd", reason="expired")
                    raise TimeoutError("Drag gesture expired")

                def before_drop():
                    detach()  # Do not tie browser input to a slow external Drop handler.
                    return approve_drop()

                with _drop_source(cancelled, primary_down, before_drop, escape_down, api=api, events=events) as source:
                    effect = DWORD()
                    _record_drag(events, "ButtonBegin")
                    held = primary_down()
                    _record_drag(events, "ButtonChecked", buttons=int(held))
                    stopped = None
                    escaped = escape_down()
                    if escaped or (stopped := cancelled.is_set()) or not held:
                        if events is not None:
                            _record_drag(events, "InputChecked", phase="ole", buttons=int(held), physical_escape=escaped,
                                         cursor_valid=cursor_valid, cancelled=stopped)
                            _record_drag(events, "EarlyEnd", reason=("escape" if escaped else
                                "cursor_unavailable" if not cursor_valid else "cancelled" if stopped else "button_up"))
                        return False
                    if events is not None:
                        _record_drag(events, "InputChecked", phase="ole", buttons=int(held), physical_escape=escaped,
                                     cursor_valid=cursor_valid, cancelled=stopped)
                    _record_drag(events, "OLEBegin")
                    result = api.shell.SHDoDragDrop(None, obj, source, 1, ct.byref(effect))
                    if events is not None:
                        _record_drag(events, "OLEEnd", result=int(result), effect=int(effect.value), reason=(
                            "ole_error" if result < 0 else "dropped" if result == DRAGDROP_S_DROP and effect.value & 1
                            else "no_copy" if result == DRAGDROP_S_DROP else "ole_cancelled"))
                    _check(result)
                    return result == DRAGDROP_S_DROP and bool(effect.value & 1)
    except InterruptedError:
        if events is not None:
            _record_drag(events, "EarlyEnd", reason="source_changed")
        return False
    finally:
        _record_drag(events, "DataObjectEnd")


MAX_LINE = 2 * 1024 * 1024
MAX_RESPONSE_LINE = 128 * 1024
RESTART_SECONDS = 1
READY_SECONDS = 10
BROKEN_DROP_SECONDS = 5
DROP_STALL_SECONDS = 60
DROP_POLL_SECONDS = 2


def _drop_target():
    api = _api()
    point, pid = wintypes.POINT(), DWORD()
    if api.user.GetCursorPos(ct.byref(point)):
        window = api.user.WindowFromPoint(point)
        thread = api.user.GetWindowThreadProcessId(window, ct.byref(pid)) if window else 0
        if thread and pid.value:
            return window, thread, pid.value
    return None


def _drop_sample(target):
    """Only a hung window with unchanged read/write byte counts is evidence of a stall."""
    api = _api()
    window, thread, pid = target
    current = DWORD()
    if api.user.GetWindowThreadProcessId(window, ct.byref(current)) != thread or current.value != pid:
        return None
    if not api.user.IsHungAppWindow(window):
        return False, None
    handle = api.kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        counters = (ct.c_uint64 * 6)()  # IO_COUNTERS, ReadTransferCount and WriteTransferCount
        if api.kernel.GetProcessIoCounters(handle, counters):
            return True, (counters[3], counters[4])
        return None
    finally:
        api.kernel.CloseHandle(handle)


_log = logging.getLogger(__name__)
_trace_request = ContextVar("native_drag_trace_request", default=0)
_trace_parent = ContextVar("native_drag_trace_parent", default=0)
_trace_sequence = count(1)
_span_sequence = count(1)


@contextmanager
def trace_request():
    if os.environ.get("MVHUB_DRAG_TRACE") != "1":
        yield 0
        return
    request = _trace_request.set(next(_trace_sequence))
    parent = _trace_parent.set(0)
    try:
        qpc_before = time.perf_counter_ns()
        epoch = time.time_ns()
        qpc_after = time.perf_counter_ns()
        trace("clock_sync", [{"qpc_before_ns": qpc_before, "epoch_ns": epoch, "qpc_after_ns": qpc_after}])
        yield _trace_request.get()
    finally:
        _trace_parent.reset(parent)
        _trace_request.reset(request)


def trace_enabled():
    return os.environ.get("MVHUB_DRAG_TRACE") == "1"


@contextmanager
def trace_span(stage):
    if os.environ.get("MVHUB_DRAG_TRACE") != "1":
        yield
        return
    span, parent = next(_span_sequence), _trace_parent.get()
    started = time.perf_counter_ns()
    trace(stage + "_enter", span_id=span, parent_id=parent)
    token = _trace_parent.set(span)
    try:
        yield
    finally:
        _trace_parent.reset(token)
        trace(stage, elapsed_ms=(time.perf_counter_ns()-started)/1_000_000, span_id=span, parent_id=parent)


def traced_async(stage, *, trace_result=False):
    def decorate(func):
        @wraps(func)
        async def call(*args, **kwargs):
            if not _trace_request.get():
                return await func(*args, **kwargs)
            with trace_span(stage):
                result = await func(*args, **kwargs)
                if trace_result and isinstance(result, dict) and "dropped" in result:
                    trace("start_response", [{"reason": result.get("reason"), "dropped": result["dropped"]}])
                return result
        return call
    return decorate


class NotReadyError(OSError):
    """No request reached a ready helper; the gesture can be retried safely."""


def trace(stage, events=None, *, elapsed_ms=None, span_id=0, parent_id=None, request_id=None, trace_dropped=None, at_ns=None):
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        explicit_request = request_id is not None
        request_id = _trace_request.get() if request_id is None else request_id
        if events is None:
            _log.info("native_drag stage=%s at_ns=%d request_id=%d span_id=%d parent_id=%d%s", stage,
                      time.perf_counter_ns() if at_ns is None else at_ns, request_id, span_id, _trace_parent.get() if parent_id is None else parent_id,
                      "" if elapsed_ms is None else f" elapsed_ms={elapsed_ms:.3f}")
        else:
            payload = {"stage": stage, **({"request_id":request_id} if request_id or explicit_request else {}),
                       **({"trace_dropped": trace_dropped} if trace_dropped is not None else {}),
                       **({"at_ns": at_ns} if at_ns is not None else {}),
                       **({"elapsed_ms": elapsed_ms} if elapsed_ms is not None else {}), "events": events}
            # Keep the legacy message for readers, but let the common formatter
            # mask the structured tree without its 2000-character string limit.
            _log.info("native_drag %s", json.dumps(payload, separators=(",", ":")),
                      extra={"event_fields": {"drag_trace": payload}})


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
            while not self.closed.is_set() and (line := self.process.stdout.readline(MAX_RESPONSE_LINE + 1)):
                if len(line) > MAX_RESPONSE_LINE:
                    break
                message = json.loads(line)
                if not isinstance(message, dict):
                    break
                event = message.get("event")
                if event == "ready" and not self.ready.is_set() and message.get("initialized") is True:
                    self.ready.set()
                    self.wake.set()
                    continue
                if (not self.ready.is_set() or event not in {"drop", "result", "trace"}
                        or type(message.get("id")) is not int
                        or event == "result" and type(message.get("dropped")) is not bool):
                    break
                if "trace" in message:
                    events = message["trace"]
                    if (not isinstance(events, list) or len(events) > 400
                            or any(not _valid_child_trace(entry) for entry in events)):
                        break
                if event == "trace" and ("trace" not in message or len(message["trace"]) != 1):
                    break
                if "request_id" in message and (type(message["request_id"]) is not int or message["request_id"] < 0):
                    break
                if "trace_dropped" in message and (type(message["trace_dropped"]) is not int or message["trace_dropped"] < 0):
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
        target = last_sample = stalled_since = None
        next_poll = 0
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
                if event == "cancel": trace("cancel_sent")
            helper.outgoing.put({"event": "drag", "id": sequence, "paths": paths, "payload": payload,
                                 "started": started_at_ms, "source": source,
                                 **({"request_id": _trace_request.get()} if os.environ.get("MVHUB_DRAG_TRACE") == "1" else {})})
            trace("request")
            while True:
                if dropping and target and time.monotonic() >= next_poll:
                    sample = _drop_sample(target)
                    now = time.monotonic()
                    next_poll = now + DROP_POLL_SECONDS
                    if not sample or not sample[0]:
                        stalled_since = None
                    elif sample != last_sample or stalled_since is None:
                        stalled_since = now
                    elif now - stalled_since >= DROP_STALL_SECONDS:
                        raise OSError("Windows drop target stopped responding; copy result uncertain")
                    last_sample = sample
                if not dropping and cancel_at is None:
                    held, escape, valid = _gesture_state()
                    if not held and released_at is None:
                        released_at = time.monotonic()
                    if ((signal_cancelled := cancelled.is_set()) or escape or not valid
                            or (tracking_expired := time.monotonic() - started >= TRACKING_SECONDS)
                            or released_at is not None and held
                            or released_at is not None and time.monotonic() - released_at >= RELEASE_SECONDS):
                        cancel_at = time.monotonic()
                        if trace_enabled():
                            trace("parent_cancel", [{"reason": "cancelled" if signal_cancelled else "escape" if escape
                                else "cursor_unavailable" if not valid else "tracking_deadline" if tracking_expired
                                else "repressed" if held else "release_deadline"}])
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
                if message["event"] == "trace":
                    trace("child", message["trace"], request_id=message.get("request_id", _trace_request.get()))
                    continue
                if message["event"] == "drop":
                    if dropping:
                        continue
                    if cancel_at is None and not cancelled.is_set():
                        target = _drop_target()
                        if before_drop is not None:
                            before_drop()
                        if not cancelled.is_set():
                            trace("drop_approved")
                            next_poll = time.monotonic() + DROP_POLL_SECONDS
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
                    if "trace" in message:
                        trace("ole", message["trace"], trace_dropped=message.get("trace_dropped", 0))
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
            or type(request.get("started")) is not int
            or "request_id" in request and (type(request["request_id"]) is not int or request["request_id"] < 0)):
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
                            if request["event"] == "cancel":
                                _record_drag(current.get("events"), "CancelReceived")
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
                events = (_DragTrace(lambda entry: emit({"event":"trace", "id":request["id"],
                    "request_id":request.get("request_id",0), "trace":[entry]}))
                    if os.environ.get("MVHUB_DRAG_TRACE") == "1" else None)
                state["events"] = events
                _record_drag(events, "WorkerReceived")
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
                        if events is not None:
                            _record_drag(events, "EarlyEnd", reason="expired")
                    else:
                        arguments = (request["paths"], request["payload"], request["started"], state["cancelled"],
                                     request["source"], approve_drop)
                        response["dropped"] = (_drag_files_on_thread(*arguments, events=events) if events is not None
                                               else _drag_files_on_thread(*arguments))
                except TimeoutError:
                    response["reason"] = "expired"
                except (OSError, ValueError, KeyError):
                    response["reason"] = "failed"
                    if events is not None:
                        _record_drag(events, "EarlyEnd", reason="failed")
                except RuntimeError:
                    response["reason"] = "failed"
                    raise
                finally:
                    with lock:
                        if events is not None:
                            snapshot, response["trace_dropped"] = events.snapshot()
                            response["trace"] = [entry for entry in snapshot if entry["event"] not in _CHILD_STAGES]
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
