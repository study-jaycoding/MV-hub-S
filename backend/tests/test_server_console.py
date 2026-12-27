"""서버 관리 창의 관리 핵심 층(install·status·logs·actions·jobs)과 Tk 시작 격리를 시험한다.

실제 예약 작업·UAC·서버(8010)는 건드리지 않는다 — 명령 실행기는 가짜로 바꿔 끼운다.
"""
from __future__ import annotations

from test_server_tls import tls_dir  # noqa: F401 -- isolate machine TLS in every test
from test_server_tls import certificates, install_certificate, tls_server  # noqa: F401
import ast
import itertools
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import sys
import textwrap
import time

import pytest

ROOT = Path(__file__).resolve().parents[2]
TOOLS = ROOT / "tools"
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows server console")

from server_console import actions, install, jobs, logs, names, status  # noqa: E402
from server_console import server_api as native_api  # noqa: E402

REAL_NATIVE_LISTENERS = native_api.native_listeners


@pytest.fixture(autouse=True)
def isolate_native_console(monkeypatch):
    import threading
    monkeypatch.setattr(native_api, 'native_listeners', lambda port: None)
    monkeypatch.setattr(native_api, '_binding', threading.Condition())
    monkeypatch.setattr(native_api, '_records', [])
    for name, value in (('_generation', 0), ('_leases', 0), ('_binding_waiters', 0),
                        ('_bound_inst', None), ('_bound_runner', None), ('_recheck', None),
                        ('_native_checked', False), ('_native_functions', None)):
        monkeypatch.setattr(native_api, name, value)


def make_inst(tmp_path: Path, **overrides) -> install.Installation:
    root = tmp_path / "root"
    (root / "logs").mkdir(parents=True, exist_ok=True)
    data = root / "backend" / "data"
    values = dict(root=root, data_dir=data, log_dir=data / "logs", content_db=data / "db" / "content_hub.db",
                  port=8010, port_known=False, python=Path(sys.executable), problems=())
    values.update(overrides)
    return install.Installation(**values)


def fake_runner(outputs: dict[str, tuple[int | None, str]] | None = None, default=(0, "DONE\n")):
    calls = []

    def run(argv, timeout):
        calls.append(argv)
        text = " ".join(map(str, argv))
        for key, value in (outputs or {}).items():
            if key in text:
                return value
        return default
    run.calls = calls
    return run


# ---------- native listener / binding lease contract ----------

class NativeTables:
    """ctypes ABI에 실제 바이트를 돌려주는 가짜 API(제품 파서를 그대로 시험)."""

    def __init__(self, before=None, after=None, sockets=None):
        self.before = before if before is not None else {9: 90, 3: 30}
        self.after = after if after is not None else self.before
        self.sockets = sockets if sockets is not None else {2: [9, 3, 9], 23: [3]}
        self.events = []
        self.mode = ''
        self.queries = 0
        self.tables = 0

    def query(self, kind, buf, size, used):
        import ctypes
        import struct
        self.events.append('process')
        self.queries += 1
        values = self.before if self.queries == 1 else self.after
        data = bytearray(0x100 * len(values))
        for index, (pid, created) in enumerate(values.items()):
            offset = index * 0x100
            struct.pack_into('<I', data, offset, 0x100 if index + 1 < len(values) else 0)
            struct.pack_into('<q', data, offset + 0x20, created)
            struct.pack_into('<Q', data, offset + 0x50, pid)
        if self.mode.startswith('process-offset-'):
            struct.pack_into('<I', data, 0, int(self.mode.rsplit('-', 1)[1]))
        if self.mode == 'process-duplicate':
            struct.pack_into('<Q', data, 0x150, next(iter(values)))
        used._obj.value = len(data)
        if self.mode == 'process-short':
            used._obj.value = 0xFF
        if self.mode == 'process-long':
            used._obj.value = size + 1
        if self.mode == 'process-limit':
            used._obj.value = native_api._NATIVE_MAX + 1
            return -1073741820  # signed STATUS_INFO_LENGTH_MISMATCH
        if self.mode == 'process-retries' or (self.mode == 'process-race' and self.queries == 1):
            return -1073741820
        if self.mode == 'process-error':
            return -1
        ctypes.memmove(buf, bytes(data), min(size, len(data)))
        return 0

    def table(self, buf, used, ordered, family, kind, reserved):
        import ctypes
        import socket
        import struct
        self.events.append(f'tcp{family}')
        self.tables += 1
        size = used._obj.value
        row_size, port_offset, pid_offset = (24, 8, 20) if family == 2 else (56, 20, 52)
        pids = self.sockets.get(family, [])
        data = bytearray(4 + row_size * len(pids))
        struct.pack_into('<I', data, 0, len(pids))
        for index, pid in enumerate(pids):
            struct.pack_into('<I', data, 4 + index * row_size + port_offset, socket.htons(45678))
            struct.pack_into('<I', data, 4 + index * row_size + pid_offset, pid)
        used._obj.value = len(data)
        if self.mode == 'tcp-count':
            struct.pack_into('<I', data, 0, 0xFFFFFFFF)
        if self.mode == 'tcp-short':
            used._obj.value = 3
        if self.mode == 'tcp-long':
            used._obj.value = size + 1
        if self.mode == 'tcp-limit':
            used._obj.value = native_api._NATIVE_MAX + 1
            return 122
        if self.mode == 'tcp-retries' or (self.mode == 'tcp-race' and self.tables == 1):
            return 122
        if self.mode == 'ipv6-error' and family == 23:
            return 5
        if self.mode == 'exception':
            raise OSError('query failed')
        ctypes.memmove(buf, bytes(data), min(size, len(data)))
        return 0

    def enable(self, monkeypatch):
        monkeypatch.setattr(native_api, '_native_api', lambda: (self.query, self.table))
        return REAL_NATIVE_LISTENERS


def test_native_fake_preserves_all_pids_and_observation_order(monkeypatch):
    fake = NativeTables()
    assert fake.enable(monkeypatch)(45678) == [(3, 30), (9, 90)]
    assert fake.events == ['process', 'tcp2', 'tcp23', 'process']


@pytest.mark.parametrize('after', [{9: 91, 3: 30}, {3: 30}, {9: 90}])
def test_native_fake_reuse_or_missing_pid_is_unknown(monkeypatch, after):
    assert NativeTables(after=after).enable(monkeypatch)(45678) is None


def test_native_fake_pid_missing_before_socket_is_unknown(monkeypatch):
    assert NativeTables(before={3: 30}, after={3: 30, 9: 90}).enable(monkeypatch)(45678) is None


def test_native_fake_empty_is_empty(monkeypatch):
    assert NativeTables(sockets={}).enable(monkeypatch)(45678) == []


@pytest.mark.parametrize('mode', [
    'process-offset-1', 'process-offset-255', 'process-offset-264', 'process-offset-512',
    'process-duplicate', 'process-short', 'process-long', 'process-error', 'process-limit', 'process-retries',
    'tcp-short', 'tcp-long', 'tcp-count', 'tcp-limit', 'tcp-retries', 'ipv6-error', 'exception',
])
def test_native_fake_bad_api_falls_back(monkeypatch, mode):
    fake = NativeTables()
    fake.mode = mode
    assert fake.enable(monkeypatch)(45678) is None
    assert fake.queries <= native_api._NATIVE_ATTEMPTS + 1
    assert fake.tables <= native_api._NATIVE_ATTEMPTS + 1


@pytest.mark.parametrize('mode', ['process-race', 'tcp-race'])
def test_native_fake_buffer_race_recovers(monkeypatch, mode):
    fake = NativeTables()
    fake.mode = mode
    assert fake.enable(monkeypatch)(45678) == [(3, 30), (9, 90)]


@pytest.mark.parametrize('failure', ['missing-api', 'self-mismatch', 'self-missing', '32-bit', 'not-windows'])
def test_native_self_check_failure_is_sticky(monkeypatch, failure):
    from types import SimpleNamespace
    import ctypes
    fake = NativeTables(before={os.getpid(): 123})
    calls = []
    def query(*args):
        return fake.query(*args)
    def table(*args):
        return fake.table(*args)
    def dll(name):
        calls.append(name)
        if failure == 'missing-api':
            raise OSError('not available')
        return SimpleNamespace(NtQuerySystemInformation=query, GetExtendedTcpTable=table)
    monkeypatch.setattr(ctypes, 'WinDLL', dll)
    monkeypatch.setattr(jobs, 'process_created', lambda pid: None if failure == 'self-missing' else 456)
    if failure == '32-bit':
        monkeypatch.setattr(ctypes, 'sizeof', lambda value: 4)
    if failure == 'not-windows':
        monkeypatch.setattr(native_api, 'os', SimpleNamespace(name='posix'))
    assert REAL_NATIVE_LISTENERS(45678) is None
    first = list(calls)
    monkeypatch.setattr(jobs, 'process_created', lambda pid: 123)
    assert REAL_NATIVE_LISTENERS(45678) is None
    assert calls == first


def test_native_self_check_sets_signatures_and_runs_once(monkeypatch):
    from types import SimpleNamespace
    import ctypes
    fake = NativeTables(before={os.getpid(): 123}, sockets={})
    def query(*args):
        return fake.query(*args)
    def table(*args):
        return fake.table(*args)
    monkeypatch.setattr(ctypes, 'WinDLL', lambda name: SimpleNamespace(
        NtQuerySystemInformation=query, GetExtendedTcpTable=table))
    checked = []
    monkeypatch.setattr(jobs, 'process_created', lambda pid: checked.append(pid) or 123)
    assert REAL_NATIVE_LISTENERS(45678) == []
    assert REAL_NATIVE_LISTENERS(45678) == []
    assert checked == [os.getpid()]
    assert len(query.argtypes) == 4 and len(table.argtypes) == 6
    assert query.restype is ctypes.c_uint32 and table.restype is ctypes.c_uint32


def _ipv6_listener(port):
    import socket
    sock = socket.socket(socket.AF_INET6)
    try:
        sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        sock.bind(('::1', port))
        sock.listen()
        return sock
    except OSError as exc:
        sock.close()
        pytest.skip(f'IPv6 loopback unavailable: {exc}')


def test_native_real_one_process_ipv4_ipv6():
    import socket
    with socket.socket() as first:
        first.bind(('127.0.0.1', 0))
        first.listen()
        port = first.getsockname()[1]
        expected = [(os.getpid(), jobs.process_created(os.getpid()))]
        assert REAL_NATIVE_LISTENERS(port) == expected
        with _ipv6_listener(port):
            assert REAL_NATIVE_LISTENERS(port) == expected
    assert REAL_NATIVE_LISTENERS(port) == []


def test_native_real_two_processes_ipv4_ipv6():
    code = ('import socket,os,sys; s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); '
            'print(os.getpid(),s.getsockname()[1],flush=True); sys.stdin.readline()')
    child = subprocess.Popen([sys.executable, '-B', '-c', code], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        pid, port = map(int, child.stdout.readline().split())
        with _ipv6_listener(port):
            assert REAL_NATIVE_LISTENERS(port) == sorted([
                (pid, jobs.process_created(pid)), (os.getpid(), jobs.process_created(os.getpid()))])
    finally:
        child.communicate('\n', timeout=10)
    assert child.returncode == 0
    assert REAL_NATIVE_LISTENERS(port) == []


def _native_verified(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    api = _fake_server(monkeypatch, script, build, nonce)
    monkeypatch.setattr(api, 'native_listeners', lambda port: [(4321, 770)])
    api.bind(inst, fake_runner())
    server = api.verify_server(inst, fake_runner())
    return api, inst, server


def _no_transport(monkeypatch):
    monkeypatch.setattr(native_api, 'tls_transport', lambda *a: pytest.fail('opened transport'))


def _fake_transport(monkeypatch):
    from types import SimpleNamespace
    from contextlib import nullcontext
    sent = []
    response = SimpleNamespace(status=200, read=lambda size: b'{}')
    def transport(tls):
        def opened(request, timeout):
            sent.append(request)
            return nullcontext(response)
        return 'http', SimpleNamespace(open=opened)
    monkeypatch.setattr(native_api, 'tls_transport', transport)
    return sent


def test_verify_native_success_uses_one_powershell_and_copies_record(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    api = _fake_server(monkeypatch, script, build, nonce)
    events = []
    read, listen = status.read_ready, api.listeners
    monkeypatch.setattr(api, 'listeners', lambda *args: events.append('ps') or listen(*args))
    monkeypatch.setattr(status, 'read_ready', lambda *a, **kw: events.append('ready') or read(*a, **kw))
    monkeypatch.setattr(api, 'native_listeners', lambda port: events.append('native') or [(4321, 770)])
    result = api.verify_server(inst, fake_runner())
    assert events == ['native', 'ps', 'ready', 'native']
    assert result['created'] == 77  # WMI 정밀도를 NT 생성 시각으로 바꾸지 않는다.
    assert api._records[0][1] == result and api._records[0][3] == 770
    result['nonce'] = 'changed'
    assert api._records[0][1]['nonce'] == nonce


@pytest.mark.parametrize('n0,n1', [
    (None, [(4321, 770)]), ([(4321, 770)], None), ([], []),
    ([(4321, 770), (9, 1)], [(4321, 770), (9, 1)]),
    ([(4321, 770)], [(4321, 770), (9, 1)]),
    ([(9, 770)], [(9, 770)]), ([(4321, 770)], [(9, 770)]),
    ([(4321, 770)], [(4321, 771)]),
])
def test_verify_native_uncertain_uses_both_powershells(tmp_path, monkeypatch, n0, n1):
    inst, script, build, nonce = _server_inst(tmp_path)
    api = _fake_server(monkeypatch, script, build, nonce)
    observations = iter([n0, n1])
    monkeypatch.setattr(api, 'native_listeners', lambda port: next(observations))
    calls, listen = [], api.listeners
    monkeypatch.setattr(api, 'listeners', lambda *args: calls.append(1) or listen(*args))
    assert api.verify_server(inst, fake_runner())['pid'] == 4321
    assert len(calls) == 2 and api._records == []


@pytest.mark.parametrize('change', ['script', 'exe', 'ready'])
def test_verify_native_does_not_bypass_original_refusals(tmp_path, monkeypatch, change):
    inst, script, build, nonce = _server_inst(tmp_path)
    kwargs = {'exe': 'other.exe'} if change == 'exe' else {'runtime': {'role': 'other'}} if change == 'ready' else {}
    api = _fake_server(monkeypatch, script if change != 'script' else inst.root / 'wrong.py', build, nonce, **kwargs)
    monkeypatch.setattr(api, 'native_listeners', lambda port: [(4321, 770)])
    with pytest.raises(api.ServerError):
        api.verify_server(inst, fake_runner())
    assert api._records == []


def test_verify_rebind_during_ready_cannot_restore_old_record(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    api = _fake_server(monkeypatch, script, build, nonce)
    monkeypatch.setattr(api, 'native_listeners', lambda port: [(4321, 770)])
    read = status.read_ready
    def rebind(*args, **kwargs):
        api.bind(inst, fake_runner())
        return read(*args, **kwargs)
    monkeypatch.setattr(status, 'read_ready', rebind)
    assert api.verify_server(inst, fake_runner())['pid'] == 4321
    assert api._records == []


def test_call_native_fast_path_still_observes_ready_and_both_sides(tmp_path, monkeypatch):
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    events, read = [], status.read_ready
    monkeypatch.setattr(api, '_recheck', lambda: pytest.fail('PowerShell recheck'))
    monkeypatch.setattr(api, 'native_listeners', lambda port: events.append('native') or [(4321, 770)])
    monkeypatch.setattr(status, 'read_ready', lambda *a, **kw: events.append('ready') or read(*a, **kw))
    sent = _fake_transport(monkeypatch)
    assert api.call(server, 'GET', '/api/x', 'token') == (200, {})
    assert events == ['native', 'ready', 'native']
    assert sent[0].get_header('Authorization') == 'Bearer token'
    assert api._leases == 0


@pytest.mark.parametrize('change', [
    'pid', 'created', 'two', 'none', 'second-pid', 'second-created', 'second-two', 'second-none',
    'dict-nonce', 'dict-build_id', 'dict-tls', 'dict-extra', 'root', 'script', 'pythons',
    'file-build', 'file-nonce', 'ready-status', 'ready-nonce', 'ready-code', 'ready-role', 'ready-pid',
    'ready-build', 'ready-malformed', 'tls-error', 'tls-problem', 'unbound', 'rebind', 'no-record',
    'unreadable', 'no-recheck',
])
def test_call_native_any_uncertainty_rechecks_before_transport(tmp_path, monkeypatch, change):
    from dataclasses import replace
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    if change in ('pid', 'created', 'two', 'none') or change.startswith('second-'):
        bad = {'pid': [(999, 770)], 'created': [(4321, 771)], 'two': [(4321, 770), (9, 90)], 'none': None}
        value = bad[change.removeprefix('second-')]
        answers = iter([[(4321, 770)], value] if change.startswith('second-') else [value])
        monkeypatch.setattr(api, 'native_listeners', lambda port: next(answers))
    elif change.startswith('dict-'):
        field = change[5:]
        server = dict(server, **{field: True if field == 'tls' else 'changed'})
    elif change == 'root':
        target, pythons = api.expected_server(inst), api.expected_pythons(inst)
        monkeypatch.setattr(api, 'expected_server', lambda inst: target)
        monkeypatch.setattr(api, 'expected_pythons', lambda inst: pythons)
        monkeypatch.setattr(api, 'activation_nonce', lambda inst: server['nonce'])
        monkeypatch.setattr(api, '_bound_inst', replace(inst, root=tmp_path / 'elsewhere'))
    elif change == 'script':
        monkeypatch.setattr(api, 'expected_server', lambda inst: (inst.root / 'elsewhere.py', server['build_id']))
    elif change == 'pythons':
        pointer = inst.logs / names.SERVER_CURRENT
        value = json.loads(pointer.read_text())
        value['python'] = 'D:/other/python.exe'
        pointer.write_text(json.dumps(value))
    elif change == 'file-build':
        script, _ = api.expected_server(inst)
        monkeypatch.setattr(api, 'expected_server', lambda inst: (script, 'changed'))
    elif change == 'file-nonce':
        (inst.logs / 'server-activation.json').write_text(json.dumps(
            {'format_version': 1, 'execution_nonce': 'd' * 32}))
    elif change.startswith('ready-'):
        ready = status.read_ready(inst.port)
        payload = json.loads(json.dumps(ready.payload))
        field = change[6:]
        if field in ('nonce', 'role', 'pid', 'build'):
            key = {'nonce': 'execution_nonce', 'role': 'role', 'pid': 'process_id', 'build': 'build_id'}[field]
            payload['runtime'][key] = 'changed'
        elif field == 'status':
            payload['status'] = 'stopping'
        elif field == 'malformed':
            payload = []
        monkeypatch.setattr(status, 'read_ready', lambda *a, **kw: status.Ready(
            503 if field == 'code' else 200, payload, ''))
    elif change == 'tls-error':
        monkeypatch.setattr(api, '_bound_inst', replace(inst, tls_state='error'))
    elif change == 'tls-problem':
        monkeypatch.setattr(api, '_bound_inst', replace(inst, problems=('tls_config_error',)))
    elif change == 'unbound':
        monkeypatch.setattr(api, '_bound_inst', None)
    elif change == 'rebind':
        api.bind(inst, fake_runner())
    elif change == 'no-record':
        api._records.clear()
    elif change == 'unreadable':
        monkeypatch.setattr(api, 'expected_server', lambda inst: (_ for _ in ()).throw(OSError('unreadable')))
    checks = []
    monkeypatch.setattr(api, '_recheck', None if change == 'no-recheck' else lambda: checks.append(1) or {})
    _no_transport(monkeypatch)
    with pytest.raises(api.ServerError):
        api.call(server, 'GET', '/api/x', 'token')
    assert checks == ([] if change == 'no-recheck' else [1])
    assert api._leases == 0


def test_call_native_fallback_can_still_accept_same_server(tmp_path, monkeypatch):
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    monkeypatch.setattr(api, 'native_listeners', lambda port: None)
    checks = []
    monkeypatch.setattr(api, '_recheck', lambda: checks.append(1) or server)
    sent = _fake_transport(monkeypatch)
    assert api.call(server, 'GET', '/api/x', 'token') == (200, {})
    assert checks == [1] and len(sent) == 1


@pytest.mark.parametrize('outcome', ['refusal', 'exception', 'connection-error', 'transport-error'])
def test_call_releases_lease_after_failures_so_bind_finishes(tmp_path, monkeypatch, outcome):
    import threading
    from types import SimpleNamespace
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    def fail(*args, **kwargs):
        raise OSError('failed')
    if outcome in ('refusal', 'exception'):
        api._records.clear()
        monkeypatch.setattr(api, '_recheck', (lambda: {}) if outcome == 'refusal' else fail)
        _no_transport(monkeypatch)
    else:
        monkeypatch.setattr(api, 'tls_transport', fail if outcome == 'transport-error' else
                            lambda tls: ('http', SimpleNamespace(open=fail)))
    if outcome == 'connection-error':
        assert api.call(server, 'GET', '/api/x', 'token') == (None, None)
    else:
        with pytest.raises((api.ServerError, OSError)):
            api.call(server, 'GET', '/api/x', 'token')
    done = threading.Event()
    thread = threading.Thread(target=lambda: (api.bind(inst, fake_runner()), done.set()), daemon=True)
    thread.start()
    assert done.wait(3), 'lease leaked'
    thread.join(3)
    assert api._leases == 0


@pytest.mark.parametrize('pause_at', ['native', 'ready', 'response', 'fallback'])
def test_bind_waits_through_call_and_blocks_new_leases(tmp_path, monkeypatch, pause_at):
    import threading
    from types import SimpleNamespace
    from contextlib import nullcontext
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    paused, resume, binding_waits, bound, queued_waits = (threading.Event() for _ in range(5))
    results, errors = [], []
    wait_for = api._binding.wait_for
    def watched_wait(predicate, timeout=None):
        if api._binding_waiters:
            binding_waits.set()
            if threading.current_thread().name == 'queued-token-call':
                queued_waits.set()
        return wait_for(predicate, timeout)
    monkeypatch.setattr(api._binding, 'wait_for', watched_wait)
    def pause():
        paused.set()
        assert resume.wait(5), 'test did not release request'
    observe, read = api.native_listeners, status.read_ready
    def native(port):
        if pause_at == 'native':
            pause()
        return observe(port)
    def ready(*args, **kwargs):
        if pause_at == 'ready':
            pause()
        return read(*args, **kwargs)
    def response_read(size):
        if pause_at == 'response':
            pause()
        return b'{}'
    def fallback():
        pause()
        return server
    if pause_at == 'fallback':
        api._records.clear()
        monkeypatch.setattr(api, '_recheck', fallback)
    monkeypatch.setattr(api, 'native_listeners', native)
    monkeypatch.setattr(status, 'read_ready', ready)
    monkeypatch.setattr(api, 'tls_transport', lambda tls: ('http', SimpleNamespace(
        open=lambda *a, **kw: nullcontext(SimpleNamespace(status=200, read=response_read)))))
    def request():
        try:
            results.append(api.call(server, 'GET', '/api/x', 'token'))
        except BaseException as exc:
            errors.append(exc)
    call_thread = threading.Thread(target=request, daemon=True)
    bind_thread = threading.Thread(target=lambda: (api.bind(inst, fake_runner()), bound.set()), daemon=True)
    queued_errors = []
    def queued_request():
        try:
            api.call(server, 'GET', '/api/x', 'token')
        except BaseException as exc:
            queued_errors.append(exc)
    queued_thread = threading.Thread(target=queued_request, name='queued-token-call', daemon=True)
    call_thread.start()
    try:
        assert paused.wait(3)
        monkeypatch.setattr(api, 'verify_server', lambda *a: {})
        bind_thread.start()
        assert binding_waits.wait(3)
        queued_thread.start()
        assert queued_waits.wait(3)
        assert not bound.is_set()
        assert api._leases == 1
    finally:
        resume.set()
        call_thread.join(5)
        if bind_thread.ident is not None:
            bind_thread.join(5)
        if queued_thread.ident is not None:
            queued_thread.join(5)
    assert not errors and results == [(200, {})]
    assert bound.is_set() and api._records == [] and api._leases == 0
    assert len(queued_errors) == 1 and isinstance(queued_errors[0], api.ServerError)
    monkeypatch.setattr(api, '_recheck', lambda: {})
    _no_transport(monkeypatch)
    with pytest.raises(api.ServerError):
        api.call(server, 'GET', '/api/x', 'token')


def test_token_calls_share_binding_lease(tmp_path, monkeypatch):
    import threading
    from types import SimpleNamespace
    from contextlib import nullcontext
    api, inst, server = _native_verified(tmp_path, monkeypatch)
    both_open, release = threading.Event(), threading.Event()
    errors, opened = [], []
    def transport(tls):
        def open_request(*args, **kwargs):
            with api._binding:
                opened.append(1)
                if len(opened) == 2:
                    both_open.set()
            assert release.wait(5)
            return nullcontext(SimpleNamespace(status=200, read=lambda size: b'{}'))
        return 'http', SimpleNamespace(open=open_request)
    monkeypatch.setattr(api, 'tls_transport', transport)
    def request():
        try:
            assert api.call(server, 'GET', '/api/x', 'token') == (200, {})
        except BaseException as exc:
            errors.append(exc)
    threads = [threading.Thread(target=request, daemon=True) for _ in range(2)]
    for thread in threads:
        thread.start()
    try:
        assert both_open.wait(3), 'requests serialized instead of sharing the binding lease'
        assert api._leases == 2
    finally:
        release.set()
        for thread in threads:
            thread.join(5)
    assert errors == [] and api._leases == 0


def test_console_tls_status_login_and_api(tmp_path, monkeypatch, certificates, tls_dir):
    from server_console import server_api
    import ssl
    pair = certificates('console')
    install_certificate(tls_dir, pair)
    with tls_server(pair) as (port, seen):
        # Neither status nor authenticated API callers may load a private key.
        monkeypatch.setattr(ssl.SSLContext, 'load_cert_chain', lambda *a, **kw: pytest.fail('reader opened private key'))
        inst = make_inst(tmp_path, port=port, tls=True, tls_state='on')
        assert status.read_ready(port, tls=True).code == 200
        server = {'port': port, 'tls': True}
        monkeypatch.setattr(server_api, 'verify_server', lambda *a: server)
        monkeypatch.setattr(server_api, '_recheck', lambda: server)
        session = server_api.login(inst, fake_runner(), 'admin@test', 'test-password')
        assert session.token == 'test-token'
        assert server_api.call(server, 'GET', '/api/ready', session.token)[0] == 200
        assert server_api.call(server, 'GET', '/redirect', session.token)[0] == 302
        assert seen[-1] == ('/redirect', 'Bearer test-token')
        assert not any(path == '/unexpected' for path, _ in seen)


def test_status_rejects_different_certificate(certificates, tls_dir):
    install_certificate(tls_dir, certificates('trusted-status'))
    with tls_server(certificates('different-status')) as (port, seen):
        result = status.read_ready(port, tls=True)
        assert result.error == 'tls_config_error'
        assert result.code is None
        assert seen == []


def test_console_configuration_error_blocks_credentials_and_address(tmp_path, monkeypatch, tls_dir):
    from server_console import power, server_api, ui
    from types import SimpleNamespace
    from unittest.mock import Mock
    (tls_dir / 'server.pem').write_text('broken')
    monkeypatch.setattr(install, 'machine_env', lambda name: '')
    inst = install.resolve_installation(tmp_path)
    assert inst.tls_state == 'error' and 'tls_config_error' in inst.problems
    assert any('TLS 설정 오류' in r for r in power.common_refusals(inst, 'server-start', {}, [], []))
    with pytest.raises(server_api.ServerError, match='TLS 설정 오류'):
        server_api.verify_server(inst, fake_runner())
    with pytest.raises(server_api.ServerError, match='TLS 설정 오류'):
        server_api.call({'port': 1}, 'POST', '/api/auth/login', body={'password': 'must-not-send'})
    assert status.read_ready(1).error == 'tls_config_error'
    view = SimpleNamespace(inst=inst, addr_label=Mock(), address_now=Mock(), copy_text='old')
    ui.App._show_address(view)
    ui.App._show_address_page(view)
    assert view.copy_text == ''
    assert 'TLS 설정 오류' in view.addr_label.configure.call_args.kwargs['text']


@pytest.mark.parametrize('days', [60.0, 59.999, 0.0, -0.001, None])
@pytest.mark.parametrize('tls_state', ['on', 'off', 'error'])
def test_console_expiry_both_address_labels(tmp_path, monkeypatch, days, tls_state):
    from server_console import ui
    from types import SimpleNamespace
    from unittest.mock import Mock
    expiry = None if days is None else (datetime(2027, 1, 15, tzinfo=timezone.utc), days)
    reader = Mock(return_value=expiry)
    monkeypatch.setattr(ui.server_tls, 'certificate_expiry', reader)
    view = SimpleNamespace(
        inst=make_inst(tmp_path, tls=tls_state == 'on', tls_state=tls_state),
        addr_label=Mock(), address_now=Mock(), status=None, addresses=[('loopback', '127.0.0.1')],
        address_view={}, location_label=Mock(), url_entry=Mock(), name_entry=Mock(),
        address_shown=('', ''), address_button=Mock(), address_busy=False,
    )
    ui.App._show_address(view)
    ui.App._show_address_page(view)
    for label in (view.addr_label, view.address_now):
        shown = label.configure.call_args.kwargs['text']
        if tls_state == 'error':
            assert shown == 'TLS 설정 오류 — 인증서 설정을 확인하세요'
        elif tls_state == 'off':
            assert 'http://' in shown and '인증서 만료' not in shown
        elif days is None:
            assert '인증서 만료 확인 불가' in shown
        elif days <= 0:
            assert 'https://' in shown
            assert '인증서 만료됨(2027-01-15) — 경고: 인증서 교체 필요' in shown
            assert '일 남음' not in shown
        else:
            assert 'https://' in shown and '인증서 만료 2027-01-15(' in shown
            assert ('경고' in shown) == (days < 60)
    assert reader.call_count == (2 if tls_state == 'on' else 0)


def test_tls_session_cannot_fall_back_after_configuration_removed(tmp_path, monkeypatch, tls_dir):
    from server_console import server_api
    server = {'port': 1, 'tls': True}
    monkeypatch.setattr(server_api, '_recheck', lambda: server)
    with pytest.raises(server_api.ServerError, match='TLS 설정 오류'):
        server_api.call(server, 'GET', '/api/ready', 'must-not-send')


@pytest.mark.parametrize('case', ['server.pem', 'server.key', 'promote.pending', 'permission', 'unknown'])
def test_missing_tls_module_fails_closed(tmp_path, monkeypatch, tls_dir, case):
    from server_console import power, server_api
    monkeypatch.setattr(install, 'server_tls', None)
    monkeypatch.setattr(server_api, 'server_tls', None)
    monkeypatch.setattr(install, 'machine_env', lambda name: '')
    if case == 'unknown':
        monkeypatch.delenv('MVHUB_SERVER_TLS_DIR')
        monkeypatch.delenv('PROGRAMDATA', raising=False)
    elif case == 'permission':
        original = Path.stat

        def denied(path, *args, **kwargs):
            if path.parent == tls_dir:
                raise PermissionError('denied')
            return original(path, *args, **kwargs)

        monkeypatch.setattr(Path, 'stat', denied)
    else:
        (tls_dir / case).write_text('present')
    inst = install.resolve_installation(tmp_path)
    assert inst.tls_state == 'error' and 'tls_config_error' in inst.problems
    assert power.common_refusals(inst, 'server-start', {}, [], [])
    assert status.read_ready(1).error == 'tls_config_error'
    monkeypatch.setattr(server_api, 'verify_server', lambda *a: {'port': 1, 'tls': False})
    with pytest.raises(server_api.ServerError, match='관리 도구 갱신'):
        server_api.login(inst, fake_runner(), 'admin', 'must-not-send')


@pytest.mark.parametrize('name,expected', [('server.pem', 'off'), ('server.key', 'off'),
                                          ('promote.pending', 'error')])
def test_missing_tls_module_broken_links(monkeypatch, tls_dir, name, expected):
    monkeypatch.setattr(install, 'server_tls', None)
    try:
        (tls_dir / name).symlink_to(tls_dir / 'missing')
    except OSError as exc:
        if getattr(exc, 'winerror', None) != 1314:  # 권한이 없을 때만 건너뛴다 — 디스크 부족·이름 충돌은 실패다
            raise
        pytest.skip(f'symlink privilege required: {exc}')
    assert install.tls_state() == expected


@pytest.mark.parametrize('name,expected', [('server.pem', 'off'), ('server.key', 'off'),
                                          ('promote.pending', 'error')])
def test_missing_tls_module_broken_link_stat_semantics(monkeypatch, tls_dir, name, expected):
    monkeypatch.setattr(install, 'server_tls', None)
    original = Path.lstat
    seen = []

    def broken_stat(path, *args, **kwargs):
        if path.parent == tls_dir:
            seen.append(('stat', path.name))
            raise FileNotFoundError(str(path))
        return original(path, *args, **kwargs)

    def link_stat(path, *args, **kwargs):
        if path.parent == tls_dir:
            seen.append(('lstat', path.name))
            if path.name == name:
                return os.stat_result((0o120777,) + (0,) * 9)
            raise FileNotFoundError(str(path))
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'stat', broken_stat)
    monkeypatch.setattr(Path, 'lstat', link_stat)
    assert install.tls_state() == expected
    assert ('lstat', 'promote.pending') in seen
    if expected == 'off':
        assert ('stat', name) in seen and ('lstat', name) not in seen


def test_missing_tls_module_programdata(monkeypatch, tmp_path):
    monkeypatch.setattr(install, 'server_tls', None)
    monkeypatch.delenv('MVHUB_SERVER_TLS_DIR')
    monkeypatch.setenv('PROGRAMDATA', str(tmp_path))
    assert install.tls_state() == 'off'
    folder = tmp_path / 'MVHub/server-tls'
    folder.mkdir(parents=True)
    (folder / 'server.key').write_text('present')
    assert install.tls_state() == 'error'


def test_missing_tls_module_rechecks_each_request(monkeypatch, tls_dir):
    from server_console import server_api, ui
    import io
    import urllib.error
    import urllib.request
    from unittest.mock import Mock, MagicMock
    monkeypatch.setattr(install, 'server_tls', None)
    monkeypatch.setattr(ui, 'server_tls', None)
    assert ui._certificate_expiry_label() == ''
    monkeypatch.setenv('http_proxy', 'http://must-not-use.invalid:9999')
    scheme, opener = install.tls_transport(False)
    assert scheme == 'http'
    assert not any(isinstance(h, urllib.request.ProxyHandler) and h.proxies for h in opener.handlers)
    redirect = next(h for h in opener.handlers if isinstance(h, urllib.request.HTTPRedirectHandler))
    request = urllib.request.Request('http://127.0.0.1:1/api/ready')
    assert redirect.redirect_request(request, None, 302, 'Found', {}, 'http://other.invalid/') is None
    with pytest.raises(urllib.error.HTTPError):
        opener.error('http', request, io.BytesIO(), 302, 'Found', {'location': 'http://other.invalid/'})
    response = Mock(status=200)
    response.read.return_value = b'{"status":"ready"}'
    transport = MagicMock()
    transport.open.return_value.__enter__.return_value = response
    monkeypatch.setattr(urllib.request, 'build_opener', lambda *a: transport)
    assert status.read_ready(1).code == 200
    assert server_api.call({'port': 1}, 'GET', '/api/ready')[0] == 200
    (tls_dir / 'server.pem').write_text('appeared after opening the window')
    assert status.read_ready(1).error == 'tls_config_error'
    with pytest.raises(server_api.ServerError, match='TLS 설정 오류'):
        server_api.call({'port': 1}, 'POST', '/api/auth/login', body={'password': 'must-not-send'})
    assert transport.open.call_count == 2


# ---------- logs ----------

@pytest.mark.parametrize("payload,tabs", [
    ({"event": "generation_finalized", "level": "INFO"}, {"all", "generation"}),
    ({"event": "worker_telemetry_received", "worker_name": "무지"}, {"all", "generation"}),
    ({"event": "browser_connected"}, {"all", "connection"}),
    ({"event": "backup_failed", "level": "WARNING"}, {"all", "backup", "errors"}),
    ({"event": "audit_change"}, {"all", "settings"}),
    ({"event": "startup_ready"}, {"all", "lifecycle"}),
    ({"event": "release_promoted"}, {"all", "updates"}),
    ({"event": "something_new"}, {"all"}),
])
def test_events_land_in_their_tabs(payload, tabs):
    assert logs.classify(payload) == frozenset(tabs)


def test_unknown_info_events_are_kept_and_text_is_plain():
    # log_viewer.format_event 은 모르는 INFO 이벤트를 버린다 — 관리 창의 '전체'에는 남아야 한다.
    line = logs.parse_json_line(json.dumps({"ts": "2026-10-23T01:02:03+00:00", "level": "INFO",
                                            "event": "brand_new_event", "note": "a\x1b[31mb\x07c"}))
    assert line is not None and "brand_new_event" in line.text and "all" in line.tabs
    assert "\x1b" not in line.text and "\x07" not in line.text and "[31m" not in line.text and "note=ab?c" in line.text
    assert len(logs.clean("x" * 5000)) <= logs.MAX_LINE + 1
    # npm·pip 의 색·커서 코드는 통째로 지운다(1단계에서 '?[32m' 이 보였다)
    assert logs.clean("\x1b[32m✓\x1b[39m built \x1b[1m\x1b[2K\x1b]0;title\x07done\x1b(B") == "✓ built done"


def test_text_console_lines():
    line = logs.parse_text_line("[supervisor] update failed: ValueError (journal_changed)", frozenset({"lifecycle"}))
    assert line.tabs == frozenset({"all", "lifecycle", "updates", "errors"}) and line.level == "ERROR"
    assert logs.parse_text_line("   ", frozenset()) is None
    only = logs.parse_text_line("npm ERR! failed", frozenset({"updates"}), only=True)
    assert only.tabs == frozenset({"updates"}) and only.level == "ERROR"  # 준비 로그는 업데이트 기록 탭에만
    assert logs.short_name(f"server-prepare-{'a' * 32}.log") == "업데이트 준비"
    assert logs.short_name(names.RUNTIME_LOG) == "실행 기록" and logs.short_name("other.log") == "other.log"


def test_prepare_log_lines_stay_in_the_update_tab(tmp_path):
    inst = make_inst(tmp_path)
    hub = logs.LogHub(inst, initial=10)
    (inst.logs / f"server-prepare-{'b' * 32}.log").write_text("[1/6] 새 코드 받는 중\nERROR boom\n", encoding="utf-8")
    lines = hub.poll()
    assert [line.tabs for line in lines] == [frozenset({"updates"})] * 2


def test_log_hub_follows_files_and_tells_missing_from_ok(tmp_path):
    inst = make_inst(tmp_path)
    hub = logs.LogHub(inst, initial=10)
    assert hub.poll() == [] and hub.states()[names.RUNTIME_LOG] == "missing"
    inst.log_dir.mkdir(parents=True)
    inst.runtime_log.write_text(json.dumps({"event": "startup_ready", "ts": "2026-10-23T00:00:00+00:00"}) + "\n",
                                encoding="utf-8")
    first = hub.poll()
    assert any("서버 준비 완료" in line.text for line in first) and hub.states()[names.RUNTIME_LOG] == "ok"
    with inst.runtime_log.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"event": "backup_completed"}) + "\n")
    assert [line.text for line in hub.poll() if "백업 완료" in line.text]
    (inst.logs / "server_ALERT.txt").write_text("server down", encoding="utf-8")
    alerts = [line for line in hub.poll() if line.text.startswith("[ALERT]")]
    assert len(alerts) == 1 and "errors" in alerts[0].tabs
    assert not [line for line in hub.poll() if line.text.startswith("[ALERT]")]  # 같은 경고는 한 번만


def test_log_hub_caps_the_total_of_one_poll(tmp_path):
    inst = make_inst(tmp_path)
    hub = logs.LogHub(inst, initial=1)
    for name in names.CONSOLE_LOGS:
        (inst.logs / name).write_text("start\n", encoding="utf-8")
    hub.poll()
    for name in names.CONSOLE_LOGS:
        with (inst.logs / name).open("a", encoding="utf-8") as handle:
            handle.write("".join(f"{name} line {i}\n" for i in range(1400)))
    lines = hub.poll()
    assert len(lines) == logs.MAX_TOTAL_PER_POLL + 1 and "건너뜀" in lines[0].text
    assert lines[-1].text.endswith("line 1399")  # 최근 줄을 남긴다


# ---------- status ----------

def _snapshot(ts: str, pid: int, total: int) -> str:
    return json.dumps({"event": "runtime_snapshot", "ts": ts, "pid": pid,
                       "snapshot": {"requests": {"total": total, "status": {"5xx": 1}}}})


def test_latest_snapshot_skips_broken_and_partial_lines(tmp_path):
    path = tmp_path / "rt.jsonl"
    path.write_text("\n".join([_snapshot("2026-10-23T00:00:00+00:00", 7, 100), "{broken",
                               _snapshot("2026-10-23T00:01:00+00:00", 7, 160), '{"event": "runtime_snap']),
                    encoding="utf-8")
    state, found = status.latest_snapshots(path)
    assert state == "ok" and [s["snapshot"]["requests"]["total"] for s in found] == [160, 100]
    assert status.request_rate(found[0], found[1]) == (60, 60.0)
    other = dict(found[1], pid=8)
    assert status.request_rate(found[0], other) is None  # 다른 프로세스면 차이를 내지 않는다
    assert status.latest_snapshots(tmp_path / "nope.jsonl") == ("missing", [])


@pytest.mark.parametrize("ready,tasks,traces,expected", [
    (status.Ready(200, {"status": "ready", "runtime": {"admission": "normal"}}, ""), None, [], "ok"),
    # 전환이 끝난 서버는 activated 로 정상 운영한다(runtime_activation.py) — 전환 중이 아니다.
    (status.Ready(200, {"status": "ready", "runtime": {"admission": "activated"}}, ""), None, [], "ok"),
    (status.Ready(200, {"status": "ready", "runtime": {"admission": "blocked"}}, ""), None, [], "blocked"),
    (status.Ready(200, {"status": "ready", "runtime": {"admission": "normal"}}, ""), None,
     [("journal", "x")], "switching"),
    (status.Ready(503, {"status": "maintenance"}, ""), None, [], "maintenance"),
    (status.Ready(503, {"status": "not_ready"}, ""), None, [], "not_ready"),
    (status.Ready(None, None, "refused"), {names.TASK_SERVER: {"state": "Running"}}, [], "starting"),
    (status.Ready(None, None, "refused"), {names.TASK_SERVER: {"state": "Disabled"}}, [], "stopped"),
    (status.Ready(None, None, "refused"), {names.TASK_SERVER: {"state": "Missing"}}, [], "no_task"),
    (status.Ready(None, None, "refused"), None, [], "unknown"),
    (status.Ready(None, None, "refused"), None, [("request", "x")], "switching"),
    (status.Ready(None, None, "timeout"), None, [], "no_answer"),
])
def test_server_state_is_classified_without_guessing(ready, tasks, traces, expected):
    assert status.classify_server(ready, tasks, traces) == expected


HOLDER = textwrap.dedent("""
    import msvcrt, sys, time
    from pathlib import Path
    with open(sys.argv[1], 'a+b') as f:
        if f.tell() == 0:
            f.write(b'0'); f.flush()
        f.seek(0)
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        Path(sys.argv[2]).write_text('ready')
        time.sleep(float(sys.argv[3]))
""")


def test_update_traces_never_take_the_updater_lock(tmp_path):
    inst = make_inst(tmp_path)
    assert status.update_traces(inst) == []
    lock = inst.logs / names.GIT_UPDATE_LOCK
    ready = tmp_path / "held"
    script = tmp_path / "holder.py"
    script.write_text(HOLDER, encoding="utf-8")
    holder = subprocess.Popen([sys.executable, str(script), str(lock), str(ready), "5"])
    try:
        deadline = time.time() + 10
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.05)
        assert [kind for kind, _ in status.update_traces(inst)] == ["git"]
    finally:
        holder.kill()
        holder.wait()
    # Windows 는 죽은 프로세스의 바이트 잠금을 조금 늦게 푼다 — 풀린 뒤에는 흔적이 아니어야 한다.
    deadline = time.time() + 5
    while status.update_traces(inst) and time.time() < deadline:
        time.sleep(0.1)
    assert status.update_traces(inst) == []  # 잡혀 있지 않은 잠금 파일은 흔적이 아니다
    (inst.logs / names.UPDATE_REQUEST).write_text("{}", encoding="utf-8")
    (inst.logs / names.INSTALL_JOURNAL).write_text(json.dumps({"phase": "starting"}), encoding="utf-8")
    (inst.logs / names.PREPARE_RECORD).write_text(json.dumps({"status": "running"}), encoding="utf-8")
    assert sorted(kind for kind, _ in status.update_traces(inst)) == ["journal", "prepare", "request"]
    (inst.logs / names.UPDATE_REQUEST).unlink()
    (inst.logs / names.INSTALL_JOURNAL).write_text(json.dumps({"phase": "committed"}), encoding="utf-8")
    (inst.logs / names.PREPARE_RECORD).write_text(json.dumps({"status": "prepared"}), encoding="utf-8")
    assert status.update_traces(inst) == []
    (inst.logs / names.INSTALL_JOURNAL).write_text("{broken", encoding="utf-8")
    assert [kind for kind, _ in status.update_traces(inst)] == ["unknown"]


@pytest.mark.parametrize("name,body", [
    (names.PREPARE_RECORD, "[]"), (names.PREPARE_RECORD, "null"), (names.PREPARE_RECORD, "{}"),
    (names.PREPARE_RECORD, "{broken"), (names.PREPARE_RECORD, '{"status": "unrecognized"}'),
    (names.INSTALL_JOURNAL, "[]"), (names.INSTALL_JOURNAL, "{}"),
    (names.UPDATE_REQUEST, "{broken"),
])
def test_malformed_update_records_block_instead_of_reading_as_absent(tmp_path, name, body):
    inst = make_inst(tmp_path)
    (inst.logs / name).write_text(body, encoding="utf-8")
    assert status.update_traces(inst), f"{name}={body} 를 흔적 없음으로 봤다"


def test_running_code_reads_only_its_own_stage(tmp_path):
    inst = make_inst(tmp_path)
    build = "ab" * 16
    assert status.running_code(inst)["source"] == "unknown"
    (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": "legacy-source"}), encoding="utf-8")
    assert status.running_code(inst)["source"] == "legacy"
    stage = inst.logs / "server-stages" / build
    stage.mkdir(parents=True)
    (stage / "server-stage.json").write_text(json.dumps({"source_commit": "f" * 40}), encoding="utf-8")
    (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": build}), encoding="utf-8")
    assert status.running_code(inst) == {"source": "stage", "build_id": build, "commit": "f" * 40}
    # 'C:escape' 는 경로 결합에서 stage 밖(C 드라이브 현재 폴더)으로 바뀐다 — 형식 허용 목록으로 막는다.
    for bad in ("..\\..\\x", "C:escape", "abc123", build.upper(), 7):
        (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": bad}), encoding="utf-8")
        assert status.running_code(inst)["source"] == "unknown", bad


def test_run_outcome_links_only_the_one_run_that_appeared_after_the_job_started(tmp_path):
    inst = make_inst(tmp_path)
    old, new, other = "1" * 32, "2" * 32, "3" * 32
    (inst.logs / f"server-prepare-{old}.json").write_text(json.dumps({"status": "up_to_date"}), encoding="utf-8")
    before = status.prepare_runs(inst)  # 실행 직전에 이미 있던 것 — 아무리 가까운 시각이어도 잇지 않는다
    assert before == {old} and status.run_outcome(inst, before)["linked"] is False
    (inst.logs / f"server-prepare-{new}.json").write_text(json.dumps({"status": "prepared"}), encoding="utf-8")
    stage = inst.logs / "server-stages" / new
    stage.mkdir(parents=True)
    (stage / "server-stage.json").write_text(json.dumps({"source_commit": "c" * 40}), encoding="utf-8")
    outcome = status.run_outcome(inst, before)
    assert outcome["linked"] and outcome["run_id"] == new and outcome["commit"] == "c" * 40
    assert outcome["installed"] is False  # 아직 그 stage 로 돌지 않는다
    (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": new}), encoding="utf-8")
    assert status.run_outcome(inst, before)["installed"] is True
    (inst.logs / f"server-prepare-{new}.json").write_text(json.dumps({"status": "up_to_date"}), encoding="utf-8")
    latest = status.run_outcome(inst, before)
    assert latest["prepare"] == "up_to_date" and latest["commit"] == "" and latest["installed"] is False
    (inst.logs / f"server-prepare-{other}.json").write_text(json.dumps({"status": "prepared"}), encoding="utf-8")
    assert status.run_outcome(inst, before)["linked"] is False  # 둘이 새로 생겼으면 어느 것인지 모른다
    assert status.run_outcome(inst, None)["linked"] is False


def test_stage_paths_through_a_junction_are_not_read(tmp_path):
    inst = make_inst(tmp_path)
    build = "cd" * 16
    outside = tmp_path / "outside"
    (outside / build).mkdir(parents=True)
    (outside / build / "server-stage.json").write_text(json.dumps({"source_commit": "a" * 40}), encoding="utf-8")
    subprocess.run(["cmd", "/c", "mklink", "/J", str(inst.logs / "server-stages"), str(outside)],
                   check=True, capture_output=True)
    (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": build}), encoding="utf-8")
    assert status.running_code(inst)["source"] == "unknown"  # 상위 server-stages 가 연결 지점
    assert status.plain_child(inst.logs, "server-stages", build, "server-stage.json") is None


@pytest.mark.parametrize("ready,expected", [
    (status.Ready(200, {"status": "ready", "checks": {}, "runtime": {}}, ""), True),
    (status.Ready(503, {"status": "maintenance"}, ""), True),
    (status.Ready(503, {"status": "not_ready", "failed_checks": []}, ""), True),
    (status.Ready(404, {"detail": "Not Found"}, ""), False),
    (status.Ready(200, {"status": "ready"}, ""), False),
    (status.Ready(200, None, ""), False),
    (status.Ready(None, None, "refused"), False),
])
def test_only_an_mvhub_answer_confirms_the_address(ready, expected):
    assert status.is_mvhub(ready) is expected


# ---------- install ----------

def test_stage_copy_and_missing_pieces_are_reported(tmp_path):
    stage_root = tmp_path / "logs" / "server-stages" / "run1"
    stage_root.mkdir(parents=True)
    problems = install.resolve_installation(stage_root).problems
    assert "stage_copy" in problems and "not_git_clone" in problems and "missing_updater" in problems


def test_task_queries_are_parsed_and_matched(tmp_path):
    inst = make_inst(tmp_path)
    out = "\n".join([f"TASK\t{names.TASK_SERVER}\tRunning\tcmd.exe /c call \"{inst.root}\\task_launch.bat\" server",
                     f"TASK\t{names.TASK_WATCHDOG}\tReady\tcmd.exe /c call \"{inst.root}\\task_launch.bat\" watchdog",
                     f"TASK\t{names.TASK_BACKUP}\tMissing\t", "DONE"])
    tasks = install.task_states(fake_runner(default=(0, out)))
    assert tasks[names.TASK_SERVER]["state"] == "Running"
    assert install.server_task_matches(inst, tasks) == "match"
    other = {names.TASK_SERVER: {"state": "Ready", "action": 'cmd.exe /c call "E:\\Other\\task_launch.bat" server'}}
    assert install.server_task_matches(inst, other) == "other"
    assert install.server_task_matches(inst, {names.TASK_SERVER: {"state": "Missing", "action": ""}}) == "missing"
    assert install.task_states(fake_runner(default=(1, ""))) is None
    assert install.server_task_matches(inst, None) == "unknown"


ME = "S-1-5-21-1-2-3-1001"


def test_acl_offenders_flag_untrusted_writers_owners_and_links(tmp_path):
    inst = make_inst(tmp_path)
    root, bat, drive = inst.root, inst.root / "run_py.bat", inst.root.parent
    out = "\n".join([
        f"OWNER\to\t{root}\tS-1-5-32-544",
        f"ACE\to\t{root}\tS-1-5-18\t2032127\t0",
        f"ACE\to\t{root}\tS-1-5-32-544\t2032127\t0",
        f"ACE\to\t{root}\tS-1-5-32-545\t1179817\t0",          # 읽기·실행만
        f"ACE\to\t{root}\tS-1-5-11\t1245631\t1",              # Modify — 상속 전용이어도 아래 파일로 내려간다
        f"ACE\to\t{root}\tS-1-5-32-545\t268435456\t0",        # GENERIC_ALL
        f"ACE\to\t{bat}\tS-1-5-32-545\t2097154\t0",           # 이름은 읽기처럼 보여도 WriteData 비트가 있다
        f"OWNER\to\t{bat}\t{ME}",                             # 창을 연 관리자 자신이 소유해도 거절
        f"LINK\to\t{root / 'tools' / 'x'}",
        f"OWNER\tp\t{drive}\tS-1-5-18",
        f"ACE\tp\t{drive}\tS-1-5-11\t1245631\t1",             # 상위의 상속 전용 Modify 는 상위 자체엔 안 걸린다
        f"ACE\tp\t{drive}\tS-1-5-11\t4\t0",                   # 폴더 만들기(AppendData)로는 바꿔치기 못 한다
        f"ACE\tp\t{drive}\tS-1-5-32-545\t64\t0",              # DeleteChild 는 우리 폴더를 지우고 바꿀 수 있다
        "DONE"])
    offenders = install.acl_offenders([root, bat], [], fake_runner(default=(0, out)), [drive])
    assert offenders == [(str(root), "S-1-5-11", "쓰기 권한"), (str(root), "S-1-5-32-545", "쓰기 권한"),
                         (str(bat), "S-1-5-32-545", "쓰기 권한"), (str(bat), ME, "소유자"),
                         (str(root / "tools" / "x"), "-", "연결 지점"),
                         (str(drive), "S-1-5-32-545", "상위 폴더 바꿔치기 권한")]
    assert install.acl_offenders([root], [], fake_runner(default=(0, "partial"))) is None
    assert install.acl_offenders([root], [], fake_runner(default=(0, "DONE\nACE\to\tx\tS-1-5-11\t2\t0"))) is None  # DONE 이 끝이 아님
    assert install.acl_offenders([root], [], fake_runner(default=(1, "DONE"))) is None


def test_acl_script_runs_in_real_powershell(tmp_path):
    target = tmp_path / "x.py"
    target.write_text("x", encoding="utf-8")
    runner = lambda argv, timeout: install.run_command(argv, timeout)  # noqa: E731
    found = install.acl_offenders([target], [tmp_path], runner, [tmp_path.parent])
    assert found is not None  # 스크립트가 끝(DONE)까지 돌았다 — 값은 이 PC 권한에 따라 다르다
    assert install.acl_offenders([], [], runner, []) == []


@pytest.mark.parametrize("value", [
    "C:\\safe’ + (Write-Output INJECTED) + ’tail", "C:\\a'b'c", "C:\\$(Write-Output INJECTED)", "C:\\한글 폴더\\x",
    "C:\\a`b\"c‘d‛e",
])
def test_paths_reach_powershell_as_data_only(value):
    script = "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false\n" \
             f"foreach ($v in {install.ps_items([value, 'second'])}) {{ \"ITEM`t$v\" }}"
    done = subprocess.run([str(install.powershell_exe()), "-NoProfile", "-NonInteractive", "-Command", script],
                          capture_output=True, timeout=60)
    lines = done.stdout.decode("utf-8").splitlines()
    assert done.returncode == 0 and lines == [f"ITEM\t{value}", "ITEM\tsecond"], (lines, done.stderr)


def test_protected_targets_cover_launchers_and_runtimes(tmp_path):
    inst = make_inst(tmp_path)
    (inst.root / "backend").mkdir()
    (inst.root / "tools").mkdir()
    for name in ("run_py.bat", "task_launch.bat", "x.ps1", "readme.md"):
        (inst.root / name).write_text("x", encoding="utf-8")
    (inst.root / "backend" / "serve.py").write_text("x", encoding="utf-8")
    (inst.root / ".git" / "hooks").mkdir(parents=True)
    (inst.root / ".git" / "config").write_text("x", encoding="utf-8")
    (inst.logs / "server-verifier").mkdir()
    venv = tmp_path / "venv"
    (venv / "Scripts").mkdir(parents=True)
    (venv / "Scripts" / "python.exe").write_bytes(b"MZ")
    base = Path(sys._base_executable).parent
    (venv / "pyvenv.cfg").write_text(f"home = {base}\nversion = 3\n", encoding="utf-8")
    inst = make_inst(tmp_path, python=venv / "Scripts" / "python.exe")
    single, tree, parents = install.protected_targets(inst)
    for path in (inst.root, inst.root / "run_py.bat", inst.root / "task_launch.bat", inst.root / "x.ps1",
                 inst.root / "backend" / "serve.py", inst.root / ".git" / "config", venv, venv / "pyvenv.cfg",
                 inst.python, base / "python.exe"):  # venv 면 실제로 표준 라이브러리를 읽는 Python 까지
        assert path in single, path
    assert inst.root / "readme.md" not in single
    assert tree == [inst.root / "tools", inst.root / ".git" / "hooks", inst.logs / "server-verifier"]
    assert tmp_path in parents and inst.root.anchor in [str(p) for p in parents]  # 위 폴더 끝까지
    assert not set(parents) & set(single)


def test_protected_targets_include_every_folder_above_each_target(tmp_path, monkeypatch):
    git_root, node = tmp_path / "Git", tmp_path / "node"
    for path in (git_root / "cmd" / "git.exe", git_root / "mingw64" / "bin" / "git.exe", git_root / "etc" / "gitconfig",
                 git_root / "mingw64" / "etc" / "gitconfig", node / "node.exe", node / "node_modules" / "npm" / "x.js"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
    monkeypatch.setattr(install, "trusted_git", lambda: git_root / "cmd" / "git.exe")
    monkeypatch.setattr(install, "node_dir", lambda inst: node)
    single, _tree, parents = install.protected_targets(make_inst(tmp_path, python=None))
    for path in (git_root / "mingw64" / "bin" / "git.exe", git_root / "etc" / "gitconfig", node / "node_modules" / "npm"):
        assert path in single, path
    # 검사하는 실행 파일·설정이 들어 있는 중간 폴더 — 여기에 DeleteChild 가 있으면 안전한 파일도 바꿔치기된다.
    for path in (git_root / "mingw64", git_root / "mingw64" / "bin", git_root / "etc", git_root / "mingw64" / "etc",
                 node / "node_modules"):
        assert path in parents, path


def test_trusted_git_ignores_inherited_environment(tmp_path, monkeypatch):
    evil = tmp_path / "evil"
    (evil / "Git" / "cmd").mkdir(parents=True)
    (evil / "Git" / "cmd" / "git.exe").write_bytes(b"MZ")
    for key in ("PATH", "ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"):
        monkeypatch.setenv(key, str(evil))
    monkeypatch.setattr(install, "_hklm", lambda subkey, name: None)  # 레지스트리에 Git 이 없을 때도
    assert install.trusted_git() is None  # 환경변수가 가리키는 git 을 대신 고르지 않는다


def test_child_environment_is_rebuilt_not_inherited(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    evil = tmp_path / "evil"
    evil.mkdir()
    for key, value in (("PATH", str(evil)), ("PYEXE", str(evil / "python.exe")), ("ComSpec", str(evil / "cmd.exe")),
                       ("MVHUB_SERVER_VERIFICATION_PYTHON", str(evil)), ("CONTENT_HUB_DB", str(evil)),
                       ("SystemRoot", str(evil))):
        monkeypatch.setenv(key, value)
    env = install.child_env(inst)
    assert str(evil) not in env["PATH"] and str(evil) not in env["ComSpec"] and str(evil) not in env["SystemRoot"]
    assert env["ComSpec"].lower().endswith("system32\\cmd.exe")
    assert env["PYEXE"] == str(inst.python)  # run_py.bat 이 사용자 PATH 대신 검증된 Python 을 쓴다
    assert [k for k in env if k.startswith("MVHUB_SERVER")] == ['MVHUB_SERVER_TLS_DIR']
    assert env['MVHUB_SERVER_TLS_DIR'] == os.environ['MVHUB_SERVER_TLS_DIR']
    assert "CONTENT_HUB_DB" not in env


# ---------- actions ----------

def test_git_update_plan_refuses_until_every_condition_holds(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.plan_git_update(inst, "match", [], [], "a" * 40)
    assert isinstance(plan, actions.Plan)
    assert "실행 시점의 최신 origin/main" in plan.summary[0] and "aaaaaaaa" in plan.summary[1]
    for task_match in ("missing", "other", "unknown"):
        assert isinstance(actions.plan_git_update(inst, task_match, [], []), actions.Refusal)
    assert isinstance(actions.plan_git_update(inst, "match", [("git", "running")], []), actions.Refusal)
    # 권한은 막지 않고 알리기만 한다(Jay 결정 2026-10-23 — 기존 update_git.bat 처럼 단추만 누르면 진행).
    for offenders, word in ((None, "확인하지 못했습니다"), ([("p", "S-1-5-11", "쓰기 권한")], "S-1-5-11")):
        warned = actions.plan_git_update(inst, "match", [], offenders)
        assert isinstance(warned, actions.Plan) and word in warned.warnings[0]
        assert actions.Plan.from_json(warned.to_json()) == warned
    assert plan.warnings == ()
    staged = make_inst(tmp_path, problems=("stage_copy",))
    assert isinstance(actions.plan_git_update(staged, "match", [], []), actions.Refusal)
    # 확인한 커밋은 고정 대상이 아니다 — coordinator 가 실행 때 다시 고른다.
    later = actions.plan_git_update(inst, "match", [], [], "b" * 40)
    assert actions.same_target(plan, later)
    assert not actions.same_target(plan, actions.Plan("git-update", "E:\\Other", "server", "", ()))


def test_update_command_is_fixed(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.plan_git_update(inst, "match", [], [])
    argv = actions.command_for(plan, inst)
    assert argv[-5:] == ["-File", str(inst.root / "tools" / "run_update_git.ps1"), "-Root", str(inst.root), "-NoPause"]
    assert argv[0].lower().endswith("system32\\windowspowershell\\v1.0\\powershell.exe")
    with pytest.raises(ValueError):
        actions.command_for(actions.Plan("git-update", "E:\\Other", "server", "", ()), inst)


# ---------- jobs ----------

def _job(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.plan_git_update(inst, "match", [], [])
    job_id = jobs.new_job(inst, plan, fake_runner())
    return inst, plan, job_id


def test_job_runs_to_the_end_and_keeps_output_and_exit_code(tmp_path):
    inst, plan, job_id = _job(tmp_path)
    script = "import sys; print('[10:00:00] [1/6] 새 코드 받는 중'); print('[10:00:05] [3/6] CLI'); sys.exit(3)"
    code = jobs.run_job(inst, job_id, lambda: plan, command=[sys.executable, "-c", script],
                        env=dict(os.environ, PYTHONUTF8="1"))
    assert code == 3
    state = jobs.read_job(inst, job_id)
    assert state["status"] == "finished" and state["exit_code"] == 3 and state["result"] == "failed"
    lines, offset = jobs.read_output(inst, job_id)
    assert "[1/6] 새 코드 받는 중" in lines[0] and jobs.step_of(lines) == 3 and offset > 0


def test_job_refuses_when_target_changed_or_conditions_fail(tmp_path):
    inst, plan, job_id = _job(tmp_path)
    moved = actions.Plan("git-update", "E:\\Elsewhere", "server", "", ())
    assert jobs.run_job(inst, job_id, lambda: moved, command=[sys.executable, "-c", "print(1)"]) == 2
    assert jobs.read_job(inst, job_id)["status"] == "refused"
    assert not (jobs.job_dir(inst, job_id) / "output.log").exists()
    second = jobs.new_job(inst, plan, fake_runner())
    refusal = actions.Refusal(("업데이트 흔적",))
    assert jobs.run_job(inst, second, lambda: refusal, command=[sys.executable, "-c", "print(1)"]) == 2
    assert jobs.read_job(inst, second)["reasons"] == ["업데이트 흔적"]


def test_lost_runner_result_is_check_needed_not_guessed(tmp_path):
    inst, plan, job_id = _job(tmp_path)
    job = jobs.job_dir(inst, job_id)
    assert jobs.read_job(inst, job_id)["status"] == "starting"
    assert jobs.read_job(inst, job_id, now=time.time() + 3600)["status"] == "check_needed"
    jobs.write_json(job / "state.json", {"status": "running", "pid": 999999, "created": 1})
    assert jobs.read_job(inst, job_id)["status"] == "check_needed"
    me = {"status": "running", "pid": os.getpid(), "created": jobs.process_created(os.getpid())}
    jobs.write_json(job / "state.json", me)
    assert jobs.read_job(inst, job_id)["status"] == "running"
    jobs.write_json(job / "state.json", dict(me, created=12345))  # PID 재사용
    assert jobs.read_job(inst, job_id)["status"] == "check_needed"


def test_job_ids_and_folders_are_strict(tmp_path):
    inst = make_inst(tmp_path)
    for bad in ("", "../x", "A" * 32, "0" * 31):
        with pytest.raises(jobs.JobError):
            jobs.job_dir(inst, bad)
    target = tmp_path / "elsewhere"
    target.mkdir()
    subprocess.run(["cmd", "/c", "mklink", "/J", str(inst.logs / names.JOB_DIR), str(target)],
                   check=True, capture_output=True)
    with pytest.raises(jobs.JobError):
        jobs.ensure_jobs_root(inst, fake_runner())
    assert list(target.iterdir()) == []


def _icacls_calls(runner):
    return [call for call in runner.calls if "icacls" in str(call[0]).lower()]


def test_job_root_permissions_are_fixed_not_blocking(tmp_path):
    # 권한이 흐트러진 작업 폴더는 관리자인 창이 다시 잠그고 진행한다(멈추지 않는다).
    inst = make_inst(tmp_path)
    folder = inst.logs / names.JOB_DIR
    folder.mkdir()
    for weak in (f"ACE\to\t{folder}\tS-1-5-11\t1245631\t0\nDONE", f"OWNER\to\t{folder}\t{ME}\nDONE", "partial"):
        runner = fake_runner({"icacls": (0, "")}, default=(0, weak))
        assert jobs.ensure_jobs_root(inst, runner) == folder
        assert len(_icacls_calls(runner)) == 2  # 소유자 → 권한
    runner = fake_runner()
    assert jobs.ensure_jobs_root(inst, runner) == folder and _icacls_calls(runner) == []  # 깨끗하면 건드리지 않는다
    weak = f"OWNER\to\t{folder}\t{ME}\nDONE"
    failing = fake_runner({"icacls": (5, "")}, default=(0, weak))
    assert jobs.ensure_jobs_root(inst, failing) == folder and _icacls_calls(failing)  # 잠그기를 시도했고, 실패해도 진행
    fresh = make_inst(tmp_path / "fresh")
    failing = fake_runner({"icacls": (5, "")})
    assert jobs.ensure_jobs_root(fresh, failing) == jobs.jobs_root(fresh) and _icacls_calls(failing)  # 새 폴더도


def test_unreadable_job_records_are_repaired_then_read_again(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    answers = iter([None, ["a" * 32]])
    monkeypatch.setattr(jobs, "unresolved_jobs", lambda inst: next(answers))
    repaired = []
    monkeypatch.setattr(jobs, "ensure_jobs_root", lambda inst, runner, force: repaired.append(force))
    assert jobs.unresolved_jobs_or_repair(inst, fake_runner()) == ["a" * 32] and repaired == [True]
    monkeypatch.setattr(jobs, "unresolved_jobs", lambda inst: None)  # 잠가도 못 읽으면 기록을 모르니 거절 쪽(None)
    assert jobs.unresolved_jobs_or_repair(inst, fake_runner()) is None
    monkeypatch.setattr(jobs, "ensure_jobs_root",
                        lambda inst, runner, force: (_ for _ in ()).throw(jobs.JobError("x")))
    assert jobs.unresolved_jobs_or_repair(inst, fake_runner()) is None


def test_unreadable_job_folder_is_locked_even_without_foreign_writers(tmp_path, monkeypatch):
    # 남의 쓰기 권한은 없고(ACL 깨끗) 관리자 읽기 권한만 빠진 폴더 — 실제 ensure_jobs_root 로 잠근 뒤 다시 읽는다.
    inst = make_inst(tmp_path)
    jobs.jobs_root(inst).mkdir()
    runner = fake_runner({"icacls": (0, "")})  # 권한 검사 결과는 깨끗(DONE)
    monkeypatch.setattr(jobs, "unresolved_jobs", lambda inst: [] if _icacls_calls(runner) else None)
    assert jobs.unresolved_jobs_or_repair(inst, runner) == [] and len(_icacls_calls(runner)) == 2


def test_permission_check_failures_only_warn(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    monkeypatch.setattr(install, "protected_targets", lambda inst: (_ for _ in ()).throw(PermissionError(5, "denied")))
    assert install.untrusted_writers(inst, fake_runner()) is None  # 예외도 '확인하지 못했습니다' 알림으로
    plan = actions.plan_git_update(inst, "match", [], install.untrusted_writers(inst, fake_runner()))
    assert isinstance(plan, actions.Plan) and plan.warnings


def test_runner_does_not_scan_permissions_again(tmp_path, monkeypatch):
    from server_console import job_main
    inst = make_inst(tmp_path)
    monkeypatch.setattr(install, "default_runner", lambda inst: fake_runner())
    monkeypatch.setattr(install, "task_states", lambda runner: {})
    monkeypatch.setattr(install, "server_task_matches", lambda inst, tasks: "match")
    monkeypatch.setattr(install, "untrusted_writers", lambda inst, runner: pytest.fail("실행기가 권한을 다시 훑었다"))
    monkeypatch.setattr(status, "update_traces", lambda inst: [])
    assert isinstance(job_main.recompute(inst, "a" * 32), actions.Plan)


def test_new_job_root_gets_admin_owner(tmp_path):
    inst = make_inst(tmp_path)
    runner = fake_runner({"icacls": (0, "")})
    jobs.ensure_jobs_root(inst, runner)
    icacls = _icacls_calls(runner)
    assert icacls[0][-2:] == ["/setowner", "*S-1-5-32-544"] and "/inheritance:r" in icacls[1]


def test_unresolved_job_blocks_the_next_update_until_acknowledged(tmp_path):
    inst, plan, job_id = _job(tmp_path)
    assert jobs.unresolved_jobs(inst) == [job_id]  # 막 만든(실행기 시작 전) 작업
    assert jobs.unresolved_jobs(inst, exclude=job_id) == []  # 실행기는 제 작업을 빼고 본다
    refusal = actions.plan_git_update(inst, "match", [], [], unresolved_jobs=jobs.unresolved_jobs(inst))
    assert isinstance(refusal, actions.Refusal) and job_id[:8] in refusal.reasons[0]
    with pytest.raises(jobs.JobError):
        jobs.acknowledge(inst, job_id)  # 진행 중(시작 대기)인 작업은 확인 처리하지 않는다
    jobs.write_json(jobs.job_dir(inst, job_id) / "state.json", {"status": "running", "pid": 999999, "created": 1})
    assert jobs.read_job(inst, job_id)["status"] == "check_needed" and jobs.unresolved_jobs(inst) == [job_id]
    jobs.acknowledge(inst, job_id)
    assert jobs.read_job(inst, job_id)["acknowledged"] and jobs.unresolved_jobs(inst) == []
    second = jobs.new_job(inst, plan, fake_runner())
    jobs.write_json(jobs.job_dir(inst, second) / "state.json", {"status": "finished", "exit_code": 1, "pid": 1})
    assert jobs.unresolved_jobs(inst) == []  # 끝난 작업(실패 포함)은 결과가 남아 있으니 막지 않는다
    jobs.write_json(jobs.job_dir(inst, second) / "state.json", {"status": "runner_error", "pid": "x"})
    assert jobs.unresolved_jobs(inst) == [second]


@pytest.mark.parametrize("state", [{}, {"status": "finished"}, {"status": "finished", "exit_code": "0"},
                                   {"status": "weird"}, {"status": None}])
def test_malformed_job_state_is_check_needed(tmp_path, state):
    inst, _plan, job_id = _job(tmp_path)
    jobs.write_json(jobs.job_dir(inst, job_id) / "state.json", state)
    assert jobs.read_job(inst, job_id)["status"] == "check_needed"
    assert jobs.unresolved_jobs(inst) == [job_id]


def test_every_job_is_checked_and_unreadable_list_refuses(tmp_path):
    inst, plan, first = _job(tmp_path)
    for _ in range(25):  # 표시용 개수(5)·옛 상한(20)보다 많아도 오래된 미확인 작업을 놓치지 않는다
        newer = jobs.new_job(inst, plan, fake_runner())
        jobs.write_json(jobs.job_dir(inst, newer) / "state.json", {"status": "finished", "exit_code": 0})
    os.utime(jobs.job_dir(inst, first) / "request.json", (1, 1))
    assert jobs.unresolved_jobs(inst) == [first]
    broken = make_inst(tmp_path / "broken")
    (broken.logs / names.JOB_DIR).write_text("not a folder", encoding="utf-8")
    assert jobs.unresolved_jobs(broken) is None
    refusal = actions.plan_git_update(broken, "match", [], [], unresolved_jobs=None)
    assert isinstance(refusal, actions.Refusal) and "작업 기록" in refusal.reasons[0]


def test_job_records_what_it_installed(tmp_path):
    inst, plan, job_id = _job(tmp_path)
    seen = []

    def observe(prior):
        seen.append(prior)
        return {"linked": True, "commit": "d" * 40, "installed": True}
    jobs.run_job(inst, job_id, lambda: plan, command=[sys.executable, "-c", "pass"], before=lambda: {"x"},
                 observe=observe)
    state = jobs.read_job(inst, job_id)
    assert state["code_after"]["commit"] == "d" * 40 and seen == [{"x"}]
    second = jobs.new_job(inst, plan, fake_runner())
    jobs.run_job(inst, second, lambda: plan, command=[sys.executable, "-c", "pass"], before=lambda: 1 / 0,
                 observe=lambda prior: {"prior": prior} if prior is None else 1 / 0)
    state = jobs.read_job(inst, second)
    assert state["exit_code"] == 0 and state["code_after"] == {"prior": None}  # 못 쟀으면 잇지 않을 뿐
    third = jobs.new_job(inst, plan, fake_runner())
    jobs.run_job(inst, third, lambda: plan, command=[sys.executable, "-c", "pass"], observe=lambda _p: 1 / 0)
    assert jobs.read_job(inst, third)["exit_code"] == 0  # 관찰이 실패해도 결과는 남는다


def test_failed_job_does_not_claim_another_runs_prepare_record(tmp_path):
    # 내 실행이 잠금 충돌로 기록을 만들기 전에 실패하는 동안, 다른 실행이 준비 기록 하나를 만든 경우.
    inst, plan, job_id = _job(tmp_path)
    other = inst.logs / f"server-prepare-{'4' * 32}.json"
    script = f"import pathlib, sys; pathlib.Path(r'{other}').write_text('{{\"status\": \"prepared\"}}'); sys.exit(1)"
    code = jobs.run_job(inst, job_id, lambda: plan, command=[sys.executable, "-c", script],
                        before=lambda: status.prepare_runs(inst), observe=lambda prior: status.run_outcome(inst, prior))
    state = jobs.read_job(inst, job_id)
    assert code == 1 and other.exists() and state["code_after"]["linked"] is False


def test_output_reader_moves_past_a_long_line_without_newline(tmp_path):
    inst, _plan, job_id = _job(tmp_path)
    path = jobs.job_dir(inst, job_id) / "output.log"
    path.write_bytes(b"x" * 70_000)
    lines, offset = jobs.read_output(inst, job_id, 0, 64_000)
    assert offset == 64_000 and len(lines) == 1
    lines, offset = jobs.read_output(inst, job_id, offset, 64_000)
    assert lines == [] and offset == 64_000  # 끝나지 않은 짧은 꼬리는 기다린다
    with path.open("ab") as handle:
        handle.write(b"\n[2/6] next\n")
    lines, offset = jobs.read_output(inst, job_id, offset, 64_000)
    assert lines[-1] == "[2/6] next" and offset == path.stat().st_size
    with path.open("ab") as handle:
        handle.write("끝 줄".encode("utf-8"))  # 줄바꿈 없이 끝난 마지막 출력
    assert jobs.read_output(inst, job_id, offset, 64_000)[0] == []
    lines, end = jobs.read_output(inst, job_id, offset, 64_000, final=True)  # 작업이 끝났으면 내보낸다
    assert lines == ["끝 줄"] and end == path.stat().st_size


@pytest.mark.parametrize("codec", ["utf-8", "cp949"])
def test_long_line_is_not_cut_inside_a_korean_character(tmp_path, codec):
    inst, _plan, job_id = _job(tmp_path)
    path = jobs.job_dir(inst, job_id) / "output.log"
    path.write_bytes(("가" * 40_000).encode(codec))  # 줄바꿈 없음, 64KB 를 넘는다(CP949 8만·UTF-8 12만 바이트)
    lines, offset = jobs.read_output(inst, job_id, 0, 64_001)
    assert set(lines[0]) == {"가"} and offset < 64_001
    rest, _ = jobs.read_output(inst, job_id, offset, 64_001, final=True)
    assert set("".join(rest)) == {"가"}


SPAWNER = textwrap.dedent("""
    import sys, time
    sys.path.insert(0, sys.argv[1])
    from server_console import jobs
    child = [sys.executable, '-c', 'import time, pathlib, sys; time.sleep(3); pathlib.Path(sys.argv[1]).write_text("alive")',
             sys.argv[2]]
    print(jobs.spawn_detached(child, sys.argv[3], dict(__import__('os').environ)), flush=True)
    time.sleep(60)  # 창이 계속 떠 있다가 강제로 죽는 경우
""")


def test_detached_runner_outlives_a_killed_window_process(tmp_path):
    marker = tmp_path / "alive.txt"
    script = tmp_path / "spawner.py"
    script.write_text(SPAWNER, encoding="utf-8")
    parent = subprocess.Popen([sys.executable, str(script), str(TOOLS), str(marker), str(tmp_path)],
                              stdout=subprocess.PIPE, text=True)
    try:
        assert parent.stdout.readline().strip().isdigit()
        parent.kill()  # TerminateProcess — 창(부모)을 작업 관리자로 끝낸 것과 같다
        parent.wait(timeout=10)
        assert not marker.exists()
    finally:
        if parent.poll() is None:
            parent.kill()
    deadline = time.time() + 20
    while not marker.exists() and time.time() < deadline:
        time.sleep(0.1)
    assert marker.read_text() == "alive"


from test_git_update_admission import UpdaterFixture, fake_tool, updater  # noqa: E402,F401 — 같은 가짜 도구 틀


@pytest.mark.parametrize("mode,code,expected", [
    ("committed", "0", "완료: 서버가 최신 판으로 동작 중입니다."),
    ("prepare_failed", "1", "실패: 업데이트가 끝나지 않았습니다(종료 코드 1)"),
])
def test_job_runner_drives_the_real_updater_script(updater, mode, code, expected):
    # 실제 run_update_git.ps1 을 가짜 coordinator 와 돌린다. 가짜 도구가 환경변수로 끼워지므로 이 시험만
    # child_env 대신 틀의 환경을 쓴다(환경 재구성 자체는 test_child_environment_is_rebuilt_not_inherited).
    updater.holder()
    updater.env.update({"MVHUB_FAKE_PROGRESS": mode, "MVHUB_COORDINATOR_EXIT": code})
    data = updater.root / "backend" / "data"
    inst = install.Installation(root=updater.root, data_dir=data, log_dir=data / "logs",
                                content_db=data / "db" / "content_hub.db", port=8010, port_known=False,
                                python=Path(sys.executable), problems=())
    (inst.logs).mkdir(exist_ok=True)
    plan = actions.Plan("git-update", str(updater.root), "server", "", ())
    job_id = jobs.new_job(inst, plan, fake_runner())
    # 가짜 coordinator 는 이 파일에 단계 줄이 찍힌 뒤에야 다음 단계로 간다(바쁜 PC 에서 1단계를 건너뛰던 경합).
    updater.env["MVHUB_FAKE_OUTPUT"] = str(jobs.job_dir(inst, job_id) / "output.log")
    exit_code = jobs.run_job(inst, job_id, lambda: plan, command=actions.command_for(plan, inst), env=updater.env)
    assert exit_code == int(code)
    lines, _ = jobs.read_output(inst, job_id)
    text = "\n".join(lines)
    assert "[1/6]" in text and "[5/6]" in text and expected in text, text
    assert jobs.read_job(inst, job_id)["exit_code"] == int(code)
    assert "coordinator" in updater.trace()


def test_output_lines_decode_utf8_and_cp949():
    assert jobs.decode_line("한글 [2/6]".encode("utf-8")) == "한글 [2/6]"
    assert jobs.decode_line("새 코드 받는 중".encode("cp949")) == "새 코드 받는 중"


# ---------- Tk 시작 격리 ----------

PROFILE = "open(r'{marker}', 'w').write('ran')\n"


def test_tk_profile_files_are_not_executed(tmp_path):
    marker = tmp_path / "profile-ran.txt"
    home = tmp_path / "home"
    home.mkdir()
    for name in (".Tk.py", ".server_console.py", ".main.py", ".ui.py"):
        (home / name).write_text(PROFILE.format(marker=marker), encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PYTHON")}
    env["HOME"] = str(home)
    # -I(-E) 를 빼고 돌린다: 최신 tkinter 는 -E 일 때 readprofile 을 건너뛰지만(tkinter/__init__.py:2489),
    # 관리 창은 그 보장에 기대지 않고 readprofile 자체를 막는다 — 막힘을 -E 없이 확인한다.
    plain = "import tkinter; r = tkinter.Tk(); r.withdraw(); r.destroy()"
    subprocess.run([sys.executable, "-c", plain], env=env, cwd=home, check=True, timeout=60)
    assert marker.exists()  # 막지 않은 Tk 는 홈 폴더 파일을 실행한다 — 이 시험이 실제로 잡는지의 증거
    marker.unlink()
    guarded = f"import sys; sys.path.insert(0, r'{TOOLS}'); from server_console import ui; r = ui.ConsoleTk(); r.withdraw(); r.destroy()"
    subprocess.run([sys.executable, "-c", guarded], env=env, cwd=home, check=True, timeout=60)
    assert not marker.exists()


def test_console_check_runs_isolated(tmp_path):
    env = dict(os.environ, HOME=str(tmp_path), TCLLIBPATH=str(tmp_path))
    done = subprocess.run([sys.executable, "-I", "-B", str(TOOLS / "server_console" / "console.py"), "--check",
                           "--install-root", str(tmp_path)], env=env, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0 and "tk ok" in done.stdout, done.stderr
    assert f"code_root={ROOT}" in done.stdout


# ---------- 관리 창 전용 stage(2단계 ①) ----------

STAGE_FILES = ("tools/log_viewer.py", "tools/deploy_fence_check.py", "tools/server_tls.py")


def _install_tree(tmp_path: Path) -> Path:
    """가짜 설치 루트: 관리 창 코드 + 등록 Python + logs + git 저장소(커밋 하나)."""
    root = tmp_path / "root"
    for path in (TOOLS / "server_console").glob("*.py"):
        target = root / "tools" / "server_console" / path.name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(path.read_bytes())
    for rel in STAGE_FILES:
        (root / rel).write_bytes((ROOT / rel).read_bytes())
    (root / ".mvhub-runtime").mkdir()
    (root / ".mvhub-runtime" / "python.txt").write_text(sys.executable + "\n", encoding="utf-8")
    (root / "logs").mkdir()
    (root / ".gitignore").write_text("/logs/\n/.mvhub-runtime/\n", encoding="utf-8")
    _root_stubs(root)
    _git_commit(root, "init")
    return root


_RELEASE_STUB = textwrap.dedent("""
    class ReleaseUpdateError(RuntimeError): pass
    class ReleasePromoteError(ReleaseUpdateError): pass
    def list_packages(root): pass
    def release_overview(root): pass
    def package_manifest(file, root): pass
    def promote_candidate(expected, root): pass
    def deploy_package(expected, expect_published, expect_candidate, root): pass
    def install_source(root): pass
    def _release_lock(root): pass
    def _manifest_state(path): pass
    def _package_version(path): pass
""")
_RELOCATION_STUB = textwrap.dedent("""
    class RelocationReadError(RuntimeError): pass
    class AnnouncementMissing(RelocationReadError): pass
    class RelocationWriteError(RuntimeError): pass
    def parse_announcement(raw): pass
    def read_source_bytes(source): pass
    def publish_announcement(source, *, url, name, last_published_revision=0, timeout=8.0): pass
""")
_COPIER_STUB = textwrap.dedent("""
    STATUS_FILE = None
    def configured_target(): pass
    def target_id(value): pass
    def unc_format_error(value): pass
    def probe(value): pass
""")


def _root_stubs(root: Path, release_stub: str = _RELEASE_STUB) -> None:
    """가짜 설치 루트의 서버 함수(모양만) — 관리 도구 갱신의 시작 점검(selfcheck)이 이름·인자를 본다."""
    services = root / "backend" / "app" / "services"
    services.mkdir(parents=True, exist_ok=True)
    for path, text in ((root / "backend" / "app" / "__init__.py", ""), (services / "__init__.py", ""),
                       (services / "release_update.py", release_stub),
                       (services / "server_relocation.py", _RELOCATION_STUB),
                       (root / "tools" / "backup_replicate.py", _COPIER_STUB)):
        path.write_text(text, encoding="utf-8")


def _git_commit(root: Path, message: str) -> str:
    git = str(install.trusted_git() or "git")
    if not (root / ".git").exists():
        subprocess.run([git, "-C", str(root), "init", "-q"], check=True)
    subprocess.run([git, "-C", str(root), "add", "-A"], check=True)
    subprocess.run([git, "-C", str(root), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message],
                   check=True)
    return subprocess.run([git, "-C", str(root), "rev-parse", "HEAD"], check=True, capture_output=True,
                          text=True).stdout.strip()


def _stage_inst(root: Path) -> install.Installation:
    return install.Installation(root=root, data_dir=root / "backend" / "data", log_dir=root / "backend" / "data" / "logs",
                                content_db=root / "backend" / "data" / "db" / "content_hub.db", port=8010,
                                port_known=False, python=Path(sys.executable), problems=())


def _bootstrap_check(root: Path) -> subprocess.CompletedProcess:
    env = dict(os.environ, HOME=str(root), TCLLIBPATH=str(root))
    return subprocess.run([sys.executable, "-I", str(root / "tools" / "server_console" / "main.py"), "--check"],
                          env=env, capture_output=True, text=True, timeout=120)


def test_bootstrap_runs_the_verified_stage_and_falls_back_to_root(tmp_path):
    from server_console import console_stage, main as boot
    root = _install_tree(tmp_path)
    done = _bootstrap_check(root)
    assert done.returncode == 0 and f"code_root={root}" in done.stdout, done.stdout + done.stderr  # 포인터 없음 = 루트 판
    inst = _stage_inst(root)
    runner = console_stage.default_runner_for(inst)
    sha = subprocess.run([str(install.trusted_git()), "-C", str(root), "rev-parse", "HEAD"], capture_output=True,
                         text=True, check=True).stdout.strip()
    said = []
    stage = console_stage.build(inst, runner, sha, console_stage.check_with_python(inst, runner), said.append)
    assert stage == root / "logs" / "console-stages" / sha and said
    console_stage.publish(inst, sha)
    done = _bootstrap_check(root)
    assert done.returncode == 0 and f"code_root={stage}" in done.stdout, done.stdout + done.stderr
    assert not list(stage.rglob("__pycache__"))  # -B — 목록 밖 .pyc 를 남기지 않는다
    (stage / "tools" / "server_console" / "ui.py").write_text("raise SystemExit(9)\n", encoding="utf-8")  # 위조
    stage_found, note = boot.current_stage(root)
    assert stage_found is None and "확인 실패" in note
    done = _bootstrap_check(root)
    assert done.returncode == 0 and f"code_root={root}" in done.stdout  # 검증 실패 → 루트 판으로


def test_old_paths_first_hop_then_stage_code_includes_tls(tmp_path, monkeypatch):
    from server_console import console_stage, main as boot
    root = _install_tree(tmp_path)
    inst = _stage_inst(root)
    sha = subprocess.run(
        [str(install.trusted_git()), '-C', str(root), 'rev-parse', 'HEAD'],
        check=True, capture_output=True, text=True).stdout.strip()
    runner = console_stage.default_runner_for(inst)
    with monkeypatch.context() as old:
        old.setattr(console_stage, 'PATHS', ('tools/server_console', 'tools/log_viewer.py',
                                            'tools/deploy_fence_check.py'))
        stage = console_stage.build(inst, runner, sha, console_stage.check_with_python(inst, runner), lambda s: None)
        console_stage.publish(inst, sha)
    assert not (stage / 'tools/server_tls.py').exists()
    done = _bootstrap_check(root)
    assert done.returncode == 0 and f'code_root={stage}' in done.stdout, done.stdout + done.stderr
    (root / 'next.txt').write_text('next main commit')
    next_sha = _git_commit(root, 'next hop')
    script = textwrap.dedent('''
        import sys
        from pathlib import Path
        sys.path.insert(0, sys.argv[1])
        from server_console import console_stage, install, server_api
        assert install.server_tls is None
        root = Path(sys.argv[2])
        install.configure(root)
        inst = install.resolve_installation()
        runner = console_stage.default_runner_for(inst)
        stage = console_stage.build(inst, runner, sys.argv[3], console_stage.check_with_python(inst, runner), print)
        assert (stage / 'tools/server_tls.py').is_file()
        console_stage.publish(inst, sys.argv[3])
        # Installing root tools on sys.path must not change the missing-module decision.
        sys.path.insert(0, str(root / 'tools'))
        assert install.tls_transport(False)[0] == 'http'
        assert install.server_tls is None
        (Path(sys.argv[4]) / 'server.pem').write_text('appeared')
        try:
            server_api.call({'port': 1}, 'POST', '/api/auth/login', body={'password': 'must-not-send'})
        except server_api.ServerError:
            pass
        else:
            raise AssertionError('sent credentials')
    ''')
    done = subprocess.run([sys.executable, '-I', '-B', '-c', script, str(stage / 'tools'), str(root),
                           next_sha, os.environ['MVHUB_SERVER_TLS_DIR']], capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stdout + done.stderr
    next_stage, note = boot.current_stage(root)
    assert next_stage == root / 'logs/console-stages' / next_sha and not note
    assert (next_stage / 'tools/server_tls.py').is_file()
    done = _bootstrap_check(root)
    assert done.returncode == 0 and f'code_root={next_stage}' in done.stdout, done.stdout + done.stderr


def test_console_rejects_tls_loaded_outside_code_root(tmp_path):
    root = _install_tree(tmp_path)
    script = textwrap.dedent('''
        import importlib.util
        import sys
        import types
        from pathlib import Path
        spec = importlib.util.spec_from_file_location('console_entry', sys.argv[1])
        console = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(console)
        sys.modules['server_tls'] = types.SimpleNamespace(
            __file__=sys.argv[2], TLSConfigError=ValueError)
        raise SystemExit(console.main(['--install-root', sys.argv[3], '--check']))
    ''')
    done = subprocess.run([sys.executable, '-I', '-B', '-c', script,
                           str(root / 'tools/server_console/console.py'), str(tmp_path / 'outside/server_tls.py'),
                           str(root)], capture_output=True, text=True, timeout=120)
    assert done.returncode == 3 and 'server_tls' in done.stderr, done.stdout + done.stderr


def test_tools_update_refuses_a_console_the_root_functions_cannot_serve(tmp_path):
    """새 관리 창이 부르는 루트 함수·인자가 이 서버 루트에 없으면 게시하지 않는다(설계 3판 (5) — Codex 리뷰 P2)."""
    from server_console import console_stage
    root = _install_tree(tmp_path)
    _root_stubs(root, _RELEASE_STUB.replace("expect_published, expect_candidate, root", "expect_published, root"))
    sha = _git_commit(root, "old root")
    inst = _stage_inst(root)
    runner = console_stage.default_runner_for(inst)
    with pytest.raises(console_stage.StageError, match=r"deploy_package\(인자 4개\)"):
        console_stage.build(inst, runner, sha, console_stage.check_with_python(inst, runner), lambda _s: None)
    assert not (root / "logs" / "console-stages" / sha).exists()
    assert not [p for p in (root / "logs").iterdir() if p.name.startswith(".check-")]  # 점검용 임시 폴더는 지웠다


@pytest.mark.parametrize("old,new", [
    ("expect_published, expect_candidate, root", "expect_published, expect_candidate, *, root"),  # 이름은 있지만 키워드 전용
    ("expect_published, expect_candidate, root", "expect_published, expect_candidate, root, force"),  # 필수 인자가 늘었다
    ("class ReleasePromoteError(ReleaseUpdateError): pass", "ReleasePromoteError = 1"),             # 예외가 아니다
])
def test_selfcheck_binds_the_real_call_shape(old, new):
    """인자 이름만이 아니라 관리 창이 실제로 부르는 모양(위치·키워드·필수 인자)으로 부를 수 있어야 한다(Codex 재검토 P2)."""
    import types
    from server_console import release_helper

    def stub(text: str) -> types.SimpleNamespace:
        namespace: dict = {}
        exec(text, namespace)  # noqa: S102 — 시험용 가짜 모듈
        return types.SimpleNamespace(**{k: v for k, v in namespace.items() if not k.startswith("__")})
    relocation = stub(_RELOCATION_STUB)
    bad = {"release_update": stub(_RELEASE_STUB.replace(old, new)), "server_relocation": relocation}
    assert release_helper.missing_parts(bad, release_helper.NEEDS)
    good = {"release_update": stub(_RELEASE_STUB), "server_relocation": relocation}
    assert release_helper.missing_parts(good, release_helper.NEEDS) == []


def test_reused_stage_is_checked_again_against_the_current_root(tmp_path):
    """같은 커밋의 stage 를 다시 쓸 때도 지금 루트와의 시작 점검을 다시 한다(Codex 재검토 P2)."""
    from server_console import console_stage
    root = _install_tree(tmp_path)
    inst = _stage_inst(root)
    runner = console_stage.default_runner_for(inst)
    sha = subprocess.run([str(install.trusted_git()), "-C", str(root), "rev-parse", "HEAD"], capture_output=True,
                         text=True, check=True).stdout.strip()
    check = console_stage.check_with_python(inst, runner)
    stage = console_stage.build(inst, runner, sha, check, lambda _s: None)
    _root_stubs(root, _RELEASE_STUB.replace("def install_source(root)", "def install_source(root, mode)"))
    with pytest.raises(console_stage.StageError, match="install_source"):
        console_stage.build(inst, runner, sha, check, lambda _s: None)
    assert stage.exists()  # 지우지 않고 쓰지 않는다(포인터 게시 전에 멈춤)


def _good_stage(tmp_path: Path) -> tuple[Path, str]:
    from server_console import console_stage
    root = _install_tree(tmp_path)
    inst = _stage_inst(root)
    runner = console_stage.default_runner_for(inst)
    sha = subprocess.run([str(install.trusted_git()), "-C", str(root), "rev-parse", "HEAD"], capture_output=True,
                         text=True, check=True).stdout.strip()
    stage = console_stage.build(inst, runner, sha, lambda _p: None, lambda _s: None)
    return stage, sha


@pytest.mark.parametrize("tamper", ["extra", "pycache", "bytes", "missing", "manifest_dotdot", "manifest_dup"])
def test_stage_verification_rejects_tampering(tmp_path, tamper):
    from server_console import main as boot
    stage, sha = _good_stage(tmp_path)
    boot.verify_stage_dir(stage, sha)
    manifest = stage / boot.MANIFEST
    value = json.loads(manifest.read_text(encoding="utf-8"))
    if tamper == "extra":
        (stage / "tools" / "evil.py").write_text("x", encoding="utf-8")
    elif tamper == "pycache":
        (stage / "tools" / "server_console" / "__pycache__").mkdir()
    elif tamper == "bytes":
        (stage / "tools" / "log_viewer.py").write_bytes(b"# changed\n")
    elif tamper == "missing":
        (stage / "tools" / "deploy_fence_check.py").unlink()
    elif tamper == "manifest_dotdot":
        value["files"][0]["path"] = "../outside.py"
        manifest.write_text(json.dumps(value), encoding="utf-8")
    elif tamper == "manifest_dup":
        value["files"].append(dict(value["files"][0], path=value["files"][0]["path"].upper()))
        manifest.write_text(json.dumps(value), encoding="utf-8")
    with pytest.raises(boot.StageError):
        boot.verify_stage_dir(stage, sha)


def test_pointer_must_match_the_manifest_and_stage_path(tmp_path):
    from server_console import console_stage, main as boot
    stage, sha = _good_stage(tmp_path)
    root = stage.parents[2]
    inst = _stage_inst(root)
    assert boot.current_stage(root) == (None, "")  # 포인터 없음 = 정상(루트 판)
    pointer = console_stage.publish(inst, sha)
    assert boot.current_stage(root) == (stage, "")
    pointer_path = root / "logs" / boot.POINTER
    for bad in (dict(pointer, manifest_sha256="0" * 64), dict(pointer, path=f"elsewhere/{sha}"), dict(pointer, sha="x")):
        pointer_path.write_text(json.dumps(bad), encoding="utf-8")
        found, note = boot.current_stage(root)
        assert found is None and "확인 실패" in note
    pointer_path.write_text(json.dumps(pointer), encoding="utf-8")
    outside = tmp_path / "outside-stages"
    (root / "logs" / boot.STAGES).rename(outside)
    subprocess.run(["cmd", "/c", "mklink", "/J", str(root / "logs" / boot.STAGES), str(outside)],
                   check=True, capture_output=True)
    found, note = boot.current_stage(root)
    assert found is None and "연결 지점" in note  # console-stages 가 다른 곳을 가리키면 쓰지 않는다


def test_export_ignored_file_makes_the_stage_build_fail(tmp_path):
    from server_console import console_stage
    root = _install_tree(tmp_path)
    (root / ".gitattributes").write_text("tools/log_viewer.py export-ignore\n", encoding="utf-8")
    sha = _git_commit(root, "ignore one")
    inst = _stage_inst(root)
    with pytest.raises(console_stage.StageError):
        console_stage.build(inst, console_stage.default_runner_for(inst), sha, lambda _p: None, lambda _s: None)
    assert not [p for p in (root / "logs" / "console-stages").iterdir() if not p.name.startswith(".tmp-")]


def test_rollback_and_prune_keep_the_stages_in_use(tmp_path):
    from server_console import console_stage
    stage_a, sha_a = _good_stage(tmp_path)
    root = stage_a.parents[2]
    inst = _stage_inst(root)
    (root / "tools" / "server_console" / "names.py").write_text(
        (root / "tools" / "server_console" / "names.py").read_text(encoding="utf-8") + "\n# b\n", encoding="utf-8")
    sha_b = _git_commit(root, "b")
    console_stage.build(inst, console_stage.default_runner_for(inst), sha_b, lambda _p: None, lambda _s: None)
    console_stage.publish(inst, sha_a)
    pointer = console_stage.publish(inst, sha_b)
    assert pointer["previous"] == sha_a
    with pytest.raises(console_stage.StageError):
        console_stage.rollback_work(inst, "f" * 40, sha_a, lambda _s: None)  # 확인한 포인터와 다르면 거절
    code, extra = console_stage.rollback_work(inst, sha_b, sha_a, lambda _s: None)
    assert code == 0 and console_stage.read_pointer(root)["sha"] == sha_a and extra["previous_sha"] == sha_b
    stages = root / "logs" / "console-stages"
    olds = []
    for index in range(5):  # 오래된 stage 5개 + 그중 하나는 미해결 작업이 쓰는 중
        old = stages / (f"{index}" * 40)
        old.mkdir()
        os.utime(old, (1000 + index, 1000 + index))
        olds.append(old)
    keep = console_stage.in_use(inst, [str(olds[0])])
    removed = console_stage.prune(inst, keep, lambda _s: None)
    assert olds[0].exists() and (stages / sha_a).exists() and (stages / sha_b).exists()  # 쓰는 중·지금·직전
    assert olds[4].exists()  # 최근 3개(지금·직전·그다음)는 늘 남긴다
    assert set(removed) == {old.name for old in olds[1:4]}


def test_tools_update_takes_the_git_update_lock_and_rechecks(tmp_path, monkeypatch):
    from server_console import console_stage
    stage_a, sha_a = _good_stage(tmp_path)
    root = stage_a.parents[2]
    inst = _stage_inst(root)
    with pytest.raises(console_stage.StageError, match="시작하지 않음"):
        console_stage.update_work(inst, lambda a, t: (0, ""), lambda: ["업데이트 흔적"], lambda: [], lambda _s: None)
    ready, script = tmp_path / "held", tmp_path / "holder.py"
    script.write_text(HOLDER, encoding="utf-8")
    holder = subprocess.Popen([sys.executable, str(script), str(root / "logs" / names.GIT_UPDATE_LOCK), str(ready), "5"])
    try:
        deadline = time.time() + 10
        while not ready.exists() and time.time() < deadline:
            time.sleep(0.05)
        with pytest.raises(console_stage.StageError, match="다른 업데이트"):
            console_stage.update_work(inst, lambda a, t: (0, ""), lambda: [], lambda: [], lambda _s: None)
    finally:
        holder.kill()
        holder.wait()
    deadline = time.time() + 5
    monkeypatch.setattr(console_stage, "latest_main", lambda inst, runner: sha_a)
    while True:
        try:
            code, extra = console_stage.update_work(inst, console_stage.default_runner_for(inst), lambda: [],
                                                    lambda: [], lambda _s: None)
            break
        except console_stage.StageError:
            if time.time() > deadline:  # Windows 는 죽은 프로세스의 잠금을 조금 늦게 푼다
                raise
            time.sleep(0.2)
    assert code == 0 and extra["console_sha"] == sha_a and console_stage.read_pointer(root)["sha"] == sha_a


def test_runner_starts_from_the_code_root_with_the_install_root(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    seen = {}
    monkeypatch.setattr(jobs, "spawn_detached",
                        lambda argv, cwd, env, secret=None: seen.update(argv=argv, cwd=cwd, env=env, secret=secret) or 1)
    jobs.launch_runner(inst, "a" * 32)
    assert seen["secret"] is None  # 인증이 필요 없는 작업에는 파이프도 열지 않는다
    argv = seen["argv"]
    assert argv[1:3] == ["-I", "-B"] and Path(argv[3]) == install.CODE_ROOT / "tools" / "server_console" / "job_main.py"
    assert argv[4:] == ["--install-root", str(inst.root), "a" * 32] and seen["cwd"] == str(inst.root)
    assert seen["env"]["PYTHONDONTWRITEBYTECODE"] == "1"


def test_console_plans_compare_their_targets(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.plan_tools_update(inst, [], [])
    assert isinstance(plan, actions.Plan) and plan.kind == "tools-update"
    assert isinstance(actions.plan_tools_update(inst, [], ["a" * 32]), actions.Refusal)
    assert isinstance(actions.plan_console_rollback(inst, None, []), actions.Refusal)
    pointer = {"sha": "b" * 40, "previous": "a" * 40}
    rollback = actions.plan_console_rollback(inst, pointer, [])
    assert rollback.params == {"from_sha": "b" * 40, "to_sha": "a" * 40}
    assert actions.Plan.from_json(rollback.to_json()) == rollback
    moved = actions.plan_console_rollback(inst, dict(pointer, sha="c" * 40), [])
    assert not actions.same_target(rollback, moved)  # 그새 포인터가 바뀌면 실행기가 거절


@pytest.mark.parametrize("state,expected", [
    ({"status": "finished", "kind": "tools-update", "exit_code": 0, "console_sha": "c" * 40}, "다시 열기"),
    ({"status": "finished", "kind": "tools-update", "exit_code": 1}, "관리 창은 그대로"),
    ({"status": "finished", "kind": "console-rollback", "exit_code": 0, "console_sha": "d" * 40}, "다시 열기"),
])
def test_console_job_result_text(state, expected):
    from server_console import ui
    assert expected in ui.job_result_text(state)[0]


# ---------- 구조 경계 ----------

def _imported_tool_modules(path: Path, seen: set[Path]) -> set[Path]:
    if path in seen or not path.is_file():
        return seen
    seen.add(path)
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8-sig"))):
        names_ = []
        if isinstance(node, ast.Import):
            names_ = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module:
            names_ = [node.module]
        for name in names_:
            assert not name.startswith("server_console"), f"{path.name} imports {name}"
            _imported_tool_modules(TOOLS / (name.split(".")[0] + ".py"), seen)
    return seen


def test_server_runtime_code_never_imports_the_console():
    tools_list = ast.literal_eval(next(
        node.value for node in ast.walk(ast.parse((TOOLS / "qualify_release_artifact.py").read_text(encoding="utf-8")))
        if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == "TOOLS" for t in node.targets)))
    roots = [TOOLS / "server_supervisor.py", TOOLS / "server_activation.py", TOOLS / "server_release_update.py",
             *[ROOT / rel for rel in tools_list]]
    seen: set[Path] = set()
    for path in roots:
        assert path.is_file(), path
        _imported_tool_modules(path, seen)
    assert len(seen) >= len(roots)


def test_product_code_never_imports_the_console():
    # 위 시험은 stage 자격 도구의 import 사슬, 이것은 서버 코드·도구 전부를 훑는다(간접 import 포함).
    files = [*(ROOT / "backend" / "app").rglob("*.py"), *(ROOT / "backend").glob("*.py"),
             *[p for p in TOOLS.rglob("*.py") if "server_console" not in p.parts]]
    assert len(files) > 50
    for path in files:
        # Interactive certificate administration reuses console trust/admin helpers; product code cannot import it.
        if path == TOOLS / 'server_tls_cert.py':
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8-sig"))):
            mods = [a.name for a in node.names] if isinstance(node, ast.Import) else \
                [node.module or "", *[f"{node.module}.{a.name}" for a in node.names]] \
                if isinstance(node, ast.ImportFrom) else []  # from tools import server_console 도
            assert not any("server_console" in m or "server_tls_cert" in m for m in mods), path


def test_import_scan_catches_aliases():
    tree = ast.parse("from tools import server_console as sc\n")
    node = tree.body[0]
    assert any("server_console" in m for m in [node.module, *[f"{node.module}.{a.name}" for a in node.names]])


def test_launcher_is_ascii_and_uses_only_the_verified_python():
    raw = (ROOT / "MV_console.bat").read_bytes()
    assert all(byte < 128 for byte in raw) and b"\r\n" in raw
    text = raw.decode("ascii")
    assert ".mvhub-runtime\\python.txt" in text and "-I " in text and "--check" in text
    assert "run_py.bat" not in text and "where python" not in text.lower()
    # 승격은 검증된 Python 이 직접 — 상속 환경(PATH·SystemRoot)으로 찾는 powershell 을 거치지 않는다.
    assert "--launch" in text and "powershell" not in text.lower() and "%systemroot%" not in text.lower()
    # -I 여도 __PYVENV_LAUNCHER__ 는 sys.executable 을 바꾼다 — 첫 Python 실행 전에 지운다.
    assert text.index('set "__PYVENV_LAUNCHER__="') < text.index('"%PYEXE%"')


def _console_main():
    import importlib.util
    spec = importlib.util.spec_from_file_location("server_console_main", TOOLS / "server_console" / "main.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # 진입점 모듈(패키지 밖에서 -I 로 실행되는 파일)
    return module


def test_launch_asks_for_approval_only_when_not_admin(tmp_path, monkeypatch):
    console_main = _console_main()
    registered = Path(sys._base_executable)
    monkeypatch.setattr(sys, "executable", r"C:\Windows\System32\notepad.exe")  # __PYVENV_LAUNCHER__ 로 오염된 경우
    calls = []

    def shell(verb, file, params, directory):
        calls.append((verb, file, params, directory))
        return 42
    assert console_main.launch(shell, lambda: False, registered) == 0
    assert console_main.launch(shell, lambda: True, registered) == 0
    assert [c[0] for c in calls] == ["runas", "open"]
    verb, file, params, directory = calls[0]
    assert Path(file).parent == registered.parent and "notepad" not in file.lower() and params.startswith("-I ")
    assert str(TOOLS / "server_console" / "main.py") in params and directory == str(ROOT)
    assert console_main.launch(lambda *a: 5, lambda: False, registered) == 1  # 승인 거절(ERROR_ACCESS_DENIED)
    calls.clear()
    with monkeypatch.context() as patch:  # 인자 없이 부를 때도 등록 기록을 쓴다
        patch.setattr(console_main, "registered_python", lambda: registered)
        assert console_main.launch(shell, lambda: False) == 0 and Path(calls[0][1]).parent == registered.parent
    # 기본값은 sys.executable 이 아니라 등록 기록의 Python 이다.
    runtime = tmp_path / ".mvhub-runtime"
    runtime.mkdir()
    (runtime / "python.txt").write_text(f"{registered}\n", encoding="utf-8")
    assert console_main.registered_python(tmp_path) == registered
    (runtime / "python.txt").write_text("relative\\python.exe\n", encoding="utf-8")
    assert console_main.registered_python(tmp_path) is None


# ---------- 화면(메시지 처리) ----------

def _app(tmp_path, monkeypatch):
    from server_console import ui
    errors: list[str] = []
    monkeypatch.setattr(ui, "_log_ui_error", errors.append)
    root = ui.ConsoleTk()
    root.withdraw()
    return ui, root, ui.App(root, make_inst(tmp_path), autostart=False), errors


def _status(snapshot):
    return status.Status(observed_at=time.time(), ready=status.Ready(200, {"status": "ready"}, ""), server="ok",
                         code={}, traces=[], snapshot_state="ok", snapshot=snapshot, snapshot_age=1.0, rate=None,
                         intake={"paused": False, "active_generation_total": "?"}, intake_error="")


def test_ui_shows_malformed_snapshot_as_unknown_and_keeps_draining(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        bad = {"snapshot": {"agents": {"connected_accounts": "x"}, "requests": [], "websocket": None,
                            "operations": {"databases": {"ready": "?"}, "backups": {"set_count": None}}}}
        app._handle(("status", _status(bad)))
        assert {k: app.cards[k][0].cget("text") for k in ("accounts", "requests", "db", "backup")} == \
            dict.fromkeys(("accounts", "requests", "db", "backup"), "확인 불가")
        app._handle(("status", _status({"snapshot": "not a dict"})))
        app._handle = lambda item: 1 / 0  # 메시지 처리 하나가 깨져도
        app.queue.put(("status", _status(bad)))
        pending = lambda: set(root.tk.splitlist(root.tk.call("after", "info")))  # noqa: E731
        before = pending()
        app._drain()
        assert pending() - before and errors  # 다음 비우기는 예약되고 오류는 남는다
    finally:
        root.destroy()


def test_ui_finishes_each_job_once_and_holds_lost_results(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        old, lost = "a" * 32, "b" * 32
        app.job_id, app.busy = old, True
        view = app.job_view
        app._show_job(view, [], {"status": "finished", "exit_code": 0})
        assert app.busy is False
        app.busy = True  # 다음 요청을 확인하는 중에
        app._show_job(view, [], {"status": "finished", "exit_code": 0})  # 이전 작업의 같은 알림이 또 와도
        assert app.busy is True
        app._handle(("job_started", lost))
        app._show_job(view, ["stale"], {"status": "check_needed"})  # 바꾸기 전 보기의 알림은 버린다
        assert "stale" not in app.job_text.get("1.0", "end") and not app.ack_button.winfo_manager()
        app._show_job(app.job_view, [], {"status": "check_needed"})
        assert str(app.start_button.cget("state")) == "disabled" and app.ack_button.winfo_manager() == "pack"
        app._on_plan(actions.Refusal(("이전 작업 확인 필요",)))
        assert str(app.start_button.cget("state")) == "disabled"  # 결과 확인 전에는 다시 켜지 않는다
        app._show_job(app.job_view, ["[3/6] x", "[2/6] y"], {"status": "check_needed"})
        assert app.job_step == 3
    finally:
        root.destroy()


def test_ui_draws_at_most_its_budget_per_tick(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        many = [logs.LogLine(frozenset({"all"}), f"line {i}", "INFO") for i in range(ui.DRAIN_LINES * 3 + 5)]
        app.queue.put(("logs", many))
        app._drain()
        drawn = lambda: int(app.texts["all"].index("end-1c").split(".")[0]) - 1  # noqa: E731
        assert drawn() == ui.DRAIN_LINES and app.backlog  # 나머지는 다음 차례로
        app._drain()
        assert drawn() == ui.MAX_LINES_PER_TAB  # 위젯 상한에서 앞부분을 지운다
        while app.backlog:
            app._drain()
        job = "c" * 32
        app._handle(("job_started", job))
        lines = [f"[1/6] out {i}" for i in range(ui.DRAIN_LINES + 10)]
        app.queue.put(("job", app.job_view, lines, {"status": "finished", "exit_code": 0}))
        app._drain()
        assert app.job_closed != job  # 끝 처리는 줄을 다 그린 마지막 조각에서
        app._drain()
        assert app.job_closed == job and "out 3009" in app.job_text.get("1.0", "end")
    finally:
        root.destroy()


def test_ui_start_failure_and_blocking_job_can_be_acknowledged(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        plan = actions.plan_git_update(app.inst, "match", [], [])
        monkeypatch.setattr(jobs, "launch_runner", lambda inst, job_id, token=None: 1 / 0)
        monkeypatch.setattr(jobs, "ensure_jobs_root", lambda inst, runner: jobs.jobs_root(inst).mkdir(
            exist_ok=True) or jobs.jobs_root(inst))
        app._start_worker(plan)  # 실행기를 못 띄워도
        item = app.queue.get_nowait()
        assert item[0] == "job_started"  # 만든 작업을 화면이 따라가고
        app._handle(item)
        state = jobs.read_job(app.inst, app.job_id)
        assert state["status"] == "runner_error"  # 기록이 남아 '결과 확인 필요'가 된다
        app._show_job(app.job_view, [], state)
        assert app.ack_button.winfo_manager() == "pack"
        # 다른 작업을 보고 있어도, 막고 있는 작업으로 옮겨 [확인했음]을 누를 수 있다.
        blocking = app.job_id
        app._handle(("job_started", "d" * 32))
        for name, value in (("task_states", lambda runner: {}), ("server_task_matches", lambda inst, tasks: "match"),
                            ("untrusted_writers", lambda inst, runner: [])):
            monkeypatch.setattr(install, name, value)
        monkeypatch.setattr(status, "update_traces", lambda inst: [])
        monkeypatch.setattr(actions, "reference_main", lambda inst, runner: pytest.fail("거절될 때 Git 을 실행했다"))
        app._plan_worker()
        selected = app.queue.get_nowait()
        assert selected == ("job_select", blocking) and isinstance(app.queue.get_nowait()[1], actions.Refusal)
        app._handle(selected)
        assert app.job_id == blocking
        monkeypatch.setattr(ui.messagebox, "askokcancel", lambda *a, **k: True)
        app.acknowledge()
        assert jobs.unresolved_jobs(app.inst) == [] and str(app.start_button.cget("state")) == "normal"
    finally:
        root.destroy()


def test_git_is_not_run_when_refused_and_permissions_only_warn(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        for name, value in (("task_states", lambda runner: {}), ("server_task_matches", lambda inst, tasks: "match"),
                            ("untrusted_writers", lambda inst, runner: [("git.exe", "S-1-5-11", "쓰기 권한")])):
            monkeypatch.setattr(install, name, value)
        monkeypatch.setattr(status, "update_traces", lambda inst: [("git", "다른 업데이트 중")])
        monkeypatch.setattr(actions, "reference_main", lambda inst, runner: pytest.fail("거절될 때 Git 을 실행했다"))
        app._plan_worker()
        assert isinstance(app.queue.get_nowait()[1], actions.Refusal)
        monkeypatch.setattr(status, "update_traces", lambda inst: [])
        monkeypatch.setattr(actions, "reference_main", lambda inst, runner: "e" * 40)
        monkeypatch.setattr(ui.messagebox, "askokcancel", lambda *a, **k: False)
        app._plan_worker()
        plan = app.queue.get_nowait()[1]
        assert isinstance(plan, actions.Plan) and "eeeeeeee" in plan.summary[1]  # 권한 문제가 있어도 진행
        app._on_plan(plan)
        assert "S-1-5-11" in app.plan_note.cget("text")  # 업데이트 화면에 알림으로만 남는다
        app._handle(("job_started", "f" * 32))
        assert "S-1-5-11" in app.plan_note.cget("text")  # 작업이 시작돼도 알림은 남는다
    finally:
        root.destroy()


def test_ui_marks_a_non_mvhub_answer_as_unconfirmed(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        app.addresses = [("이더넷", "192.0.2.10")]
        app.status = _status(None)
        app.status.ready = status.Ready(404, {"detail": "Not Found"}, "")
        app._show_address()
        assert "MV Hub 인지 미확인" in app.addr_label.cget("text")
        app.status.ready = status.Ready(200, {"status": "ready", "checks": {}}, "")
        app._show_address()
        assert "미확인" not in app.addr_label.cget("text") and app.copy_text == "http://192.0.2.10:8010"
    finally:
        root.destroy()


@pytest.mark.parametrize("state,expected", [
    ({"status": "finished", "exit_code": 0, "code_after": {"linked": True, "installed": True, "commit": "e" * 40}},
     "커밋 eeeeeeee"),
    ({"status": "finished", "exit_code": 0, "code_after": {"linked": True, "prepare": "up_to_date", "commit": "e" * 40}},
     "이미 최신"),
    ({"status": "finished", "exit_code": 0, "code_after": {"linked": False}}, "미확인"),
    ({"status": "finished", "exit_code": 0, "code_after": "junk"}, "미확인"),
    ({"status": "finished", "exit_code": 4}, "종료 코드 4"),
    ({"status": "check_needed"}, "[확인했음]"),
    ({"status": "check_needed", "acknowledged": True}, "확인했음으로 표시됨"),
])
def test_job_result_text_names_the_commit_only_when_linked(state, expected):
    from server_console import ui
    assert expected in ui.job_result_text(state)[0]


# ---------- 2단계 ② 로그인·토큰 파이프·관리 창 기록 ----------

def _server_inst(tmp_path, python=r"C:\Py\python.exe", **overrides):
    """stage 로 도는 서버의 기록(server-current·stage 의 serve.py·server-activation)을 가진 가짜 설치."""
    inst = make_inst(tmp_path, **overrides)
    build, nonce = "b" * 32, "c" * 32
    script = inst.logs / "server-stages" / build / "backend" / "serve.py"
    script.parent.mkdir(parents=True)
    script.write_text("", encoding="utf-8")
    (inst.logs / names.SERVER_CURRENT).write_text(json.dumps({"build_id": build, "python": str(python)}),
                                                  encoding="utf-8")
    (inst.logs / "server-activation.json").write_text(
        json.dumps({"format_version": 1, "state": "activated", "execution_nonce": nonce}), encoding="utf-8")
    return inst, script, build, nonce


def _fake_server(monkeypatch, script, build, nonce, pid=4321, exe=r"C:\Py\python.exe", runtime=None, found=None,
                 again="same"):
    """포트 조회는 verify 한 번에 두 번 — 첫 조회는 found, 끝의 다시 조회는 again('same' = found 그대로)."""
    from server_console import server_api
    if found is None:
        found = [(pid, 77, exe, f'"{exe}" "{script}"')]
    answers = itertools.cycle([found, found if again == "same" else again])
    monkeypatch.setattr(server_api, "listeners", lambda port, runner: next(answers))
    body = {"process_id": pid, "role": "server", "build_id": build, "execution_nonce": nonce}
    body.update(runtime or {})
    monkeypatch.setattr(status, "read_ready", lambda port, timeout=3.0, tls=False: status.Ready(
        200, {"status": "ready", "checks": {}, "runtime": body}, ""))
    return server_api


def test_server_is_verified_before_login(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    server_api = _fake_server(monkeypatch, script, build, nonce)
    assert server_api.verify_server(inst, fake_runner()) == {
        "port": 8010, "pid": 4321, "created": 77, "nonce": nonce, "build_id": build}


@pytest.mark.parametrize("change,why", [
    ({"found": None}, "확인하지 못했습니다"),
    ({"found": []}, "없습니다"),
    ({"found": [(1, 5, "python.exe", "x"), (2, 6, "python.exe", "y")]}, "여럿"),
    ({"found": [(4321, None, r"C:\Py\python.exe", "x y")]}, "시작 시각"),
    ({"found": [(4321, 77, r"C:\Py\python.exe", " ")]}, "명령줄을 읽지"),
    ({"found": [(4321, 77, r"C:\Py\python.exe", r"C:\Py\python.exe")]}, "스크립트 경로가 없습니다"),
    ({"exe": r"C:\Tools\nginx.exe"}, "실행 파일"),
    ({"exe": r"D:\elsewhere\python.exe"}, "실행 파일"),        # 이름만 같은 다른 Python
    ({"script": "other"}, "serve.py"),
    ({"runtime": {"execution_nonce": "d" * 32}}, "/api/ready"),
    ({"runtime": {"process_id": 1}}, "/api/ready"),
    ({"runtime": {"role": "verifier"}}, "/api/ready"),
    ({"runtime": {"build_id": "e" * 32}}, "/api/ready"),
])
def test_server_check_refuses_anything_it_cannot_prove(tmp_path, monkeypatch, change, why):
    inst, script, build, nonce = _server_inst(tmp_path)
    change = dict(change)
    if change.pop("script", None):
        script = inst.root / "backend" / "serve.py"  # 루트 판 serve.py 가 듣고 있음(포인터는 stage)
    if "found" in change and change["found"] is None:
        server_api = _fake_server(monkeypatch, script, build, nonce)
        monkeypatch.setattr(server_api, "listeners", lambda port, runner: None)
        change.pop("found")
    else:
        server_api = _fake_server(monkeypatch, script, build, nonce, **change)
    with pytest.raises(server_api.ServerError, match=why):
        server_api.verify_server(inst, fake_runner())


@pytest.mark.parametrize("second", [
    "same PID, other start", "other PID", "other exe", "other command line", None, "empty", "two"])
def test_server_check_needs_the_same_process_on_the_second_look(tmp_path, monkeypatch, second):
    """/api/ready 뒤 다시 조회한 포트 주인이 첫 조회와 한 줄까지 같아야 한다(두 관측의 일치)."""
    inst, script, build, nonce = _server_inst(tmp_path)
    exe, cmd = r"C:\Py\python.exe", f'"C:\\Py\\python.exe" "{script}"'
    again = {"same PID, other start": [(4321, 78, exe, cmd)], "other PID": [(4322, 77, exe, cmd)],
             "other exe": [(4321, 77, r"C:\Py\pythonw.exe", cmd)], "other command line": [(4321, 77, exe, cmd + " -x")],
             "two": [(4321, 77, exe, cmd), (9, 1, exe, cmd)], "empty": []}.get(second, second)
    server_api = _fake_server(monkeypatch, script, build, nonce, again=again)
    with pytest.raises(server_api.ServerError, match="바뀌었습니다"):
        server_api.verify_server(inst, fake_runner())


def test_server_check_never_opens_the_server_process(tmp_path, monkeypatch):
    """UAC 로 띄운 관리 창은 예약 작업이 띄운 서버를 열지 못한다(10-24 실측, 오류 5) — 서버 확인은 열기에 기대지 않는다."""
    inst, script, build, nonce = _server_inst(tmp_path)
    server_api = _fake_server(monkeypatch, script, build, nonce)
    for module in (jobs, server_api):  # server_api 가 직접 가져온 이름(from .jobs import …)까지
        for name in ("process_created", "process_alive"):
            monkeypatch.setattr(module, name, lambda *a, _n=name: pytest.fail(f"서버 확인이 {_n} 로 프로세스를 열었다"),
                                raising=False)
    assert server_api.verify_server(inst, fake_runner())["created"] == 77


def test_refusal_shows_the_listening_script_short_and_clean(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    odd = "D:\\x\x07" + "y" * 300 + "\\serve.py"
    server_api = _fake_server(monkeypatch, script, build, nonce,
                              found=[(4321, 77, r"C:\Py\python.exe", f'"C:\\Py\\python.exe" "{odd}"')])
    with pytest.raises(server_api.ServerError) as caught:
        server_api.verify_server(inst, fake_runner())
    text = str(caught.value)
    assert "serve.py" in text and "\x07" not in text and "D:\\x?" in text and len(text) < 260


def test_server_check_needs_the_activation_record_and_accepts_tls(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path)
    server_api = _fake_server(monkeypatch, script, build, nonce)
    (inst.logs / "server-activation.json").unlink()
    with pytest.raises(server_api.ServerError, match="server-activation"):
        server_api.verify_server(inst, fake_runner())
    tls, script, build, nonce = _server_inst(tmp_path / "tls", tls=True)
    _fake_server(monkeypatch, script, build, nonce)
    assert server_api.verify_server(tls, fake_runner())['tls'] is True


def test_verify_tls_server_passes_tls_to_readiness(tmp_path, monkeypatch):
    inst, script, build, nonce = _server_inst(tmp_path, tls=True, tls_state='on')
    api = _fake_server(monkeypatch, script, build, nonce)
    read = status.read_ready
    seen = []
    def checked(port, timeout=3.0, tls=False):
        seen.append(tls)
        return read(port, timeout, tls)
    monkeypatch.setattr(status, 'read_ready', checked)
    assert api.verify_server(inst, fake_runner())['tls'] is True
    assert seen == [True]


def test_legacy_server_without_pointer_is_the_root_serve_py(tmp_path, monkeypatch):
    inst, _script, _build, nonce = _server_inst(tmp_path)
    (inst.logs / names.SERVER_CURRENT).unlink()
    server_api = _fake_server(monkeypatch, inst.root / "backend" / "serve.py", "legacy-source", nonce,
                              exe=str(inst.python))  # 포인터가 없으면 supervisor = 등록된 Python
    assert server_api.verify_server(inst, fake_runner())["build_id"] == "legacy-source"


def test_venv_server_is_run_by_its_base_python(tmp_path, monkeypatch):
    """server_activation.spawn 은 venv 의 Scripts\\python.exe 대신 기본 Python 을 띄운다 — 그 경로까지만 믿는다."""
    venv, base = tmp_path / "venv", tmp_path / "base"
    (venv / "Scripts").mkdir(parents=True)
    base.mkdir()
    (venv / "pyvenv.cfg").write_text(f"home = {base}\nversion = 3.14\n", encoding="utf-8")
    inst, script, build, nonce = _server_inst(tmp_path, python=venv / "Scripts" / "python.exe")
    server_api = _fake_server(monkeypatch, script, build, nonce, exe=str(base / "python.exe"))
    assert server_api.verify_server(inst, fake_runner())["pid"] == 4321
    _fake_server(monkeypatch, script, build, nonce, exe=str(tmp_path / "other" / "python.exe"))
    with pytest.raises(server_api.ServerError, match="실행 파일"):
        server_api.verify_server(inst, fake_runner())


def test_token_is_sent_only_after_rechecking_the_same_server(monkeypatch):
    """확인한 뒤 오래 걸린 사이(NAS 읽기·지문) 포트 주인이 바뀌었으면 토큰을 보내지 않는다 — 연결을 열기도 전에 멈춘다."""
    from server_console import server_api
    monkeypatch.setattr(server_api.urllib.request, "build_opener", lambda *a: pytest.fail("토큰을 실은 연결을 열었다"))
    monkeypatch.setattr(server_api, "_recheck", None)
    with pytest.raises(server_api.ServerError, match="다시 확인할 수 없어"):
        server_api.call(SERVER, "GET", "/api/x", token="tok")
    monkeypatch.setattr(server_api, "_recheck", lambda: dict(SERVER, pid=9, created=5))
    with pytest.raises(server_api.ServerError, match="다릅니다"):
        server_api.call(SERVER, "GET", "/api/x", token="tok")

    def gone():
        raise server_api.ServerError("8010 포트를 듣는 프로세스가 없습니다")
    monkeypatch.setattr(server_api, "_recheck", gone)
    with pytest.raises(server_api.ServerError, match="없습니다"):
        server_api.call(SERVER, "PUT", "/api/x", token="tok", body={})


def test_listener_lookup_and_command_line_split():
    from server_console import server_api
    out = ('PROC\t4321\t134371848370300566\tC:\\Py\\python.exe\t"C:\\Py\\python.exe" "D:\\a b\\serve.py"\tx\n'
           'PROC\t9\t\t\t\nDONE\n')
    assert server_api.listeners(8010, fake_runner(default=(0, out))) == [
        (4321, 134371848370300566, "C:\\Py\\python.exe", '"C:\\Py\\python.exe" "D:\\a b\\serve.py"\tx'),
        (9, None, "", "")]  # 생성 시각을 못 읽은 줄은 None 으로(검사는 verify 가)
    assert server_api.listeners(8010, fake_runner(default=(1, out))) is None
    for broken in ("PROC\t4321\tC:\\Py\\python.exe\tcmd", "PROC\tx\t1\ta\tb", "PROC\t4321\t12a\ta\tb", "PROC",
                   "PROC 4321 1 a b", "PROCESS\t1\t1\ta\tb"):
        good = "PROC\t5\t1\ta\tb\n"
        assert server_api.listeners(8010, fake_runner(default=(0, good + broken + "\nDONE\n"))) is None  # 하나만 남기지 않음
    assert server_api.split_command_line('"C:\\Program Files\\Py\\python.exe" "D:\\a b\\serve.py" -x') == [
        "C:\\Program Files\\Py\\python.exe", "D:\\a b\\serve.py", "-x"]
    assert server_api.split_command_line("") == []


@pytest.mark.parametrize("answer,why", [
    ((401, {"detail": "이메일 또는 비밀번호가 올바르지 않습니다"}), "올바르지 않습니다"),
    ((None, None), "응답 없음"),
    ((200, {"account": {"status": "approved", "global_roles": ["member"]}, "token": "t"}), "admin"),
    ((200, {"account": {"status": "pending", "global_roles": ["admin"]}, "token": "t"}), "admin"),
    ((200, {"account": {"status": "approved", "global_roles": ["admin"]}, "token": "a b"}), "형식"),
    ((200, {"account": {"status": "approved", "global_roles": ["admin"]}, "token": "x" * 5000}), "형식"),
])
def test_login_accepts_only_an_admin_token(tmp_path, monkeypatch, answer, why):
    from server_console import server_api
    monkeypatch.setattr(server_api, "verify_server", lambda inst, runner: {"port": 8010})
    monkeypatch.setattr(server_api, "call", lambda *a, **k: answer)
    with pytest.raises(server_api.ServerError, match=why):
        server_api.login(make_inst(tmp_path), fake_runner(), "a@b", "pw")


def test_login_keeps_the_token_out_of_reprs_and_never_sends_to_an_unverified_server(tmp_path, monkeypatch):
    from server_console import server_api
    sent = []
    monkeypatch.setattr(server_api, "verify_server", lambda inst, runner: {"port": 8010, "pid": 1})
    monkeypatch.setattr(server_api, "call", lambda *a, **k: sent.append(k["body"]) or (
        200, {"account": {"email": "Admin@x", "status": "approved", "global_roles": ["admin"]}, "token": "tok.en-1"}))
    session = server_api.login(make_inst(tmp_path), fake_runner(), "admin@x", "pw")
    assert session.token == "tok.en-1" and session.email == "Admin@x" and session.server == {"port": 8010, "pid": 1}
    assert "tok.en-1" not in repr(session) and sent == [{"email": "admin@x", "password": "pw"}]

    def unverified(inst, runner):
        raise server_api.ServerError("서버 아님")
    monkeypatch.setattr(server_api, "verify_server", unverified)
    monkeypatch.setattr(server_api, "call", lambda *a, **k: pytest.fail("확인하지 못한 서버에 비밀번호를 보냈다"))
    with pytest.raises(server_api.ServerError):
        server_api.login(make_inst(tmp_path), fake_runner(), "admin@x", "pw")


def test_api_call_ignores_proxies_and_redirects(monkeypatch):
    import http.server
    import threading
    from server_console import server_api
    seen = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_PUT(self):  # noqa: N802
            seen.update(auth=self.headers.get("Authorization"), body=self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok": true}')

        def do_GET(self):  # noqa: N802
            self.send_response(302)
            self.send_header("Location", "http://192.0.2.1/x")
            self.end_headers()

        def log_message(self, *args):
            pass
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    monkeypatch.setenv("HTTP_PROXY", "http://192.0.2.1:9")
    try:
        server = {"port": httpd.server_address[1]}
        monkeypatch.setattr(server_api, "_recheck", lambda: server)  # 같은 서버로 다시 확인됨
        assert server_api.call(server, "PUT", "/api/x", token="tok", body={"paused": True}) == (200, {"ok": True})
        assert seen == {"auth": "Bearer tok", "body": b'{"paused": true}'}
        assert server_api.call(server, "GET", "/api/x")[0] == 302  # 따라가지 않는다
    finally:
        httpd.shutdown()


class _SlowStream:
    def readline(self, limit):
        time.sleep(5)
        return b"late\n"

    def close(self):
        pass


@pytest.mark.parametrize("stream,expected", [
    (lambda: __import__("io").BytesIO(b"tok.en-1\n"), "tok.en-1"),
    (lambda: __import__("io").BytesIO(b"tok.en-1\r\n"), "tok.en-1"),
    (lambda: __import__("io").BytesIO(b""), None),                    # 빈 입력
    (lambda: __import__("io").BytesIO(b"tok.en-1"), None),            # 줄 중간 EOF
    (lambda: __import__("io").BytesIO(b"\n"), None),                  # 빈 값
    (lambda: __import__("io").BytesIO(b"a b\n"), None),               # 공백
    (lambda: __import__("io").BytesIO(b"x" * 5000 + b"\n"), None),    # 4KB 넘음
    (lambda: _SlowStream(), None),                                    # 시간 초과
])
def test_runner_reads_one_bounded_token_line(stream, expected):
    assert jobs.read_token(stream(), wait=0.5) == expected


def _pythonw_variants():
    found = []
    for exe in (Path(sys.executable), Path(getattr(sys, "_base_executable", sys.executable))):
        pythonw = exe.with_name("pythonw.exe")
        if pythonw.is_file() and pythonw not in found:
            found.append(pythonw)
    return found


@pytest.mark.parametrize("pythonw", _pythonw_variants())
@pytest.mark.parametrize("secret,expected", [("tok.en-1", "'tok.en-1'"), (None, "None")])
def test_token_pipe_reaches_a_detached_pythonw_runner(tmp_path, pythonw, secret, expected):
    out = tmp_path / "out.txt"
    script = tmp_path / "reader.py"
    script.write_text(textwrap.dedent(f"""
        import sys
        sys.path.insert(0, {str(TOOLS)!r})
        from pathlib import Path
        from server_console import job_main, jobs
        token = jobs.read_token(job_main._stdin(), wait=10)
        Path(sys.argv[1]).write_text(repr(token), encoding="utf-8")
    """), encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if k != "__PYVENV_LAUNCHER__"}
    jobs.spawn_detached([str(pythonw), "-I", "-B", str(script), str(out)], str(tmp_path),
                        dict(env, PYTHONDONTWRITEBYTECODE="1"), secret=secret)
    deadline = time.time() + 30
    while not out.exists() and time.time() < deadline:
        time.sleep(0.1)
    assert out.read_text(encoding="utf-8") == expected


def test_launch_failure_keeps_what_the_runner_already_left(tmp_path, monkeypatch):
    inst, plan, job_id = _job(tmp_path)
    jobs.mark_launch_failed(inst, job_id, "실행기를 띄우지 못했습니다")
    assert jobs.read_job(inst, job_id)["status"] == "runner_error"
    second = jobs.new_job(inst, plan, fake_runner())
    jobs.write_json(jobs.job_dir(inst, second) / "state.json",
                    {"status": "runner_error", "error": "로그인 정보를 받지 못했습니다"})
    jobs.mark_launch_failed(inst, second, "실행기에 로그인 정보를 넘기지 못했습니다(BrokenPipeError)")
    assert jobs.read_job(inst, second)["error"] == "로그인 정보를 받지 못했습니다"
    monkeypatch.setattr(jobs, "spawn_detached", lambda *a, **k: pytest.fail("형식이 틀린 토큰으로 띄웠다"))
    for bad in ("", "a b", "x" * 5000, "토큰"):
        with pytest.raises(jobs.JobError):
            jobs.launch_runner(inst, second, token=bad)


def test_every_job_leaves_an_action_record(tmp_path):
    from dataclasses import replace
    inst = make_inst(tmp_path)
    plan = replace(actions.plan_git_update(inst, "match", [], []), params={"server": {"pid": 1, "nonce": "c" * 32}})
    job_id = jobs.new_job(inst, plan, fake_runner(), login_email="admin@x")
    assert jobs.run_job(inst, job_id, lambda: plan, work=lambda job, say: (0, {})) == 0
    second = jobs.new_job(inst, plan, fake_runner())
    assert jobs.run_job(inst, second, lambda: replace(plan, params={"server": {"pid": 2}})) == 2
    rows = [json.loads(line) for line in (inst.logs / names.ACTION_LOG).read_text(encoding="utf-8").splitlines()]
    assert [(r["job_id"], r["result"]) for r in rows] == [(job_id, "started"), (job_id, "success"), (second, "refused")]
    assert rows[1]["login_email"] == "admin@x" and rows[1]["exit_code"] == 0 and rows[1]["kind"] == "git-update"
    assert rows[1]["params"] == {"server": {"pid": 1, "nonce": "c" * 32}} and rows[1]["windows_user"]


def test_runner_takes_the_token_first_and_never_writes_it(tmp_path, monkeypatch):
    import io
    from server_console import job_main
    inst, plan, job_id = _job(tmp_path)
    request = jobs.read_json(jobs.job_dir(inst, job_id) / "request.json")
    monkeypatch.setattr(job_main, "_stdin", lambda: io.BytesIO(b"secret-tok\n"))
    assert job_main.take_token(inst, job_id, request) == "secret-tok"
    assert not (jobs.job_dir(inst, job_id) / "state.json").exists()  # 받기 전후로 아무것도 쓰지 않았다
    monkeypatch.setattr(job_main, "_stdin", lambda: io.BytesIO(b""))
    assert job_main.take_token(inst, job_id, request) is None
    state = jobs.read_job(inst, job_id)
    assert state["status"] == "runner_error" and "로그인 정보" in state["error"]
    rows = (inst.logs / names.ACTION_LOG).read_text(encoding="utf-8")
    assert '"runner_error"' in rows
    for path in inst.root.rglob("*"):
        if path.is_file():
            assert b"secret-tok" not in path.read_bytes()


def test_ui_login_keeps_the_session_in_memory_and_hands_the_token_only_to_auth_jobs(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    from server_console import server_api
    try:
        done = []
        app.require_login(lambda: done.append(1))
        assert app.login_window is not None
        app._handle(("login", "8010 포트를 듣는 프로세스(PID 1)가 이 설치의 서버(serve.py)가 아닙니다"))
        assert "serve.py" in app.login_note.cget("text") and app.session is None and not done
        session = server_api.Session(email="admin@x", server={"port": 8010}, token="tok.en-1")
        app._handle(("login", session))
        assert app.session is session and done == [1] and app.login_window is None
        assert "admin@x" in app.login_label.cget("text")

        monkeypatch.setattr(actions, "AUTH_KINDS", frozenset({"git-update"}))
        monkeypatch.setattr(jobs, "ensure_jobs_root", lambda inst, runner: jobs.jobs_root(inst).mkdir(
            exist_ok=True) or jobs.jobs_root(inst))
        launched = {}
        monkeypatch.setattr(jobs, "launch_runner", lambda inst, job_id, token=None: launched.update(token=token) or 1)
        plan = actions.plan_git_update(app.inst, "match", [], [])
        app._start_worker(plan)
        job_id = app.queue.get_nowait()[1]
        assert launched["token"] == "tok.en-1"
        request = (jobs.job_dir(app.inst, job_id) / "request.json").read_text(encoding="utf-8")
        assert '"login_email": "admin@x"' in request and "tok.en-1" not in request
        app.logout()
        assert app.session is None
        app._start_worker(plan)
        assert app.queue.get_nowait()[1].reasons == ("관리자 로그인이 필요합니다",)
    finally:
        root.destroy()


# ---------- 2단계 ③ 생성 접수 ----------

SERVER = {"port": 8010, "pid": 4321, "created": 77, "nonce": "c" * 32, "build_id": "b" * 32}


def test_intake_plan_targets_the_server_and_both_values(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.plan_intake_set(inst, SERVER, False, True)
    assert plan.kind == "intake-set" and plan.params == {"server": SERVER, "from": False, "paused": True}
    assert "intake-set" in actions.AUTH_KINDS and "[다시 받기]" in " ".join(plan.summary)
    assert "이미 '중지'" in actions.plan_intake_set(inst, SERVER, True, True).reasons[0]
    assert "알 수 없습니다" in actions.plan_intake_set(inst, SERVER, True, "yes").reasons[0]
    # 업데이트 흔적·미확인 작업이 있어도 접수는 바꿀 수 있다(멈춘 채 갇히지 않게)
    assert isinstance(actions.plan_intake_set(make_inst(tmp_path, problems=("not_git_clone",)), SERVER, True, False),
                      actions.Plan)


def _fake_calls(monkeypatch, answers):
    from server_console import server_api
    sent = []

    def call(server, method, path, token="", body=None, timeout=15.0):
        sent.append((method, body, token))
        return answers.pop(0)
    monkeypatch.setattr(server_api, "call", call)
    return server_api, sent


@pytest.mark.parametrize("answers,expected", [
    ([(200, {"paused": True}), (200, {"paused": True})], True),
    ([(None, None), (200, {"paused": True})], True),                    # 응답만 잃음 — 다시 읽어 바뀐 것 확인
    ([(None, None), (200, {"paused": False})], "값도 바뀌지 않았습니다"),
    ([(200, {"paused": False}), (200, {"paused": False})], "다른 값"),
    ([(200, {"paused": True}), (200, {"paused": False})], "다시 읽은 값"),
    ([(401, {"detail": "만료"}), (200, {"paused": True})], "다시 로그인하세요"),
    ([(500, {"detail": "DB 잠김"}), (200, {"paused": True})], "DB 잠김"),
])
def test_intake_change_is_read_back_from_the_server(monkeypatch, answers, expected):
    server_api, sent = _fake_calls(monkeypatch, list(answers))
    if expected is True:
        assert server_api.set_intake(SERVER, "tok", True) is True
        assert sent[0] == ("PUT", {"paused": True}, "tok") and sent[1][0] == "GET"
    else:
        with pytest.raises(server_api.ServerError, match=expected) as caught:
            server_api.set_intake(SERVER, "tok", True)
        assert isinstance(caught.value, server_api.AuthExpired) == ("로그인" in expected)


def test_intake_read_needs_a_boolean_and_names_lost_answers(monkeypatch):
    server_api, _ = _fake_calls(monkeypatch, [(200, {"paused": "1"}), (None, None), (403, None)])
    with pytest.raises(server_api.ServerError, match="형식"):
        server_api.read_intake(SERVER, "tok")
    with pytest.raises(server_api.ServerError, match="응답을 받지 못했습니다"):
        server_api.read_intake(SERVER, "tok")
    with pytest.raises(server_api.AuthExpired):
        server_api.read_intake(SERVER, "tok")


def _intake_job(tmp_path, paused_now=False, want=True):
    inst = make_inst(tmp_path)
    plan = actions.plan_intake_set(inst, SERVER, paused_now, want)
    return inst, plan, jobs.new_job(inst, plan, fake_runner(), login_email="admin@x")


@pytest.mark.parametrize("server_now,value_now,set_result,status_text,check", [
    (SERVER, False, True, "finished", lambda s: s["exit_code"] == 0 and s["intake"] == {"paused": True}),
    (dict(SERVER, pid=9), False, True, "refused", lambda s: "다릅니다" in s["reasons"][0]),       # 서버가 바뀜
    (SERVER, True, True, "refused", lambda s: "이미" in s["reasons"][0]),                       # 다른 곳에서 이미 바꿈
    (SERVER, False, "expired", "finished", lambda s: s["exit_code"] == 1 and s["auth_expired"] is True),
    ("down", False, True, "refused", lambda s: "응답" in s["reasons"][0]),
])
def test_intake_runner_rechecks_then_changes(tmp_path, monkeypatch, server_now, value_now, set_result, status_text,
                                             check):
    from server_console import job_main, server_api
    inst, plan, job_id = _intake_job(tmp_path)

    def verify(inst, runner):
        if server_now == "down":
            raise server_api.ServerError("8010 포트를 듣는 프로세스가 없습니다(서버가 꺼져 있을 수 있음) — 응답 없음")
        return server_now

    def set_intake(server, token, paused):
        assert server == SERVER and token == "tok.en-1" and paused is True
        if set_result == "expired":
            raise server_api.AuthExpired(f"서버가 로그인을 받지 않았습니다(401) — {server_api.RELOGIN}")
        return set_result
    monkeypatch.setattr(server_api, "verify_server", verify)
    monkeypatch.setattr(server_api, "read_intake", lambda server, token: value_now)
    monkeypatch.setattr(server_api, "set_intake", set_intake)
    request = jobs.read_json(jobs.job_dir(inst, job_id) / "request.json")
    job_main.run_intake(inst, job_id, request, "tok.en-1")
    state = jobs.read_job(inst, job_id)
    assert state["status"] == status_text and check(state)
    for path in inst.root.rglob("*"):
        if path.is_file():
            assert b"tok.en-1" not in path.read_bytes()


_FAKE_SERVE = textwrap.dedent("""
    import json, os, sys
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    port, nonce, build = int(sys.argv[1]), sys.argv[2], sys.argv[3]
    state = {"paused": False}

    class Handler(BaseHTTPRequestHandler):
        def send(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def authed(self):
            if self.headers.get("Authorization") != "Bearer tok.en-1":
                self.send(401, {"detail": "로그인이 필요합니다"})
                return False
            return True

        def body(self):
            return json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")

        def do_GET(self):
            if self.path == "/api/ready":
                self.send(200, {"status": "ready", "checks": {}, "runtime": {
                    "process_id": os.getpid(), "role": "server", "build_id": build, "execution_nonce": nonce}})
            elif self.authed():
                self.send(200, {"paused": state["paused"]})

        def do_PUT(self):
            if self.authed():
                state["paused"] = bool(self.body()["paused"])
                self.send(200, {"paused": state["paused"]})

        def do_POST(self):
            ok = self.body() == {"email": "admin@x", "password": "pw"}
            self.send(200 if ok else 401, {"account": {"email": "admin@x", "status": "approved",
                                                       "global_roles": ["admin"]}, "token": "tok.en-1"}
                      if ok else {"detail": "이메일 또는 비밀번호가 올바르지 않습니다"})

        def log_message(self, *args):
            pass

    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
""")


def test_real_listener_is_verified_and_intake_changes_end_to_end(tmp_path, monkeypatch):
    """실제 프로세스·PowerShell 포트 조회·명령줄·실행 파일(venv → 기본 Python)·HTTP 로 서버 확인 → 로그인 →
    토큰마다 다시 확인 → 실행기 작업(토큰 파이프 빼고 전부)."""
    import socket
    from server_console import job_main, server_api
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    inst, script, build, nonce = _server_inst(tmp_path, python=sys.executable, port=port)
    script.write_text(_FAKE_SERVE, encoding="utf-8")
    server = subprocess.Popen([sys.executable, str(script), str(port), nonce, build],
                              creationflags=subprocess.CREATE_NO_WINDOW)
    runner = lambda argv, timeout: install.run_command(argv, timeout)  # noqa: E731
    monkeypatch.setattr(server_api, "_recheck", lambda: server_api.verify_server(inst, runner))  # = bind
    try:
        deadline = time.time() + 20
        while status.read_ready(port, timeout=1).code != 200 and time.time() < deadline:
            time.sleep(0.2)
        target = server_api.verify_server(inst, runner)
        assert target["port"] == port and target["nonce"] == nonce and target["build_id"] == build
        with pytest.raises(server_api.ServerError, match="올바르지 않습니다"):
            server_api.login(inst, runner, "admin@x", "wrong")
        session = server_api.login(inst, runner, "admin@x", "pw")
        assert server_api.read_intake(target, session.token) is False
        plan = actions.plan_intake_set(inst, target, False, True)
        job_id = jobs.new_job(inst, plan, fake_runner(), login_email=session.email)
        job_main.run_intake(inst, job_id, jobs.read_json(jobs.job_dir(inst, job_id) / "request.json"), session.token)
        state = jobs.read_job(inst, job_id)
        assert state["status"] == "finished" and state["exit_code"] == 0 and state["intake"] == {"paused": True}
        assert server_api.read_intake(target, session.token) is True
        with pytest.raises(server_api.AuthExpired):
            server_api.read_intake(target, "other-token")
        rows = [json.loads(r) for r in (inst.logs / names.ACTION_LOG).read_text(encoding="utf-8").splitlines()]
        assert [r["result"] for r in rows] == ["started", "success"] and rows[1]["params"]["paused"] is True
    finally:
        server.kill()
        server.wait(10)


def test_ui_intake_page_prefers_the_server_value_and_keeps_both_buttons_honest(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    from server_console import server_api
    try:
        app._handle(("status", _status(None)))  # DB: 가능, 진행 중 '?'
        assert app.intake_value.cget("text") == "가능" and "DB 읽기(추정" in app.intake_sub.cget("text")
        assert app.pause_button.winfo_manager() == "pack" and not app.resume_button.winfo_manager()
        app._handle(("intake_value", True, time.time()))
        assert app.intake_value.cget("text") == "중지" and "서버 값(" in app.intake_sub.cget("text")
        assert "DB 읽기는 '가능'" in app.intake_sub.cget("text")
        assert app.resume_button.winfo_manager() == "pack" and not app.pause_button.winfo_manager()

        app.request_intake(False)  # 로그인 전이면 로그인 창부터
        assert app.login_window is not None and app.after_login is not None
        app._close_login()
        app.session = server_api.Session(email="admin@x", server=SERVER, token="tok.en-1")
        app.intake_busy = True
        expired = actions.Refusal((f"생성 접수 읽기: 서버가 로그인을 받지 않았습니다(401) — {server_api.RELOGIN}",))
        app._handle(("intake_plan", expired, None, 0.0))
        assert app.session is None and app.intake_busy is False and "다시 로그인" in app.intake_note.cget("text")

        app.intake_busy = True
        app._handle(("side_started", "intake", "e" * 32))
        app._handle(("side_job", "intake", "e" * 32, {"status": "running"}, ""))
        assert app.intake_busy is True and app.side_jobs == {"intake": "e" * 32}
        done = {"status": "finished", "exit_code": 0, "intake": {"paused": False}, "finished_at": time.time()}
        app._handle(("side_job", "intake", "e" * 32, done, ""))
        assert app.intake_busy is False and app.intake_value.cget("text") == "가능" and not app.side_jobs
        assert "완료" in app.intake_note.cget("text")
        app.intake_note.configure(text="")
        app._handle(("side_job", "intake", "e" * 32, done, ""))  # 끝난 뒤 늦게 온 같은 알림은 버린다
        assert app.intake_note.cget("text") == ""
        app.session = server_api.Session(email="admin@x", server=SERVER, token="tok.en-1")
        monkeypatch.setattr(app, "_refresh_intake", lambda: None)
        app.side_jobs["intake"] = "f" * 32
        app._handle(("side_job", "intake", "f" * 32, {"status": "finished", "exit_code": 1, "auth_expired": True,
                                                      "error": f"... — {server_api.RELOGIN}"}, ""))
        assert app.session is None and "실패" in app.intake_note.cget("text")
        app.side_jobs["intake"] = "1" * 32
        app._handle(("side_job", "intake", "1" * 32, {"status": "check_needed"}, ""))
        assert "결과 확인 필요" in app.intake_note.cget("text")
        app._handle(("side_refused", "intake", actions.Refusal(("관리자 로그인이 필요합니다",))))
        assert "관리자 로그인이 필요합니다" in app.intake_note.cget("text")
    finally:
        root.destroy()


def test_last_intake_change_comes_from_the_console_record(tmp_path):
    from server_console import ui
    inst = make_inst(tmp_path)
    assert "기록 없음" in ui.last_intake_text(inst)
    rows = [{"kind": "intake-set", "result": "success", "ts": 1_700_000_000, "params": {"paused": True},
             "login_email": "admin@x"},
            {"kind": "intake-set", "result": "failed", "ts": 1_700_000_100, "params": {"paused": False}}]
    (inst.logs / names.ACTION_LOG).write_text("".join(json.dumps(r) + "\n" for r in rows) + "not json\n",
                                              encoding="utf-8")
    text = ui.last_intake_text(inst)
    assert "중지로 바꿈" in text and "admin@x" in text
    assert "중지" in ui.job_result_text({"status": "finished", "kind": "intake-set", "exit_code": 0,
                                         "intake": {"paused": True}})[0]


# ---------- 2단계 ④ DB·백업 ----------

from server_console import backup  # noqa: E402

GOOD_TASK = {"exists": True, "enabled": True, "running": False, "system": True, "ours": True, "ignore_new": True,
             "last_run": "2026-10-23T03:30:00+00:00", "last_result": 0, "next_run": "2026-10-24T03:30:00+00:00"}


def _machine(monkeypatch, **values):
    monkeypatch.setattr(backup, "machine_env", lambda name: values.get(name, ""))


@pytest.mark.parametrize("values,ok", [
    ({}, True),
    ({"CONTENT_HUB_DATA": "{root}\\backend\\data"}, True),
    ({"CONTENT_HUB_DATA": "{root}\\backend\\data\\"}, True),
    ({"CONTENT_HUB_BACKUP_DIR": "{root}\\backend\\data\\backups"}, True),
    ({"CONTENT_HUB_DATA": "E:\\other\\data"}, False),
    ({"CONTENT_HUB_DATA": "backend\\data"}, False),                       # 상대 경로는 판단하지 않는다
    ({"CONTENT_HUB_BACKUP_DIR": "\\\\NAS\\backups"}, False),
])
def test_backup_supports_only_the_standard_data_paths(tmp_path, monkeypatch, values, ok):
    inst = make_inst(tmp_path)
    _machine(monkeypatch, **{k: v.format(root=inst.root) for k, v in values.items()})
    assert (backup.unsupported_paths(inst) == "") is ok


def test_backup_task_is_read_strictly(tmp_path):
    inst = make_inst(tmp_path)
    raw = {"exists": True, "state": "Ready", "user": "SYSTEM", "action_count": 1, "execute": "cmd.exe",
           "arguments": f'/c call "{inst.root}\\task_launch.bat" backup', "multi": "IgnoreNew",
           "last_run": "2026-10-23T03:30:00.0000000Z", "last_result": 0, "next_run": ""}
    task = backup.task_info(inst, fake_runner(default=(0, json.dumps(raw) + "\n")))
    assert task["ours"] and task["system"] and task["ignore_new"] and task["next_run"] is None
    assert backup.task_problems(task) == []
    for change in ({"arguments": f'/c call "{inst.root}\\task_launch.bat" server backup'}, {"action_count": 2},
                   {"execute": "powershell.exe"}):
        assert not backup.task_info(inst, fake_runner(default=(0, json.dumps({**raw, **change}))))["ours"]
    assert backup.task_info(inst, fake_runner(default=(1, ""))) is None
    assert backup.task_info(inst, fake_runner(default=(0, '{"exists":false}'))) == {"exists": False}
    assert "읽지 못했습니다" in backup.task_problems(None)[0]
    assert "없습니다" in backup.task_problems({"exists": False})[0]
    assert len(backup.task_problems({**GOOD_TASK, "enabled": False, "system": False, "running": True})) == 3


def test_backup_helper_runs_the_root_copier_in_a_child(monkeypatch):
    """도우미 자식이 실제 루트 복사기 코드로 읽고 확인한다(네트워크를 건드리지 않는 경우만)."""
    _machine(monkeypatch)
    data = ROOT / "backend" / "data"  # 이 작업실(위치 파일·결과 파일 없음) — 읽기와 형식·자기 PC 판정만
    inst = install.Installation(root=ROOT, data_dir=data, log_dir=data / "logs", content_db=data / "db" / "x.db",
                                port=8010, port_known=False, python=Path(sys.executable), problems=())
    before = set(sys.modules)  # 전체 시험에서는 복사기 시험이 먼저 가져왔을 수 있다 — 이 시험이 새로 가져오지 않았는지만
    setting = backup.read_setting(inst)
    assert setting["source"] == "none" and setting["target"] is None and setting["result"] == {"state": "never_run"}
    assert backup.probe(inst, "C:\\not-unc") == 10
    assert backup.probe(inst, "\\\\localhost\\share\\mvhub") == 11
    assert not {"backup_replicate", "mvhub_backup_replicate"} & (set(sys.modules) - before)


def test_backup_setting_read_failure_is_an_error(tmp_path, monkeypatch):
    monkeypatch.setattr(backup, "run_command", lambda argv, timeout, env=None: (1, ""))
    with pytest.raises(backup.BackupError):
        backup.read_setting(make_inst(tmp_path))
    monkeypatch.setattr(backup, "run_command", lambda argv, timeout, env=None: (0, '{"target": null}'))
    with pytest.raises(backup.BackupError):
        backup.read_setting(make_inst(tmp_path))


def test_recent_backup_sets_are_grouped_by_stamp(tmp_path, monkeypatch):
    _machine(monkeypatch)
    inst = make_inst(tmp_path)
    folder = inst.data_dir / "backups"
    (folder / "pre-dev2-baseline").mkdir(parents=True)
    for name, size in (("content_hub_20261023_052000_000001.db", 10), ("content_trash_20261023_052000_000001.db", 5),
                       ("manage_hub_20261023_052000_000001.db", 1), ("content_hub_20261022_183500.db", 7),
                       ("manage_hub_20261021_000000.db", 3), ("other.db", 99),
                       ("pre-dev2-baseline/content_hub_20261024_000000.db", 1)):
        (folder / name).write_bytes(b"x" * size)
    rows = backup.recent_sets(inst)
    assert [(r["stamp"], sorted(r["roles"]), r["bytes"]) for r in rows] == [
        ("20261023_052000_000001", ["content", "manage", "trash"], 16), ("20261022_183500", ["content"], 7)]


def _t(text):
    return backup.parse_time(text)


@pytest.mark.parametrize("task,result,expected", [
    (GOOD_TASK, {"state": "success", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "n"}, None),  # 옛 실행
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00", "running": True},
     {"state": "success", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "n"}, None),          # 아직 도는 중
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00"},
     {"state": "success", "started_at": "2026-10-23T04:59:00+00:00", "target_id": "n"}, None),          # 결과가 옛것
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00"},
     {"state": "success", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "old"}, None),        # 다른 위치
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00"},
     {"state": "success", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "n"}, "success"),
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00"},
     {"state": "disabled", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "n"}, "failed"),     # 0 이어도
    ({**GOOD_TASK, "last_run": "2026-10-23T05:00:00+00:00", "last_result": 1},
     {"state": "success", "started_at": "2026-10-23T05:00:01+00:00", "target_id": "n"}, "failed"),
])
def test_copy_result_is_taken_only_from_this_run(task, result, expected):
    requested = _t("2026-10-23T05:00:00+00:00")
    assert backup.copy_verdict(task, result, "n", requested, "2026-10-23T03:30:00+00:00") == expected


def _copy_fakes(monkeypatch, tasks, results, schtasks_code=0):
    tasks, results = list(tasks), list(results)
    monkeypatch.setattr(backup, "task_info", lambda inst, runner: tasks.pop(0) if len(tasks) > 1 else tasks[0])
    monkeypatch.setattr(backup, "read_setting",
                        lambda inst: {"result": results.pop(0) if len(results) > 1 else results[0]})
    calls = []

    def runner(argv, timeout):
        calls.append(argv)
        return schtasks_code, ""
    return runner, calls


def _future(seconds=5):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


def test_run_copy_waits_for_this_run_and_reports_each_outcome(tmp_path, monkeypatch):
    inst, lines = make_inst(tmp_path), []
    new_run = {**GOOD_TASK, "last_run": _future()}
    ok = {"state": "success", "started_at": _future(6), "target_id": "n", "copied": 3, "skipped": 4, "failed": 0}
    runner, calls = _copy_fakes(monkeypatch, [GOOD_TASK, {**new_run, "running": True}, new_run], [{}, ok])
    assert backup.run_copy(inst, runner, "n", lines.append, timeout=5, poll=0, sleep=lambda s: None) == (
        0, {"copy": "success", "counts": {"copied": 3, "skipped": 4, "failed": 0}})
    assert calls[0][1:] == ["/Run", "/TN", "MVHub BackupCopy"] and calls[0][0].lower().endswith("schtasks.exe")
    bad = {"state": "failed", "error_code": "target_unavailable", "started_at": _future(6), "target_id": "n"}
    runner, _ = _copy_fakes(monkeypatch, [GOOD_TASK, new_run], [bad])
    assert backup.run_copy(inst, runner, "n", lines.append, timeout=5, poll=0, sleep=lambda s: None) == (
        1, {"copy": "failed", "error_code": "target_unavailable"})
    runner, _ = _copy_fakes(monkeypatch, [{**GOOD_TASK, "running": True}], [{}])
    assert backup.run_copy(inst, runner, "n", lines.append)[1]["copy"] == "not_started"
    runner, _ = _copy_fakes(monkeypatch, [GOOD_TASK], [{}], schtasks_code=1)
    assert backup.run_copy(inst, runner, "n", lines.append)[1]["copy"] == "not_started"
    monkeypatch.setattr(backup, "STALE_RESULT_SECONDS", 0.0)
    runner, _ = _copy_fakes(monkeypatch, [GOOD_TASK, new_run], [{"state": "success", "started_at": "2020-01-01"}])
    assert backup.run_copy(inst, runner, "n", lines.append, timeout=5, poll=0, sleep=lambda s: None)[0] == 3
    runner, _ = _copy_fakes(monkeypatch, [GOOD_TASK, {**new_run, "running": True}], [{}])
    assert backup.run_copy(inst, runner, "n", lines.append, timeout=0.05, poll=0,
                           sleep=lambda s: time.sleep(0.01)) == (
        3, {"copy": "unconfirmed", "error": "제한 시간 안에 결과를 확인하지 못했습니다"})


def _save_fakes(monkeypatch, probe_code, setting, task=GOOD_TASK, after=None):
    monkeypatch.setattr(backup, "probe", lambda inst, target: probe_code)
    monkeypatch.setattr(backup, "read_view", lambda inst, runner, with_sets=True: {
        "unsupported": "", "error": "", "task": task, "setting": setting})
    monkeypatch.setattr(backup, "read_setting", lambda inst: after or {})
    copies = []
    monkeypatch.setattr(backup, "run_copy", lambda inst, runner, expected, say: copies.append(expected) or (
        1, {"copy": "failed", "error_code": "target_unavailable"}))
    return copies


@pytest.mark.parametrize("probe_code,setting,task,why", [
    (12, {"target_id": "o", "source": "file"}, GOOD_TASK, "MV Hub 백업이 아닌 파일"),
    (None, {"target_id": "o", "source": "file"}, GOOD_TASK, "20초"),
    (0, {"target_id": "changed", "source": "file"}, GOOD_TASK, "그 사이"),
    (0, {"target_id": "o", "source": "env"}, GOOD_TASK, "CONTENT_HUB_BACKUP_REPLICA_DIR"),
    (0, {"target_id": "o", "source": "file"}, {**GOOD_TASK, "running": True}, "복사 중"),
])
def test_backup_save_writes_nothing_unless_every_check_passes(tmp_path, monkeypatch, probe_code, setting, task, why):
    inst = make_inst(tmp_path)
    (inst.root / "tools").mkdir()
    copies = _save_fakes(monkeypatch, probe_code, setting, task)
    code, extra = backup.save_work(inst, fake_runner(), {"old_id": "o", "target": "\\\\NAS\\mv"}, lambda line: None)
    assert code == 1 and extra["saved"] is False and why in extra["error"] and copies == []
    assert not (inst.root / "tools" / "backup_replica_target.txt").exists()


def test_backup_save_keeps_the_new_target_when_the_copy_fails(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    (inst.root / "tools").mkdir()
    copies = _save_fakes(monkeypatch, 0, {"target_id": "o", "source": "file"},
                         after={"target": "\\\\NAS\\새 폴더", "target_id": "n"})
    lines = []
    code, extra = backup.save_work(inst, fake_runner(), {"old_target": "\\\\NAS\\old", "old_id": "o",
                                                         "target": "\\\\NAS\\새 폴더"}, lines.append)
    assert (inst.root / "tools" / "backup_replica_target.txt").read_bytes() == "\\\\NAS\\새 폴더\n".encode("utf-8")
    assert code == 1 and extra == {"saved": True, "old_target": "\\\\NAS\\old", "copy": "failed",
                                   "error_code": "target_unavailable"}
    assert copies == ["n"] and any("설정 저장됨" in line for line in lines)


def test_backup_plans_carry_the_old_fingerprint_and_refuse_plainly(tmp_path):
    inst = make_inst(tmp_path)
    view = {"unsupported": "", "error": "", "task": GOOD_TASK,
            "setting": {"target": "\\\\NAS\\old", "target_id": "o", "source": "file"}}
    plan = actions.plan_backup_save(inst, view, "  \\\\NAS\\new  ")
    assert plan.params == {"old_target": "\\\\NAS\\old", "old_id": "o", "target": "\\\\NAS\\new"}
    assert actions.plan_backup_run(inst, view).params == {"target_id": "o"}
    assert "같습니다" in actions.plan_backup_save(inst, view, "\\\\nas\\OLD\\").reasons[0]
    assert "적으세요" in actions.plan_backup_save(inst, view, " ").reasons[0]
    env = dict(view, setting={**view["setting"], "source": "env"})
    assert any("CONTENT_HUB_BACKUP_REPLICA_DIR" in r for r in actions.plan_backup_save(inst, env, "\\\\NAS\\x").reasons)
    assert isinstance(actions.plan_backup_run(inst, env), actions.Plan)  # 환경변수 위치도 복사는 된다
    assert "먼저 위치" in actions.plan_backup_run(inst, dict(view, setting={"source": "none"})).reasons[0]
    odd = dict(view, unsupported="지원하지 않는 데이터·백업 경로입니다", task={**GOOD_TASK, "running": True})
    assert len(actions.plan_backup_run(inst, odd, ["a" * 32]).reasons) == 3


def test_ui_backup_page_shows_target_reasons_and_offers_revert(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        view = {"unsupported": "", "error": "", "task": GOOD_TASK, "sets": [
                    {"stamp": "20261023_052000_000001", "roles": ["content", "trash"], "bytes": 74_000_000}],
                "setting": {"target": "\\\\NAS\\mv", "target_id": "o", "source": "file",
                            "result": {"state": "success", "target_id": "o", "last_success_at": _future(-60)}}}
        app._handle(("backup_view", view))
        assert app.backup_entry.get() == "\\\\NAS\\mv" and app.backup_cards["nas"][0].cget("text") == "정상"
        values = app.backup_sets.item(app.backup_sets.get_children()[0], "values")  # 고를 수 있는 표(드릴 — 설계 B-2)
        assert "74 MB" in values and "content · trash" in values
        app.backup_entry.insert("end", "\\new")  # 사람이 고치는 중이면 다시 읽어도 덮지 않는다
        app._handle(("backup_view", view))
        assert app.backup_entry.get() == "\\\\NAS\\mv\\new"
        locked = {**view, "setting": {**view["setting"], "source": "env"}, "task": {**GOOD_TASK, "running": True}}
        app._handle(("backup_view", locked))
        assert "보기만" in app.backup_reasons.cget("text") and "복사 중" in app.backup_reasons.cget("text")
        assert str(app.backup_save.cget("state")) == "disabled"

        app.backup_busy = True
        app._handle(("side_started", "backup", "b" * 32))
        app._handle(("side_job", "backup", "b" * 32, {"status": "running"}, "[05:00:01] 설정 저장됨: …"))
        assert "설정 저장됨" in app.backup_note.cget("text")
        failed = {"status": "finished", "exit_code": 1, "saved": True, "old_target": "\\\\NAS\\old",
                  "copy": "failed", "error_code": "target_unavailable"}
        app._handle(("side_job", "backup", "b" * 32, failed, ""))
        assert "설정은 저장됐고 복사는 실패" in app.backup_note.cget("text") and app.backup_busy is False
        assert app.backup_revert.winfo_manager() == "pack" and app.backup_due is True
        app._handle(("side_refused", "backup", actions.Refusal(("이전 작업(aaaaaaaa)이 진행 중",))))
        assert "하지 않았습니다" in app.backup_note.cget("text")
    finally:
        root.destroy()


@pytest.mark.parametrize("state,expected", [
    ({"status": "finished", "exit_code": 0, "saved": True, "counts": {"copied": 2, "skipped": 5}}, "새로 2 · 그대로 5 (새 위치 저장됨)"),
    ({"status": "finished", "exit_code": 3, "saved": True, "copy": "unconfirmed", "error": "제한 시간"}, "복사 결과는 미확인"),
    ({"status": "finished", "exit_code": 1, "saved": False, "error": "그 위치에 쓸 수 없습니다"}, "실패: 그 위치에 쓸 수 없습니다"),
    ({"status": "finished", "exit_code": 1, "copy": "failed", "error_code": "copy_failed"}, "실패: 복사는 실패했습니다(copy_failed)"),
    ({"status": "finished", "exit_code": 1, "saved": True, "copy": "failed", "error_code": "target_unavailable"},
     "예약 작업(SYSTEM)이 NAS 폴더를 열지 못했습니다"),
    ({"status": "check_needed"}, "결과 확인 필요"),
])
def test_backup_result_text_separates_saving_from_copying(state, expected):
    from server_console import ui
    assert expected in ui.backup_result_text(state)[0]
    assert ui._stamp_text("20261023_052000_000001").startswith("2026-10-23")


# ---------- 2단계 ⑤ 릴리스·주소 ----------

from server_console import release  # noqa: E402

SHA_A, SHA_B, SHA_C = "a" * 64, "b" * 64, "c" * 64
FIELDS_C = {"version": "2026.10.23-1200", "file": "MVHub-2026.10.23-1200.zip", "sha256": SHA_C, "size": 9,
            "created_at": "2026-10-23T12:00:00"}


def _release_inst(tmp_path, nas: Path | None = None):
    inst = make_inst(tmp_path)
    if nas is not None:
        release.save_source(inst, str(nas))
    return inst


def _manifest(version: str, data: bytes) -> dict:
    import hashlib
    return {"version": version, "file": f"MVHub-{version}.zip", "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data), "created_at": "2026-10-22T21:05:00", "higgsfield_cli_version": "1.1.26"}


def test_release_helper_reads_the_nas_with_the_root_code_and_writes_only_the_notice(tmp_path):
    """실제 도우미 자식이 루트 backend 코드로 목록·표지를 읽고, 옛 릴리스는 배포를 거절하고, 주소 공지만 쓴다."""
    nas = tmp_path / "nas"
    nas.mkdir()
    old_data, new_data = b"old-zip-bytes", b"new-zip-bytes"
    (nas / "MVHub-2026.10.16-1358.zip").write_bytes(old_data)
    (nas / "MVHub-2026.10.22-2105.zip").write_bytes(new_data)
    (nas / "notes.txt").write_text("x", encoding="utf-8")
    latest, cand = _manifest("2026.10.16-1358", old_data), _manifest("2026.10.22-2105", new_data)
    (nas / "latest.json").write_text(json.dumps(latest), encoding="utf-8")
    (nas / "candidate.json").write_text(json.dumps(cand), encoding="utf-8")
    inst = install.Installation(root=ROOT, data_dir=ROOT / "backend" / "data", log_dir=tmp_path, content_db=tmp_path / "x.db",
                                port=8010, port_known=False, python=Path(sys.executable), problems=())
    scratch, source = tmp_path / "scratch", str(nas)
    view = release.helper(inst, scratch, source, "read")
    assert view["ok"] and [p["version"] for p in view["packages"]] == ["2026.10.22-2105", "2026.10.16-1358"]
    overview = view["overview"]
    assert overview["source"] == "candidate" and overview["pending"] is True
    assert release.shas(overview) == (latest["sha256"], cand["sha256"])
    before = {p.name: p.read_bytes() for p in nas.iterdir()}
    expected = {k: cand[k] for k in ("version", "file", "size", "sha256")}
    # 지문·크기는 맞지만 검증(영수증) 없는 옛 형식 릴리스 — 영수증 검사에서 거절되고 아무것도 쓰지 않는다
    refused = release.helper(inst, scratch, source, "promote", release._b64(expected), timeout=60)
    assert refused["ok"] is False and refused["status"] == 409 and "legacy-unverified" in refused["error"]
    # 지문이 다른 기대값은 그 전에 거절된다(다른 검사)
    wrong = release.helper(inst, scratch, source, "promote", release._b64(dict(expected, sha256=SHA_B)), timeout=60)
    assert wrong["ok"] is False and "바뀌었습니다" in wrong["error"]
    assert {p.name: p.read_bytes() for p in nas.iterdir()} == before
    assert release.read_location(inst, scratch, source) == {"ok": True, "announcement": None}
    published = release.helper(inst, scratch, source, "publish", "http://192.0.2.10:8010", "임시 서버", "3", timeout=60)
    assert published["ok"] and published["announcement"]["revision"] == 4
    again = release.read_location(inst, scratch, source)["announcement"]
    assert again["url"] == "http://192.0.2.10:8010" and again["name"] == "임시 서버" and again["revision"] == 4
    assert list(scratch.iterdir()) == []  # 부를 때마다 만든 빈 폴더(INSTALL_SOURCE·assets)는 지웠다
    assert release.helper(inst, scratch, "", "read")["ok"] is False  # 확인한 폴더가 없으면 부르지 않는다


def test_release_helper_uses_the_folder_this_job_confirmed_not_the_saved_setting(tmp_path, monkeypatch):
    """작업 도중 화면에서 폴더 설정을 바꿔도, 도우미에 넘어가는 폴더는 이 작업이 확인한 것이다(Codex 리뷰 P1)."""
    inst = make_inst(tmp_path)
    monkeypatch.setattr(release.nas_access, "allow_source_read", lambda _root: None)
    (inst.root / ".mvhub-runtime").mkdir()
    release.save_source(inst, "\\\\NAS\\B")  # 화면에서 바꾼 값
    seen = []

    def fake_run(argv, timeout, env):
        root = Path(argv[5])
        seen.append(((root / "INSTALL_SOURCE.txt").read_text(encoding="utf-8").strip(), env["CONTENT_HUB_DATA"] == str(root)))
        return 0, '{"ok": true}'
    monkeypatch.setattr(release, "run_command", fake_run)
    assert release.helper(inst, tmp_path / "s", "\\\\NAS\\A", "read") == {"ok": True}
    assert seen == [("\\\\NAS\\A", True)]


def test_release_source_setting_is_validated(tmp_path):
    inst = make_inst(tmp_path)
    assert release.release_source(inst) == ""
    for bad, why in (("", "적으세요"), ("http://nas/release", "HTTP"), ("relative\\path", "절대 경로")):
        with pytest.raises(release.ReleaseError, match=why):
            release.save_source(inst, bad)
    release.save_source(inst, "  \\\\NAS\\release  ")
    assert release.release_source(inst) == "\\\\NAS\\release"


NAS_Z = "\\\\192.168.1.203\\millionvolt"


def _fake_drives(monkeypatch, types: dict, connected: dict | None = None, remembered: dict | None = None) -> None:
    """드라이브 종류(1 이 창에 없음 · 3 로컬 · 4 네트워크, 적지 않은 글자 = 1)·지금 연결·기억된 연결."""
    monkeypatch.setattr(install, "_drive_type", lambda letter: types.get(letter, 1))
    monkeypatch.setattr(install, "_connected_remote", lambda letter: (connected or {}).get(letter, ""))
    monkeypatch.setattr(install, "_mapped_remote", lambda letter: (remembered or {}).get(letter, ""))


def test_network_drive_paths_become_the_real_address(monkeypatch):
    """관리자 창·SYSTEM 작업에는 Z: 가 안 보인다(10-27 서버 오류 3) — 이 창에 없는 글자는 기억된 연결, 연결된 글자는 지금 연결."""
    _fake_drives(monkeypatch, {"D": 3, "R": 4}, connected={"R": "\\\\now\\share"},
                 remembered={"Z": NAS_Z, "Y": "\\\\nas\\share\\", "D": "\\\\old\\d", "R": "\\\\old\\r"})
    net = install.network_path
    assert net(" z:\\mvutil\\MV_hub_S\\packages ") == (NAS_Z + "\\mvutil\\MV_hub_S\\packages", "")
    assert net("Z:") == (NAS_Z, "") and net("Z:\\") == (NAS_Z, "")
    assert net("Y:/a/b/") == ("\\\\nas\\share\\a\\b", "")
    assert net("\\\\NAS\\r") == ("\\\\NAS\\r", "") and net("relative\\p") == ("relative\\p", "")
    assert net("D:\\data") == ("D:\\data", "")  # 지금 로컬 디스크면 옛 연결 기록을 쓰지 않는다(Codex 리뷰 P1)
    assert net("R:\\x") == ("\\\\now\\share\\x", "")  # 이 창에 연결된 글자는 지금 연결
    fixed, why = net("Q:\\x")
    assert fixed == "Q:\\x" and "Q: 드라이브는" in why and "\\\\서버\\공유" in why


def test_release_and_backup_take_the_real_address_only_after_showing_it(tmp_path, monkeypatch):
    _fake_drives(monkeypatch, {}, remembered={"Z": NAS_Z})
    inst = make_inst(tmp_path)
    release.save_source(inst, NAS_Z + "\\mvutil\\packages")
    for value, why in (("Z:\\other", NAS_Z + "\\other 로 적으세요"), ("Q:\\r", "보이지 않습니다")):
        with pytest.raises(release.ReleaseError) as caught:
            release.save_source(inst, value)
        assert why in str(caught.value)
    assert release.release_source(inst) == NAS_Z + "\\mvutil\\packages"  # 바꾼 주소를 보이기 전에는 저장하지 않는다
    view = {"unsupported": "", "error": "", "task": GOOD_TASK,
            "setting": {"target": "\\\\NAS\\old", "target_id": "o", "source": "file"}}
    plan = actions.plan_backup_save(inst, view, " Z:\\mvhub_backup ")
    assert plan.params["target"] == NAS_Z + "\\mvhub_backup" and any("실제 주소" in s for s in plan.summary)  # 확인 창에 보인다
    assert actions.plan_backup_save(inst, view, plan.params["target"]).params == plan.params  # 실행 직전 다시 세운 계획과 같다
    assert "보이지 않습니다" in actions.plan_backup_save(inst, view, "Q:\\b").reasons[0]


def test_ui_shows_the_real_address_before_saving_it(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    _fake_drives(monkeypatch, {}, remembered={"Z": NAS_Z})
    try:
        app.release_entry.insert(0, "Z:\\mvutil\\packages")
        app.save_release_source()  # 첫 [저장] = 바꾼 주소를 칸에 보이기만
        assert app.release_entry.get() == NAS_Z + "\\mvutil\\packages" and "다시 누르세요" in app.release_note.cget("text")
        assert release.release_source(app.inst) == ""
        app.save_release_source()
        assert release.release_source(app.inst) == NAS_Z + "\\mvutil\\packages"
        assert "저장했습니다" in app.release_note.cget("text")
        app._handle(("release_view", {"source": "Z:\\old", "read": {"ok": True, "packages": []}, "notices": None}))
        assert "[저장]을 누르면" in app.release_warn.cget("text")  # 전에 Z: 로 저장해 둔 값
        monkeypatch.setattr(ui.messagebox, "askokcancel", lambda *a, **k: False)
        plan = actions.Plan("backup-save", "r", "server", "", ("x",), params={"target": NAS_Z + "\\b"})
        app.backup_busy = True
        app.backup_entry.insert(0, "Z:\\b")
        app._on_backup_plan(plan)
        assert app.backup_entry.get() == NAS_Z + "\\b"
    finally:
        root.destroy()


class _FakeServer:
    """공지 API 를 흉내 — 경로별 응답 목록(차례로) 과 받은 호출."""

    def __init__(self, routes):
        self.routes, self.calls = {k: list(v) for k, v in routes.items()}, []

    def __call__(self, server, method, path, token="", body=None, timeout=15.0):
        self.calls.append((method, path.split("?")[0], body))
        for key, answers in self.routes.items():
            if key == (method, path.split("?")[0].rsplit("/", 1)[-1]):
                return answers.pop(0) if len(answers) > 1 else answers[0]
        raise AssertionError(f"unexpected call {method} {path}")


def _notice(revision=0, sha=SHA_C):
    return {"id": f"release-{sha}", "sha256": sha, "version": FIELDS_C["version"], "file": FIELDS_C["file"],
            "size": 9, "announcement_revision": revision}


def _deploy_params(**changes):
    return {"server": SERVER, "release_dir": "\\\\NAS\\r", **FIELDS_C, "mode": "deploy", "announce": True,
            "expect_published": SHA_A, "expect_candidate": "", **changes}


def _fake_helper(monkeypatch, answers):
    calls, answers = [], list(answers)

    def helper(inst, scratch, source, command, *args, timeout=60):
        assert source  # 늘 확인한 폴더를 넘긴다
        calls.append((command, args))
        return answers.pop(0) if len(answers) > 1 else answers[0]
    monkeypatch.setattr(release, "helper", helper)
    return calls


def test_deploy_announces_rechecks_then_writes_the_nas_with_intents(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    job = tmp_path / "job"
    job.mkdir()
    fake = _FakeServer({("GET", "item"): [(404, {"detail": "업데이트 항목이 없습니다"}), (200, _notice(1))],
                        ("POST", "register"): [(200, {"item": _notice(0)})],
                        ("POST", "announce"): [(200, {"item": _notice(1)})]})
    monkeypatch.setattr(release.server_api, "call", fake)
    nas = _fake_helper(monkeypatch, [{"ok": True, "result": {"already": False, "version": FIELDS_C["version"],
                                                             "rolled_back": False}}])
    lines = []
    code, extra = release.deploy_work(inst, job, _deploy_params(), "tok", lines.append)
    assert code == 0 and extra["deploy"] == "promoted" and extra["announced"] is True
    assert [c[:2] for c in fake.calls] == [("GET", "/api/update-notices/admin/item"),
                                          ("POST", "/api/update-notices/admin/register"),
                                          ("POST", f"/api/update-notices/admin/release-{SHA_C}/announce"),
                                          ("GET", "/api/update-notices/admin/item")]
    command, args = nas[0]
    assert command == "deploy" and json.loads(base64_decode(args[0]))["sha256"] == SHA_C and args[1:] == (SHA_A, "")
    assert release.read_intent(job)["step"] == "done"


def base64_decode(text):
    import base64
    return base64.b64decode(text).decode("utf-8")


@pytest.mark.parametrize("routes,nas_answer,expected_code,check", [
    ({("POST", "announce"): [(None, None)]}, None, 3,
     lambda e, i: e["announced"] is None and e["resumable"] and i["step"] == "announce" and i["revision_before"] == 0),
    ({}, {"ok": False, "error": "표지 결과를 확인할 수 없습니다", "status": 500}, 3,
     lambda e, i: e["deploy"] == "unconfirmed" and e["announced"] and i["step"] == "nas"),
    ({}, {"ok": False, "error": "릴리스 폴더가 그새 바뀌었습니다", "status": 409}, 1,
     lambda e, i: e["deploy"] == "failed" and e["announced"] and e["resumable"]),
    ({("GET", "item"): [(401, {"detail": "만료"})]}, None, 1, lambda e, i: e["auth_expired"] and i is None),
    ({("GET", "item"): [(404, {"detail": "Not Found"})]}, None, 1, lambda e, i: "업데이트한 뒤" in e["error"]),
])
def test_deploy_failures_say_what_is_known(tmp_path, monkeypatch, routes, nas_answer, expected_code, check):
    inst = make_inst(tmp_path)
    job = tmp_path / "job"
    job.mkdir()
    base = {("GET", "item"): [(200, _notice(0)), (200, _notice(1))], ("POST", "announce"): [(200, {"item": _notice(1)})]}
    monkeypatch.setattr(release.server_api, "call", _FakeServer({**base, **routes}))
    nas = _fake_helper(monkeypatch, [nas_answer or {"ok": True, "result": {}}])
    code, extra = release.deploy_work(inst, job, _deploy_params(), "tok", lambda line: None)
    assert code == expected_code and check(extra, release.read_intent(job))
    if nas_answer is None:
        assert nas == []  # 알림을 확인하지 못했거나 로그인이 끝났으면 NAS 를 건드리지 않는다


def test_already_announced_candidate_is_deployed_without_a_second_notice(tmp_path, monkeypatch):
    inst = make_inst(tmp_path)
    job = tmp_path / "job"
    job.mkdir()
    fake = _FakeServer({("GET", "item"): [(200, _notice(2))]})
    monkeypatch.setattr(release.server_api, "call", fake)
    nas = _fake_helper(monkeypatch, [{"ok": True, "result": {"already": False, "version": "v"}}])
    code, _extra = release.deploy_work(inst, job, _deploy_params(announce=False, mode="promote",
                                                                 expect_candidate=SHA_C), "tok", lambda line: None)
    assert code == 0 and all(call[0] == "GET" for call in fake.calls) and nas[0][0] == "promote"


@pytest.mark.parametrize("intent,notice,overview,expected", [
    ({"step": "announce", "revision_before": 1, "expect_published": SHA_A, "expect_candidate": ""}, _notice(1), None,
     "알림이 나가지 않았습니다"),                                                       # 알림 안 나감 → 자동 재공지 없음
    ({"step": "announce", "revision_before": 1, "expect_published": SHA_A, "expect_candidate": ""}, _notice(2),
     {"published": {"sha256": SHA_A}, "source": "latest"}, ("deploy", (SHA_A, ""))),     # 나갔고 NAS 그대로 → 표지부터
    ({"step": "nas", "expect_published": SHA_A, "expect_candidate": SHA_B}, _notice(1),
     {"published": {"sha256": SHA_A}, "source": "candidate", "sha256": SHA_C}, ("deploy", (SHA_A, SHA_C))),  # 후보만 바뀜
    ({"step": "nas", "expect_published": SHA_A, "expect_candidate": ""}, _notice(1),
     {"published": {"sha256": SHA_C}, "source": "latest"}, "already"),
    ({"step": "nas", "expect_published": SHA_A, "expect_candidate": ""}, _notice(1),
     {"published": {"sha256": SHA_B}, "source": "latest"}, "다른 관리자"),
])
def test_resume_rereads_the_server_and_nas(tmp_path, monkeypatch, intent, notice, overview, expected):
    inst = make_inst(tmp_path)
    job = tmp_path / "job"
    job.mkdir()
    monkeypatch.setattr(release.server_api, "call", _FakeServer({("GET", "item"): [(200, notice)]}))
    nas = _fake_helper(monkeypatch, [{"ok": True, "overview": overview},
                                     {"ok": True, "result": {"already": False, "version": "v"}}])
    params = {"server": SERVER, "release_dir": "\\\\NAS\\r", **FIELDS_C, "mode": "deploy"}
    code, extra = release.resume_work(inst, job, params, intent, "tok", lambda line: None)
    if isinstance(expected, tuple):
        assert code == 0 and nas[-1][0] == expected[0] and nas[-1][1][1:] == expected[1]
    elif expected == "already":
        assert code == 0 and extra["deploy"] == "already" and [c[0] for c in nas] == ["read"]
    else:
        assert code == 1 and expected in extra["error"] and all(c[0] == "read" for c in nas)


def test_release_plans_carry_both_marks_and_choose_promote_or_deploy(tmp_path):
    inst = make_inst(tmp_path)
    overview = {"version": FIELDS_C["version"], "file": FIELDS_C["file"], "sha256": SHA_C, "size": 9,
                "created_at": "x", "source": "candidate", "pending": True,
                "published": {"version": "2026.10.22-2105", "sha256": SHA_A, "file": "MVHub-2026.10.22-2105.zip"}}
    view = {"ok": True, "overview": overview}
    plan = actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", view, FIELDS_C, None)
    assert plan.params["mode"] == "promote" and plan.params["announce"] is True
    assert (plan.params["expect_published"], plan.params["expect_candidate"]) == (SHA_A, SHA_C)
    waiting = actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", view, FIELDS_C, _notice(1))
    assert waiting.params["announce"] is False and "다시 보내지 않음" in waiting.summary[0]
    old = {**FIELDS_C, "version": "2026.10.16-1358", "file": "MVHub-2026.10.16-1358.zip", "sha256": SHA_B}
    rollback = actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", view, old, None)
    assert rollback.params["mode"] == "deploy" and "되돌립니다" in rollback.summary[0]
    assert any("후보에서 내려옵니다" in s for s in rollback.summary)
    live = {**FIELDS_C, "version": "2026.10.22-2105", "file": "MVHub-2026.10.22-2105.zip", "sha256": SHA_A}
    assert "알림만" in actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", view, live, _notice(1, SHA_A)).summary[0]
    for broken, why in (({"ok": False, "error": "도우미"}, "도우미"),
                        ({"ok": True, "overview": {**overview, "candidate_error": "x"}}, "candidate.json"),
                        ({"ok": True, "overview": {**overview, "published_state": "error"}}, "latest.json")):
        assert why in actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", broken, FIELDS_C, None).reasons[0]
    assert "폴더를 먼저" in actions.plan_release_deploy(inst, SERVER, "", view, FIELDS_C, None).reasons[0]
    assert "지문" in actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", view, {**FIELDS_C, "sha256": "x"},
                                                 None).reasons[0]


def test_resume_and_notice_plans_refuse_plainly(tmp_path):
    inst = make_inst(tmp_path)
    src = {"release_dir": "\\\\NAS\\r", **FIELDS_C, "mode": "deploy"}
    intent = {"step": "nas"}
    failed = {"status": "check_needed"}
    plan = actions.plan_release_resume(inst, SERVER, "\\\\NAS\\r", "f" * 32, src, failed, intent, ["f" * 32])
    assert isinstance(plan, actions.Plan) and plan.params["from_job"] == "f" * 32  # 이어 가는 그 작업은 막지 않는다
    for state, intent_, source, why in (({"status": "running"}, intent, "\\\\NAS\\r", "진행 중"),
                                        ({"status": "finished", "exit_code": 0}, intent, "\\\\NAS\\r", "이미 끝났습니다"),
                                        (failed, None, "\\\\NAS\\r", "기록이 없습니다"),
                                        (failed, intent, "\\\\NAS\\other", "다릅니다")):
        assert why in " ".join(actions.plan_release_resume(inst, SERVER, source, "f" * 32, src, state, intent_).reasons)
    assert actions.plan_notice_action(inst, "release-remove", SERVER, _notice(1), SHA_C).params == {
        "server": SERVER, "notice_id": f"release-{SHA_C}", "sha256": SHA_C,
        "file": FIELDS_C["file"], "release_dir": ""}
    assert "공지 항목이 없습니다" in actions.plan_notice_action(inst, "release-announce", SERVER, None, SHA_C).reasons[0]


@pytest.mark.parametrize("before,after,state,expected", [
    ({"ok": True, "announcement": {"revision": 3, "url": "http://old:8010"}},
     {"ok": True, "announcement": {"revision": 4, "url": "http://192.0.2.10:8010"}}, {}, 0),
    ({"ok": True, "announcement": {"revision": 5}}, None, {}, "바뀌었습니다"),
    ({"ok": True, "announcement": {"revision": 3}}, {"ok": True, "announcement": {"revision": 9}}, {}, 3),
])
def test_address_notice_checks_the_revision_then_remembers_it(tmp_path, monkeypatch, before, after, state, expected):
    inst = make_inst(tmp_path)
    (inst.root / ".mvhub-runtime").mkdir()
    release.write_state(inst, last_published_revision=7)
    job = tmp_path / "job"
    reads = [before] + ([after] if after else [])
    monkeypatch.setattr(release, "read_location", lambda _inst, _scratch, source: reads.pop(0))
    published = _fake_helper(monkeypatch, [{"ok": True, "announcement": {"revision": 4, "url": "http://192.0.2.10:8010"}}])
    code, extra = release.address_work(inst, job, {"url": "http://192.0.2.10:8010", "name": "팀 서버",
                                                   "revision_seen": 3, "release_dir": "\\\\NAS\\r"}, lambda line: None)
    if expected == 0:
        assert code == 0 and published[0] == ("publish", ("http://192.0.2.10:8010", "팀 서버", "7"))
        assert release.read_state(inst) == {"last_published_revision": 4, "server_name": "팀 서버"}
    elif expected == 3:
        assert code == 3 and release.read_state(inst)["last_published_revision"] == 7
    else:
        assert code == 1 and expected in extra["error"] and published == []


def test_address_plan_validates_url_name_and_reads_the_current_notice(tmp_path):
    inst = make_inst(tmp_path)
    ok = {"ok": True, "announcement": {"revision": 2}}
    plan = actions.plan_address_notice(inst, "\\\\NAS\\r", ok, " http://192.0.2.10:8010/ ", " 팀 서버 ")
    assert plan.params == {"release_dir": "\\\\NAS\\r", "revision_seen": 2, "url": "http://192.0.2.10:8010",
                           "name": "팀 서버"}
    assert actions.plan_address_notice(inst, "\\\\NAS\\r", {"ok": True, "announcement": None}, "http://h:8010",
                                       "").params["revision_seen"] == 0
    for source, location, url, name, why in (("", ok, "http://h:8010", "", "폴더를 먼저"),
                                             ("\\\\NAS\\r", {"ok": False, "error": "시간"}, "http://h:8010", "", "읽지 못했습니다"),
                                             ("\\\\NAS\\r", ok, "192.0.2.10:8010", "", "http://"),
                                             ("\\\\NAS\\r", ok, "http://h:8010/path", "", "http://"),
                                             ("\\\\NAS\\r", ok, "http://h:8010", "x" * 65, "64자")):
        assert why in " ".join(actions.plan_address_notice(inst, source, location, url, name).reasons)


def test_resumable_deploy_is_found_from_recent_jobs(tmp_path):
    inst = make_inst(tmp_path)
    plan = actions.Plan("release-deploy", str(inst.root), "server", "", (), params={**FIELDS_C})
    first = jobs.new_job(inst, plan, fake_runner())
    jobs.write_json(jobs.job_dir(inst, first) / "state.json", {"status": "finished", "exit_code": 3})
    assert release.find_resumable(inst) is None  # 의도 기록이 없으면 이어 갈 것이 없다
    release.write_intent(jobs.job_dir(inst, first), step="nas")
    assert release.find_resumable(inst) == {"job_id": first, "version": FIELDS_C["version"]}
    time.sleep(0.05)
    resume = jobs.new_job(inst, actions.Plan("release-resume", str(inst.root), "server", "", (),
                                             params={"from_job": first}), fake_runner())
    jobs.write_json(jobs.job_dir(inst, resume) / "state.json", {"status": "finished", "exit_code": 0})
    assert release.find_resumable(inst) is None  # 이어서 끝났다


def test_runner_rechecks_the_same_release_target_then_deploys_and_resumes(tmp_path, monkeypatch):
    """화면이 만든 확인 대상과 실행기가 다시 만든 확인 대상이 같아야 실행된다(배포 → 결과 미확인 → 이어서 하기)."""
    from server_console import job_main
    inst = make_inst(tmp_path)
    (inst.root / ".mvhub-runtime").mkdir()
    release.save_source(inst, "\\\\NAS\\r")
    overview = {**FIELDS_C, "source": "candidate", "pending": True,
                "published": {"version": "2026.10.22-2105", "sha256": SHA_A, "file": "old.zip"}}
    read = {"ok": True, "packages": [], "overview": overview}
    monkeypatch.setattr(job_main.server_api, "verify_server", lambda inst, runner: SERVER)
    monkeypatch.setattr(release.server_api, "call", _FakeServer({
        ("GET", "item"): [(200, _notice(0)), (200, _notice(0)), (200, _notice(1)), (200, _notice(1)), (200, _notice(1))],
        ("POST", "announce"): [(200, {"item": _notice(1)})]}))
    nas = _fake_helper(monkeypatch, [read, {"ok": False, "error": "결과 확인 불가", "status": 500}, read,
                                     {"ok": True, "result": {"already": False, "version": FIELDS_C["version"]}}])
    plan = actions.plan_release_deploy(inst, SERVER, "\\\\NAS\\r", read, FIELDS_C, _notice(0))
    first = jobs.new_job(inst, plan, fake_runner(), login_email="admin@x")
    request = jobs.read_json(jobs.job_dir(inst, first) / "request.json")
    assert job_main.run_release(inst, first, request, "tok") == 3
    state = jobs.read_job(inst, first)
    assert state["status"] == "finished" and state["deploy"] == "unconfirmed" and state["announced"] is True
    assert release.find_resumable(inst) == {"job_id": first, "version": FIELDS_C["version"]}
    params, from_state, intent = release.resume_source(inst, first)
    resume = actions.plan_release_resume(inst, SERVER, "\\\\NAS\\r", first, params, from_state, intent, [])
    # 작업 순서는 request.json 수정 시각이다 — 몇 ms 안에 만든 두 작업은 Windows 시각 단위 안에서 같아질 수 있다(바쁜 PC 의 게이트에서 실패)
    os.utime(jobs.job_dir(inst, first) / "request.json", (1, 1))
    second = jobs.new_job(inst, resume, fake_runner(), login_email="admin@x")
    assert job_main.run_release(inst, second, jobs.read_json(jobs.job_dir(inst, second) / "request.json"), "tok") == 0
    # 배포: 다시 읽기 → 후보 promote(500) · 이어서: 다시 읽기(표지 그대로) → promote — 알림은 한 번뿐
    assert [c[0] for c in nas] == ["read", "promote", "read", "promote"]
    done = jobs.read_job(inst, second)
    assert done["deploy"] == "promoted" and done["version"] == FIELDS_C["version"] and release.find_resumable(inst) is None
    rows = [json.loads(r) for r in (inst.logs / names.ACTION_LOG).read_text(encoding="utf-8").splitlines()]
    assert [(r["kind"], r["result"]) for r in rows] == [("release-deploy", "started"), ("release-deploy", "failed"),
                                                        ("release-resume", "started"), ("release-resume", "success")]


def test_ui_release_page_enables_buttons_after_login_and_offers_resume(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        overview = {"version": FIELDS_C["version"], "file": FIELDS_C["file"], "sha256": SHA_C, "source": "candidate",
                    "pending": True, "published": {"version": "2026.10.22-2105", "sha256": SHA_A,
                                                   "file": "MVHub-2026.10.22-2105.zip"}}
        packages = [{"file": FIELDS_C["file"], "version": FIELDS_C["version"], "size": 89_000_000},
                    {"file": "MVHub-2026.10.22-2105.zip", "version": "2026.10.22-2105", "size": 88_000_000}]
        view = {"source": "\\\\NAS\\r", "read": {"ok": True, "packages": packages, "overview": overview},
                "notices": None, "resume": {"job_id": "f" * 32, "version": "2026.10.22-2105"}}
        app._handle(("release_view", view))
        buttons = lambda: [w.cget("text") for line in app.release_rows.winfo_children()  # noqa: E731
                           for w in line.winfo_children() if isinstance(w, ui.tk.Button)]
        controls = lambda: [w for line in app.release_rows.winfo_children() for w in line.winfo_children()
                            if isinstance(w, ui.tk.Button)]
        assert all(str(w.cget("state")) == "disabled" for w in controls())
        assert "로그인하면" in app.release_warn.cget("text") and not app.release_resume.winfo_manager()
        notices = [{**_notice(1, SHA_A), "file": "MVHub-2026.10.22-2105.zip"}]
        app._handle(("release_view", {**view, "notices": notices}))
        assert buttons() == ["배포", "해제", "삭제", "배포", "해제", "삭제"]
        assert app.release_resume.winfo_manager() == "pack"
        texts = [w.cget("text") for line in app.release_rows.winfo_children() for w in line.winfo_children()]
        assert "새 후보 · 배포 전" in texts and any("팀 배포 중" in t for t in texts) and any("알림 1회" in t for t in texts)
        app._handle(("release_view", {**view, "notices": [*notices, _notice(1)]}))
        assert buttons()[0] == "배포"  # 알림만 나간 후보는 배포 완료 표시를 하지 않는다
        assert all(str(w.cget("state")) == "disabled" for w in controls() if w.cget("text") == "삭제")
        app.release_busy = True
        app._handle(("side_started", "release", "d" * 32))
        app._handle(("side_job", "release", "d" * 32, {"status": "finished", "kind": "release-deploy", "exit_code": 3,
                                                       "announced": True, "deploy": "unconfirmed", "error": "500"}, ""))
        assert "알림은 나갔지만" in app.release_note.cget("text") and app.release_busy is False
        app._handle(("release_view", {**view, "notices": None, "auth_expired": True}))
        assert app.session is None
    finally:
        root.destroy()


@pytest.mark.parametrize("read", [
    {"ok": False, "error": "NAS 연결 오류 1326"},
    {"ok": True, "packages_error": "NAS 연결 오류 1326"},
    {"ok": True, "packages": []},
])
def test_ui_distinguishes_unreadable_release_folder_from_empty(tmp_path, monkeypatch, read):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        app._handle(("release_view", {"source": "\\\\NAS\\releases", "read": read, "notices": None}))
        labels = [w.cget("text") for w in app.release_rows.winfo_children() if isinstance(w, ui.tk.Label)]
        expected = "릴리스가 없습니다" if read.get("packages") == [] else "릴리스 목록을 읽지 못했습니다"
        assert labels == [expected] and not errors
    finally:
        root.destroy()


def test_ui_address_page_prefills_the_current_notice_without_overwriting_edits(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        app._handle(("addresses", [("이더넷", "192.0.2.10")]))
        assert "http://192.0.2.10:8010" in app.address_now.cget("text")
        current = {"revision": 4, "url": "http://192.0.2.10:8010", "name": "팀 서버", "announced_at": "2026-10-23"}
        view = {"source": "\\\\NAS\\r", "location": {"ok": True, "announcement": current}, "state": {}}
        app._handle(("address_view", view))
        assert (app.url_entry.get(), app.name_entry.get()) == ("http://192.0.2.10:8010", "팀 서버")
        assert "판 4" in app.location_label.cget("text")
        app.url_entry.insert("end", "1")
        app._handle(("address_view", view))
        assert app.url_entry.get() == "http://192.0.2.10:80101"
        app._handle(("address_view", {**view, "location": {"ok": False, "error": "시간 초과"}}))
        assert "읽지 못했습니다" in app.location_label.cget("text")
        app.address_busy = True
        app._handle(("side_started", "address", "e" * 32))
        app._handle(("side_job", "address", "e" * 32, {"status": "finished", "kind": "address-notice", "exit_code": 0,
                                                       "announcement": {"revision": 5}}, ""))
        assert "판 5" in app.address_note.cget("text") and app.address_busy is False
    finally:
        root.destroy()


@pytest.mark.parametrize("state,expected", [
    ({"status": "finished", "kind": "release-deploy", "exit_code": 0, "deploy": "already", "version": "v1"}, "이미 팀에"),
    ({"status": "finished", "kind": "release-deploy", "exit_code": 0, "deploy": "promoted", "rolled_back": True,
      "version": "v1"}, "되돌렸습니다"),
    ({"status": "finished", "kind": "release-deploy", "exit_code": 3, "announced": None, "error": "x"}, "알림 결과를 확인할 수 없어"),
    ({"status": "finished", "kind": "release-deploy", "exit_code": 1, "announced": True, "deploy": "failed",
      "error": "바뀜"}, "알림은 나갔지만 팀 배포는 하지 못했습니다"),
    ({"status": "finished", "kind": "release-deploy", "exit_code": 1, "announced": False, "error": "로그인"}, "실패: 로그인"),
    ({"status": "finished", "kind": "release-announce", "exit_code": 0, "revision": 3}, "3번째"),
    ({"status": "finished", "kind": "release-remove", "exit_code": 0}, "거뒀습니다"),
    ({"status": "check_needed", "kind": "release-deploy"}, "[이어서 하기]"),
])
def test_release_result_text_separates_notice_from_nas(state, expected):
    from server_console import ui
    assert expected in ui.area_result_text(state)[0]
    assert ui._built_at("2026.10.22-2105") == "10-22 21:05"


# ---------- 2단계 독립 리뷰 1차 고침 ----------

def test_unconfirmed_result_blocks_new_jobs_until_someone_checks(tmp_path):
    """'결과 미확인'(종료 코드 3 — 복사가 계속될 수 있음·NAS 결과 모름)도 사람이 확인하기 전에는 새 작업을 막는다(Codex P1)."""
    from server_console import ui
    inst, plan, job_id = _job(tmp_path)
    jobs.write_json(jobs.job_dir(inst, job_id) / "state.json", {"status": "finished", "exit_code": 3, "pid": 1})
    assert jobs.unresolved_jobs(inst) == [job_id]
    assert "업데이트 화면에서 확인" in actions.plan_backup_run(inst, {"task": GOOD_TASK, "setting": {"target_id": "o"}},
                                                         jobs.unresolved_jobs(inst)).reasons[0]
    state = jobs.read_job(inst, job_id)
    assert jobs.needs_check(state) and "[확인했음]" in ui.job_result_text({**state, "kind": "backup-run"})[0]
    jobs.acknowledge(inst, job_id)
    assert jobs.unresolved_jobs(inst) == []
    second = jobs.new_job(inst, plan, fake_runner())
    jobs.write_json(jobs.job_dir(inst, second) / "state.json", {"status": "finished", "exit_code": 1, "pid": 1})
    assert jobs.unresolved_jobs(inst) == []  # 실패(1)는 결과가 분명하다 — 막지 않는다
    with pytest.raises(jobs.JobError):
        jobs.acknowledge(inst, second)


def test_resume_chain_skips_dead_attempts_but_not_live_ones(tmp_path):
    """배포 D 사망 → 재개 R 사망 → 다시 재개: R 은 막지 않고, 도는 재개는 막는다. 끝내면 D·R 을 함께 확인 처리(Codex P2)."""
    inst = make_inst(tmp_path)
    deploy = jobs.new_job(inst, actions.Plan("release-deploy", str(inst.root), "server", "", (),
                                             params={"release_dir": "\\\\NAS\\r", **FIELDS_C, "mode": "deploy"}),
                          fake_runner())
    jobs.write_json(jobs.job_dir(inst, deploy) / "state.json", {"status": "check_needed", "pid": 1})
    release.write_intent(jobs.job_dir(inst, deploy), step="nas")
    resume = actions.Plan("release-resume", str(inst.root), "server", "", (), params={"from_job": deploy})
    dead = jobs.new_job(inst, resume, fake_runner())
    jobs.write_json(jobs.job_dir(inst, dead) / "state.json", {"status": "runner_error", "error": "x"})
    live = jobs.new_job(inst, resume, fake_runner())
    jobs.write_json(jobs.job_dir(inst, live) / "state.json", {"status": "running", "pid": os.getpid(),
                                                              "created": jobs.process_created(os.getpid())})
    chain = release.resume_chain(inst, deploy)
    assert chain == (dead,)
    params, state, intent = release.resume_source(inst, deploy)
    plan = actions.plan_release_resume(inst, SERVER, "\\\\NAS\\r", deploy, params, state, intent,
                                       jobs.unresolved_jobs(inst), chain)
    assert isinstance(plan, actions.Refusal) and plan.reasons == (
        f"이전 작업({live[:8]})이 진행 중이거나 결과를 확인하지 않았습니다 — 업데이트 화면에서 확인하세요",)
    jobs.write_json(jobs.job_dir(inst, live) / "state.json", {"status": "finished", "exit_code": 1, "pid": 1})
    chain = release.resume_chain(inst, deploy)
    assert set(chain) == {dead, live}
    assert isinstance(actions.plan_release_resume(inst, SERVER, "\\\\NAS\\r", deploy, params, state, intent,
                                                  jobs.unresolved_jobs(inst), chain), actions.Plan)
    release.settle_chain(inst, deploy, chain)
    assert jobs.unresolved_jobs(inst) == []


def test_ui_intake_and_release_buttons_are_separate_and_old_releases_can_be_shown(tmp_path, monkeypatch):
    """두 화면이 '이어서 하기'·'다시 받기' 단추를 서로 덮지 않는다 · 9개째부터의 옛 릴리스도 [더 보기]로 고를 수 있다(Codex P2)."""
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        app._handle(("status", _status(None)))
        app._handle(("intake_value", True, time.time()))
        intake_resume = app.resume_button
        assert intake_resume.cget("text") == "▶ 다시 받기" and intake_resume.winfo_manager() == "pack"
        rows = [{"file": f"MVHub-2026.10.{d:02d}-1200.zip", "version": f"2026.10.{d:02d}-1200", "size": 1}
                for d in range(20, 8, -1)]  # 12개
        overview = {"source": "latest", "published": {"version": rows[0]["version"], "sha256": SHA_A,
                                                      "file": rows[0]["file"]}}
        view = {"source": "\\\\NAS\\r", "read": {"ok": True, "packages": rows, "overview": overview},
                "notices": [], "resume": {"job_id": "f" * 32, "version": "2026.10.20-1200"}}
        app._handle(("release_view", view))
        assert app.release_resume is not intake_resume and app.release_resume.winfo_manager() == "pack"
        assert app.resume_button.cget("text") == "▶ 다시 받기"  # 릴리스 화면이 생성 접수 단추를 바꾸지 않았다
        app._handle(("intake_value", False, time.time()))
        assert app.release_resume.winfo_manager() == "pack"  # 생성 접수 화면이 릴리스 단추를 숨기지 않았다
        lines = lambda: [w for w in app.release_rows.winfo_children() if isinstance(w, ui.tk.Frame)]  # noqa: E731
        more = [w for w in app.release_rows.winfo_children() if isinstance(w, ui.tk.Button)]
        assert len(lines()) == 8 and more and "4개 더 보기" in more[0].cget("text")
        more[0].invoke()
        assert len(lines()) == 12 and "v2026.10.09-1200" in [w.cget("text") for line in lines()
                                                            for w in line.winfo_children()]
        # 길어진 목록은 스크롤로 끝까지 닿는다 — 아래 결과·이어서 하기 줄은 목록 밖이라 밀려나지 않는다
        app.show("release")
        root.update()
        region = app.release_canvas.bbox("all")
        assert region and region[3] - region[1] >= sum(line.winfo_reqheight() for line in lines())
        app.release_canvas.yview_moveto(1.0)
        root.update()
        assert app.release_canvas.yview()[1] == 1.0
        assert app.release_note.master.master is app.release_canvas.master.master  # 결과 줄은 스크롤 영역 밖
        assert app.release_resume.winfo_manager() == "pack"
    finally:
        root.destroy()


def test_ui_unlocks_update_buttons_when_a_blocking_job_is_settled_elsewhere(tmp_path, monkeypatch):
    """업데이트 화면에서 '결과 미확인'으로 잠긴 배포가 이어서 하기로 확인 처리되면 잠금과 [확인했음]을 거둔다(Codex 재검토 P2)."""
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        job = "a" * 32
        app._handle(("job_started", job))
        view = app.job_view
        unconfirmed = {"status": "finished", "kind": "release-deploy", "exit_code": 3, "announced": True,
                       "deploy": "unconfirmed", "error": "500"}
        app._show_job(view, [], unconfirmed)
        assert app.ack_button.winfo_manager() == "pack" and str(app.start_button.cget("state")) == "disabled"
        app._show_job(view, [], unconfirmed)  # 같은 알림이 또 와도 그대로
        assert app.ack_button.winfo_manager() == "pack"
        app._show_job(view, [], {**unconfirmed, "acknowledged": True})
        assert not app.ack_button.winfo_manager() and str(app.start_button.cget("state")) == "normal"
        app.busy = True  # 다른 요청을 확인하는 중이면 단추를 건드리지 않는다
        app._set_start_buttons("disabled")
        app.ack_button.pack(side="left")
        app._show_job(view, [], {**unconfirmed, "acknowledged": True})
        assert str(app.start_button.cget("state")) == "disabled"
    finally:
        root.destroy()


# ---------- 기록 보기 1단계(10-24 Jay: 한눈에 — 한국 시각·사람 문장·누가 무엇을 표, 접속 이력은 남기지 않음) ----------

def test_log_lines_use_korean_time_and_read_as_sentences():
    def text(payload):
        return logs.parse_json_line(json.dumps(payload)).text
    seen = text({"ts": "2026-10-24T04:11:02.5+00:00", "event": "worker_telemetry_received", "worker_name": "커비",
                 "received_items": 2, "upserted_items": 2, "skipped_items": 0, "active_items": 1,
                 "completed_items": 1, "failed_items": 0})
    assert seen.startswith("[2026-10-24 13:11:02]") and "커비 생성 정보 2건 · 진행 중 1 · 완료 1" in seen
    assert "수신=" not in seen and "실패" not in seen  # 0 은 빼고 말로
    assert text({"ts": "2026-10-23T20:00:00", "event": "startup_ready"}).startswith("[2026-10-24 05:00:00]")  # 시간대 없으면 UTC
    assert "브라우저 연결 +1 → 지금 창 12개 · 6명" in text(
        {"ts": "2026-10-24T04:12:00+00:00", "event": "browser_connected", "connections": 12, "connected_accounts": 6})
    assert "브라우저 연결 −1 → 지금 창 11개 · 6명" in text(
        {"event": "browser_disconnected", "connections": 11, "connected_accounts": 6})
    change = text({"ts": "2026-10-24T05:02:11+00:00", "event": "audit_change", "audit_action": "project.updated",
                   "target_type": "project", "project_id": "p_1", "changed_fields": ["name"]})
    assert "설정 변경 · 프로젝트 고침 (바뀐 칸: 이름)" in change and "p_1" not in change
    assert text({"ts": "not a time", "event": "startup_ready"}).startswith("[not a time]")  # 못 읽는 시각도 줄은 그대로
    assert text({"ts": "2026-10-24T04:13:00+00:00", "event": "audit_change", "audit_action": "new.action"}).count(
        "new.action") == 1  # 모르는 동작은 코드 그대로


def test_server_window_connection_noise_is_counted_not_shown(tmp_path):
    inst = make_inst(tmp_path)
    window = inst.logs / "server_console.log"
    window.write_text('INFO:     connection open\nINFO:     192.168.1.97:49588 - "WebSocket /ws" [accepted]\n'
                      "INFO:     connection closed\n[task_launch] configured python: C:\\Py\\python.exe\n"
                      'INFO:     192.168.1.97:5000 - "GET /api/x HTTP/1.1" 500\n', encoding="utf-8")
    hub = logs.LogHub(inst)
    shown = [line.text for line in hub.poll()]
    assert hub.hidden == 3 and any("[task_launch]" in t for t in shown) and any("500" in t for t in shown)
    assert not any("connection open" in t or "WebSocket /ws" in t for t in shown)


def _activity_dbs(tmp_path):
    """서버 DB 두 개의 필요한 칸만 — 감사 기록의 행위자는 creator uid 와 이메일 지문 두 모양."""
    import hashlib
    import sqlite3
    from contextlib import closing
    inst = make_inst(tmp_path)
    inst.content_db.parent.mkdir(parents=True)
    with closing(sqlite3.connect(inst.content_db)) as conn, conn:
        conn.executescript(
            "CREATE TABLE account(email TEXT PRIMARY KEY, name TEXT, password_hash TEXT, creator_uid TEXT);"
            "CREATE TABLE creator(uid TEXT PRIMARY KEY, name TEXT);"
            "CREATE TABLE project(id TEXT PRIMARY KEY, name TEXT);"
            "CREATE TABLE audit_event(id TEXT PRIMARY KEY, action TEXT, actor_uid TEXT, target_type TEXT,"
            " target_id TEXT, project_id TEXT, fields TEXT, details TEXT, created_at TEXT);"
            "CREATE TABLE workspace_member(workspace_id TEXT, account_email TEXT, last_seen_at TEXT);")
        conn.executemany("INSERT INTO account VALUES(?,?,?,?)", [
            ("jay@x.com", "제이", "pbkdf2$secret", "uid_jay"), ("kirby@x.com", "", "pbkdf2$secret", "uid_kirby"),
            ("quiet@x.com", "조용", "pbkdf2$secret", None),
            ("boss@corp.com", "boss@corp.com", "pbkdf2$secret", None)])  # 이름 칸에 이메일을 적은 계정
        conn.execute("INSERT INTO creator VALUES('uid_kirby', '커비')")
        conn.execute("INSERT INTO project VALUES('p_7f3a', 'MV 3화')")
        kirby = "account:" + hashlib.sha256(b"kirby@x.com").hexdigest()[:20]
        conn.executemany("INSERT INTO audit_event VALUES(?,?,?,?,?,?,?,?,?)", [
            ("a1", "project.updated", "uid_jay", "project", "p_7f3a", "p_7f3a", '["name"]', "{}", "2026-10-24T05:02:11.000Z"),
            ("a2", "account.global_roles_changed", kirby, "account", kirby, None, '["global_roles"]', "{}",
             "2026-10-24T04:40:00.000Z"),
            ("a3", "server.backup_replica_target_change_failed", "uid_gone", "server", None, None, "[]", "{}",
             "2026-10-23T09:00:00.000Z")])
        conn.executemany("INSERT INTO workspace_member VALUES(?,?,?)", [
            ("w1", "kirby@x.com", "2026-10-24 05:24:00"), ("w1", "quiet@x.com", "2026-09-01 00:00:00")])
    manage = inst.data_dir / "db" / "manage_hub.db"
    with closing(sqlite3.connect(manage)) as conn, conn:
        conn.execute("CREATE TABLE team_generation_fact(account_email TEXT, creator_name TEXT, project_name TEXT,"
                     " folder_path TEXT, model TEXT, status TEXT, real_credits REAL, est_credits REAL, sort_ts REAL,"
                     " created_at TEXT, is_deleted INTEGER)")
        at = lambda text: datetime.fromisoformat(text).timestamp()  # noqa: E731
        conn.executemany("INSERT INTO team_generation_fact VALUES(?,?,?,?,?,?,?,?,?,?,?)", [
            ("kirby@x.com", "커비", "MV 3화", "EP03/S12/C03", "seedance_2_0", "running", None, 12.5,
             at("2026-10-24T05:21:00+00:00"), "2026-10-24 05:21:00", 0),
            ("kirby@x.com", "커비", "MV 3화", "EP03\\S12\\C02", "nano_banana_flash", "done", 2, 2,
             at("2026-10-24T05:18:00+00:00"), "2026-10-24 05:18:00", 0),
            ("jay@x.com", "제이", None, None, "nano_banana_flash", "failed", 0, None,
             at("2026-10-23T09:40:00+00:00"), "2026-10-23 09:40:00", 0),
            ("jay@x.com", "제이", "MV 3화", "x", "m", "done", 1, 1, at("2026-10-24T05:30:00+00:00"), "", 1)])  # 지운 것
    return inst, manage


def test_activity_tables_show_names_in_korean_time_and_nothing_else(tmp_path):
    from server_console import activity
    inst, manage = _activity_dbs(tmp_path)
    before = {p: p.read_bytes() for p in (inst.content_db, manage)}
    now = datetime.fromisoformat("2026-10-24T05:30:00+00:00")  # 한국 14:30
    out = activity.read_activity(inst, now=now)
    assert out["errors"] == {}
    assert [(r["when"], r["who"], r["where"], r["status"], r["credits"], r["tone"]) for r in out["generations"]] == [
        ("14:21", "커비", "MV 3화 › S12/C03", "진행 중", "12.5 (추정)", "run"),
        ("14:18", "커비", "MV 3화 › S12/C02", "완료", "2", "ok"),
        ("10-23 18:40", "제이", "프로젝트 없음", "실패", "0", "bad")]  # 지운 것은 빼고
    assert [(r["when"], r["who"], r["what"], r["target"], r["fields"]) for r in out["changes"]] == [
        ("14:02", "제이", "프로젝트 고침", "「MV 3화」", "이름"),
        ("13:40", "커비", "계정 권한 바꿈", "커비", "권한"),             # 이메일 지문 → 이름(생성자 이름이 먼저)
        ("10-23 18:00", "팀원", "백업 복사 위치 변경 실패", "서버", "—")]
    assert out["changes"][2]["tone"] == "bad"
    assert [(r["who"], r["last_gen"], r["agent"], r["today"]) for r in out["people"]] == [
        ("커비", "14:21", "14:24", "2"), ("제이", "10-23 18:40", "—", "0")]  # 7일 넘게 조용한 사람은 빠진다
    dumped = json.dumps(out, ensure_ascii=False)
    assert "@" not in dumped and "uid_" not in dumped and "account:" not in dumped and "pbkdf2" not in dumped
    assert {p: p.read_bytes() for p in before} == before  # 읽기만


def test_activity_still_shows_changes_without_the_manage_db(tmp_path):
    from server_console import activity
    inst, manage = _activity_dbs(tmp_path)
    manage.unlink()
    out = activity.read_activity(inst, now=datetime.fromisoformat("2026-10-24T05:30:00+00:00"))
    assert out["generations"] == [] and "관리 DB" in out["errors"]["generations"]
    assert len(out["changes"]) == 3 and out["people"][0]["who"] == "커비"  # 에이전트 보고만으로도
    assert (out["people"][0]["today"], out["people"][0]["last_gen"]) == ("—", "—")  # 못 읽었으면 '0건'이 아니라 모름


def test_activity_review_cases_masked_names_temp_uids_blank_times_and_bad_rows(tmp_path):
    """Codex 리뷰(10-24): 이름 칸의 이메일 · 임시 uid 'acct:<email>' 의 지문 · sort_ts 빈 생성 · fields 'null' · 7일 경계."""
    import hashlib
    import sqlite3
    from contextlib import closing
    from server_console import activity
    inst, manage = _activity_dbs(tmp_path)
    now = datetime.fromisoformat("2026-10-24T05:30:00+00:00")
    temp = "account:" + hashlib.sha256(b"acct:quiet@x.com").hexdigest()[:20]
    boss = "account:" + hashlib.sha256(b"boss@corp.com").hexdigest()[:20]
    with closing(sqlite3.connect(inst.content_db)) as conn, conn:
        conn.executemany("INSERT INTO audit_event VALUES(?,?,?,?,?,?,?,?,?)", [
            ("b1", "project.created", temp, "project", "p_new", "p_new", "null", "{}", "2026-10-24T05:10:00.000Z"),
            ("b2", "generation.published", boss, "generation", "g_9", None, '["status"]', "{}",
             "2026-10-24T05:05:00.000Z")])
        conn.execute("INSERT INTO workspace_member VALUES('w2', 'boss@corp.com', ?)",
                     ((now - timedelta(days=7)).strftime("%Y-%m-%d %H:%M:%S"),))  # 정확히 7일 전 = 포함
    with closing(sqlite3.connect(manage)) as conn, conn:
        conn.execute("INSERT INTO team_generation_fact VALUES('quiet@x.com', '조용', 'MV 3화', 'a/b', 'm', 'done',"
                     " 1, 1, NULL, '2026-10-24 05:25:00', 0)")  # sort_ts 없음 — created_at 으로
    out = activity.read_activity(inst, now=now)
    assert out["errors"] == {}
    assert (out["generations"][0]["when"], out["generations"][0]["who"]) == ("14:25", "조용")  # 맨 위로 정렬
    people = [(r["who"], r["last_gen"], r["agent"], r["today"]) for r in out["people"]]
    assert people[0] == ("조용", "14:25", "09-01 09:00", "1")  # 빈 sort_ts 도 오늘·마지막 생성에 든다
    assert ("boss", "—", "10-17 14:30", "0") in people  # 정확히 7일 전 보고는 든다
    changes = {r["what"]: r for r in out["changes"]}
    assert changes["프로젝트 만듦"]["who"] == "조용" and changes["프로젝트 만듦"]["fields"] == "—"  # 임시 uid · 'null'
    assert changes["공유(발행)"]["who"] == "boss"  # 이름 칸의 이메일은 앞부분만
    assert "@" not in json.dumps(out, ensure_ascii=False)


@pytest.mark.parametrize("raw,expected", [
    ("boss@corp", "boss"),                                  # 서버는 '@' 만 보고 계정을 받는다
    ("제이 <jay@x.com>", "제이 <jay>"),
    ("user_3FZ90bU5fTpvQec78Ttna7LvLoj", "(식별자)"),
    ("account:" + "a" * 20, "(식별자)"),
    ("acct:jay@x.com 님", "(식별자) 님"),
    ("MV 3화\x07\n", "MV 3화"),
    ("x" * 100, "x" * 80 + "…"),
    ("@제이", "@제이"),                                      # 앞에 글자가 없으면 이메일 아님
])
def test_shown_masks_emails_and_identifiers(raw, expected):
    from server_console import activity
    assert activity.shown(raw) == expected


def test_every_screen_value_is_masked_end_to_end(tmp_path):
    """이름·생성자 이름·모델·프로젝트·폴더·대상에 이메일·uid·지문이 들어 있어도 표에는 안 나온다."""
    import sqlite3
    from contextlib import closing
    from server_console import activity
    inst, manage = _activity_dbs(tmp_path)
    with closing(sqlite3.connect(inst.content_db)) as conn, conn:
        conn.execute("UPDATE account SET name='ops@corp' WHERE email='quiet@x.com'")
        # 이름도 생성자 이름도 없는 계정 — 이메일 앞부분이 uid 모양이면 그것도 가린다(Codex 3차)
        conn.execute("INSERT INTO account VALUES('user_abcdefgh1234@corp.example', NULL, 'h', NULL)")
        conn.execute("INSERT INTO workspace_member VALUES('w3', 'user_abcdefgh1234@corp.example', '2026-10-24 05:00:00')")
        conn.execute("UPDATE project SET name='MV user_ABCDEFGH1234 jay@x.com'")
        conn.execute("UPDATE audit_event SET action='custom@corp.action' WHERE id='a3'")
    with closing(sqlite3.connect(manage)) as conn, conn:
        conn.execute("UPDATE team_generation_fact SET model='m@corp', project_name='p acct:jay@x.com',"
                     " folder_path='EP/kirby@x.com/C1', account_email='ghost@nowhere', creator_name='user_ZZZZZZZZ9999'"
                     " WHERE account_email='jay@x.com'")
    out = activity.read_activity(inst, now=datetime.fromisoformat("2026-10-24T05:30:00+00:00"))
    dumped = json.dumps(out, ensure_ascii=False)
    for leak in ("@", "user_", "account:", "acct:"):
        assert leak not in dumped, leak
    assert any(r["who"] == "(식별자)" and r["model"] == "m" for r in out["generations"])


def test_activity_is_not_read_while_the_server_is_not_ok(tmp_path, monkeypatch):
    """복원·이사로 DB 파일을 바꾸는 동안 읽기 연결이 끼지 않게 — 서버가 정상일 때만 읽고, 아니면 마지막 표에 알림만."""
    from server_console import activity
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        monkeypatch.setattr(activity, "read_activity", lambda inst: pytest.fail("서버가 정상이 아닌데 DB 를 읽었다"))
        assert app._activity_step(100.0, 0.0, server_ok=False) == 100.0
        assert app.queue.get_nowait() == ("activity_paused", "서버가 정상일 때만 DB 를 읽습니다")
        assert app._activity_step(110.0, 100.0, server_ok=True) == 100.0  # 30초 안에는 다시 안 읽는다
        app.page = "intake"
        assert app._activity_step(200.0, 100.0, server_ok=True) == 100.0  # 다른 화면이면 안 읽는다
        app.page = "status"
        monkeypatch.setattr(activity, "read_activity", lambda inst: {"generations": [], "changes": [], "people": [],
                                                                     "errors": {}, "read_at": 1761283800.0})
        assert app._activity_step(200.0, 100.0, server_ok=True) == 200.0
        app._handle(app.queue.get_nowait())
        tree, note = app.tables["generation"]
        assert note.cget("text") == "14:30:00 읽음 · 0줄"  # 읽은 시각도 한국 시각(서버 OS 는 UTC)
        app._handle(("activity_paused", "서버가 정상일 때만 DB 를 읽습니다"))
        assert note.cget("text") == "서버가 정상일 때만 DB 를 읽습니다 — 마지막 14:30:00 읽음"
        app._render_tables()  # 작업자 칸을 바꿔 다시 그려도 알림은 남는다
        assert note.cget("text") == "서버가 정상일 때만 DB 를 읽습니다 — 마지막 14:30:00 읽음"
        app._handle(("activity", {"generations": [], "changes": [], "people": [{"who": "커비", "tone": "muted"}],
                                  "errors": {"generations": "관리 DB 를 읽지 못했습니다(x)"}, "read_at": 1.0}))
        assert app.tables["connection"][1].cget("text") == "일부만 읽음: 관리 DB 를 읽지 못했습니다(x)"
        assert errors == []
    finally:
        root.destroy()


def test_ui_tables_follow_the_worker_filter_and_show_read_errors(tmp_path, monkeypatch):
    from server_console import activity
    inst, _manage = _activity_dbs(tmp_path)
    data = activity.read_activity(inst, now=datetime.fromisoformat("2026-10-24T05:30:00+00:00"))
    ui, root, app, errors = _app(tmp_path / "ui", monkeypatch)
    try:
        app._handle(("activity", data))
        tree, note = app.tables["generation"]
        assert len(tree.get_children()) == 3 and "읽음 · 3줄" in note.cget("text")
        assert tree.item(tree.get_children()[0])["values"][1] == "커비"
        assert {"커비", "제이"} <= set(app.worker_filter.cget("values"))
        app.worker_filter.set("커비")
        app._render_tables()
        assert len(tree.get_children()) == 2 and len(app.tables["settings"][0].get_children()) == 1
        app._handle(("activity", {**data, "generations": [], "errors": {"generations": "관리 DB 를 읽지 못했습니다(x)"}}))
        assert "관리 DB" in note.cget("text") and str(note.cget("fg")) == ui.AMBER
        app._handle(("noise", 238))
        assert "238줄 숨김" in app.noise_label.cget("text")
        assert errors == []
    finally:
        root.destroy()


def test_ui_log_panels_keep_independent_scrollbars_and_logs_at_minimum_size(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        root.deiconify()
        root.geometry("1000x640")
        for key in ("generation", "settings", "connection", "server"):
            if key not in app.texts:
                continue
            app.notebook.select(list(app.texts).index(key))
            root.update()
            text = app.texts[key]
            assert text.winfo_height() >= 30
            widgets = [text]
            if key in app.tables:
                widgets.append(app.tables[key][0])
            if key == "connection":
                widgets.append(app.presence_tree)
            assert len({w.master for w in widgets}) == len(widgets)
            for widget in widgets:
                scrollbars = [w for w in widget.master.winfo_children() if isinstance(w, ui.ttk.Scrollbar)]
                assert {str(w.cget("orient")) for w in scrollbars} == {"vertical", "horizontal"}
                assert widget.cget("yscrollcommand") and widget.cget("xscrollcommand")
        style = ui.ttk.Style(root)
        for orientation in ("Vertical", "Horizontal"):
            name = f"{orientation}.TScrollbar"
            assert style.lookup(name, "troughcolor") == ui.BG2
            assert style.lookup(name, "background", ("active",)) == ui.LIME
            assert style.lookup(name, "background", ("pressed",)) == ui.LIME
        assert errors == []
    finally:
        root.destroy()


def test_ui_connection_columns_share_height_and_keep_status_and_log_visible(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        app.session = ui.server_api.Session(SERVER, "token", "admin@x")
        people = [{"who": f"작업자 {index}", "last_gen": "10-27 14:20", "agent": "14:21", "today": index}
                  for index in range(30)]
        app._handle(("activity", {"people": people, "read_at": time.time(), "errors": {}}))
        app.presence = {"rows": {"people": [{"name": f"작업자 {i}", "app": 2, "agent": True} for i in range(30)]},
                        "read_at": time.time()}
        app._render_presence()
        app.notebook.select(list(app.texts).index("connection"))
        root.deiconify()
        for width, height in ((1000, 640), (1280, 800)):
            root.geometry(f"{width}x{height}")
            root.update()
            left, right, detail = app.presence_tree, app.tables["connection"][0], app.texts["connection"]
            assert left.winfo_rootx() < right.winfo_rootx()
            assert left.winfo_rooty() == right.winfo_rooty()
            assert left.winfo_height() == right.winfo_height() and left.winfo_height() > 30
            assert detail.winfo_rooty() >= left.winfo_rooty() + left.winfo_height()
            assert detail.winfo_height() >= 30
            panels = [head.master for head in app.connection_heads]
            ratio = panels[0].winfo_width() / sum(panel.winfo_width() for panel in panels)
            assert 0.43 <= ratio <= 0.47
            left.yview_moveto(1.0)
            assert left.yview()[0] > 0 and right.yview()[0] == 0
            left.yview_moveto(0)
            for head in app.connection_heads:
                assert all(label.winfo_height() >= label.winfo_reqheight() for label in head.winfo_children())
        detail.configure(state="normal")
        detail.insert("end", "접속 상세 로그 보존\n")
        detail.configure(state="disabled")
        panes = detail.master.master.master
        before = detail.winfo_height()
        panes.sash_place(0, 0, 240)
        root.update()
        assert detail.winfo_height() != before and "접속 상세 로그 보존" in detail.get("1.0", "end")
        app.worker_filter.set("작업자 2")
        app._render_tables()
        assert len(right.get_children()) == 1 and len(left.get_children()) == 30
        app._handle(("activity_paused", "서버가 정상일 때만 DB를 읽습니다 — 연결 상태를 확인하는 동안 마지막 결과를 유지합니다"))
        app.presence = {"error": "서버 응답을 읽지 못했습니다 — 관리자 로그인 상태와 네트워크 연결을 확인하세요"}
        app._render_presence()
        for width, height in ((1000, 640), (1280, 800)):
            root.geometry(f"{width}x{height}")
            root.update()
            assert "마지막" in app.tables["connection"][1].cget("text")
            assert "관리자 로그인" in app.presence_note.cget("text")
            assert left.winfo_rooty() == right.winfo_rooty() and left.winfo_height() == right.winfo_height()
            for head in app.connection_heads:
                assert all(label.winfo_height() >= label.winfo_reqheight() for label in head.winfo_children())
        app.logout()
        root.update()
        assert app.presence_note.cget("text") == "관리자로 로그인하면 보입니다"
        assert errors == []
    finally:
        root.destroy()


def test_ui_address_wrap_uses_actual_width_and_keeps_diagnostics_and_notice(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        path = "\\\\192.0.2.3\\공유 폴더\\" + "긴 릴리스 폴더\\" * 5 + "server-location.json"
        diagnostic = f"[Errno 22] Invalid argument: '{path}'"
        current = {"revision": 4, "url": "http://192.0.2.10:8010", "name": "검증용 서버 이름 " * 5,
                   "announced_at": "2026-10-27T14:30:00+09:00"}
        app.show("address")
        root.deiconify()
        for width, height in ((1000, 640), (1280, 800)):
            root.geometry(f"{width}x{height}")
            for location in ({"ok": False, "error": diagnostic}, {"ok": True, "announcement": current}):
                app._handle(("address_view", {"source": "\\\\NAS\\r", "location": location, "state": {}}))
                root.update()
                for label in app.address_wrapped_labels:
                    assert label.cget("anchor") == "w"
                    assert int(label.cget("wraplength")) == label.winfo_width()
                    assert label.winfo_height() >= label.winfo_reqheight()
                    assert label.winfo_rootx() >= label.master.winfo_rootx()
                    assert label.winfo_rootx() + label.winfo_width() <= label.master.winfo_rootx() + label.master.winfo_width()
                    assert label.winfo_rooty() + label.winfo_height() <= root.winfo_rooty() + root.winfo_height()
                text = app.location_label.cget("text")
                assert "\n" in text and (diagnostic in text if not location["ok"] else current["name"] in text)
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_grid_checks_only_confirmed_actions_and_protects_current_files(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        row = {"file": FIELDS_C["file"], "version": FIELDS_C["version"], "size": 100}
        view = {"source": "\\\\NAS\\r", "read": {"ok": True, "packages": [row]}, "notices": []}
        app._handle(("release_view", view))
        line = app.release_rows.winfo_children()[0]
        buttons = [w for w in line.winfo_children() if isinstance(w, ui.tk.Button)]
        assert [w.cget("text") for w in buttons] == ["배포", "해제", "삭제"]
        assert str(buttons[2].cget("state")) == "normal"
        assert [int(w.grid_info()["column"]) for w in buttons] == [5, 6, 7]
        app._handle(("release_view", {**view, "removed_files": [row["file"]]}))
        line = app.release_rows.winfo_children()[0]
        assert all("✓" not in w.cget("text") for w in line.winfo_children())
        remove = next(w for w in line.winfo_children() if isinstance(w, ui.tk.Button) and w.cget("text") == "해제")
        assert remove.cget("background") == ui.PANEL2 and str(remove.cget("state")) == "disabled"
        app._handle(("release_view", {**view, "removed_files": [row["file"]], "notices": [_notice(1)]}))
        line = app.release_rows.winfo_children()[0]
        assert not any(w.cget("text") == "✓ 해제" for w in line.winfo_children())
        app.session = ui.server_api.Session(SERVER, "token", "admin@x")
        app.release_view = {**view, "read": {**view["read"], "overview": {"source": "candidate", **FIELDS_C}}}
        app._begin_release("release-delete", row)
        assert app.release_busy is False and "삭제할 수 없습니다" in app.release_note.cget("text")
        assert errors == []
    finally:
        root.destroy()


def test_ui_delete_plan_rechecks_file_and_all_matching_notices(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    calls = []
    read = {"ok": True, "packages": [{"file": FIELDS_C["file"]}]}
    fields = {**FIELDS_C, "sidecars": {}}
    notice = _notice(1)
    try:
        monkeypatch.setattr(ui.server_api, "verify_server", lambda *_args: SERVER)
        monkeypatch.setattr(jobs, "unresolved_jobs_or_repair", lambda *_args: [])
        monkeypatch.setattr(release, "release_source", lambda _inst: "\\\\NAS\\r")
        def helper(_inst, _scratch, _source, command, *args, **_kwargs):
            calls.append((command, args))
            return read if command == "read" else {"ok": True, "manifest": fields}
        monkeypatch.setattr(release, "helper", helper)
        monkeypatch.setattr(release, "find_delete_notice", lambda _server, _token, actual: notice if actual == fields else None)
        monkeypatch.setattr(actions, "plan_release_delete", lambda *_args: _args)
        app._release_plan_worker("release-delete", {"file": FIELDS_C["file"]},
                                 ui.server_api.Session(SERVER, "token", "admin@x"))
        assert calls == [("read", ()), ("delete-info", (FIELDS_C["file"],))]
        app.queue.get_nowait()  # 오래 걸릴 수 있는 파일 지문 읽기 안내
        event = app.queue.get_nowait()
        assert event[:2] == ("area_plan", "release")
        assert event[2][3:] == (read, fields, notice, [])
        assert ui.area_result_text({"status": "finished", "kind": "release-delete", "exit_code": 0}) == \
            ("완료: 릴리스 파일을 삭제했습니다.", ui.LIME)
        text, color = ui.area_result_text({"status": "finished", "kind": "release-delete", "exit_code": 3})
        assert "결과 미확인" in text and color == ui.AMBER
    finally:
        root.destroy()


def test_ui_remove_finds_a_notice_missing_from_the_recent_list(tmp_path, monkeypatch):
    ui, root, app, _errors = _app(tmp_path, monkeypatch)
    try:
        monkeypatch.setattr(ui.server_api, "verify_server", lambda *_args: SERVER)
        monkeypatch.setattr(jobs, "unresolved_jobs_or_repair", lambda *_args: [])
        monkeypatch.setattr(release, "release_source", lambda _inst: "\\\\NAS\\r")
        calls = []
        def helper(_inst, _scratch, _source, command, *args, **_kwargs):
            calls.append(command)
            return {"ok": True} if command == "read" else {"ok": True, "manifest": FIELDS_C}
        monkeypatch.setattr(release, "helper", helper)
        monkeypatch.setattr(release, "find_notice_for_file", lambda *_args: (None, False))
        monkeypatch.setattr(release, "find_notice", lambda _server, _token, sha: _notice(1) if sha == SHA_C else None)
        monkeypatch.setattr(actions, "plan_notice_action", lambda *_args: _args)
        app._release_plan_worker("release-remove", {"file": FIELDS_C["file"], "notice": None},
                                 ui.server_api.Session(SERVER, "token", "admin@x"))
        event = app.queue.get_nowait()
        assert calls == ["read", "delete-info"]
        assert event[:2] == ("area_plan", "release")
        assert event[2][1] == "release-remove" and event[2][3] == _notice(1) and event[2][4] == SHA_C
    finally:
        root.destroy()


def test_ui_release_columns_align_with_long_status_at_both_window_sizes(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        old = {**FIELDS_C, "file": "MVHub-2026.10.22-2105.zip", "version": "2026.10.22-2105"}
        overview = {**FIELDS_C, "source": "candidate", "pending": True, "published": old}
        app._handle(("release_view", {"source": "\\\\NAS\\r", "read": {
            "ok": True, "packages": [FIELDS_C, old], "overview": overview},
            "notices": [_notice(1), {**_notice(1, SHA_A), "file": old["file"]}]}))
        app.show("release")
        root.deiconify()
        for width, height in ((1000, 640), (1280, 800)):
            root.geometry(f"{width}x{height}")
            root.update()
            expected = [(app.release_header.grid_bbox(column, 0)[0],
                         app.release_header.grid_bbox(column, 0)[2]) for column in range(len(ui.RELEASE_COLUMNS))]
            lines = [w for w in app.release_rows.winfo_children() if isinstance(w, ui.tk.Frame)]
            assert len(lines) == 2
            for line in lines:
                assert [(line.grid_bbox(column, 0)[0], line.grid_bbox(column, 0)[2])
                        for column in range(len(ui.RELEASE_COLUMNS))] == expected
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_delete_confirmation_defaults_to_cancel_and_can_be_replaced(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    plan = actions.Plan("release-delete", str(app.inst.root), "server", "", ("삭제 대상: old.zip",))
    try:
        root.deiconify()
        inspected = []
        def cancel_dialog():
            dialog = next(w for w in root.winfo_children() if isinstance(w, ui.tk.Toplevel))
            controls = [w for frame in dialog.winfo_children() for w in frame.winfo_children()
                        if isinstance(w, ui.tk.Button)]
            inspected.extend(w.cget("text") for w in controls)
            cancel = next(w for w in controls if w.cget("text") == "취소")
            assert str(cancel.cget("default")) == "active"
            cancel.invoke()
        root.after(30, cancel_dialog)
        assert app._confirm_release_delete(plan) is False
        assert set(inspected) == {"취소", "삭제"}
        monkeypatch.setattr(app, "_confirm_release_delete", lambda actual: actual is not plan)
        app.release_busy = True
        app._on_area_plan("release", plan)
        assert app.release_busy is False
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_selection_is_scoped_to_displayed_rows_and_survives_refresh(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        rows = [{"file": f"old-{i}.zip", "version": f"old-{i}", "size": 100} for i in range(10)]
        view = {"source": "\\\\NAS\\r", "read": {"ok": True, "packages": rows}, "notices": []}
        app._handle(("release_view", view))
        app.release_select_all_button.invoke()
        assert app.release_selected == {row["file"] for row in rows[:8]}
        assert app.release_selection_count.cget("text") == "선택 8개"
        app.show_all_releases()
        assert len(app.release_selected) == 8 and app.release_select_all.get() == -1
        app._handle(("release_view", view))
        assert len(app.release_selected) == 8
        app.release_select_all_button.invoke()
        assert len(app.release_selected) == 10
        app.release_clear.invoke()
        assert not app.release_selected and not app.release_select_all.get()
        app.release_checks[rows[0]["file"]].set(True)
        app._update_release_selection()
        app._handle(("release_view", {**view, "read": {"ok": True, "packages": rows[1:]}}))
        assert not app.release_selected
        app.release_select_all_button.invoke()
        app._handle(("release_view", {**view, "source": "\\\\NAS\\other"}))
        assert not app.release_selected
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_live_button_is_solid_and_empty_status_is_dash(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        old = {"file": "old.zip", "version": "old", "size": 100}
        overview = {"published": FIELDS_C}
        app._handle(("release_view", {"source": "\\\\NAS\\r", "read": {
            "ok": True, "packages": [FIELDS_C, old], "overview": overview}, "notices": []}))
        live, archived = app.release_rows.winfo_children()
        deploy = next(w for w in live.winfo_children() if isinstance(w, ui.tk.Button) and w.cget("text") == "배포")
        assert deploy.cget("background") == ui.LIME and deploy.cget("foreground") == ui.INK
        status = next(w for w in archived.winfo_children() if int(w.grid_info()["column"]) == 2)
        assert status.cget("text") == "—"
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_batch_reuses_fresh_notice_list_and_rejects_whole_invalid_selection(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        session = ui.server_api.Session(SERVER, "token", "admin@x")
        notices = [_notice(1), {**_notice(1, SHA_A), "file": "old.zip", "id": "old"}]
        rows = [{"file": n["file"]} for n in notices]
        calls = []
        monkeypatch.setattr(ui.server_api, "verify_server", lambda *_args: SERVER)
        monkeypatch.setattr(jobs, "unresolved_jobs_or_repair", lambda *_args: [])
        monkeypatch.setattr(release, "list_notices", lambda *_args: calls.append("notices") or notices)
        def helper(_inst, _scratch, source, command, *_args, **_kwargs):
            calls.append((source, command))
            assert command == "read"  # 파일명으로 공지를 찾으면 ZIP 지문 읽기를 하지 않는다.
            return {"ok": True, "packages": rows}
        monkeypatch.setattr(release, "helper", helper)
        app._release_plan_worker("release-remove", rows, session, "\\\\NAS\\snapshot")
        event = app.queue.get_nowait()
        assert event[:2] == ("area_plan", "release") and isinstance(event[2], actions.Plan)
        assert [item["file"] for item in event[2].params["items"]] == [row["file"] for row in rows]
        assert event[2].params["release_dir"] == "\\\\NAS\\snapshot"
        assert calls == [("\\\\NAS\\snapshot", "read"), "notices"]
        app._release_plan_worker("release-remove", rows + rows[:1], session, "\\\\NAS\\snapshot")  # 중복 선택
        assert isinstance(app.queue.get_nowait()[2], actions.Refusal)
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_batch_remove_skips_only_confirmed_absent_notices(tmp_path, monkeypatch):
    """2026-12-22 — 이미 해제된 줄이 섞이면 묶음 해제가 통째로 거절되던 것."""
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        session = ui.server_api.Session(SERVER, "token", "admin@x")
        notices = [_notice(1), {**_notice(1, SHA_A), "file": "old.zip", "id": "old"}]
        gone = {"file": "gone.zip", "version": "2026.12.18-0945"}
        rows = [gone, *({"file": n["file"]} for n in notices)]
        monkeypatch.setattr(ui.server_api, "verify_server", lambda *_args: SERVER)
        monkeypatch.setattr(jobs, "unresolved_jobs_or_repair", lambda *_args: [])
        monkeypatch.setattr(release, "list_notices", lambda *_args: notices)
        monkeypatch.setattr(release, "helper", lambda _i, _s, _source, command, *_a, **_k: {"ok": True, "packages": rows}
                            if command == "read" else {"ok": True, "manifest": {"sha256": "d" * 64}})

        def planned(selected):
            app._release_plan_worker("release-remove", selected, session, "\\\\NAS\\r")
            return app.queue.get_nowait()[2]

        plan = planned(rows)
        assert [item["file"] for item in plan.params["items"]] == [n["file"] for n in notices]
        assert "이미 해제된 1개는 건너뜁니다: 2026.12.18-0945" in plan.summary
        refused = planned([gone])
        assert isinstance(refused, actions.Refusal) and "이미 해제" in refused.reasons[0]
        single = planned(gone)  # 한 줄 해제는 지금처럼 거절
        assert isinstance(single, actions.Refusal) and "공지 항목이 없습니다" in single.reasons[0]
        # 목록이 잘려 올 수 있으면(5개) 지문으로 서버에 다시 묻는다 — 없음이 확인될 때만 건너뛴다.
        notices += [{**_notice(1, str(i) * 64), "file": f"n{i}.zip", "id": f"n{i}"} for i in range(3)]
        monkeypatch.setattr(release, "find_notice", lambda *_args: None)
        assert len(planned(rows).params["items"]) == 2
        monkeypatch.setattr(release, "find_notice", lambda *_args: {**_notice(1, "d" * 64), "file": "other.zip"})
        assert "other.zip" in planned(rows).reasons[0]  # 지문은 같고 이름이 다른 알림은 거두지 않는다

        def unknown(*_args):
            raise release.ReleaseError("조회 실패")
        monkeypatch.setattr(release, "find_notice", unknown)
        assert planned(rows).reasons == ("조회 실패",)
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_batch_confirmation_lists_all_files_and_defaults_to_cancel(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    plan = actions.Plan("release-remove", str(app.inst.root), "server", "",
                        tuple(f"release-{i}.zip" for i in range(40)), params={"items": [{"file": "one"}]})
    try:
        root.deiconify()
        def cancel():
            dialog = next(w for w in root.winfo_children() if isinstance(w, ui.tk.Toplevel))
            text = next(w for frame in dialog.winfo_children() for w in frame.winfo_children() if isinstance(w, ui.tk.Text))
            assert "release-39.zip" in text.get("1.0", "end")
            controls = [w for frame in dialog.winfo_children() for w in frame.winfo_children() if isinstance(w, ui.tk.Button)]
            button = next(w for w in controls if w.cget("text") == "취소")
            assert str(button.cget("default")) == "active"
            button.invoke()
        root.after(30, cancel)
        assert app._confirm_release_delete(plan) is False
        assert errors == []
    finally:
        root.destroy()


def test_ui_side_job_completion_does_not_wait_for_blocked_status_read(tmp_path, monkeypatch):
    import threading
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    blocked, release_read, observed = threading.Event(), threading.Event(), threading.Event()
    state = {"status": "finished", "kind": "release-remove", "exit_code": 0}
    app.side_jobs["release"] = "a" * 32
    def slow_status(*_args):
        blocked.set()
        assert release_read.wait(3)
        return _status({})
    def put(event):
        if event[0] == "side_job":
            assert event[3] is state
            observed.set()
        return True
    monkeypatch.setattr(install, "task_states", lambda *_args: {})
    monkeypatch.setattr(install, "addresses", lambda *_args: [])
    monkeypatch.setattr(status, "collect_status", slow_status)
    monkeypatch.setattr(jobs, "read_job", lambda *_args: state)
    monkeypatch.setattr(jobs, "read_output", lambda *_args, **_kwargs: (["done"], 1))
    monkeypatch.setattr(app, "_put", put)
    monkeypatch.setattr(app, "_activity_step", lambda *_args: 0)
    monkeypatch.setattr(app, "_presence_step", lambda *_args: 0)
    network = threading.Thread(target=app._worker)
    observer = threading.Thread(target=app._side_job_worker)
    try:
        network.start()
        assert blocked.wait(1)
        observer.start()
        assert observed.wait(1) and not release_read.is_set()
    finally:
        app.stop.set()
        release_read.set()
        network.join(3)
        if observer.ident is not None:
            observer.join(3)
        root.destroy()
    assert not network.is_alive() and not observer.is_alive() and errors == []


def test_ui_update_job_progress_does_not_wait_for_blocked_status_read(tmp_path, monkeypatch):
    """업데이트 화면의 작업 진행은 _worker(느린 주기 일)가 막혀 있어도 0.5초 대기 일꾼이 전달한다 — 읽는 쪽은 그 일꾼 하나."""
    import threading
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    blocked, release_read, observed = threading.Event(), threading.Event(), threading.Event()
    state = {"status": "finished", "kind": "tools-update", "exit_code": 0}
    app.job_id = "c" * 32
    view = app.job_view
    seen = []
    def slow_status(*_args):
        blocked.set()
        assert release_read.wait(3)
        return _status({})
    def put(event):
        if event[0] == "job":
            seen.append((threading.current_thread().name, event))
            observed.set()
        return True
    monkeypatch.setattr(install, "task_states", lambda *_args: {})
    monkeypatch.setattr(install, "addresses", lambda *_args: [])
    monkeypatch.setattr(status, "collect_status", slow_status)
    monkeypatch.setattr(jobs, "read_job", lambda *_args: state)
    monkeypatch.setattr(jobs, "read_output", lambda *_args, **_kwargs: (["done"], 4))
    monkeypatch.setattr(app, "_put", put)
    monkeypatch.setattr(app, "_activity_step", lambda *_args: 0)
    monkeypatch.setattr(app, "_presence_step", lambda *_args: 0)
    network = threading.Thread(target=app._worker, name="network")
    observer = threading.Thread(target=app._side_job_worker, name="observer")
    try:
        network.start()
        assert blocked.wait(1)
        observer.start()
        assert observed.wait(1) and not release_read.is_set()
    finally:
        app.stop.set()
        release_read.set()
        network.join(3)
        if observer.ident is not None:
            observer.join(3)
        root.destroy()
    assert not network.is_alive() and not observer.is_alive() and errors == []
    assert {name for name, _event in seen} == {"observer"}  # _worker 는 더 이상 작업 진행을 읽지 않는다
    assert seen[0][1] == ("job", view, ["done"], state)


def test_ui_job_view_offsets_follow_the_queue_and_reselect(tmp_path, monkeypatch):
    """큐에 못 넣으면 같은 위치부터 다시 읽고, 같은 작업을 다시 고르면 처음부터 · 끝났으면 final 로 읽는다."""
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        reads = []
        state = {"status": "running"}
        monkeypatch.setattr(jobs, "read_job", lambda *_args: state)
        def read_output(_inst, job_id, offset, _limit, final=False):
            reads.append((job_id, offset, final))
            return [f"line@{offset}"], offset + 10
        monkeypatch.setattr(jobs, "read_output", read_output)
        results = iter([False, True, True, True, True])
        monkeypatch.setattr(app, "_put", lambda _event: next(results))
        offsets: dict = {}
        app.job_id = "d" * 32
        app._poll_job_view(offsets)  # 큐에 못 넣음 → 위치 그대로
        app._poll_job_view(offsets)  # 같은 0 부터 다시
        app._poll_job_view(offsets)  # 10 부터
        app.job_id = "d" * 32  # 같은 작업을 다시 고르면 출력은 처음부터
        app._poll_job_view(offsets)
        state = {"status": "finished", "exit_code": 0}
        app._poll_job_view(offsets)
        assert [(offset, final) for _job, offset, final in reads] == [(0, False), (0, False), (10, False), (0, False),
                                                                     (10, True)]
        app.job_id = ""  # 따라가는 작업이 없으면 읽지 않는다
        app._poll_job_view(offsets)
        assert len(reads) == 5 and errors == []
    finally:
        root.destroy()


def test_ui_job_view_switch_during_read_drops_the_old_view(tmp_path, monkeypatch):
    """읽는 도중 다른 작업으로 바뀌면 그 알림은 옛 보기로 가서 화면이 버리고, 새 보기는 처음(0)부터 읽는다(Codex 리뷰 낮음 1)."""
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        first, second = "f" * 32, "g" * 32
        app.job_id = first
        old_view = app.job_view
        sent, reads = [], []
        monkeypatch.setattr(jobs, "read_job", lambda *_args: {"status": "running"})
        def read_output(_inst, job_id, offset, _limit, final=False):
            reads.append((job_id, offset))
            if len(reads) == 1:
                app.job_id = second  # 상태를 읽은 뒤·출력을 넘기기 전에 바뀜
            return [f"{job_id[0]}@{offset}"], offset + 10
        monkeypatch.setattr(jobs, "read_output", read_output)
        monkeypatch.setattr(app, "_put", lambda event: sent.append(event) or True)
        offsets: dict = {}
        app._poll_job_view(offsets)
        app._poll_job_view(offsets)
        assert reads == [(first, 0), (second, 0)]
        assert sent[0][1] == old_view and sent[1][1] == app.job_view != old_view
        app._handle(sent[0])  # 옛 보기 알림은 버린다
        assert app.job_text.get("1.0", "end").strip() == ""
        app._handle(sent[1])
        assert app.job_text.get("1.0", "end").strip() == "g@0" and errors == []
    finally:
        root.destroy()


def test_ui_update_progress_failure_keeps_area_jobs_observed(tmp_path, monkeypatch):
    """업데이트 진행 읽기가 실패해도 영역 작업(릴리스 등) 관찰은 다음 차례에 계속된다."""
    import threading
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    observed = threading.Event()
    side, followed = "a" * 32, "e" * 32
    app.side_jobs["release"] = side
    app.job_id = followed
    seen = []
    def read_job(_inst, job_id):
        if job_id == followed:
            raise OSError("job folder")
        return {"status": "running"}
    def put(event):
        if event[0] == "side_job":
            seen.append(event)
            if len(seen) >= 2:
                observed.set()
        return True
    monkeypatch.setattr(jobs, "read_job", read_job)
    monkeypatch.setattr(jobs, "read_output", lambda *_args, **_kwargs: ([], 0))
    monkeypatch.setattr(app, "_put", put)
    observer = threading.Thread(target=app._side_job_worker)
    try:
        observer.start()
        assert observed.wait(3)  # 두 차례 넘게 영역 작업을 계속 본다
    finally:
        app.stop.set()
        observer.join(3)
        root.destroy()
    assert not observer.is_alive() and errors and all("OSError" in error for error in errors)


def test_ui_release_job_end_requests_only_the_release_list(tmp_path, monkeypatch):
    """릴리스 작업이 끝나면 릴리스 목록만 갱신 요청 — 이미 서 있는 백업·이사 요청은 지우지 않는다. 다른 영역은 셋 다."""
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        done = {"status": "finished", "kind": "release-remove", "exit_code": 0}
        app.release_due = app.move_due = app.backup_due = False
        app.side_jobs["release"] = "a" * 32
        app._on_area_job("release", done, "")
        assert (app.release_due, app.move_due, app.backup_due) == (True, False, False)
        app.release_due, app.move_due, app.backup_due = False, True, True  # 다른 작업이 먼저 요청해 둔 갱신
        app._on_area_job("release", done, "")
        assert (app.release_due, app.move_due, app.backup_due) == (True, True, True)
        # 끝 알림이 늦게 한 번 더 와도 처리는 한 번 — 이미 내려간 작업의 알림은 버린다
        app.side_jobs["release"] = "b" * 32
        app._handle(("side_job", "release", "b" * 32, done, ""))
        app.release_due = False
        app._handle(("side_job", "release", "b" * 32, done, ""))
        assert app.release_due is False
        app.release_due = app.move_due = app.backup_due = False
        app._on_area_job("move", {"status": "finished", "kind": "move-export", "exit_code": 0}, "")
        assert (app.release_due, app.move_due, app.backup_due) == (True, True, True)
        assert errors == []
    finally:
        root.destroy()


def test_ui_release_batch_results_show_partial_failure_and_all_files(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        results = [{"file": "one.zip", "status": "succeeded"}, {"file": "two.zip", "status": "unconfirmed", "error": "timeout"},
                   {"file": "three.zip", "status": "not_started"}]
        app._on_area_job("release", {"status": "finished", "kind": "release-delete", "exit_code": 3,
                                     "batch_total": 3, "batch_results": results}, "")
        assert "완료 1개 · 결과 미확인 1개 · 시작 안 함 1개" in app.release_note.cget("text")
        text = app.release_results.get("1.0", "end")
        assert all(item["file"] in text for item in results) and "timeout" in text
        assert app.release_result_frame.winfo_manager() == "pack" and errors == []
    finally:
        root.destroy()


def test_ui_release_batch_freezes_source_selection_and_rejects_changed_login(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        row = {"file": "old.zip", "version": "old"}
        view = {"source": "\\\\NAS\\r", "read": {"ok": True, "packages": [row]}, "notices": []}
        app._handle(("release_view", view))
        app.session = ui.server_api.Session(SERVER, "one", "first@x")
        app.release_select_all_button.invoke()
        started = []
        class PendingThread:
            def __init__(self, *, target, args, daemon):
                self.args = args
            def start(self):
                started.append(self.args)
        monkeypatch.setattr(ui.threading, "Thread", PendingThread)
        app.request_release_batch("release-remove")
        app.request_release_batch("release-remove")
        assert len(started) == 1 and started[0][3] == view["source"]
        assert app.release_busy and str(app.release_entry.cget("state")) == "disabled"
        assert str(app.release_clear.cget("state")) == "disabled"
        app._handle(("release_view", {**view, "source": "elsewhere"}))
        assert app.release_view is view
        app.session = ui.server_api.Session(SERVER, "two", "second@x")
        plan = actions.Plan("release-remove", str(app.inst.root), "server", "", ("old.zip",), params={"items": [{}]})
        monkeypatch.setattr(app, "_confirm_release_delete", lambda _plan: pytest.fail("changed login must not confirm"))
        app._on_area_plan("release", plan)
        assert not app.release_busy and "계정이 바뀌었습니다" in app.release_note.cget("text")
        assert errors == []
    finally:
        root.destroy()


def test_ui_batch_journal_failure_is_unconfirmed_even_after_all_items_succeeded(tmp_path, monkeypatch):
    ui, root, app, errors = _app(tmp_path, monkeypatch)
    try:
        state = {"status": "finished", "kind": "release-delete", "exit_code": 3, "outcome_unknown": True,
                 "error": "실행 결과 기록 실패", "batch_total": 1,
                 "batch_results": [{"file": "done.zip", "status": "succeeded"}]}
        app._on_area_job("release", state, "")
        text = app.release_note.cget("text")
        assert "전체 작업 결과 확인 필요" in text and "실행 결과 기록 실패" in text
        assert "완료 1개" in text and "[확인했음]" in text
        assert app.release_note.cget("foreground") == ui.AMBER
        assert "done.zip: 완료" in app.release_results.get("1.0", "end") and errors == []
    finally:
        root.destroy()


def test_ui_recovered_batch_keeps_known_results_and_unknown_job_state():
    from server_console import ui
    text, color = ui.job_result_text({"status": "check_needed", "kind": "release-delete",
                                     "batch_results": [{"file": "done.zip", "status": "succeeded"},
                                                       {"file": "maybe.zip", "status": "unconfirmed"},
                                                       {"file": "later.zip", "status": "not_started"}]})
    assert "완료 1개" in text and "결과 미확인 1개" in text and "시작 안 함 1개" in text
    assert "전체 작업 결과 확인 필요" in text and "[확인했음]" in text and color == ui.AMBER
