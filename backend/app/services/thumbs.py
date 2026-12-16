"""생성 미디어 썸네일 — 공용 생성·캐시 (그리드 즉시 표시).

엔드포인트(/api/media-thumb)와 백그라운드 사전 생성(pre-warm)이 **같은 캐시 키**를 쓰도록
여기로 단일화한다(키가 어긋나면 미리 만든 썸네일을 엔드포인트가 못 읽어 무의미해진다).
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import subprocess
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Callable, Optional
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

from ..config import MEDIA_DIR
from .media_types import IMAGE_EXTENSIONS, VIDEO_EXTENSIONS
from .path_safety import path_comparison_key, safe_join
from .video_convert import find_ffmpeg
from .async_tools import to_thread_non_abandon

THUMB_DIR = MEDIA_DIR / ".thumbs"  # 에셋 썸네일과 같은 디스크 캐시 폴더

# 프론트 그리드가 실제로 요청하는 두 버킷(표시크기×DPR ≤ 256 → 256, 아니면 512).
# ★프리워밍은 반드시 이 두 폭을 모두 구워야 한다 — 512 만 구우면 100% 배율 모니터(256 요청)에서
#   전부 캐시 미스라 "미리 구웠는데 열 때마다 새로 굽는" 문제가 재현된다.
THUMB_WIDTHS: tuple[int, ...] = (256, 512)
# 시작 때 오래된 영상 수천 개를 전부 ffmpeg로 읽으면 캐시 워밍이 오히려 서버 CPU를 오래 점유한다.
# 이미지는 종전대로 전량, 영상은 최신 N개만 백그라운드에서 포스터를 선생성한다. 나머지도
# /api/media-thumb 첫 요청에서 같은 캐시 키로 생성되므로 기능 누락은 없다.
GENERATION_VIDEO_PREWARM_LIMIT = max(
    0, int(os.environ.get("CONTENT_HUB_VIDEO_THUMB_PREWARM_LIMIT", "400"))
)

# 썸네일 캐시(.thumbs) 총 용량 상한. 넘으면 오래된 것부터 삭제(LRU). 썸네일은 원본 URL 로 언제든 다시
# 구울 수 있어 삭제해도 안전하다 — 이 상한은 .thumbs(재생성 가능 캐시)에만 적용하고 MEDIA_DIR 의
# 원본(특히 최종본 보존본)은 절대 건드리지 않는다. 기본 1GB(≈ 3만 장), 런처 환경변수로 조절.
THUMB_CACHE_MAX_BYTES = int(os.environ.get("CONTENT_HUB_THUMB_CACHE_MAX_BYTES", str(1024 * 1024 * 1024)))
REMOTE_THUMB_CONCURRENCY = max(
    1, int(os.environ.get("CONTENT_HUB_REMOTE_THUMB_CONCURRENCY", "1"))
)
# 요청마다 Semaphore를 만들면 동시 목록 요청 수만큼 설정 상한이 늘어난다. 프로세스
# 전체가 하나를 공유해 원격 다운로드+PIL 작업의 실제 동시 실행을 설정값 이하로 고정한다.
_REMOTE_PREWARM_SEM = asyncio.Semaphore(REMOTE_THUMB_CONCURRENCY)
_THUMB_LOCKS: dict[str, threading.Lock] = {}
_THUMB_LOCK_REFS: dict[str, int] = {}
_THUMB_LOCKS_GUARD = threading.Lock()
_WEB_IMAGE_REQUEST = ContextVar("web_image_request", default=None)


class _ImageThumbSlots:
    def __init__(self):
        self.condition = threading.Condition()
        self.available, self.web_waiters = 2, 0

    @contextmanager
    def web_request(self):
        waiting = [True]
        with self.condition:
            self.web_waiters += 1
        token = _WEB_IMAGE_REQUEST.set(waiting)
        try:
            yield
        finally:
            with self.condition:
                if waiting[0]:
                    waiting[0] = False
                    self.web_waiters -= 1
                    self.condition.notify_all()
            _WEB_IMAGE_REQUEST.reset(token)

    def acquire(self, blocking=True):
        waiting = _WEB_IMAGE_REQUEST.get()
        with self.condition:
            def ready():
                return self.available > 0 and (waiting is not None or self.web_waiters == 0)
            if not blocking and not ready():
                return False
            self.condition.wait_for(ready)
            self.available -= 1
            if waiting is not None and waiting[0]:
                waiting[0] = False
                self.web_waiters -= 1
                self.condition.notify_all()
            return True

    def release(self):
        with self.condition:
            if self.available >= 2:
                raise ValueError("Thumbnail slot released twice")
            self.available += 1
            self.condition.notify_all()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *_):
        self.release()


_IMAGE_THUMB_SLOTS = _ImageThumbSlots()
_WEB_THUMB_EXECUTOR = None
_WEB_VIDEO_EXECUTOR = None
_WEB_THUMB_EXECUTOR_GUARD = threading.Lock()
_WEB_THUMB_STOPPING = False


def _web_thumb_executor():
    global _WEB_THUMB_EXECUTOR
    with _WEB_THUMB_EXECUTOR_GUARD:
        if _WEB_THUMB_STOPPING:
            raise _thumb_shutdown_error()
        if _WEB_THUMB_EXECUTOR is None:
            _WEB_THUMB_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="thumb-image")
        return _WEB_THUMB_EXECUTOR


def stop_web_thumb_executor():
    global _WEB_THUMB_EXECUTOR, _WEB_VIDEO_EXECUTOR, _WEB_THUMB_STOPPING
    with _WEB_THUMB_EXECUTOR_GUARD:
        _WEB_THUMB_STOPPING = True
        executors = (_WEB_THUMB_EXECUTOR, _WEB_VIDEO_EXECUTOR)
        _WEB_THUMB_EXECUTOR = _WEB_VIDEO_EXECUTOR = None
    try:
        # Stop both queues before waiting for either pool's running work.
        for executor in executors:
            if executor is not None:
                executor.shutdown(wait=False, cancel_futures=True)
        for executor in executors:
            if executor is not None:
                executor.shutdown(wait=True)
    finally:
        with _WEB_THUMB_EXECUTOR_GUARD:
            _WEB_THUMB_STOPPING = False


def _web_video_executor():
    global _WEB_VIDEO_EXECUTOR
    with _WEB_THUMB_EXECUTOR_GUARD:
        if _WEB_THUMB_STOPPING:
            raise _thumb_shutdown_error()
        if _WEB_VIDEO_EXECUTOR is None:
            _WEB_VIDEO_EXECUTOR = ThreadPoolExecutor(max_workers=3, thread_name_prefix="thumb-video")
        return _WEB_VIDEO_EXECUTOR


def _thumb_shutdown_error():
    return HTTPException(503, "서버 종료로 썸네일 작업이 취소되었습니다", headers={"Retry-After": "1"})


async def _run_web_thumb(func, target, w, executor):
    try:
        return await to_thread_non_abandon(func, target, w, executor=executor)
    except asyncio.CancelledError:
        if asyncio.current_task().cancelling():
            raise
        raise _thumb_shutdown_error() from None
    except RuntimeError:
        with _WEB_THUMB_EXECUTOR_GUARD:
            retired = executor not in (_WEB_THUMB_EXECUTOR, _WEB_VIDEO_EXECUTOR)
        if retired:
            raise _thumb_shutdown_error() from None
        raise


def _cached_thumb(target: Path, w: int, video=False) -> Optional[Path]:
    try:
        if target.suffix.lower() in (VIDEO_EXTENSIONS if video else IMAGE_EXTENSIONS) and target.is_file():
            if video and not _ffmpeg_bin():
                return None
            cache = cache_path(target, w)
            if _is_complete_file(cache):
                return cache
    except OSError:
        pass
    return None


async def ensure_thumb_async(target: Path, w: int) -> Optional[Path]:
    cache = await run_in_threadpool(_cached_thumb, target, w)
    if cache is not None:
        return cache
    # Web misses wait on dedicated threads; MCP/prewarm keep their bounded caller threads.
    with _IMAGE_THUMB_SLOTS.web_request():
        return await _run_web_thumb(ensure_thumb, target, w, _web_thumb_executor())


async def ensure_video_poster_async(target: Path, w: int) -> Optional[Path]:
    cache = await run_in_threadpool(_cached_thumb, target, w, True)
    if cache is not None:
        return cache
    return await _run_web_thumb(ensure_video_poster, target, w, _web_video_executor())


def _is_complete_file(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _acquire_thumb_lock(cache: Path) -> tuple[str, threading.Lock]:
    key = str(cache)
    with _THUMB_LOCKS_GUARD:
        lock = _THUMB_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _THUMB_LOCKS[key] = lock
        _THUMB_LOCK_REFS[key] = _THUMB_LOCK_REFS.get(key, 0) + 1
        return key, lock


def _release_thumb_lock(key: str) -> None:
    with _THUMB_LOCKS_GUARD:
        remaining = _THUMB_LOCK_REFS.get(key, 0) - 1
        if remaining <= 0:
            _THUMB_LOCK_REFS.pop(key, None)
            _THUMB_LOCKS.pop(key, None)
        else:
            _THUMB_LOCK_REFS[key] = remaining


def cache_path(target: Path, w: int) -> Path:
    """target 파일(+수정시각+크기+폭)에 대응하는 썸네일 캐시 경로.
    초 단위 mtime 은 같은 1초 안에 덮어쓴 변경을 놓친다 → 나노초+파일크기로 키를 잡아 확실히 구분한다
    (원본을 같은 이름으로 덮어쓰면 새 썸네일이 새 키로 구워져 옛 캐시와 섞이지 않는다)."""
    st = target.stat()
    # 열쇠는 확장 접두(긴 경로용, 2026-10-01) 없는 보통 형태로 — 접두가 붙어도 이미 구운 썸네일을 그대로 쓴다.
    key = hashlib.sha1(f"{path_comparison_key(target)}|{st.st_mtime_ns}-{st.st_size}|{w}".encode("utf-8")).hexdigest()
    return THUMB_DIR / f"{key}.jpg"


def ensure_thumb(target: Path, w: int) -> Optional[Path]:
    """target 의 w 폭 썸네일을 보장(없으면 생성). 이미지가 아니거나 실패면 None."""
    if target.suffix.lower() not in IMAGE_EXTENSIONS or not target.is_file():
        return None
    THUMB_DIR.mkdir(parents=True, exist_ok=True)
    try:
        cache = cache_path(target, w)
    except OSError:
        # is_file 확인 직후 원본이 교체·삭제되는 경합은 깨진 이미지와 같은 404(None)로 처리한다.
        return None
    if _is_complete_file(cache):
        return cache
    with _IMAGE_THUMB_SLOTS:
        lock_key, lock = _acquire_thumb_lock(cache)
        try:
            with lock:
                if _is_complete_file(cache):
                    return cache
                from PIL import Image, ImageOps  # 지연 import

                # 임시파일 → 원자적 교체: 같은 캐시 미스가 동시에 들어와도(요청 스레드 + prewarm)
                # 반쯤 쓰인 .jpg 를 다른 쪽이 읽는 일이 없다. 파일명에 고유 접미사.
                tmp = cache.with_suffix(f".{threading.get_ident()}.{uuid.uuid4().hex}.tmp")
                try:
                    with Image.open(target) as im:
                        # EXIF 방향(세로로 찍은 사진)을 먼저 적용한다 — 브라우저는 원본을 돌려 보여 주는데 썸네일만 누워 있었다(48회차).
                        # shortcut: 이미 구운 썸네일은 원본이 바뀌기 전까지 그대로다(캐시 열쇠에 판이 없다) — 문제가 되면 썸네일 캐시를 비운다.
                        try:
                            im = ImageOps.exif_transpose(im)
                        except Exception:  # noqa: BLE001 — EXIF 가 깨진 그림도 전처럼 썸네일은 만든다(방향만 못 바로잡는다)
                            pass
                        im = im.convert("RGB")  # JPEG: 알파 제거(어두운 카드 배경이라 무방)
                        im.thumbnail((w, w), Image.LANCZOS)
                        im.save(tmp, "JPEG", quality=82)
                    tmp.replace(cache)
                    return cache
                except Exception:
                    if _is_complete_file(cache):
                        return cache
                    try:
                        tmp.unlink(missing_ok=True)  # 실패 잔재 정리(없으면 무시)
                    except OSError:
                        pass
                    return None
        finally:
            _release_thumb_lock(lock_key)


_FFMPEG_BIN: Optional[str] = None
_FFMPEG_LOOKED = False
# ffmpeg 는 CPU 무거워 동시 실행을 제한한다 — 서로 다른 영상이 콜드로 몰려도(파일별 락은 같은 파일만
# 직렬화하므로 다른 영상은 못 막음) 프로세스 폭주·CPU 스파이크를 막는다. 런처 환경변수로 조절.
_FFMPEG_SEM = threading.Semaphore(int(os.environ.get("CONTENT_HUB_FFMPEG_CONCURRENCY", "3")))


def _ffmpeg_bin() -> Optional[str]:
    """ffmpeg 실행 경로(1회 조회 캐시). 없으면 None → 비디오 포스터 생성 불가."""
    global _FFMPEG_BIN, _FFMPEG_LOOKED
    if not _FFMPEG_LOOKED:
        _FFMPEG_BIN = find_ffmpeg()  # CONTENT_HUB_FFMPEG 우선 — 변환·썸네일·각인이 같은 ffmpeg 을 본다
        _FFMPEG_LOOKED = True
    return _FFMPEG_BIN


def ensure_video_poster(target: Path, w: int) -> Optional[Path]:
    """비디오 target 의 첫 프레임을 w 폭 포스터(JPEG)로 보장(없으면 생성).
    이미지 썸네일과 같은 .thumbs 디스크 캐시·락·완결성 검사를 재사용한다.
    ffmpeg 가 없거나 추출 실패면 None → 라우터가 404. (첫 프레임 폴백은 없다 — preload=none 이라
    포스터만 비게 되는데, <video> 첫 프레임 표시가 원래 불안정해서 포스터를 도입한 것이다.)"""
    if target.suffix.lower() not in VIDEO_EXTENSIONS or not target.is_file():
        return None
    ff = _ffmpeg_bin()
    if not ff:
        return None
    THUMB_DIR.mkdir(parents=True, exist_ok=True)
    try:
        cache = cache_path(target, w)  # 키=경로+mtime+폭 (이미지와 동일 규칙, 경로가 달라 충돌 없음)
    except OSError:
        return None  # is_file 뒤 교체·삭제 경합
    if _is_complete_file(cache):
        return cache
    lock_key, lock = _acquire_thumb_lock(cache)
    try:
        with lock:
            if _is_complete_file(cache):
                return cache
            # tmp 는 .jpg 로 끝내 ffmpeg 가 형식을 인식하게(+ image2 명시). 고유 접미사로 동시성 충돌 방지.
            tmp = cache.parent / f"{cache.stem}.{threading.get_ident()}.{uuid.uuid4().hex}.tmp.jpg"
            try:
                with _FFMPEG_SEM:  # 동시 ffmpeg 프로세스 수 제한(CPU 스파이크 방지)
                    subprocess.run(
                        [ff, "-y", "-loglevel", "error", "-ss", "0", "-i", str(target),
                         "-frames:v", "1", "-vf", f"scale='min({w},iw)':-2", "-q:v", "3",
                         "-f", "image2", str(tmp)],
                        check=True, capture_output=True, timeout=30,
                    )
                if not _is_complete_file(tmp):
                    raise RuntimeError("ffmpeg produced empty output")
                tmp.replace(cache)
                return cache
            except Exception:
                if _is_complete_file(cache):
                    return cache
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
                return None
    finally:
        _release_thumb_lock(lock_key)


_TOUCH_MIN_AGE = 86400.0  # 초 — 서빙 히트 시 mtime 이 이보다 묵었을 때만 touch(파일당 하루 1회 쓰기)
_EVICT_SCAN_INTERVAL = max(
    0.0, float(os.environ.get("CONTENT_HUB_THUMB_EVICT_SCAN_INTERVAL", "60"))
)
_EVICT_SCAN_GUARD = threading.Lock()
_EVICT_LAST_SCAN: dict[tuple[str, int], float] = {}


def mark_thumb_used(cache: Optional[Path]) -> None:
    """서빙 캐시 히트의 '최근 사용' 신호 — mtime 을 지금으로 touch 해, evict(mtime 순 삭제)가
    '안 본 지 오래된 것부터'(LRU)가 되게 한다. 하루 이상 묵은 파일만 touch(쓰기 증폭 방지).
    ★프리워밍 경로에선 부르지 않는다 — 전량 스윕이 touch 하면 '최근 사용' 신호가 무의미해진다.
    실패(잠금·권한)는 무시 — 기존 생성시각 순서로 자연 폴백."""
    if cache is None:
        return
    try:
        if time.time() - cache.stat().st_mtime > _TOUCH_MIN_AGE:
            os.utime(cache)
    except OSError:
        pass


def evict_thumb_cache(
    max_bytes: int = THUMB_CACHE_MAX_BYTES, *, force: bool = False
) -> int:
    """.thumbs 총 용량이 max_bytes 를 넘으면 mtime 오래된 것부터 삭제해 상한 이하로.
    서빙 히트가 mark_thumb_used 로 mtime 을 갱신하므로 사실상 '안 본 지 오래된 것부터'(LRU).
    지워져도 원본에서 즉시 다시 굽는다(무해).
    ★.thumbs(재생성 가능한 리사이즈 캐시)만 대상 — MEDIA_DIR 의 원본·최종 보존본은 안 건드린다.
    쓰는 중(.tmp)이나 .jpg 아닌 파일은 건너뛴다(반쯤 쓰인 파일 삭제 방지). 삭제 개수를 반환."""
    if not THUMB_DIR.exists() or THUMB_DIR.is_symlink():  # 심링크/정션이면 원본 밖을 지울 위험 → 거부
        return 0
    # 한 번의 프리워밍이 여러 경로에서 끝나도 매번 평면 폴더 전체를 stat+정렬하지 않는다.
    # 일일 sweeper는 force=True로 호출해, 마지막 생성 뒤 추가 호출이 없어도 상한을 다시 확인한다.
    scan_key = (str(THUMB_DIR), int(max_bytes))
    now = time.monotonic()
    with _EVICT_SCAN_GUARD:
        last_scan = _EVICT_LAST_SCAN.get(scan_key)
        if (
            not force
            and last_scan is not None
            and now - last_scan < _EVICT_SCAN_INTERVAL
        ):
            return 0
        _EVICT_LAST_SCAN[scan_key] = now
    try:
        entries: list[tuple[float, int, Path]] = []
        total = 0
        for p in THUMB_DIR.iterdir():
            if p.suffix != ".jpg" or not p.is_file():  # .tmp(생성 중)·기타 제외
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            entries.append((st.st_mtime, st.st_size, p))
            total += st.st_size
        if total <= max_bytes:
            return 0
        entries.sort(key=lambda e: e[0])  # 오래된 것(작은 mtime) 먼저
        removed = 0
        removed_paths: set[str] = set()
        for _mtime, size, p in entries:
            if total <= max_bytes:
                break
            try:
                p.unlink()
                total -= size
                removed += 1
                removed_paths.add(str(p))
            except OSError:
                continue  # 다른 스레드가 방금 지웠거나 잠김 — 건너뜀
        # 실제 지워진 JPG 의 warm-메모만 무효화 — 다음 prewarm 이 그 항목만 다시 굽는다.
        _warm_invalidate_paths(removed_paths)
        if removed:
            # 상한 발동 가시화 — 이 로그가 자주 보이면 상한(CONTENT_HUB_THUMB_CACHE_MAX_BYTES) 상향 신호.
            print(f"[thumbs] 캐시 상한({max_bytes // (1024 * 1024)}MB) 도달 — 오래 안 본 썸네일 {removed}개 삭제")
        return removed
    except OSError:
        return 0


# 같은 폴더 프리워밍 백그라운드 잡의 단기 반복 큐잉 방지 — 창 포커스 fresh 재조회·/projects 주기
# 프리워밍이 겹치면 트리 전체 stat 순회가 계속 돈다. 새 파일 썸네일은 어차피 요청 시점(ensure_thumb)에
# 즉시 생성되므로, 백그라운드 워밍이 몇 분 늦어도 무해하다.
_PREWARM_RECENT: dict[str, float] = {}
_PREWARM_RECENT_GUARD = threading.Lock()

# ── 원격 prewarm warm-메모 (R2 2-D) ────────────────────────────────────────
# 목록 폴링(15초/3초)마다 prewarm 이 같은 URL 전량을 재검사(원본 캐시 확인+폭당 stat)하던 것을
# (url, width) 단위 "최근 warm" 메모로 생략한다. 계약(코덱스 설계 검토 확정):
# · 성공한 ensure_thumb 만 warm 기록 — 실패·취소는 in-flight 해제만(다음 기회에 재시도).
# · 값에 확인된 cache_path 를 저장 — evict_thumb_cache 가 지운 JPG 만 targeted 무효화
#   (전체 클리어 금지: 캐시가 빡빡한 환경에서 최적화가 무력화되지 않게).
# · 원본 LRU(cache_thumb_source) eviction 은 무효화 사유 아님(리사이즈 JPG 독립 유효).
# · 한계: 단일 uvicorn worker 전제(멀티프로세스는 중복 검사·교차 eviction 미감지 —
#   on-demand /media-thumb 가 회복). 원본·JPG 모두 소실 시 TTL 동안 prewarm 생략 →
#   on-demand 만 복구(성능 저하일 뿐 정확성 무해).
# · warm 대상 폭은 THUMB_WIDTHS(256/512)만 — 임의 폭 요청이 메모 LRU 를 밀지 않게.
_WARM_TTL_SECONDS = 300.0
_WARM_MAX_KEYS = 20000
_WARM_GUARD = threading.Lock()
_warm_memo: "OrderedDict[tuple[str, int], tuple[float, str]]" = OrderedDict()
# key → 선점 시점의 세대(_warm_epoch). evict 무효화가 선점~기록 사이에 끼면 세대가 달라져
# 그 성공은 기록하지 않는다(삭제된 JPG 경로가 warm 으로 남는 경합 차단 — 코덱스 P3).
_warm_inflight: dict[tuple[str, int], int] = {}
_warm_epoch = 0


def _warm_claim(url: str, width: int) -> bool:
    """True=이 (url,width)는 지금 처리해야 함(in-flight 선점). False=최근 warm/남이 처리 중.
    확인과 선점을 한 lock 안에서 처리해 동시 목록 요청의 중복 검사를 막는다."""
    key = (url, width)
    now = time.monotonic()
    with _WARM_GUARD:
        hit = _warm_memo.get(key)
        if hit is not None:
            if now - hit[0] < _WARM_TTL_SECONDS:
                _warm_memo.move_to_end(key)
                return False
            del _warm_memo[key]  # TTL 만료 — 재검사
        if key in _warm_inflight:
            return False
        _warm_inflight[key] = _warm_epoch
        return True


def _warm_settle(url: str, width: int, cache: "Optional[Path]") -> None:
    """선점 해제 + 성공(cache 경로 확인)일 때만 warm 기록.
    선점 이후 evict 무효화가 있었으면(세대 변경) 기록을 포기한다 — 보수적이지만 무해
    (다음 prewarm 이 재검사). 삭제 직후 경로가 warm 으로 남는 경합을 막는다."""
    key = (url, width)
    with _WARM_GUARD:
        claim_epoch = _warm_inflight.pop(key, None)
        if cache is None:
            return
        if claim_epoch is None or claim_epoch != _warm_epoch:
            return
        _warm_memo[key] = (time.monotonic(), str(cache))
        _warm_memo.move_to_end(key)
        while len(_warm_memo) > _WARM_MAX_KEYS:
            _warm_memo.popitem(last=False)


def _warm_invalidate_paths(removed_paths: "set[str]") -> None:
    """evict 가 실제 지운 JPG 경로의 메모만 무효화(targeted) + 진행 중 선점 세대 격상."""
    if not removed_paths:
        return
    global _warm_epoch
    with _WARM_GUARD:
        _warm_epoch += 1
        stale = [
            key for key, (_ts, cache_str) in _warm_memo.items() if cache_str in removed_paths
        ]
        for key in stale:
            del _warm_memo[key]
PREWARM_RECENT_TTL = 300.0


def prewarm_recently(key: str) -> bool:
    """이 key(폴더)로 최근 TTL 내 프리워밍을 걸었으면 True(=스킵). 아니면 지금을 기록하고 False."""
    now = time.monotonic()
    with _PREWARM_RECENT_GUARD:
        last = _PREWARM_RECENT.get(key)
        if last is not None and now - last < PREWARM_RECENT_TTL:
            return True
        _PREWARM_RECENT[key] = now
        return False


def _media_target(rel_or_media_path: str) -> Optional[Path]:
    """'/media/<2>/<sha>.ext' → 안전한 절대경로(경로 이탈 차단). 아니면 None."""
    if not rel_or_media_path.startswith("/media/") or "\\" in rel_or_media_path:
        return None
    return safe_join(MEDIA_DIR, rel_or_media_path[len("/media/"):])


def prewarm_generation_thumbs(
    widths: tuple[int, ...] = THUMB_WIDTHS,
    throttle: float = 0.0,
    should_stop: Optional[Callable[[], bool]] = None,
) -> int:
    """로컬 /media 이미지와 최근 영상 포스터를 미리 생성(없는 것만).
    시작 후 백그라운드 데몬에서 호출해 첫 탭 진입·스크롤의 생성 지연을 없앤다.
    영상은 GENERATION_VIDEO_PREWARM_LIMIT로 제한하고, 나머지는 on-demand 캐시가 담당한다.
    생성 개수를 반환.
    ★파일 하나당 두 버킷(256/512)을 '함께' 굽는다(인터리브) — 폭별로 전체를 두 번 돌면 용량 상한
    eviction(생성시각 순 삭제)이 먼저 구운 폭 전체를 통째로 밀어내 한 버킷이 항상 콜드가 된다.

    should_stop: 서버 종료 신호를 읽는 콜러블(없으면 종전대로 전량 스윕). 확인 지점은 **파일 단위**
    — 굽는 중인 파일은 두 버킷을 마저 끝내고(반쪽 워밍 금지 = 위 인터리브 계약), 다음 파일 전에만
    빠져나온다. 종료 시 남은 원본 파일 핸들·썸네일 쓰기가 lifespan 정리와 겹치던 것(원본 rename
    WinError 32, 종료 뒤 JPG 기록)을 없앤다. 중단 시 evict 는 생략 — 종료 join 을 폴더 전체
    스캔만큼 늘리지 않는다(상한 점검은 다음 부팅 프리워밍·일일 sweeper 의 force 스캔이 이어받는다)."""
    from ..db import get_connection

    with get_connection() as conn:
        rows = conn.execute(
            "SELECT file_path, MAX(rowid) AS latest_rowid FROM asset "
            "WHERE file_path LIKE '/media/%' "
            "AND (source_url IS NULL OR source_url NOT LIKE 'http%') "
            "GROUP BY file_path ORDER BY latest_rowid DESC"
        ).fetchall()
    made = 0
    warmed_videos = 0
    for r in rows:
        if should_stop is not None and should_stop():
            return made
        target = _media_target(r["file_path"] or "")
        if not target:
            continue
        suffix = target.suffix.lower()
        if suffix in VIDEO_EXTENSIONS:
            if warmed_videos >= GENERATION_VIDEO_PREWARM_LIMIT:
                continue
            warmed_videos += 1
            ensure = ensure_video_poster
        elif suffix in IMAGE_EXTENSIONS:
            ensure = ensure_thumb
        else:
            continue
        for width in widths:
            try:
                cached = _is_complete_file(cache_path(target, width))
            except OSError:
                # DB 행을 읽은 직후 정리/교체된 원본 하나가 전체 부팅 워밍을 중단하지 않게 한다.
                break
            if not cached:
                if ensure(target, width):
                    made += 1
                if throttle:
                    time.sleep(throttle)
    if made:
        evict_thumb_cache()  # 새로 구운 만큼 상한 점검(초과 시 오래된 것부터 삭제)
    return made


async def prewarm_remote_thumbs(
    urls: list[str], widths: tuple[int, ...] = THUMB_WIDTHS
) -> int:
    """원격 미디어 URL 목록을 로컬 캐시 + 썸네일로 미리 구워둔다(team 목록 응답 직후 백그라운드).

    공유받은(team) 항목은 미디어가 원격 URL(Higgsfield cloudfront)이라, 첫 표시 때마다 보는 PC가
    원본을 받아 리사이즈한다 → 첫 스크롤이 느리다. 목록을 받자마자 뒤에서 미리 받아 캐시해 두면
    실제 표시 시점엔 디스크 캐시 히트로 즉시 뜬다. 이미 캐시된 건 즉시 통과(멱등) → 매 스크롤
    재호출이 싸다. 동시 다운로드는 cloudfront 부하·메모리 스파이크 방지로 제한한다. 생성 수 반환."""
    from . import media_cache  # 지연 import(순환 방지)

    made = 0

    async def _one(url: str) -> None:
        nonlocal made
        # warm-메모: 최근(TTL 안) 성공 확인된 (url,width)는 원본 확인·stat·워커를 통째로 생략.
        # 목록 폴링마다 같은 페이지 URL 전량을 재검사하던 반복 비용의 핵심 제거 지점.
        claimed = [w for w in widths if w in THUMB_WIDTHS and _warm_claim(url, w)]
        passthrough = [w for w in widths if w not in THUMB_WIDTHS]  # 메모 비대상 폭은 종전대로
        if not claimed and not passthrough:
            return
        settled: set[int] = set()
        try:
            async with _REMOTE_PREWARM_SEM:
                # 썸네일 최적화용 원본은 영구 MEDIA와 분리된 bounded LRU 캐시에 둔다. 목록만 본 원격
                # 이미지가 실제 작업 원본처럼 무기한 쌓여 디스크를 채우지 않게 한다.
                rel = await media_cache.cache_thumb_source(url)  # 이미 캐시면 즉시 반환
                target = await to_thread_non_abandon(_media_target, rel) if rel else None
                if not target:
                    return
                for width in [*claimed, *passthrough]:  # 그리드가 쓰는 두 버킷 모두 — 어느 배율에서도 캐시 히트
                    def warm_width():
                        existed = cache_path(target, width).exists()  # 이미 있으면 새로 만든 게 아님
                        return existed, ensure_thumb(target, width)
                    existed, cache = await to_thread_non_abandon(warm_width)
                    if width in claimed:
                        _warm_settle(url, width, cache)  # 성공만 warm 기록(실패는 선점 해제만)
                        settled.add(width)
                    if cache and not existed:  # 실제로 새로 구운 경우만 카운트(멱등 재호출로 매번 evict 도는 것 방지)
                        made += 1
        finally:
            # 원본 실패·예외·취소로 _warm_settle 에 못 간 선점은 반드시 해제(실패 미기록 계약).
            for width in claimed:
                if width not in settled:
                    _warm_settle(url, width, None)

    # URL마다 대기 Task를 만들면 100명×페이지 2,000건에서 실행은 설정 상한 이하여도 Task가 20만 개
    # 생길 수 있다. 고정 수 worker가 iterator를 나눠 소비해 실제 실행과 대기 객체를 모두 제한한다.
    unique_urls = list(dict.fromkeys(urls))
    url_iter = iter(unique_urls)

    async def _worker() -> None:
        for url in url_iter:
            try:
                await _one(url)
            except Exception:  # noqa: BLE001 — 한 URL 실패가 같은 페이지의 나머지 워밍을 막지 않게 격리
                continue

    worker_count = min(REMOTE_THUMB_CONCURRENCY, len(unique_urls))
    if worker_count:
        await asyncio.gather(*(_worker() for _ in range(worker_count)))
    if made:
        await asyncio.to_thread(evict_thumb_cache)  # 새로 구운 만큼 상한 점검(디스크 IO → 스레드)
    return made


def prewarm_asset_thumbs(
    files: list[tuple[Path, str]], widths: tuple[int, ...] = THUMB_WIDTHS
) -> int:
    """로컬 Assets 미디어의 썸네일/포스터를 미리 구워둔다(폴더 트리 로드 직후 백그라운드).
    이미지=ensure_thumb, 비디오=ensure_video_poster. 이미 캐시면 즉시 통과(멱등)라 재호출이 싸다 →
    스크롤 시점엔 디스크 캐시 히트로 즉시 뜬다. files=[(디스크경로, 'image'|'video')].
    ★파일 하나당 두 버킷(256/512)을 '함께' 굽는다(인터리브) — eviction 이 생성시각 순이라
    폭별 일괄 굽기는 먼저 구운 폭부터 통째로 밀려난다. 비디오 ffmpeg 는 _FFMPEG_SEM 이 제한."""
    from concurrent.futures import ThreadPoolExecutor

    made = 0

    def _one(item: tuple[Path, str]) -> int:
        path, mt = item
        new = 0
        for width in widths:
            try:
                existed = _is_complete_file(cache_path(path, width)) if path.is_file() else False
            except OSError:
                existed = False
            if mt == "image":
                result = ensure_thumb(path, width)
            elif mt == "video":
                result = ensure_video_poster(path, width)
            else:
                result = None
            if result and not existed:  # 새로 구운 것만 카운트
                new += 1
        return new

    with ThreadPoolExecutor(max_workers=4) as ex:
        for new in ex.map(_one, files):
            made += new
    if made:
        evict_thumb_cache()  # 새로 구운 만큼 상한 점검
    return made
