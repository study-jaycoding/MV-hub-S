"""계정 DB에 확정한 Resolve 프로젝트별 최신 기록을 공유 서버와 대조한다."""
from __future__ import annotations

from collections import defaultdict
import hmac
import logging
import re
import secrets
from threading import Lock, Thread
from time import monotonic

from .. import db
from ..repo import resolve_usage as records
from . import shared_connection, worker_backup
from .atomic_io import atomic_write_text


_log = logging.getLogger(__name__)
_key_lock = Lock()
_RETRY = (5, 15, 60)
# 공유 상태만 달라졌거나 서버가 복원됐을 때의 보완 조회다. 편집과 재연결은 즉시 확인한다.
_RECHECK = 15 * 60


def device_tag():
    # 다른 API에도 나오는 공개 장치 번호만으로 다른 PC의 보고를 교체할 수 없게 한다.
    device = worker_backup.device_identity()["device_id"]
    path = worker_backup.DEVICE_IDENTITY_PATH.with_name("resolve_usage.key")
    with _key_lock:
        try:
            secret = path.read_bytes()
        except FileNotFoundError:
            secret = b""
        if len(secret) != 32:
            secret = secrets.token_bytes(32)
            atomic_write_text(path, secret.decode("latin-1"), encoding="latin-1")
    return hmac.digest(secret, device.encode(), "sha256").hex()[:32]


class UsagePublisher:
    def __init__(self, request, reconnect=lambda: 0):
        self.request = request
        self.reconnect = reconnect
        self.lock = Lock()
        self.thread = None
        self.capability = None
        self.signal = None
        self.context = None
        self.latest = {}
        self.handoffs = set()
        self.share_due = None
        self.revision = 0
        self.failures = 0
        self.retry_at = 0
        self.sync_at = 0
        self.missed = {}  # DB 풀이 잠깐 바빠 받지 못한 결과 (프로젝트 → 맥락, 키)

    def needs_handoff(self, rid):
        with self.lock:
            return rid in self.handoffs

    def share_changed(self):
        with self.lock:
            self.share_due = monotonic() + 0.5

    def tick(self, monitor, context=None, rid=None, keys=None, *, changed=False):
        with self.lock:
            # 세대도 잠금 안에서 읽는다 — 앞 계정의 tick 이 그 사이 밀린 새 계정의 결과를 버리지 않게.
            epoch = monitor._usage_epoch()[1:]
            if changed and not epoch[1]:
                # 같은 결과는 다시 오지 않으므로 두었다가 다음 바퀴에 받는다. 앞 계정의 보고는 방금 읽은 결과로만 바꿀 수 있다.
                self.missed[rid] = context, keys
                return
            if context is not None and context[0] != epoch:
                return
            if monitor._stopping or not epoch[1] or epoch[1][1]:
                return
            signal = (epoch, self.reconnect())
            missed, self.missed = self.missed, {}
            if context is None:
                context = next((seen for seen, _ in missed.values() if seen[0] == epoch), None)
            reset = not self.signal or self.signal[0] != epoch or (context is not None and self.context != context)
            if reset:
                self.context = context
                self.latest.clear()
                self.handoffs.clear()
                self.share_due = None
            if reset or self.signal != signal:
                self.signal = signal
                self.sync_at = 0
                self.retry_at = self.failures = 0
                self.revision += 1
            fresh = {other: found for other, (seen, found) in missed.items() if seen == self.context}
            if rid is not None and (changed or not self.sync_at or rid in self.handoffs):
                fresh[rid] = keys
            for other, found in fresh.items():
                if self.latest.get(other) != found:
                    self.handoffs.discard(other)
                    self.latest[other] = found
                    self.revision += 1
                    self.retry_at = self.failures = 0
            now = monotonic()
            if self.thread:
                return
            if self.share_due is not None and now >= self.share_due:
                self.share_due = None
                self.sync_at = self.retry_at = self.failures = 0
            if now < self.retry_at or (not self.latest and now < self.sync_at):
                return
            self.thread = Thread(target=self._drain, args=(monitor,), name="resolve-usage-send", daemon=True)
            try:
                self.thread.start()
            except RuntimeError:
                self.thread = None

    def _drain(self, monitor):
        while True:
            with self.lock:
                revision, signal, context = self.revision, self.signal, self.context
                full = monotonic() >= self.sync_at
                live = self.latest.copy()

            def current():
                return (not monitor._stopping and monitor._usage.publisher is self and self.revision == revision
                        and monitor._usage_epoch()[1:] == signal[0] and self.reconnect() == signal[1])

            deferred = set()
            try:
                with db.pinned_share_operation():
                    account, uid = monitor._active_account_identity()
                    connection = shared_connection.stored_connection()
                    actual = (signal[0], account, uid, connection, True)
                    if not current() or (context is not None and context != actual):
                        raise RuntimeError
                    if account and connection[1]:
                        pending = records.committed_usage() if full else live
                        if pending:
                            deferred = self._send(actual, pending, live, current)
                success = True
            except Exception as exc:
                if self.revision == revision and not monitor._stopping:
                    _log.warning("Resolve 팀 사용 기록을 대조하지 못했습니다 (%s)", type(exc).__name__)
                success = False
            with self.lock:
                if self.revision != revision:
                    continue
                if success:
                    self.context = actual
                    self.latest.clear()
                    self.retry_at = self.failures = 0
                    if full:
                        self.handoffs = deferred
                        self.sync_at = monotonic() + _RECHECK
                else:
                    self.retry_at = monotonic() + _RETRY[min(self.failures, len(_RETRY) - 1)]
                    self.failures += 1
                self.thread = None
                return

    def _send(self, context, pending, live, current):
        _, _, _, connection, _ = context
        origin, token = connection

        def call(path, body=None):
            if not current() or shared_connection.stored_connection() != connection:
                raise RuntimeError
            return self.request("GET" if body is None else "POST", origin + "/api/share/" + path,
                                token=token, body=body, timeout=5)

        if not self.capability or self.capability[0] != context or monotonic() >= self.capability[1]:
            status, caps = call("capabilities")
            if status in (404, 405):
                caps = {}
            elif status != 200 or not isinstance(caps, dict):
                raise RuntimeError
            self.capability = (context, monotonic() + 300, caps.get("resolve_usage_v1") == 1)
        if not self.capability[2]:
            return set()
        rids = [rid for rid in pending if re.fullmatch(r"[^@/\\:\s]{1,256}", rid)]
        if not rids:
            return set()
        device = device_tag()
        status, state = call("resolve-usage/state", {"device_id": device, "resolve_project_ids": rids})
        if status != 200:
            if status in (404, 405):
                self.capability = None
            raise RuntimeError
        shared = {}
        for pid, rows in state["shared"].items():
            for key, gid in rows:
                shared[pid, key] = gid
                shared[pid, gid] = gid
        deferred = set()
        for rid in rids:
            wanted = defaultdict(set)
            for pair in pending[rid]:
                if pair in shared:
                    wanted[pair[0]].add(shared[pair])
            previous = state["reports"][rid]
            for pid in sorted(wanted.keys() | previous.keys()):
                old = previous.get(pid, {"seq": 0, "ids": [], "stale": False})
                # 다른 계정의 보고는 이 세션에서 완전히 읽고 아직 보내지 않은 결과만 교체한다.
                if old.get("other_account"):
                    if live.get(rid) != pending[rid]:
                        deferred.add(rid)
                        continue
                elif not old["stale"] and wanted[pid] == set(old["ids"]):
                    continue
                status, reply = call("resolve-usage", {
                    "device_id": device, "resolve_project_id": rid, "db_generation": state["db_generation"],
                    "project_id": pid, "seq": old["seq"] + 1, "generation_ids": sorted(wanted[pid]),
                })
                if status != 200 or not isinstance(reply, dict) or "changed" not in reply:
                    raise RuntimeError
        return deferred
