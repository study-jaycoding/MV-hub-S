"""미디어 로컬 캐시 — 출처 영속화 (provenance hardening).

설계 근거: project_content_hub_provenance — 소스·결과물이 원격 URL(Higgsfield
cloudfront, 계정 귀속·만료 가능)에만 있으면 나중에 재사용이 깨진다. 바이트를
로컬 MEDIA_DIR 로 내려받아 보관하고, 원본 URL 은 별도 컬럼(source_url)에 보존한다.

- 콘텐츠 주소화: URL 의 sha1 으로 파일명을 만들어 중복 다운로드를 피한다(dedupe).
- 비차단: 다운로드는 asyncio.to_thread 로 수행, 호출부에서 동시성 제한(gather).
- 실패 시 None 반환 → 호출부는 원격 URL 을 그대로 유지(출처는 source_url 로 보존).
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import shutil
import stat
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Literal, Optional
from urllib.parse import urlsplit, urlunsplit

from fastapi import HTTPException

from .. import db
from ..config import MEDIA_DIR
from .media_types import CACHE_MEDIA_EXTENSIONS
from .async_tools import to_thread_non_abandon, to_traced_thread
from .net_guard import BlockedURLError, assert_public_http_url, guarded_opener

log = logging.getLogger(__name__)


def _traced_cache_call(stage, func, /, *args, **kwargs):
    # Only TRACE=1 callers enter this adapter; values and paths never enter logs.
    from . import windows_drag
    with windows_drag.trace_span(stage):
        return func(*args, **kwargs)

_TIMEOUT = 30
_CHUNK_SIZE = 65536
_ATTEMPTS = 3
_RETRY_BACKOFF = 0.4
_CONCURRENT_CACHE_WAIT = float(os.getenv("CONTENT_HUB_MEDIA_CACHE_WAIT_SECONDS", "3.0"))
_MAX_BYTES = int(os.getenv("CONTENT_HUB_MEDIA_CACHE_MAX_BYTES", str(1024 * 1024 * 1024)))
_MIN_FREE_BYTES = int(os.getenv("CONTENT_HUB_MEDIA_CACHE_MIN_FREE_BYTES", str(1024 * 1024 * 1024)))
# 공유·최종 원본 영구 보존 총량. 기존 보존본은 자동 삭제하지 않고, 상한에 닿으면 새 파일만
# 거부한다. 기본 50GiB이며 운영 환경에서 명시적으로 조정할 수 있다.
PRESERVED_MEDIA_MAX_BYTES = max(
    1,
    int(os.getenv("CONTENT_HUB_PRESERVED_MEDIA_MAX_BYTES", str(50 * 1024 * 1024 * 1024))),
)
_PRESERVED_QUOTA_RESCAN_PERCENT = 95

# URL ownership is acquired first. Only actual attempts share these two slots;
# retries release them before backoff. Web waiters never occupy a shared worker.
_WEB_DOWNLOAD = ContextVar("web_remote_download", default=None)
_DOWNLOAD_LEASE = ContextVar("remote_download_lease", default=None)
_DOWNLOAD_CONDITION = threading.Condition()
_DOWNLOAD_AVAILABLE = 2
_DOWNLOAD_WEB_WAITERS = 0
_DOWNLOAD_STOPPING = False
_DOWNLOAD_GENERATION = 0
_WEB_DOWNLOAD_EXECUTOR = None
_BACKGROUND_DOWNLOAD_EXECUTOR = None


def _download_shutdown_error():
    return HTTPException(503, "서버 종료로 원격 받기가 취소되었습니다", headers={"Retry-After": "1"})


@contextmanager
def web_download_request():
    token = _WEB_DOWNLOAD.set(True)
    try:
        yield
    finally:
        _WEB_DOWNLOAD.reset(token)


@contextmanager
def background_download_request():
    token = _WEB_DOWNLOAD.set(False)
    try:
        yield
    finally:
        _WEB_DOWNLOAD.reset(token)


class _DownloadLease:
    def __init__(self, cancelled, before_download=None):
        global _DOWNLOAD_WEB_WAITERS
        self.web = _WEB_DOWNLOAD.get() is True
        self.cancelled, self.before_download = cancelled, before_download
        self.guard_error = None
        self.held = self.waiting = False
        with _DOWNLOAD_CONDITION:
            if _DOWNLOAD_STOPPING:
                raise _download_shutdown_error()
            self.generation = _DOWNLOAD_GENERATION
            if self.web:
                self.waiting = True
                _DOWNLOAD_WEB_WAITERS += 1

    def acquire(self):
        global _DOWNLOAD_AVAILABLE, _DOWNLOAD_WEB_WAITERS
        tracing = None
        if os.environ.get("MVHUB_DRAG_TRACE") == "1":
            from . import windows_drag
            if windows_drag._trace_request.get():
                tracing = windows_drag
                queued = time.perf_counter_ns()
                tracing.trace("download_slot_enter")
        try:
            with _DOWNLOAD_CONDITION:
                if self.held:
                    return
                if self.web and not self.waiting:
                    self.waiting = True
                    _DOWNLOAD_WEB_WAITERS += 1
                while True:
                    if self.cancelled.is_set():
                        raise asyncio.CancelledError()
                    if _DOWNLOAD_STOPPING or self.generation != _DOWNLOAD_GENERATION:
                        raise _download_shutdown_error()
                    if _DOWNLOAD_AVAILABLE and (self.web or not _DOWNLOAD_WEB_WAITERS):
                        _DOWNLOAD_AVAILABLE -= 1
                        self.held = True
                        if self.waiting:
                            self.waiting = False
                            _DOWNLOAD_WEB_WAITERS -= 1
                        return
                    _DOWNLOAD_CONDITION.wait(.02)
        finally:
            if tracing is not None:
                tracing.trace("download_slot", elapsed_ms=(time.perf_counter_ns()-queued)/1_000_000)

    def release(self):
        global _DOWNLOAD_AVAILABLE
        with _DOWNLOAD_CONDITION:
            if self.held:
                self.held = False
                _DOWNLOAD_AVAILABLE += 1
                _DOWNLOAD_CONDITION.notify_all()

    def check_before_download(self):
        if self.before_download is not None:
            try:
                self.before_download()
            except BaseException as exc:
                # Preserve caller guard failures through both IO and executor adapters.
                self.guard_error = exc
                raise

    def close(self):
        global _DOWNLOAD_WEB_WAITERS
        with _DOWNLOAD_CONDITION:
            self.release()
            if self.waiting:
                self.waiting = False
                _DOWNLOAD_WEB_WAITERS -= 1
                _DOWNLOAD_CONDITION.notify_all()


def _web_download_executor():
    global _WEB_DOWNLOAD_EXECUTOR
    with _DOWNLOAD_CONDITION:
        if _DOWNLOAD_STOPPING:
            raise _download_shutdown_error()
        if _WEB_DOWNLOAD_EXECUTOR is None:
            _WEB_DOWNLOAD_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="web-download")
        return _WEB_DOWNLOAD_EXECUTOR


def _background_download_executor():
    global _BACKGROUND_DOWNLOAD_EXECUTOR
    with _DOWNLOAD_CONDITION:
        if _DOWNLOAD_STOPPING:
            raise _download_shutdown_error()
        if _BACKGROUND_DOWNLOAD_EXECUTOR is None:
            _BACKGROUND_DOWNLOAD_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="background-download")
        return _BACKGROUND_DOWNLOAD_EXECUTOR


def stop_remote_downloads():
    global _DOWNLOAD_STOPPING, _WEB_DOWNLOAD_EXECUTOR, _BACKGROUND_DOWNLOAD_EXECUTOR, _DOWNLOAD_GENERATION
    with _DOWNLOAD_CONDITION:
        _DOWNLOAD_STOPPING = True
        _DOWNLOAD_GENERATION += 1
        executors = (_WEB_DOWNLOAD_EXECUTOR, _BACKGROUND_DOWNLOAD_EXECUTOR)
        _WEB_DOWNLOAD_EXECUTOR = _BACKGROUND_DOWNLOAD_EXECUTOR = None
        _DOWNLOAD_CONDITION.notify_all()
    try:
        for executor in executors:
            if executor is not None:
                executor.shutdown(wait=False, cancel_futures=True)
        for executor in executors:
            if executor is not None:
                executor.shutdown(wait=True)
        with _DOWNLOAD_CONDITION:
            while _DOWNLOAD_AVAILABLE < 2:
                _DOWNLOAD_CONDITION.wait()
    finally:
        with _DOWNLOAD_CONDITION:
            _DOWNLOAD_STOPPING = False
            _DOWNLOAD_CONDITION.notify_all()


@dataclass
class _PreservedQuotaState:
    """프로세스 안에서만 공유하는 영구 미디어 물리 사용량 원장."""

    total_bytes: int = 0
    initialized: bool = False
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


_PRESERVED_QUOTA_STATE = _PreservedQuotaState()
# 팀 목록 썸네일을 만들기 위해 잠깐 보관하는 원격 원본은 영구 보존 미디어와 분리한다. 예전에는
# MEDIA_DIR 본 경로에 계속 쌓여 .thumbs 1GB 상한과 무관하게 디스크가 증가했다.
THUMB_SOURCE_CACHE_MAX_BYTES = max(1, int(
    os.getenv("CONTENT_HUB_THUMB_SOURCE_CACHE_MAX_BYTES", str(2 * 1024 * 1024 * 1024))
))
THUMB_SOURCE_FILE_MAX_BYTES = max(1, int(
    os.getenv("CONTENT_HUB_THUMB_SOURCE_FILE_MAX_BYTES", str(128 * 1024 * 1024))
))
_THUMB_SOURCE_TOUCH_MIN_AGE = 86400.0
_THUMB_SOURCE_STATE_LOCK = threading.Lock()
_THUMB_SOURCE_STATE: dict[str, tuple[int, set[str]]] = {}
_TEXT_ERROR_TYPES = {
    "application/json",
    "application/problem+json",
    "application/xml",
    "text/html",
    "text/plain",
    "text/xml",
}
_HTMLISH_PREFIXES = (b"<!doctype", b"<html", b"<?xml")
_LOCKS: dict[str, asyncio.Lock] = {}
_LOCK_REFS: dict[str, int] = {}  # rel -> 사용 중 코루틴 수. 0 이 되면 _LOCKS 에서 제거(락 누적 방지).
_LOCKS_GUARD = asyncio.Lock()
_THUMB_FAILURE_TTL = max(
    1.0, float(os.getenv("CONTENT_HUB_THUMB_FAILURE_TTL_SECONDS", "3600"))
)
_THUMB_FAILURE_CAP = 5000
_THUMB_FAILURES: dict[str, float] = {}  # thumb rel -> 재시도 허용 시각(monotonic)
_THUMB_FAILURES_GUARD = threading.Lock()


class MediaCacheError(RuntimeError):
    """미디어 캐시 다운로드 실패."""


class MediaCachePermanentError(MediaCacheError):
    """재시도해도 의미 없는 응답/환경 문제."""


class MediaCacheCapacityError(MediaCachePermanentError):
    """영구 보존 총량 또는 최소 여유공간 제한으로 새 파일을 유지할 수 없음."""


@dataclass(frozen=True)
class MediaCacheResult:
    path: Optional[str]
    status: Literal["cached", "already", "skipped", "transient", "permanent", "capacity"]
    bytes_added: int = 0
    error_code: Optional[str] = None

    @property
    def retryable(self) -> bool:
        return self.status in {"transient", "capacity"}


def _ext_of(url: str) -> str:
    path = url.split("?", 1)[0]
    for e in CACHE_MEDIA_EXTENSIONS:
        if path.lower().endswith(e):
            return e
    return ".bin"


def local_rel_for(url: str) -> str:
    """URL 에 대응하는 로컬 상대 경로(/media/<2>/<sha>.<ext>). 다운로드 여부와 무관.

    sha 앞 2글자로 2단계 샤딩 → 한 폴더에 수만 파일이 쌓여 FS 조회가 느려지는 걸 방지(최대 256 버킷)."""
    sha = hashlib.sha1(url.encode("utf-8")).hexdigest()[:20]
    return f"/media/{sha[:2]}/{sha}{_ext_of(url)}"


def thumb_source_rel_for(url: str) -> str:
    """썸네일 생성 전용 원격 원본 경로 — 영구 MEDIA 파일과 분리해 안전하게 LRU 정리한다."""
    sha = hashlib.sha1(url.encode("utf-8")).hexdigest()[:20]
    return f"/media/.thumb-sources/{sha[:2]}/{sha}{_ext_of(url)}"


def _local_path(rel: str) -> Path:
    return MEDIA_DIR / rel.removeprefix("/media/")


def local_media_exists(rel: str) -> bool:
    """DB의 /media 상대경로가 실제 완성 파일을 가리키는지 확인한다."""
    return rel.startswith("/media/") and _is_complete_file(_local_path(rel))


def is_cached(url: str) -> bool:
    return cached_rel_for(url) is not None


def cached_rel_for(url: str, *, checked_files=None) -> Optional[str]:
    """Find an existing cache path without moving legacy files or rewriting DBs."""
    rel = local_rel_for(url)
    for candidate in (rel, f"/media/{rel.rsplit('/', 1)[-1]}"):
        if checked_file_size(_local_path(candidate), checked_files) is not None:
            return candidate
    return None


def checked_file_size(path: Path, checked_files=None):
    """Reuse file facts only within one caller-owned request; never cache permission."""
    if checked_files is None:
        return _complete_file_size(path)
    if path not in checked_files:
        checked_files[path] = (checked_files.measure("stat", _complete_file_size, path)
            if isinstance(checked_files, TracedFileChecks) else _complete_file_size(path))
    return checked_files[path]


class TracedFileChecks(dict):
    """Opt-in request-local IO wall/CPU totals; never stores names in its reports."""
    # safe_join includes its own internal key checks; path_key measures direct loop conversions only.
    def __init__(self):
        super().__init__()
        self.started = time.perf_counter_ns()
        self.cpu_started = time.thread_time_ns()
        self.totals = {name: [0, 0, 0] for name in ("stat", "safe_join", "path_key")}

    def measure(self, name, func, *args):
        started, cpu_started = time.perf_counter_ns(), time.thread_time_ns()
        try:
            return func(*args)
        finally:
            elapsed, cpu = time.perf_counter_ns()-started, time.thread_time_ns()-cpu_started
            total = self.totals[name]
            total[0] += 1
            total[1] += elapsed
            total[2] += cpu

    def report(self, processed, phase):
        wall, cpu = time.perf_counter_ns()-self.started, time.thread_time_ns()-self.cpu_started
        result = {"processed": processed, "phase": phase, "wall_ms": wall/1e6, "cpu_ms": cpu/1e6}
        for name, (count, elapsed, used_cpu) in self.totals.items():
            result.update({name+"_count": count, name+"_ms": elapsed/1e6, name+"_cpu_ms": used_cpu/1e6})
        result["other_ms"] = max(0, wall-sum(total[1] for total in self.totals.values()))/1e6
        return result


def _complete_file_size(path: Path) -> "int | None":
    """완성 파일이면 크기, 아니면 None — stat 1회로 판정과 크기를 함께 얻는다(R4 C-1·C-5).
    Path.is_file() 과 동일하게 symlink 를 따라간다(stat 기본 follow)."""
    try:
        st = path.stat()
    except OSError:
        return None
    if stat.S_ISREG(st.st_mode) and st.st_size > 0:
        return st.st_size
    return None


def _is_complete_file(path: Path) -> bool:
    return _complete_file_size(path) is not None


def _safe_url_for_log(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))


def _content_length(resp) -> Optional[int]:
    raw = resp.headers.get("Content-Length")
    if not raw:
        return None
    try:
        length = int(raw)
        return length if length >= 0 else None
    except (TypeError, ValueError):
        return None


def _ensure_disk_space(path: Path, incoming_bytes: int = 0) -> None:
    free = shutil.disk_usage(path).free
    if free - max(0, incoming_bytes) < _MIN_FREE_BYTES:
        raise MediaCacheCapacityError(
            f"insufficient free disk space: free={free}, incoming={incoming_bytes}, reserve={_MIN_FREE_BYTES}"
        )


def _preserved_media_entries() -> list[Path]:
    """영구 미디어 파일만 열거한다. 점(.) 캐시와 심링크·부분 파일은 제외한다."""
    if not MEDIA_DIR.is_dir() or MEDIA_DIR.is_symlink():
        return []
    files: list[Path] = []
    try:
        for child in MEDIA_DIR.iterdir():
            if child.name.startswith(".") or child.is_symlink():
                continue
            if child.is_file():
                if not child.name.endswith(".part"):
                    files.append(child)
                continue
            if not child.is_dir():
                continue
            for item in child.iterdir():
                if item.is_symlink() or not item.is_file() or item.name.endswith(".part"):
                    continue
                files.append(item)
    except OSError:
        return files
    return files


def preserved_media_usage_bytes() -> int:
    total = 0
    for path in _preserved_media_entries():
        try:
            total += path.stat().st_size
        except OSError:
            continue
    return total


def _recalculate_preserved_media_usage_locked(state: _PreservedQuotaState) -> int:
    """호출자가 state.lock을 잡은 상태에서 디스크 권위값으로 원장을 교체한다."""
    total = preserved_media_usage_bytes()
    state.total_bytes = total
    state.initialized = True
    return total


def recalculate_preserved_media_usage() -> int:
    """외부 파일 변경·크래시로 생긴 누계 오차를 실제 디스크 사용량으로 교정한다."""
    state = _PRESERVED_QUOTA_STATE
    with state.lock:
        return _recalculate_preserved_media_usage_locked(state)


@db.share_operation_write()
def _enforce_preserved_quota(
    target: Path, *, newly_created: bool, known_size: "int | None" = None
) -> int:
    """새 다운로드를 원장에 반영한다. 초과 시 새 파일만 되돌리고 기존 파일은 보존한다.
    known_size: 직전 완료 판정이 이미 얻은 크기 — 같은 파일을 곧바로 다시 stat 하지 않는다(R4 C-5)."""
    if not newly_created:
        return 0
    if known_size is not None:
        size = known_size
    else:
        try:
            size = target.stat().st_size
        except OSError:
            return 0

    state = _PRESERVED_QUOTA_STATE
    with state.lock:
        # 최초 요청의 전체 스캔은 이 락 안에서 단 한 번만 한다. _download가 파일을 원자적으로
        # 확정한 뒤 여기 오므로 첫 스캔에는 target도 이미 포함되어 있어 별도 증가하지 않는다.
        freshly_scanned = not state.initialized
        if freshly_scanned:
            total = _recalculate_preserved_media_usage_locked(state)
        else:
            state.total_bytes += size
            total = state.total_bytes

        # 파일 확정과 이 증가 사이에 프로세스가 죽으면 다음 일일/상한 근처 재계산까지
        # 과소계상될 수 있다. 예약·저널을 두지 않는 대신 계약상 허용한 유계 크래시 경계다.
        if (
            not freshly_scanned
            and total * 100
            >= PRESERVED_MEDIA_MAX_BYTES * _PRESERVED_QUOTA_RESCAN_PERCENT
        ):
            total = _recalculate_preserved_media_usage_locked(state)

        if total <= PRESERVED_MEDIA_MAX_BYTES:
            return size
        try:
            target.unlink()
        except OSError as exc:
            # 삭제 실패 시 실제 파일은 공간을 계속 쓰므로 방금 반영한 카운터도 유지한다.
            raise MediaCacheCapacityError("preserved media quota exceeded and rollback failed") from exc
        # 실제 unlink가 성공한 뒤에만 감소한다. 외부 삭제와 경합해 FileNotFoundError가 나도
        # 보수적으로 카운터를 유지하고 다음 재계산에 맡긴다.
        state.total_bytes = max(0, state.total_bytes - size)
        raise MediaCacheCapacityError(
            f"preserved media quota exceeded: total={total}, max={PRESERVED_MEDIA_MAX_BYTES}"
        )


async def _wait_for_complete_file(path: Path, timeout: float = _CONCURRENT_CACHE_WAIT) -> bool:
    """다른 prewarm/워커가 같은 URL 캐시를 완성 중이면 잠깐 기다렸다가 재확인."""
    if await to_thread_non_abandon(_is_complete_file, path):
        return True
    deadline = time.monotonic() + max(0.0, timeout)
    while time.monotonic() < deadline:
        await asyncio.sleep(min(0.05, max(0.0, deadline - time.monotonic())))
        if await to_thread_non_abandon(_is_complete_file, path):
            return True
    return await to_thread_non_abandon(_is_complete_file, path)


def _validate_response(content_type: str, head: bytes) -> None:
    ctype = (content_type or "").split(";", 1)[0].strip().lower()
    if ctype in _TEXT_ERROR_TYPES or ctype.startswith("text/"):
        raise MediaCachePermanentError(f"unexpected content-type for media: {content_type or '(missing)'}")
    stripped = head.lstrip().lower()
    if any(stripped.startswith(prefix) for prefix in _HTMLISH_PREFIXES):
        raise MediaCachePermanentError("response body looks like HTML/XML, not media")


async def _acquire_lock(rel: str) -> asyncio.Lock:
    # rel 별 직렬화 락을 얻고 참조수 +1. 참조수>0 인 동안 항목이 유지되므로 같은 URL
    # 동시 호출자는 반드시 같은 Lock 객체를 공유한다(가드 안에서 get→증가 사이 await 없음 = 원자적).
    async with _LOCKS_GUARD:
        lock = _LOCKS.get(rel)
        if lock is None:
            lock = asyncio.Lock()
            _LOCKS[rel] = lock
        _LOCK_REFS[rel] = _LOCK_REFS.get(rel, 0) + 1
        return lock


async def _release_lock(rel: str) -> None:
    # 참조수 -1. 0 이 되면 더 기다리는 코루틴이 없으므로 락을 제거한다(메모리 누적 방지).
    async with _LOCKS_GUARD:
        remaining = _LOCK_REFS.get(rel, 0) - 1
        if remaining <= 0:
            _LOCK_REFS.pop(rel, None)
            _LOCKS.pop(rel, None)
        else:
            _LOCK_REFS[rel] = remaining


def _download_once(url: str, target: Path, max_bytes: int = _MAX_BYTES) -> None:
    db.require_share_operation_epoch()
    # SSRF 방어 — 내부/사설 대역·리다이렉트 우회 차단(공개 CDN 만 허용). 차단은 영구 오류(재시도 안 함).
    try:
        assert_public_http_url(url)
    except BlockedURLError as e:
        raise MediaCachePermanentError(str(e))
    # 청크 스트리밍 — 큰 mp4 를 통째로 메모리에 read 하지 않는다(동시 다운로드 시 메모리 스파이크 방지).
    req = urllib.request.Request(url, headers={"User-Agent": "content-hub/0.1"})
    opener = guarded_opener()  # 3xx 리다이렉트로 내부망 우회 방지
    tmp = target.with_suffix(target.suffix + f".{uuid.uuid4().hex}.part")
    written = 0
    interrupted = False
    try:
        try:
            with opener.open(req, timeout=_TIMEOUT) as resp, open(tmp, "wb") as f:
                length = _content_length(resp)
                if length is not None and length > max_bytes:
                    raise MediaCachePermanentError(f"media too large: content_length={length}, max={max_bytes}")
                _ensure_disk_space(target.parent, length or 0)
                content_type = resp.headers.get("Content-Type") or ""
                saw_head = False
                while True:
                    chunk = resp.read(_CHUNK_SIZE)
                    db.require_share_operation_epoch()
                    if not chunk:
                        break
                    if not saw_head:
                        _validate_response(content_type, chunk[:512])
                        saw_head = True
                    written += len(chunk)
                    if written > max_bytes:
                        raise MediaCachePermanentError(f"media too large while streaming: bytes={written}, max={max_bytes}")
                    if written == len(chunk) or written % (16 * 1024 * 1024) < len(chunk):
                        _ensure_disk_space(target.parent, 0)
                    f.write(chunk)
            if written <= 0:
                raise MediaCachePermanentError("empty media response")
            # urllib은 본문 압축을 자동 해제하지 않는다. 향후 해제한다면 길이 검사는 전송 계층에서 한다.
            if length is not None and length > 0 and written != length:
                raise MediaCacheError(f"incomplete media response: expected={length}, received={written}")
            with db.share_operation_write():
                tmp.replace(target)  # 원자적 교체(부분 파일 방지)
        except urllib.error.HTTPError as e:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            # 만료·권한없음·삭제된 CDN URL은 같은 주소로 재시도해도 복구되지 않는다. 408/429만
            # 일시 오류로 남기고 나머지 4xx는 즉시 영구 실패 처리해 한 호출 안의 3회 재시도를 막는다.
            if 400 <= e.code < 500 and e.code not in (408, 429):
                raise MediaCachePermanentError(f"HTTP Error {e.code}: remote media unavailable") from e
            raise
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise
    except BaseException as exc:
        # 취소/종료는 보존하고 HTTP/일반 오류에는 DB 문맥 검사를 유지한다.
        interrupted = not isinstance(exc, Exception)
        raise
    finally:
        if not interrupted:
            db.require_share_operation_epoch()


def _download(url: str, target: Path, max_bytes: int = _MAX_BYTES) -> None:
    tracing = None
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from . import windows_drag
        if windows_drag._trace_request.get():
            tracing = windows_drag
    last: Optional[BaseException] = None
    for attempt in range(1, _ATTEMPTS + 1):
        lease = _DOWNLOAD_LEASE.get()
        owned = lease is None
        if owned:
            lease = _DownloadLease(threading.Event())
        try:
            lease.acquire()
            try:
                # The first guard ran after admission, before mkdir; retries must
                # recheck immediately before their new network attempt too.
                if attempt > 1:
                    lease.check_before_download()
            except BaseException:
                lease.release()
                raise
            try:
                try:
                    if tracing is not None:
                        _traced_cache_call("download_attempt", _download_once, url, target, max_bytes)
                    else:
                        _download_once(url, target, max_bytes)
                finally:
                    lease.release()
                return
            except (MediaCachePermanentError, BlockedURLError, db.DatabaseEpochChanged, HTTPException):
                raise  # Only network-attempt errors participate in retry/error conversion.
            except urllib.error.HTTPError as e:
                if 400 <= e.code < 500 and e.code not in (408, 429):
                    raise MediaCachePermanentError(
                        f"HTTP Error {e.code}: remote media unavailable"
                    ) from e
                last = e
                if attempt < _ATTEMPTS:
                    if tracing is not None:
                        _traced_cache_call("download_backoff", time.sleep, _RETRY_BACKOFF * attempt)
                    else:
                        time.sleep(_RETRY_BACKOFF * attempt)
            except Exception as e:  # noqa: BLE001 — 네트워크/CloudFront 일시 오류는 재시도 후 최종 로깅
                last = e
                if attempt < _ATTEMPTS:
                    if tracing is not None:
                        _traced_cache_call("download_backoff", time.sleep, _RETRY_BACKOFF * attempt)
                    else:
                        time.sleep(_RETRY_BACKOFF * attempt)
        finally:
            if owned:
                lease.close()
    raise MediaCacheError(f"download failed after {_ATTEMPTS} attempts: {last}") from last


def _thumb_source_dir() -> Path:
    return MEDIA_DIR / ".thumb-sources"


def _thumb_source_entries(root: Path) -> list[tuple[float, int, Path]]:
    """전용 캐시 파일만 열거. 심링크/정션은 외부 파일 삭제 위험 때문에 순회하지 않는다."""
    if not root.exists() or root.is_symlink():
        return []
    entries: list[tuple[float, int, Path]] = []
    try:
        for shard in root.iterdir():
            if shard.is_symlink() or not shard.is_dir():
                continue
            for path in shard.iterdir():
                if path.is_symlink() or not path.is_file() or path.name.endswith(".part"):
                    continue
                try:
                    st = path.stat()
                except OSError:
                    continue
                entries.append((st.st_mtime, st.st_size, path))
    except OSError:
        return []
    return entries


def _evict_thumb_sources_locked(root: Path, max_bytes: int, keep: Path | None = None) -> int:
    """keep: 방금 받아 곧 썸네일을 만들 원본 — 크기가 커도 지우지 않는다(목표를 못 맞추면 다음 정리 때 오래된 순서로)."""
    entries = _thumb_source_entries(root)
    total = sum(size for _mtime, size, _path in entries)
    removed = 0
    if total > max_bytes:
        entries.sort(key=lambda item: item[0])
        for _mtime, size, path in entries:
            if total <= max_bytes:
                break
            if keep is not None and path == keep:
                continue
            try:
                path.unlink()
                total -= size
                removed += 1
            except OSError:
                continue
    # 2차 스캔(외부 생성 반영 계약 유지)의 결과에 이미 크기가 있다 — 파일당 3번째 stat 을
    # 다시 돌리지 않고 그대로 합산한다(R4 C-3 최소형).
    survivors = _thumb_source_entries(root)
    existing = {str(path) for _mtime, _size, path in survivors}
    actual_total = sum(size for _mtime, size, _path in survivors)
    _THUMB_SOURCE_STATE[str(root)] = (actual_total, existing)
    return removed


def evict_thumb_source_cache(max_bytes: int = THUMB_SOURCE_CACHE_MAX_BYTES) -> int:
    """썸네일 원본 전용 캐시를 LRU(mtime)로 제한. 영구 MEDIA 원본은 절대 대상이 아니다."""
    root = _thumb_source_dir()
    with _THUMB_SOURCE_STATE_LOCK:
        return _evict_thumb_sources_locked(root, max(1, max_bytes))


def _account_thumb_source(target: Path) -> None:
    """새 파일을 메모리 총량에 반영하고 상한 초과 때만 디렉터리를 스캔·정리한다."""
    root = _thumb_source_dir()
    key = str(root)
    target_key = str(target)
    with _THUMB_SOURCE_STATE_LOCK:
        state = _THUMB_SOURCE_STATE.get(key)
        if state is None:
            _evict_thumb_sources_locked(root, THUMB_SOURCE_CACHE_MAX_BYTES, keep=target)
            return
        total, known = state
        if target_key not in known:
            try:
                total += target.stat().st_size
                # 락 안에서만 다루는 set — 매 삽입마다 전체 복사({*known, key})하면 콜드
                # prewarm N개 추가가 O(N²)로 커진다(코덱스 R4 C-4). 제자리 갱신으로 충분.
                known.add(target_key)
            except OSError:
                return
        _THUMB_SOURCE_STATE[key] = (total, known)
        if total > THUMB_SOURCE_CACHE_MAX_BYTES:
            # 상한 바로 아래까지만 지우면 그 뒤 새 원본마다 다시 넘쳐, 파일마다 폴더를 두 번 훑었다(이 잠금 안에서).
            _evict_thumb_sources_locked(root, int(THUMB_SOURCE_CACHE_MAX_BYTES * 0.9), keep=target)


def _mark_thumb_source_used(path: Path) -> None:
    try:
        if time.time() - path.stat().st_mtime > _THUMB_SOURCE_TOUCH_MIN_AGE:
            os.utime(path)
    except OSError:
        pass


def _thumb_failure_active(rel: str) -> bool:
    now = time.monotonic()
    with _THUMB_FAILURES_GUARD:
        retry_at = _THUMB_FAILURES.get(rel)
        if retry_at is None:
            return False
        if retry_at <= now:
            _THUMB_FAILURES.pop(rel, None)
            return False
        return True


def _remember_thumb_failure(rel: str) -> None:
    now = time.monotonic()
    with _THUMB_FAILURES_GUARD:
        # 만료 항목부터 정리하고, 장기 세션에서 서로 다른 깨진 URL이 무한히 쌓이지 않게 상한 적용.
        for key, retry_at in list(_THUMB_FAILURES.items()):
            if retry_at <= now:
                _THUMB_FAILURES.pop(key, None)
        while len(_THUMB_FAILURES) >= _THUMB_FAILURE_CAP:
            oldest = next(iter(_THUMB_FAILURES), None)
            if oldest is None:
                break
            _THUMB_FAILURES.pop(oldest, None)
        _THUMB_FAILURES[rel] = now + _THUMB_FAILURE_TTL


def _clear_thumb_failure(rel: str) -> None:
    with _THUMB_FAILURES_GUARD:
        _THUMB_FAILURES.pop(rel, None)


def _cache_error_result(exc: BaseException) -> MediaCacheResult:
    if isinstance(exc, MediaCacheCapacityError):
        return MediaCacheResult(None, "capacity", error_code="capacity")
    if isinstance(exc, BlockedURLError):
        return MediaCacheResult(None, "permanent", error_code="blocked_url")
    if isinstance(exc, MediaCachePermanentError):
        return MediaCacheResult(None, "permanent", error_code="remote_unavailable")
    return MediaCacheResult(None, "transient", error_code="network_error")


def _prepare_cache_target(target: Path) -> bool:
    # Maintenance admission and mkdir belong to the same worker-owned write gate.
    with db.share_operation_write():
        target.parent.mkdir(parents=True, exist_ok=True)
    return _is_complete_file(target)


def _cache_http_url_locked(url, rel, target, max_bytes, negative_thumb_cache,
                           enforce_preserved_quota, before_download, cancelled) -> MediaCacheResult | Exception:
    """The async caller owns the URL lock until this worker and its cleanup finish."""
    tracing = None
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from . import windows_drag
        if windows_drag._trace_request.get():
            tracing = windows_drag
    def check_cancelled():
        if cancelled.is_set():
            raise asyncio.CancelledError()
    check_cancelled()
    db.require_share_operation_epoch()
    complete = (_traced_cache_call("cache_recheck", _is_complete_file, target)
                if tracing is not None else _is_complete_file(target))
    check_cancelled()
    if complete:
        if negative_thumb_cache:
            _clear_thumb_failure(rel)
        return MediaCacheResult(rel, 'already')
    if negative_thumb_cache and _thumb_failure_active(rel):
        return MediaCacheResult(None, 'permanent', error_code='negative_cache')
    lease = _DOWNLOAD_LEASE.get()
    if lease is not None:
        lease.acquire()
    check_cancelled()
    if before_download is not None:
        if lease is None:
            if tracing is not None:
                _traced_cache_call("cache_before_download", before_download)
            else:
                before_download()
        else:
            if tracing is not None:
                _traced_cache_call("cache_before_download", lease.check_before_download)
            else:
                lease.check_before_download()
    check_cancelled()
    try:
        existed_before = (_traced_cache_call("cache_mkdir", _prepare_cache_target, target)
                          if tracing is not None else _prepare_cache_target(target))
        check_cancelled()
        if max_bytes is None:
            _download(url, target)
        else:
            _download(url, target, max_bytes)
        check_cancelled()
        db.require_share_operation_epoch()
        size = (_traced_cache_call("cache_download_verify", _complete_file_size, target)
                if tracing is not None else _complete_file_size(target))
        check_cancelled()
        if size is None:
            return MediaCacheResult(None, 'transient', error_code='incomplete_download')
        added = (_enforce_preserved_quota(target, newly_created=not existed_before, known_size=size)
                 if enforce_preserved_quota else 0)
        check_cancelled()
        if negative_thumb_cache:
            _clear_thumb_failure(rel)
        return MediaCacheResult(rel, 'cached', bytes_added=added)
    except (db.DatabaseEpochChanged, HTTPException):
        raise
    except Exception as exc:
        if lease is not None and lease.guard_error is exc:
            raise
        return exc  # Async concurrent-file recovery runs outside this worker, under the same URL lock.


async def _cache_http_url_result(
    url: str,
    rel: str,
    max_bytes: Optional[int] = None,
    *,
    negative_thumb_cache: bool = False,
    enforce_preserved_quota: bool = False,
    before_download: Optional[Callable[[], None]] = None,
) -> MediaCacheResult:
    """검증·락·다운로드 공용 구현. max_bytes=None이면 영구 미디어 기본 상한을 쓴다.
    before_download: 락을 잡고 완성 파일 확인을 지난 뒤 실제 받기 직전에만 부른다 — 예외는 받기 없이 그대로 올린다."""
    tracing = None
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from . import windows_drag
        if windows_drag._trace_request.get():
            tracing = windows_drag
    db.require_share_operation_epoch()
    target = _local_path(rel)
    complete = (await to_traced_thread("cache_probe", _is_complete_file, target)
                if tracing is not None else await to_thread_non_abandon(_is_complete_file, target))
    if complete:
        if negative_thumb_cache:
            _clear_thumb_failure(rel)
        return MediaCacheResult(rel, "already")
    if negative_thumb_cache and _thumb_failure_active(rel):
        return MediaCacheResult(None, "permanent", error_code="negative_cache")
    if tracing is not None:
        lock_at = time.perf_counter_ns()
        tracing.trace("cache_url_lock_enter")
    lock = await _acquire_lock(rel)
    try:
        async with lock:
            if tracing is not None:
                tracing.trace("cache_url_lock", elapsed_ms=(time.perf_counter_ns()-lock_at)/1_000_000)
            cancelled = threading.Event()
            lease = _DownloadLease(cancelled, before_download)
            token = _DOWNLOAD_LEASE.set(lease)
            try:
                try:
                    if tracing is not None:
                        result = await to_traced_thread(
                            "cache_download", _cache_http_url_locked, url, rel, target, max_bytes, negative_thumb_cache,
                            enforce_preserved_quota, before_download, cancelled, on_cancel=cancelled.set,
                            executor=_web_download_executor() if lease.web else _background_download_executor(),
                        )
                    else:
                        result = await to_thread_non_abandon(
                            _cache_http_url_locked, url, rel, target, max_bytes, negative_thumb_cache,
                            enforce_preserved_quota, before_download, cancelled, on_cancel=cancelled.set,
                            executor=_web_download_executor() if lease.web else _background_download_executor(),
                        )
                except asyncio.CancelledError:
                    if not asyncio.current_task().cancelling():
                        raise _download_shutdown_error() from None
                    raise
                except RuntimeError as exc:
                    if lease.guard_error is exc:
                        raise
                    with _DOWNLOAD_CONDITION:
                        retired = _DOWNLOAD_STOPPING or lease.generation != _DOWNLOAD_GENERATION
                    if retired:
                        raise _download_shutdown_error() from None
                    raise
            finally:
                _DOWNLOAD_LEASE.reset(token)
                lease.close()
            if isinstance(result, MediaCacheResult):
                return result
            permanent = isinstance(result, (MediaCachePermanentError, BlockedURLError))
            if not permanent and await _wait_for_complete_file(target):
                log.info(
                    "media cache reused concurrently completed file url=%s target=%s",
                    _safe_url_for_log(url), target,
                )
                if negative_thumb_cache:
                    _clear_thumb_failure(rel)
                return MediaCacheResult(rel, 'already')
            if negative_thumb_cache and permanent:
                _remember_thumb_failure(rel)
            log.warning("media cache download failed url=%s target=%s reason=%s",
                        _safe_url_for_log(url), target, result)
            return _cache_error_result(result)
    finally:
        await _release_lock(rel)


async def _cache_http_url(
    url: str,
    rel: str,
    max_bytes: Optional[int] = None,
    *,
    negative_thumb_cache: bool = False,
) -> Optional[str]:
    result = await _cache_http_url_result(
        url,
        rel,
        max_bytes,
        negative_thumb_cache=negative_thumb_cache,
    )
    return result.path


async def cache_url(url: Optional[str], *, before_download: Optional[Callable[[], None]] = None) -> Optional[str]:
    """보존용 원격 URL 을 로컬로 내려받고 /media 상대경로 반환. 이미 로컬이거나 실패 시 처리.

    - url 이 비었거나 이미 /media/.. 면 그대로(또는 None).
    - http(s) 가 아니면 캐시 대상 아님 → None.
    - 성공: /media/<sha>.<ext> 반환. 실패: None.
    """
    if not url:
        return None
    if url.startswith("/media/"):
        return url
    if not url.startswith(("http://", "https://")):
        return None

    # Interactive URL localization (including export/transfer callers) defaults
    # to the web lane. Automatic drag preparation explicitly uses background.
    if _WEB_DOWNLOAD.get() is None:
        with web_download_request():
            return (await cache_url_result(url, before_download=before_download)).path
    return (await cache_url_result(url, before_download=before_download)).path


async def cache_url_result(url: Optional[str], *, before_download: Optional[Callable[[], None]] = None) -> MediaCacheResult:
    """보존 작업용 상세 결과. 호출부가 용량·영구·일시 실패를 구분해 상태/재시도를 남긴다."""
    if not url:
        return MediaCacheResult(None, "skipped", error_code="missing_url")
    if url.startswith("/media/"):
        return (
            MediaCacheResult(url, "already")
            if await to_thread_non_abandon(_is_complete_file, _local_path(url))
            else MediaCacheResult(None, "permanent", error_code="missing_local_file")
        )
    if not url.startswith(("http://", "https://")):
        return MediaCacheResult(None, "skipped", error_code="non_http_source")
    db.require_share_operation_epoch()
    tracing = None
    if os.environ.get("MVHUB_DRAG_TRACE") == "1":
        from . import windows_drag
        if windows_drag._trace_request.get():
            tracing = windows_drag
    cached = (await to_traced_thread("cache_lookup", cached_rel_for, url, abandonable=True)
              if tracing is not None else await asyncio.to_thread(cached_rel_for, url))
    if cached:
        db.require_share_operation_epoch()
        return MediaCacheResult(cached, "already")
    return await _cache_http_url_result(
        url,
        local_rel_for(url),
        enforce_preserved_quota=True,
        before_download=before_download,
    )


async def cache_thumb_source(url: Optional[str]) -> Optional[str]:
    """원격 썸네일 생성용 원본을 bounded 전용 캐시에 저장한다.

    영구 보존용 cache_url과 경로를 분리해 LRU 정리가 실제 생성 결과·최종본을 지우지 못하게 한다.
    """
    if not url or not url.startswith(("http://", "https://")):
        return None
    rel = thumb_source_rel_for(url)
    target = _local_path(rel)
    result = await _cache_http_url(
        url,
        rel,
        THUMB_SOURCE_FILE_MAX_BYTES,
        negative_thumb_cache=True,
    )
    if not result:
        return None
    def finish_source():
        _mark_thumb_source_used(target)
        _account_thumb_source(target)
        return result if _is_complete_file(target) else None
    return await to_thread_non_abandon(finish_source)


def migrate_sharding() -> int:
    """Keep legacy paths valid for inactive-account and trash DB references.

    New downloads already use sharded paths. Startup cannot safely rewrite only
    the active DB and remove flat files shared by other databases.
    """
    return 0
