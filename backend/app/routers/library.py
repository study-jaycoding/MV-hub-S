"""라이브러리 조회 라우터 (Phase 2) — 로컬 탐색·필터.

개인 데이터는 로컬이 권위(docs/DATA_OWNERSHIP.md): 내 작업물 탐색은 로컬 DB 로만 답한다.
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import shutil
import subprocess
import tempfile
import threading
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, StrictBool, StrictStr, ValidationError, model_serializer
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from . import _proxy
from .. import active_account, deps, rbac, repo
from ..config import AUTH_ENABLED, MEDIA_DIR
from ..deps import (
    account_global_roles,
    account_scope_uid,
    actor_id,
    batch_view_member_projects,
    can_view_generation_with_member_projects,
    require_view_generation,
)
from ..models import FacetsOut, GenerationOut
from ..usecases.generation_locate import locate_generations
from ..services import export_names, file_stamp, media_cache, mp4_picture, project_folders, thumbs
from ..services.path_safety import safe_join
from ..services.async_tools import to_thread_non_abandon
from ..services.media_types import IMAGE_EXTENSIONS, VIDEO_EXTENSIONS
from ..services.net_guard import BlockedURLError, assert_public_http_url, guarded_opener

router = APIRouter(prefix="/api", tags=["library"])
log = logging.getLogger("library")


def _prefer_remote_source_urls(data):
    """응답에서만 원본 HTTPS URL을 우선한다.

    구버전이 자동 보존한 항목은 file_path가 `/media/...`로 바뀌어 있지만
    source_url에 원래 원격 주소가 남아 있다. DB를 즉시 대량 변경하지 않고
    API 응답만 URL-only 계약으로 복원해 다음 배포부터 서버 미디어 용량과
    관계없이 표시한다. source_url이 없는 Comfy·업로드 로컬 파일은 그대로다.
    """
    rows = data if isinstance(data, list) else None
    if rows is None:
        return data
    for generation in rows:
        if not isinstance(generation, dict):
            continue
        for key in ("assets", "references"):
            media_items = generation.get(key)
            if not isinstance(media_items, list):
                continue
            for media in media_items:
                if not isinstance(media, dict):
                    continue
                source_url = media.get("source_url")
                if not isinstance(source_url, str) or not source_url.startswith(
                    ("http://", "https://")
                ):
                    continue
                old_path = media.get("file_path")
                media["file_path"] = source_url
                thumb = media.get("thumbnail_path")
                if not isinstance(thumb, str) or thumb.startswith("/media/") or thumb == old_path:
                    media["thumbnail_path"] = source_url if media.get("type") != "video" else None
                media["cached"] = False
    return data


def _remote_thumb_urls(data) -> list[str]:
    """카드 대표 썸네일로 쓰일 원격 URL을 순서대로 모은다.

    작은 썸네일을 목록 응답 직후 미리 준비해 첫 스크롤 지연을 줄인다.
    비디오 원본은 내려받지 않고, 별도 포스터 URL이 있을 때만 대상으로 삼는다.
    """
    if not isinstance(data, list):
        return []
    seen: dict[str, None] = {}
    for generation in data:
        if not isinstance(generation, dict):
            continue
        assets = generation.get("assets") or []
        if not assets or not isinstance(assets[0], dict):
            continue
        asset = assets[0]
        raw = asset.get("thumbnail_path") or (
            asset.get("file_path") if asset.get("type") != "video" else None
        )
        if isinstance(raw, str) and raw.startswith(("http://", "https://")):
            seen.setdefault(raw, None)
    return list(seen.keys())


def _schedule_remote_thumb_prewarm(background: BackgroundTasks, data) -> bool:
    """작업자 로컬 허브에서만 원격 대표 썸네일 사전 준비를 예약한다."""
    if _proxy.is_shared_team_server():
        return False
    urls = _remote_thumb_urls(data)
    if not urls:
        return False
    background.add_task(thumbs.prewarm_remote_thumbs, urls)
    return True


def _overlay_personal_meta(data, request: Request):
    """팀 목록/단건(서버 데이터)에 내 로컬 개인메타를 덧입힌다(2단계).

    (1) 내 카드(creator_uid==my): 로컬 generation 행의 color/tags/auto_tags.
    (2) 남의 카드: 내 로컬 shadow 색(gen_color_overlay) — 남이 만든 카드는 로컬 행이 없어 여기 담긴다.
    개인메타는 서버에 미러하지 않고 로컬 계정DB 에만 둔다(작성자 전용). 각자 로컬이라 색이 서로 안 겹침.
    data 가 리스트(목록)면 in-place 수정 후 반환, dict([단건] 래핑) 호출은 부수효과만 쓴다."""
    rows = data if isinstance(data, list) else None
    if rows is None:
        return data
    _prefer_remote_source_urls(rows)
    if _proxy.proxying():
        # source_url이 없는 진짜 로컬 미디어(Comfy·수동 업로드)만 `/media`를 유지한다.
        # 작업자 허브는 파일이 로컬에 없을 때 공유 서버로 인증 중계할 수 있다.
        for generation in rows:
            if not isinstance(generation, dict):
                continue
            for key in ("assets", "references"):
                media_items = generation.get(key)
                if not isinstance(media_items, list):
                    continue
                for media in media_items:
                    if not isinstance(media, dict):
                        continue
                    file_path = media.get("file_path")
                    if isinstance(file_path, str) and file_path.startswith("/media/"):
                        if media.get("type") == "video":
                            media["thumbnail_path"] = None
                        else:
                            media["thumbnail_path"] = file_path
                        media["cached"] = True
    my = account_scope_uid(request)
    if not my and _proxy.proxying():
        # AUTH off 프록시(에이전트, MV_agent)는 request.state.account 가 없어 account_scope_uid=None →
        # 내 카드 overlay 가 스킵됐었다. 활성 계정(서버 로그인)으로 '내 카드' 판정.
        from ..active_account import active_uid
        my = active_uid()
    # (1) 내 카드 — 로컬 generation 행의 개인메타(색/태그/auto_tag). creator_uid==my 만.
    #     팀 카드 id 는 서버 UUID(≠ 로컬 id ≠ job_id)라 job_id 로도 앵커를 건다.
    handled: set[int] = set()  # 로컬 개인메타를 실제로 붙인 카드 → g.color 가 진실, shadow 로 안 덮음
    if my:
        anchors: list[str] = []
        for g in rows:
            if isinstance(g, dict) and g.get("creator_uid") == my:
                if g.get("id"):
                    anchors.append(g["id"])
                if g.get("job_id"):
                    anchors.append(g["job_id"])
        meta = repo.personal_meta_by_anchor(anchors, my)
        if meta:
            for g in rows:
                if not isinstance(g, dict) or g.get("creator_uid") != my:
                    continue
                m = meta.get(g.get("id")) or meta.get(g.get("job_id"))
                if m:
                    g["color"] = m["color"]
                    g["tags"] = m["tags"]
                    g["auto_tags"] = m["auto_tags"]
                    handled.add(id(g))  # 지운 색(None)도 진실 → shadow 부활 방지
    # (2) shadow 색·태그(gen_color_overlay/gen_tag_overlay) — 로컬 개인메타를 못 붙인 카드
    #     (남의 카드 + 로컬 행 없는 내 서버 카드). 계정DB 자체가 스코프라 my 없어도 적용.
    #     앵커는 job_id 우선(없으면 id) '한 개'로 통일(쓰기와 동일 규칙).
    if _proxy.proxying():
        sh: list[str] = []
        for g in rows:
            if isinstance(g, dict) and id(g) not in handled:
                a = g.get("job_id") or g.get("id")
                if a:
                    sh.append(a)
        cmap = repo.color_overlay_by_anchors(sh)
        tmap = repo.tags_overlay_by_anchors(sh)
        if cmap or tmap:
            for g in rows:
                if not isinstance(g, dict) or id(g) in handled:
                    continue
                anchor = g.get("job_id") or g.get("id")
                c = cmap.get(anchor)
                if c is not None:
                    g["color"] = c
                t = tmap.get(anchor)
                if t is not None:
                    g["tags"] = t
    return data


def _team_local_filtered(
    request: Request, want_colors, want_tags, want_auto, want_ws, limit: int, cursor_ts, cursor_id,
    *, workspace_scope: Optional[str] = None,
    review_filter: Optional[str] = None,
    resolve_used: Optional[set[tuple[str, str]]] = None,
):
    # 여러 페이지를 조회하는 사이 계정이 바뀌어도 원격 토큰과 개인메타 DB를 섞지 않는다.
    # 네트워크 왕복 동안 전환 락을 잡지 않고, 같은 임계구역에서 캡처한 key/uid만 고정한다.
    with active_account.transition_lock:
        account_key = active_account.account_key() or ""
        account_uid = active_account.active_uid()
    account_token = active_account.set_override(account_key)
    uid_token = active_account.set_uid_override(account_uid)
    try:
        return _team_local_filtered_for_account(
            request, want_colors, want_tags, want_auto, want_ws, limit, cursor_ts, cursor_id,
            workspace_scope=workspace_scope,
            review_filter=review_filter,
            resolve_used=resolve_used,
        )
    finally:
        active_account.reset_uid_override(uid_token)
        active_account.reset_override(account_token)


def _team_local_filtered_for_account(
    request: Request, want_colors, want_tags, want_auto, want_ws, limit: int, cursor_ts, cursor_id,
    *, workspace_scope: Optional[str] = None,
    review_filter: Optional[str] = None,
    resolve_used: Optional[set[tuple[str, str]]] = None,
):
    """팀 탭 개인메타 필터(색/태그/전역태그) — 이들은 로컬 전용(서버 미러 안 함)이라 서버가 못 거른다.
    허브가 해당 필터를 뺀 요청으로 서버 목록을 받아 overlay(내 색·태그+shadow) 후 로컬에서 거른다.
    필터 그룹끼리는 AND, 그룹 안에서는 OR(서버 SQL 과 동일 의미). 무한스크롤(GEN_PAGE)이 조기 종료되지
    않게 limit 개가 찰 때까지 서버 페이지를 이어 받는다(키셋 커서 전진, 안전 상한 MAX_FETCHES)."""
    cset = {c for c in (want_colors or []) if c}
    tset = {t for t in (want_tags or []) if t}
    aset = {a for a in (want_auto or []) if a}
    resolve_color = request.query_params.get("color") if resolve_used is not None else None
    resolve_tag = request.query_params.get("tag") if resolve_used is not None else None
    # 워크스페이스 **중복 선택·개인 scope**는 구서버가 못 거른다(새 파라미터를 모른다). 그래서
    # 허브가 한 번 더 거른다 — 서버가 이미 걸렀으면 이 검사는 전부 통과라 손해가 없다.
    wset = {w for w in (want_ws or []) if w}
    review_options = {"required_review_filter": review_filter} if review_filter else {}
    if resolve_used is None and not (cset or tset or aset or wset or workspace_scope):
        return _overlay_personal_meta(
            _proxy.proxy_get("/api/generations", request, **review_options), request,
        )

    def _match(g: dict) -> bool:
        if resolve_used is not None and (
            g["is_final"] or g["is_held"] or
            (g.get("project_id"), g.get("job_id") or g.get("id")) not in resolve_used
        ):
            return False
        if (cset and g.get("color") not in cset) or (resolve_color and g.get("color") != resolve_color):
            return False
        if tset and not (tset & set(g.get("tags") or [])):
            return False
        if resolve_tag and resolve_tag not in (g.get("tags") or []):
            return False
        if aset and not (aset & set(g.get("auto_tags") or [])):
            return False
        if wset and not (g.get("workspace_scope") == "team" and g.get("workspace_id") in wset):
            return False
        if workspace_scope and g.get("workspace_scope") != workspace_scope:
            return False
        return True

    # 색·태그·전역태그 파라미터(개인메타)만 빼고 나머지 필터(tab=team·media_type·folder·search 등)는 유지.
    # ★단수 color/tag 도 제거 — 남으면 서버가 먼저 걸러(개인메타 아닌 서버값 기준) 로컬 필터가 무의미.
    base = [
        (k, v)
        for (k, v) in urllib.parse.parse_qsl(request.url.query, keep_blank_values=True)
        if k not in ("color", "colors", "tag", "tags", "auto_tags", "cursor_ts", "cursor_id", "limit")
    ]
    page_size = 200  # 첫 장은 프론트 GEN_PAGE 와 같다 — 촘촘한 필터는 여기서 끝난다
    # 이어 받을 때마다 두 배(200·400·800). 희소한 필터는 팀 목록 끝까지 받아야 해서 200개씩이면 왕복이 많았다
    # (2026-11-07 2-14). 800 에서 멈추는 것은 공유 서버가 목록 압축 중 이벤트 루프를 잡기 때문이다(list_gzip.py).
    PAGE_MAX = 800
    # 종료는 '서버 소진'(그 회차 요청보다 적게 옴)이 정상 경로 — 정상 팀 규모는 여기서 먼저 끝난다.
    # MAX_FETCHES 는 서버 버그(커서 안 전진 등)로 인한 runaway 만 막는 안전상한(≈4.7만 행).
    # 그보다 큰 팀 + 매우 희소한 필터면 그 안에서만 필터됨(현실적으로 도달 안 함, Jay 인지).
    MAX_FETCHES = 60
    matches: list = []
    seen = {cursor_id} if cursor_ts is not None and cursor_id is not None else set()
    cur_ts, cur_id = cursor_ts, cursor_id
    for _ in range(MAX_FETCHES):
        pairs = list(base) + [("limit", str(page_size))]
        if cur_ts is not None:
            pairs.append(("cursor_ts", str(cur_ts)))
        if cur_id is not None:
            pairs.append(("cursor_id", str(cur_id)))
        page = _proxy.proxy_json(
            "GET", "/api/generations", raw_query=urllib.parse.urlencode(pairs), **review_options,
        )
        if resolve_used is not None and (
            not isinstance(page, list) or any(
                not isinstance(g, dict) or type(g.get("is_final")) is not bool or type(g.get("is_held")) is not bool
                or not isinstance(g.get("id"), str) or not g["id"]
                or any(g.get(key) is not None and not isinstance(g[key], str) for key in ("project_id", "job_id"))
                for g in page
            )
        ):
            raise HTTPException(409, "공유 서버의 다빈치 필터 목록 형식이 올바르지 않습니다")
        if not isinstance(page, list) or not page:
            break
        _overlay_personal_meta(page, request)  # 내 색·태그·shadow 덧입힘(in-place)
        for g in page:
            if not isinstance(g, dict) or not _match(g):
                continue
            if resolve_used is not None:
                # 재공유로 정렬 시각이 바뀌어 다시 온 행만 뺀다. 잡 번호가 같은 다른 행은 남긴다.
                if g["id"] in seen:
                    continue
                seen.add(g["id"])
            matches.append(g)
        exhausted = len(page) < page_size
        if resolve_used is None and (len(matches) >= limit or exhausted):
            break
        last = matches[limit - 1] if len(matches) >= limit else page[-1]
        next_ts, next_id = last.get("sort_ts"), last.get("id")
        if resolve_used is not None and (len(matches) >= limit or not exhausted):
            if (
                type(next_ts) not in (int, float) or not math.isfinite(next_ts) or not next_id
                or (cur_ts is not None and cur_id is not None and (next_ts, next_id) >= (cur_ts, cur_id))
            ):
                raise HTTPException(503, "공유 서버의 목록 커서가 전진하지 않습니다")
        if len(matches) >= limit or exhausted:
            break  # 충분히 채웠거나 서버 소진
        cur_ts, cur_id = next_ts, next_id
        if cur_ts is None or cur_id is None:
            break
        page_size = min(page_size * 2, PAGE_MAX)
    else:
        if resolve_used is not None:
            raise HTTPException(503, "공유 서버의 다빈치 필터 목록 조회 범위를 초과했습니다")
        if workspace_scope:
            # 새 personal 조건을 모르는 구서버에서 희소한 결과를 조용히 잘라내지 않는다.
            raise HTTPException(503, "워크스페이스 목록 조회 범위를 초과했습니다. 공유 서버를 업데이트해 주세요")
    return matches[:limit]


STAMP_MAX_BYTES = 512 * 1024 * 1024  # 이보다 크면 각인 없이 그냥 흘려보낸다(디스크·시간 보호).


def _attachment(name: str) -> str:
    """Content-Disposition 값. 한글처럼 latin-1 밖의 글자는 머리글에 그대로 실을 수 없다(응답이 500 으로 깨져 화면이
    '각인 없이 직접 받기'로 빠진다) — RFC 5987 의 `filename*` 로 싣는다(FileResponse 가 쓰는 꼴과 같다)."""
    quoted = urllib.parse.quote(name)
    return f'attachment; filename="{name}"' if quoted == name else f"attachment; filename*=utf-8''{quoted}"


def _declared_length(upstream) -> Optional[int]:
    """원격이 밝힌 본문 길이(없거나 깨졌거나 chunked 면 None) — 중간에 끊긴 본문을 알아보는 데 쓴다."""
    if getattr(upstream, "chunked", False):
        return None  # chunked 는 끊기면 http.client 가 IncompleteRead 를 낸다
    try:
        raw = upstream.headers.get("Content-Length")
        return int(raw) if raw is not None else None
    except (AttributeError, TypeError, ValueError):
        return None


def _check_complete(received: int, declared: Optional[int]) -> None:
    """길이 지정 read() 는 연결이 중간에 끊겨도 예외 없이 짧게 끝난다(http.client — comfy_client.download_view 와 같은 함정).
    반쪽 파일을 정상 다운로드로 내보내지 않는다(47회차) — 화면은 실패를 받고 CDN 직접 받기로 넘어간다."""
    if declared is not None and received != declared:
        raise HTTPException(status_code=502, detail=f"원격 미디어가 중간에 끊겼습니다(수신 {received}/{declared} bytes)")


def _new_temp_file(suffix: str) -> Path:
    """빈 임시 파일 경로. mkstemp 가 연 fd 를 반드시 닫는다 — Windows 는 열린 파일을 교체하지
    못해, fd 를 쥔 채로 두면 각인이 '액세스 거부'로 조용히 실패한다."""
    fd, path = tempfile.mkstemp(suffix=suffix or ".bin")
    os.close(fd)
    return Path(path)


def _stamped_download(
    upstream, ctype: str, safe: str, tags: dict[str, str], background: BackgroundTasks
):
    """받은 바이트를 제한된 임시 파일에 담아 각인한 뒤 내려준다.

    Content-Length가 없는 원격 응답도 있으므로 읽는 도중 상한을 직접 검사한다. 상한을 넘으면
    각인만 포기하고, 이미 임시에 받은 앞부분 + upstream 나머지를 이어서 스트리밍한다. 다운로드를
    막지 않으면서도 알 수 없는 크기의 파일이 디스크를 무제한 점유하지 않게 한다.
    """
    suffix = Path(safe).suffix or ""
    declared = _declared_length(upstream)
    tmp = _new_temp_file(suffix)
    overflow = False
    try:
        with tmp.open("wb") as out:
            size = 0
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                out.write(chunk)
                size += len(chunk)
                if size > STAMP_MAX_BYTES:
                    overflow = True
                    break
        if overflow:
            def _stream_unstamped():
                total = 0
                try:
                    with tmp.open("rb") as prefix:
                        while True:
                            chunk = prefix.read(65536)
                            if not chunk:
                                break
                            total += len(chunk)
                            yield chunk
                    while True:
                        chunk = upstream.read(65536)
                        if not chunk:
                            break
                        total += len(chunk)
                        yield chunk
                    _check_complete(total, declared)  # 머리글을 보낸 뒤라 연결을 끊는 것으로 실패를 알린다
                finally:
                    upstream.close()
                    tmp.unlink(missing_ok=True)

            return StreamingResponse(
                _stream_unstamped(),
                media_type=ctype,
                headers={"Content-Disposition": _attachment(safe)},
            )
        _check_complete(size, declared)
        file_stamp.stamp_file(tmp, tags, suffix)
        upstream.close()
    except Exception:
        upstream.close()
        tmp.unlink(missing_ok=True)
        raise
    background.add_task(lambda: tmp.unlink(missing_ok=True))
    return FileResponse(
        tmp, media_type=ctype, filename=safe,
        headers={"Content-Disposition": _attachment(safe)},
    )


@router.post("/stamp/read")
async def read_file_stamp(file: UploadFile = File(...)):
    """파일에 새겨진 각인을 읽어 '어느 생성물인지'만 돌려준다.

    캔버스에 끌어다 놓은 파일의 정체를 알아낼 때 쓴다. 나머지 정보(프롬프트·모델·계보)는 이
    열쇠로 기존 조회 API 가 카탈로그에서 가져오므로 여기서는 읽지 않는다.
    각인이 없으면 gen_id=None — '우리 프로그램을 거쳐 나간 파일이 아니다'라는 뜻이다.
    """
    # 복사·크기 검사·각인 읽기·임시파일 삭제를 하나의 동기 helper 가 소유하고 스레드에서
    # 실행(R7 2-C) — 종전엔 최대 512MiB 재읽기(이미지 read_bytes)·최대 120초 ffmpeg
    # subprocess 가 이벤트 루프 위에서 돌았다. 413·finally 삭제 계약 유지, 취소돼도
    # to_thread 가 helper 완료까지 기다리므로 임시파일이 남지 않는다(non-abandon).
    def _copy_and_read_stamp() -> dict:
        tmp = _new_temp_file(Path(file.filename or "").suffix)
        try:
            size = 0
            with tmp.open("wb") as out:
                while True:
                    chunk = file.file.read(1 << 20)  # 동기 SpooledTemporaryFile 읽기
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > STAMP_MAX_BYTES:
                        raise HTTPException(status_code=413, detail="파일이 너무 큽니다")
                    out.write(chunk)
            return file_stamp.read_stamp(tmp)
        finally:
            tmp.unlink(missing_ok=True)

    stamp = await to_thread_non_abandon(_copy_and_read_stamp)  # 취소 시 UploadFile 을 스레드보다 먼저 닫지 않게
    return {
        "gen_id": file_stamp.gen_id_of(stamp),
        "job_id": stamp.get(file_stamp.KEY_JOB),
        "hub": stamp.get(file_stamp.KEY_HUB),
    }


@router.get("/download")
def download_media(
    background: BackgroundTasks,
    url: str = Query(...),
    name: str = Query("download"),
    gen_id: Optional[str] = Query(None),
):
    """원격 미디어(cloudfront 등)를 서버가 받아 attachment 로 스트리밍한다.

    원격 URL 은 브라우저의 a[download] 가 무시돼 '다운로드' 대신 새 탭으로 열린다. 같은 오리진
    프록시(이 엔드포인트)로 받으면 Content-Disposition: attachment 로 '진짜 다운로드'(크롬 다운로드
    목록)가 된다. http(s) 만 허용 + 내부 호스트 차단(기본 SSRF 방어). 로컬 보관본(/media·/api)은
    로컬 보관본(/media/...)도 gen_id 가 오면 여기서 각인해 내려준다(각인 경로 일원화)."""
    # 200자 — 우리 이름 규칙(§7)의 이름은 150자까지다. 그보다 짧게 자르면 확장자가 잘린다.
    from ..repo._common import require_saved_media
    require_saved_media(url)
    safe = (name or "download").replace('"', "").replace("\n", "").replace("\r", "")[:200] or "download"

    # 로컬 보관본(byte-cache) — 원격이 아니라 우리 디스크에 있는 파일. 각인해서 사본으로 내려준다.
    if url.startswith("/media/"):
        src = safe_join(MEDIA_DIR, url.removeprefix("/media/"))
        if src is None or not src.exists():
            raise HTTPException(status_code=404, detail="로컬 보관본을 찾을 수 없습니다")
        tags = file_stamp.tags_for_generation(gen_id) if gen_id else {}
        if not tags or src.stat().st_size > STAMP_MAX_BYTES:
            return FileResponse(src, filename=safe)  # 각인 없이 원본 그대로
        suffix = src.suffix or Path(safe).suffix
        tmp = _new_temp_file(suffix)
        shutil.copy2(src, tmp)
        file_stamp.stamp_file(tmp, tags, suffix)
        background.add_task(lambda: tmp.unlink(missing_ok=True))
        return FileResponse(tmp, filename=safe)

    try:
        assert_public_http_url(url)  # http(s) + 내부/사설 대역 차단(SSRF 방어)
    except BlockedURLError as e:
        raise HTTPException(status_code=400, detail=str(e))
    try:
        # User-Agent 부여 — 일부 CDN 이 UA 없는 요청을 403 으로 막는다(브라우저 흉내).
        # 리다이렉트 차단 opener — 3xx 우회(SSRF) 방지.
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (MV-hub media proxy)"})
        opener = guarded_opener()
        upstream = opener.open(req, timeout=60)  # noqa: S310 — http(s)+IP 검증 완료
    except HTTPException:
        raise
    except BlockedURLError as e:
        raise HTTPException(status_code=502, detail=str(e))  # 리다이렉트로 내부망 우회 시도 차단
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"원격 미디어 다운로드 실패: {e}")
    ctype = upstream.headers.get_content_type() or "application/octet-stream"

    # 각인 — 이 파일이 어느 생성물인지 새겨 내보낸다(나중에 캔버스에 끌어다 놓으면 복원된다).
    #  · 스트리밍으로는 각인할 수 없어(끝까지 받아야 컨테이너를 다시 쓴다) 임시 파일에 받는다.
    #  · gen_id 가 없거나(구 프론트) 너무 큰 파일이면 종전대로 스트리밍 — 다운로드는 절대 안 막힌다.
    if gen_id:
        try:
            size = int(upstream.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            size = 0
        if size <= STAMP_MAX_BYTES:
            tags = file_stamp.tags_for_generation(gen_id)
            if tags:
                return _stamped_download(upstream, ctype, safe, tags, background)

    declared = _declared_length(upstream)

    def _stream():
        got = 0
        try:
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                got += len(chunk)
                yield chunk
            _check_complete(got, declared)  # 머리글을 보낸 뒤라 연결을 끊는 것으로 실패를 알린다
        finally:
            upstream.close()

    return StreamingResponse(
        _stream(),
        media_type=ctype,
        headers={"Content-Disposition": _attachment(safe)},
    )


# ── 카드 다운로드의 파일 이름(docs/EXPORT_SYNC_DESIGN.md §7) ─────────────────────────────────
# `<프로젝트>_<폴더>_<work|share|fin>_<작업자>_<번호>` — 공유·최종 저장, 다빈치 보내기와 같은 장부·같은 번호다.
MAX_DOWNLOAD_NAMES = 200
# 번호 받기는 이 허브에서 한 번에 한 요청만 — 동시 다운로드가 장부에서 서로 번호를 태우지 않게. 기다림에는 상한을 둔다:
# NAS 가 멎은 요청 뒤에 줄을 세우면 워커 스레드가 차서 허브의 다른 요청까지 선다(Codex 코드 리뷰). 못 잡으면 임시 이름.
_DOWNLOAD_NAMES_LOCK = threading.Lock()
_DOWNLOAD_NAMES_WAIT = 3.0  # 초


class DownloadNamesIn(BaseModel):
    gen_ids: list[str] = Field(default_factory=list, max_length=MAX_DOWNLOAD_NAMES)


def _first_asset(card: dict) -> dict:
    assets = card.get("assets") or []
    return assets[0] if assets and isinstance(assets[0], dict) else {}


def _downloadable(card: dict) -> bool:
    """받을 결과물이 있는 카드인가 — 완료됐고 첫 에셋에 원본 자리가 있다. 생성 중인 카드에 이름을 주면 확장자(`.bin`)가
    그 생성물의 번호와 함께 굳는다(나중에 mp4 가 와도 저장·다빈치까지 그 확장자를 쓴다, Codex 코드 리뷰)."""
    asset = _first_asset(card)
    return card.get("status") == "done" and bool(asset.get("file_path") or asset.get("source_url"))


def _download_name(card: dict, books: Optional[dict[str, Optional[export_names.Books]]]) -> dict:
    """생성물 카드 하나의 다운로드 이름 — {"name", "numbered"}. 번호를 받을 수 없으면(렌더 폴더 미연결·NAS 불통·프로젝트나 폴더가
    없음 · books=None: 다른 요청이 번호를 받는 중) 같은 꼴의 임시 이름(`…_x<해시>`)을 주고 numbered=False — 다운로드는 막지
    않는다. 임시 이름은 장부에 적지 않는다."""
    asset = _first_asset(card)
    kind = "fin" if card.get("is_final") else "share" if card.get("shared") else export_names.WORK
    ext = project_folders.export_ext(str(asset.get("file_path") or asset.get("source_url") or ""), asset.get("type"))
    pid, folder = str(card.get("project_id") or ""), str(card.get("folder_path") or "")
    ident = export_names.Ident(pid, card.get("project_name"), card.get("job_id"), card.get("id"), card.get("creator_name"))
    try:
        if books is not None and pid and folder:
            if pid not in books:
                state = project_folders.render_root_state(pid)
                usable = state.get("render_path") and not state.get("error")
                books[pid] = export_names.Books(Path(state["render_path"])) if usable else None
            render = books[pid]
            probe = project_folders.safe_dest(render.root, folder, "_probe") if render is not None else None
            if render is not None and probe is not None and os.environ.get("MVHUB_NAMES_READONLY") == "1":
                # 격리 개발 화면(test_dev)은 시험 DB 사본의 렌더 경로 = 운영 NAS 를 본다 — 다운로드로 번호를 영구히 쥐지 않고
                # 이미 받은 이름만 읽는다(Codex 통합 검토 P1, 2026-10-13). 저장·다빈치 보내기는 운영 NAS 에 파일까지 쓰는 명시적 동작이라 그대로다.
                found = render.v2(folder).name_of(ident, kind)
                if found:
                    return {"name": found, "numbered": True}
            elif render is not None and probe is not None:
                # 번호는 종류와 무관한 한 줄 — 이 컷의 파일이 놓이는 두 폴더(컷 폴더·shared/)에 이미 있는 번호를 건너뛴다.
                dirs = [probe.parent, probe.parent / project_folders.SHARED_SUBFOLDER]
                return {"name": render.v2(folder).allocate(ident, kind, ext, dirs), "numbered": True}
    except (export_names.RegistryError, OSError) as exc:
        log.warning("다운로드 이름의 번호를 받지 못했습니다(%s): %s", card.get("id"), exc)
    return {"name": export_names.temp_name(ident, folder, kind, ext), "numbered": False}


@router.post("/download/names")
def download_names(body: DownloadNamesIn, request: Request):
    """카드 다운로드에 쓸 파일 이름 — **실제로 받을 때만** 부른다(부르는 것만으로 번호가 생긴다).

    생성물 id 만 받는다. 이름·종류·확장자는 이 허브가 **권한을 확인해 다시 읽은 카드**에서 만든다 — 화면이 보낸 값은
    장부에 들어가지 않는다. 볼 수 없거나 없는 생성물, 아직 받을 결과물이 없는 생성물(생성 중·실패)은 응답에서 빠진다
    (화면은 옛 이름으로 받는다). 로컬 전용(_proxy._LOCAL_EXACT) — 번호의 장부가 이 PC 가 보는 렌더 폴더에 있다."""
    ids = list(dict.fromkeys(str(gen_id).strip() for gen_id in body.gen_ids if str(gen_id).strip()))
    if not ids:
        return {"names": {}}
    # 조회·권한은 캔버스 일괄 조회와 한 곳(존재 은닉·공유 서버 위임 포함)
    found = get_generations_batch(GenerationBatchIn(gen_ids=ids), request)["items"]
    cards = {gen_id: found[gen_id] for gen_id in ids if isinstance(found.get(gen_id), dict) and _downloadable(found[gen_id])}
    held = _DOWNLOAD_NAMES_LOCK.acquire(timeout=_DOWNLOAD_NAMES_WAIT)
    try:
        books: Optional[dict[str, Optional[export_names.Books]]] = {} if held else None
        return {"names": {gen_id: _download_name(card, books) for gen_id, card in cards.items()}}
    finally:
        if held:
            _DOWNLOAD_NAMES_LOCK.release()


# ── View 타임라인 '합쳐진 영상' 병합 다운로드 ──────────────────────────────────
# 연결된 생성 영상들을 순서대로 하나의 mp4 로 이어붙인다. 클립마다 코덱·해상도가 다를 수 있어
# 공통 해상도(첫 클립 기준)로 정규화 재인코딩한 뒤 concat demuxer 로 붙인다(오디오 없으면 무음 삽입).
MERGE_MAX_CLIPS = 30
MERGE_IMG_DUR = 3  # 이미지 클립은 3초짜리 정지영상으로 병합(플레이어 재생과 동일)
MERGE_MIN_LEN = 0.05
MERGE_MAX_LEN = 3600.0  # 클립 길이·Time 상한(초) — 화면(lib/viewTiming MAX_LEN)과 같다


class MergeReq(BaseModel):
    srcs: list[str]
    name: str = "merged"
    # View 재생 창에서 길이를 건드렸을 때만 온다(Jay 2026-12-10) — 없으면 원래 길이(이미지 3초)로 지금과 같이 붙인다.
    durs: Optional[list[Optional[float]]] = None  # 클립마다 길이(초). None 칸 = 원래 길이
    total: Optional[float] = None  # Time — 클립 합보다 길면 끝에 검은 화면, 짧으면 넘친 뒤를 자른다
    loop: bool = False  # 원래보다 늘린 영상: True = 처음부터 되풀이, False = 마지막 장면 멈춤


def _merge_len_ok(value: Optional[float]) -> bool:
    return value is not None and math.isfinite(value) and MERGE_MIN_LEN <= value <= MERGE_MAX_LEN


def _merge_timing(durs: Optional[list[Optional[float]]], total: Optional[float]) -> tuple[Optional[list[Optional[float]]], float]:
    """요청 길이 → (클립마다 넣을 길이 또는 None, 끝에 붙일 검은 화면 초). 화면 lib/viewTiming playPlan 과 같은 규칙.
    Time 을 넘는 클립은 잘리고 다 넘친 클립은 0 이 된다(호출부가 뺀다). 서버는 원래 길이를 따로 재지 않으므로
    Time 은 모든 클립 길이를 받았을 때만 쓴다."""
    if durs is None:
        return None, 0.0
    if total is None or any(d is None for d in durs):
        return list(durs), 0.0
    out: list[Optional[float]] = []
    acc = 0.0
    for d in durs:
        take = max(0.0, min(d, total - acc))
        out.append(take)
        acc += take
    gap = total - acc
    return out, (gap if gap > 0.01 else 0.0)


async def _resolve_local_media(src: str) -> Optional[tuple[Path, bool]]:
    """미디어 src(/media 경로 또는 http(s) URL)를 로컬 파일 경로로 해석(썸네일과 동일 규칙).
    반환 (path, is_image). 비디오·이미지만 허용, 그 외/미해석은 None."""
    if not isinstance(src, str) or not src:
        return None
    if src.startswith(("http://", "https://")):
        with media_cache.web_download_request():
            rel = await media_cache.cache_url(src)  # 원격은 로컬로 캐시(SSRF 가드 내장)
        target = thumbs._media_target(rel) if rel else None
    elif src.startswith("/media/"):
        target = thumbs._media_target(src)  # 경로 이탈 차단
    else:
        target = None
    if not target or not target.is_file():
        return None
    ext = target.suffix.lower()
    if ext in VIDEO_EXTENSIONS:
        return target, False
    if ext in IMAGE_EXTENSIONS:
        return target, True
    return None


def _ffprobe_has_audio(ffprobe: Optional[str], path: Path) -> bool:
    if not ffprobe:
        return False
    try:
        out = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "a", "-show_entries",
             "stream=index", "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, errors="replace", timeout=20,
        ).stdout.strip()
        return bool(out)
    except Exception:  # noqa: BLE001
        return False


def _ffprobe_wh(ffprobe: Optional[str], path: Path) -> Optional[tuple[int, int]]:
    if not ffprobe:
        return None
    try:
        out = subprocess.run(
            [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=width,height", "-of", "csv=p=0:s=x", str(path)],
            capture_output=True, text=True, errors="replace", timeout=20, check=True,
        ).stdout.strip()
        w, h = out.split("x")[:2]
        return int(w), int(h)
    except Exception:  # noqa: BLE001
        return None


def _merge_clips_sync(
    items: list[tuple[Path, bool]],
    workdir: Path,
    durs: Optional[list[Optional[float]]] = None,
    gap: float = 0.0,
    loop: bool = False,
) -> Path:
    """클립들(비디오/이미지)을 공통 해상도로 정규화(재인코딩) 후 concat 으로 이어붙여 mp4 반환.
    items = [(path, is_image)]. 이미지는 MERGE_IMG_DUR 초 정지영상으로, 오디오 없으면 무음 삽입.
    durs[i] 가 있으면 그 길이로: 이미지는 그만큼 정지, 영상은 -t 로 자르고 모자라면 loop = 되풀이(-stream_loop),
    아니면 마지막 장면 복제(tpad)·무음 채움(apad). gap > 0 이면 끝에 검은 화면. durs 가 없으면 지금과 같은 명령.
    블로킹 — 스레드에서 호출."""
    ff = thumbs._ffmpeg_bin()
    if not ff:
        raise RuntimeError("ffmpeg 를 찾을 수 없습니다")
    ffprobe = shutil.which("ffprobe")
    wh = _ffprobe_wh(ffprobe, items[0][0]) or (1280, 720)
    w = max(2, wh[0] - wh[0] % 2)
    h = max(2, wh[1] - wh[1] % 2)
    vf = (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p"
    )
    enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-movflags", "+faststart"]
    silent = ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
    norm: list[Path] = []
    for i, (p, is_image) in enumerate(items):
        out_i = workdir / f"n{i}.mp4"
        d = durs[i] if durs else None
        cut = ["-t", f"{d:.3f}"] if d else []  # 정한 길이에서 자른다
        pre = ["-stream_loop", "-1"] if d and loop else []  # 늘린 영상 되풀이
        vfi = vf + (f",tpad=stop_mode=clone:stop_duration={d:.3f}" if d and not loop else "")  # 늘린 영상 마지막 장면 멈춤
        if is_image:
            # 정지 이미지 → MERGE_IMG_DUR 초(정한 길이가 있으면 그만큼) 루프 + 무음.
            cmd = [ff, "-y", "-loglevel", "error", "-loop", "1", "-t", f"{d:.3f}" if d else str(MERGE_IMG_DUR), "-i", str(p),
                   *silent, "-vf", vf, "-map", "0:v", "-map", "1:a", "-shortest", *enc, str(out_i)]
        elif _ffprobe_has_audio(ffprobe, p):
            pad = ["-af", "apad"] if d and not loop else []  # 멈춘 동안은 무음
            cmd = [ff, "-y", "-loglevel", "error", *pre, "-i", str(p), "-vf", vfi, *pad, "-ar", "44100", "-ac", "2",
                   *cut, *enc, str(out_i)]
        else:
            # 오디오 없는 클립엔 무음 트랙을 붙여, 오디오 있는 클립과 concat 시 스트림 수가 맞게 한다.
            cmd = [ff, "-y", "-loglevel", "error", *pre, "-i", str(p), *silent,
                   "-vf", vfi, "-map", "0:v", "-map", "1:a", "-shortest", *cut, *enc, str(out_i)]
        with thumbs._FFMPEG_SEM:  # 동시 ffmpeg 프로세스 수 제한(썸네일과 공용)
            subprocess.run(cmd, check=True, capture_output=True, timeout=300)
        norm.append(out_i)
    if gap > 0:
        # Time 이 클립 합보다 길다 — 끝에 검은 화면 + 무음.
        out_g = workdir / f"n{len(norm)}.mp4"
        cmd = [ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c=black:s={w}x{h}:r=30", *silent,
               "-vf", "setsar=1,format=yuv420p", "-map", "0:v", "-map", "1:a", "-t", f"{gap:.3f}", *enc, str(out_g)]
        with thumbs._FFMPEG_SEM:
            subprocess.run(cmd, check=True, capture_output=True, timeout=300)
        norm.append(out_g)
    listfile = workdir / "list.txt"
    listfile.write_text("".join(f"file '{n.as_posix()}'\n" for n in norm), encoding="utf-8")
    out = workdir / "merged.mp4"
    with thumbs._FFMPEG_SEM:
        subprocess.run(
            [ff, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listfile),
             "-c", "copy", "-movflags", "+faststart", str(out)],
            check=True, capture_output=True, timeout=300,
        )
    return out


class _MergeResponse(FileResponse):
    def __init__(self, path, workdir, **kwargs):
        self.workdir = workdir
        super().__init__(path, background=BackgroundTask(shutil.rmtree, workdir, ignore_errors=True), **kwargs)

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        except (Exception, asyncio.CancelledError):
            # 전송이 중단되면 Starlette가 BackgroundTask까지 도달하지 않는다.
            shutil.rmtree(self.workdir, ignore_errors=True)
            raise


@router.post("/merge")
async def merge_videos(req: MergeReq):
    """연결된 생성물(영상/이미지)들을 순서대로 하나의 mp4 로 병합해 attachment 로 내려준다."""
    from ..repo._common import require_saved_media
    require_saved_media(req.srcs)
    if not req.srcs:
        raise HTTPException(status_code=400, detail="병합할 항목이 없습니다")
    if len(req.srcs) > MERGE_MAX_CLIPS:
        # 조용히 잘라내면 일부 빠진 영상을 정상처럼 받게 되므로 명시적으로 거절.
        raise HTTPException(status_code=413, detail=f"한 번에 병합 가능한 항목은 최대 {MERGE_MAX_CLIPS}개입니다")
    if req.durs is not None and (
        len(req.durs) != len(req.srcs) or any(d is not None and not _merge_len_ok(d) for d in req.durs)
    ):
        raise HTTPException(status_code=400, detail="클립 길이가 올바르지 않습니다")
    if req.total is not None and not _merge_len_ok(req.total):
        raise HTTPException(status_code=400, detail="Time 이 올바르지 않습니다")
    items: list[tuple[Path, bool]] = []
    missing: list[int] = []
    for index, s in enumerate(req.srcs, start=1):
        r = await _resolve_local_media(s)
        if r:
            items.append(r)
        else:
            missing.append(index)
    if not items:
        raise HTTPException(status_code=400, detail="병합할 로컬 미디어를 찾을 수 없습니다")
    if missing:
        positions = ", ".join(f"{index}번째" for index in missing[:10])
        if len(missing) > 10:
            positions += f" 외 {len(missing) - 10}개"
        raise HTTPException(
            status_code=400,
            detail=f"불러올 수 없는 항목이 있습니다({positions}). 목록을 다시 확인해 주세요",
        )
    lens, gap = _merge_timing(req.durs, req.total)
    timed: dict = {}
    if lens is not None:
        kept = [(item, d) for item, d in zip(items, lens) if d is None or d > 0.01]  # Time 밖으로 다 넘친 클립은 뺀다
        items = [item for item, _ in kept]
        timed = {"durs": [d for _, d in kept], "gap": gap, "loop": req.loop}
    workdir = Path(tempfile.mkdtemp(prefix="mvhub_merge_"))
    try:
        out = await to_thread_non_abandon(_merge_clips_sync, items, workdir, **timed)
    except asyncio.CancelledError:
        shutil.rmtree(workdir, ignore_errors=True)
        raise
    except Exception as e:  # noqa: BLE001
        shutil.rmtree(workdir, ignore_errors=True)
        # 원본 예외(ffmpeg 경로 등)는 로그로만, 클라이언트엔 일반 메시지.
        log.warning("[merge] 병합 실패: %s", e)
        raise HTTPException(status_code=500, detail="영상 병합에 실패했습니다")
    safe = (req.name or "merged").replace('"', "").replace("\n", "").replace("\r", "")[:80] or "merged"
    # 응답 전송이 끝나면 임시 폴더 정리(BackgroundTask).
    return _MergeResponse(
        out, workdir, media_type="video/mp4", filename=f"{safe}.mp4",
        headers={"X-MVHub-Merge-Timing": "1"} if timed else None,
    )


@router.get("/media-thumb")
async def media_thumb(src: str = Query(...), w: int = Query(512, ge=64, le=1024)):
    """생성 미디어 썸네일 — 리사이즈+디스크 캐시(공용 thumbs 헬퍼).
    그리드가 풀해상도 원본(수 MP) 대신 작은 이미지를 디코딩하게 해 렉을 없앤다.

    src:
    - /media/<2>/<sha>.ext  → 로컬 보관 미디어(내 작업물).
    - http(s) URL           → 공유받은(team) 항목은 file_path 가 원격 URL(Higgsfield)이라
                              그대로면 썸네일을 못 거쳐 풀해상도 원본을 디코딩 → 표시 지연.
                              media_cache 로 바이트를 로컬화한 뒤 동일 썸네일을 만든다.
    원격 다운로드·썸네일 생성 실패는 같은 오리진 오류로 끝내 외부 리다이렉트를 만들지 않는다."""
    is_remote = src.startswith(("http://", "https://"))
    if is_remote:
        if _proxy.is_shared_team_server():
            # 공유 서버는 메타데이터와 URL만 보관한다. 직접 접속한 브라우저의 구 빌드가
            # media-thumb를 호출해도 서버 디스크에는 원격 원본·썸네일을 만들지 않는다.
            try:
                # getaddrinfo 는 동기 DNS 조회 — 비동기 라우트에서 직접 부르면 DNS 가 느릴 때
                # 이벤트 루프가 서서 다른 요청·WS 까지 지연된다(코덱스 레인A P2-2). 검증만 스레드로.
                await asyncio.to_thread(assert_public_http_url, src)
            except BlockedURLError as exc:
                raise HTTPException(status_code=400, detail="허용되지 않는 원격 URL입니다") from exc
            return RedirectResponse(src, status_code=307, headers={"Cache-Control": "no-store"})
        # 썸네일 생성용 원본은 영구 보존 media와 분리된 bounded LRU 캐시에만 둔다.
        # 비디오 원본은 호출부에서 제외하고 이미지·포스터만 이 경로로 들어온다.
        with media_cache.web_download_request():
            rel = await media_cache.cache_thumb_source(src)
        if not rel:
            raise HTTPException(status_code=502, detail="원격 미디어를 가져오지 못했습니다")
    else:
        rel = src
    def resolve_target():
        target = thumbs._media_target(rel)
        if not target:
            raise HTTPException(status_code=400, detail="로컬 /media 경로 또는 http(s) URL만 지원")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="파일 없음")
        return target
    target = await run_in_threadpool(resolve_target)
    # PIL/ffmpeg 는 동기 CPU 작업 — async 라우트에서 직접 부르면 캐시 미스마다 이벤트 루프가 멈춘다
    # (prewarm 경로와 동일하게 스레드로 오프로딩). 이미지=리사이즈, 비디오=ffmpeg 첫 프레임 포스터.
    # 비디오 포스터 지원으로 캔버스 레퍼런스 등 <img> 로 그리던 곳(포스터 없는 원격 영상)도 커버된다.
    if target.suffix.lower() in VIDEO_EXTENSIONS:
        cache = await thumbs.ensure_video_poster_async(target, w)
    else:
        cache = await thumbs.ensure_thumb_async(target, w)
    if not cache:
        if is_remote:
            raise HTTPException(status_code=502, detail="원격 미디어 썸네일 생성 실패")
        raise HTTPException(status_code=415, detail="썸네일 생성 불가")
    await run_in_threadpool(thumbs.mark_thumb_used, cache)  # 실서빙 히트만 LRU 갱신
    return FileResponse(
        cache, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=2592000"}
    )


_PICTURE_SLOTS = asyncio.Semaphore(4)  # 원격 머리 읽기가 한꺼번에 몰리지 않게(편집 탭이 시퀀스를 열면 영상 수만큼 온다)
PICTURE_WAIT = 18.0  # 원격 읽기를 기다리는 한도(초, 화면의 20초보다 짧게) — 넘으면 504 로 답하고 자리를 비운다(화면은 예전 방식으로)


@router.get("/media-picture")
async def media_picture(src: str = Query(..., max_length=4096)):
    """영상의 그림 트랙 길이(프레임 수·fps) — 편집 탭의 클립 길이(docs/EDIT_TAB.md). 브라우저의 video.duration 은 소리까지 친
    파일 길이라 Seedance 원본에서 그림보다 약 1프레임 길었다(2026-10-14 — 타임라인 만들기가 '영상 길이 모자람'으로 막힘).
    src 는 media-thumb 와 같다(/media/… 또는 http(s)). 못 읽으면 404·422 — 화면은 예전 방식(video.duration)으로 물러난다."""
    try:
        if src.startswith(("http://", "https://")):
            if _proxy.is_shared_team_server():  # 공유 서버는 원격 원본을 받지 않는다(media-thumb 와 같다)
                raise HTTPException(status_code=404, detail="공유 서버는 원격 영상을 읽지 않습니다")
            async def read_remote():
                async with _PICTURE_SLOTS:
                    return await asyncio.to_thread(mp4_picture.remote_picture_cached, src)

            try:  # 자리를 기다리는 시간까지 한 시한 안이다 — 겹친 요청이 '앞 요청 대기 + 제 처리'로 화면의 20초를 넘지 않게(Codex 코드 리뷰)
                picture = await asyncio.wait_for(read_remote(), PICTURE_WAIT)
            except asyncio.TimeoutError as exc:  # 스레드는 소켓 시한에 끝난다(mp4_picture 의 ponytail 주석)
                raise HTTPException(status_code=504, detail="원격 영상의 머리를 제때 받지 못했습니다") from exc
        else:
            target = thumbs._media_target(src)
            if not target:
                raise HTTPException(status_code=400, detail="로컬 /media 경로 또는 http(s) URL만 지원")
            if not target.is_file():
                raise HTTPException(status_code=404, detail="파일 없음")
            stat = target.stat()
            picture = await asyncio.to_thread(mp4_picture.local_picture, str(target), stat.st_size, stat.st_mtime_ns)
    except mp4_picture.PictureError as exc:
        raise HTTPException(status_code=422, detail=f"그림 길이를 읽지 못했습니다: {exc}") from exc
    return {"frames": picture.frames, "fps": picture.fps}


def _strip_list_prompt(rows):
    """목록 응답에서만 `params.prompt` 를 뺀다(2026-09-12, C-1).

    ★왜: 실측 `/api/generations?limit=200` 이 3.38MB 인데 그중 **26.3%·896KB** 가
     `row.prompt` 와 같은 값의 중복이었다. 팀 탭은 이 목록을 **15초마다** 다시 받는다.
     조건부 요청도 못 쓴다 — 이 엔드포인트에는 ETag 가 없다(관리 쪽 `manage.py` 에는 있다).

    ★**여기서만** 뺀다. 상세·히스토리·재생성·번들·동기화는 그대로다.
     레시피(씬 탭으로 '어떻게 만들었나' 열기)는 이미 받는 히스토리 응답의 온전한
     `target.params` 를 쓰도록 프론트를 함께 고쳤다 — 추가 요청이 없다.

    ★`params` 자체는 새 dict 로 바꿔 담는다 — 원본 dict 를 지우면 그것을 공유하는 다른
     경로가 함께 상한다. `params: null` 과 `prompt` 가 없는 경우는 그대로 둔다.
    """
    for row in rows:
        if not isinstance(row, dict):
            continue
        params = row.get("params")
        if isinstance(params, dict) and "prompt" in params:
            row["params"] = {k: v for k, v in params.items() if k != "prompt"}
    return rows


def _blank_list_prompt_text(rows):
    """목록 응답에서 `prompt`·`display_prompt` 를 빈 글로 — **새 행**으로 돌려준다(2026-10-15, 42회차).

    ★왜: 공유 탭에서 찾는 조건을 켠 채 컷 카드로 묶으면 화면이 그 조회를 500건씩 끝까지 받는다(프런트 lib/useLocalFolderCards).
     격리 실측 500건 한 쪽이 12.3MB 였고 그중 86% 가 이 두 칸이었다 — 묶기는 프롬프트를 읽지 않는다.
    ★클라이언트가 `lean_prompt=1` 로 명시할 때만 — 본 목록·컷 정보 창·옛 프런트는 원문을 받는다. 상세·히스토리는 그대로.
    ★원본 행 dict 를 고치지 않는다(`_strip_list_prompt` 는 행을 그 자리에서 고친다 — 이것은 얕은 복사본을 돌려준다).
    """
    return [
        {**row, "prompt": "", **({"display_prompt": ""} if "display_prompt" in row else {})} if isinstance(row, dict) else row
        for row in rows
    ]


def _lean_list(rows, lean_params, lean_prompt):
    # `== 1` 로 견준다 — 함수를 직접 부르면 기본값이 숫자 0 이 아니라 Query(0) 객체라 그냥 참으로 읽힌다(Codex 42회차 설계 검토)
    rows = _strip_list_prompt(rows) if lean_params else rows
    return _blank_list_prompt_text(rows) if lean_prompt == 1 else rows


class ResolveUsedBody(BaseModel):
    used: list[tuple[StrictStr, StrictStr]]


def _resolve_used_body(request: Request, body: ResolveUsedBody) -> None:
    if "review_filter" in request.query_params:
        raise HTTPException(422, "다빈치 사용 목록에는 review_filter를 보낼 수 없습니다")
    request.state.resolve_used = {(project, key) for project, key in body.used if project and key}


@router.get("/generations", response_model=list[GenerationOut])
@router.post("/generations/resolve-used", response_model=list[GenerationOut], dependencies=[Depends(_resolve_used_body)])
def list_generations(
    request: Request,
    background: BackgroundTasks,
    tab: str = Query("my", pattern="^(my|team)$"),
    # ★클라이언트가 **명시적으로 요청할 때만** `params.prompt` 를 뺀다(C-1).
    #  옛 프론트는 이 인자를 안 보내고, 그 프론트는 아직 **목록 행**으로 레시피를 만든다 —
    #  기본값으로 빼면 공존 기간에 옛 화면의 레시피가 프롬프트를 잃는다(코덱스 조건).
    lean_params: int = Query(0, ge=0, le=1),
    # ★클라이언트가 **명시적으로 요청할 때만** `prompt`·`display_prompt` 를 비운다 — 걸러 보는 컷 카드의 끝까지 받기(42회차, 위 _blank_list_prompt_text)
    lean_prompt: int = Query(0, ge=0, le=1),
    worker_id: Optional[str] = None,
    color: Optional[str] = None,
    tag: Optional[str] = None,
    share_dir: Optional[str] = Query(None, pattern="^(mine|received)$"),
    local_only: bool = False,
    creator_uid: Optional[str] = None,
    # 단수는 옛 프론트·옛 공유 서버 호환용. 새 프론트는 한 개를 고를 때 둘 다 보낸다.
    workspace_id: Optional[str] = None,
    workspace_ids: list[str] = Query(default=[]),
    workspace_scope: Optional[Literal["personal"]] = None,
    project_id: Optional[str] = None,
    folder_path: Optional[str] = None,
    search: Optional[str] = None,
    include_deleted: bool = False,
    deleted_only: bool = False,
    # 서버사이드 인스턴트 필터(무한 스크롤이 서버에서 거름)
    media_type: Optional[str] = Query(None, pattern="^(image|video|audio)$"),
    colors: list[str] = Query(default=[]),
    tags: list[str] = Query(default=[]),
    auto_tags: list[str] = Query(default=[]),
    shared_only: bool = False,
    review_filter: Optional[Literal["shared", "held"]] = None,
    comment_only: bool = False,
    final_only: bool = False,
    limit: int = Query(500, ge=1, le=2000),
    # 키셋 커서(직전 페이지 마지막 행) — 무한 스크롤이 다음 묶음을 받을 때 전달. OFFSET 대체.
    cursor_ts: Optional[float] = None,
    cursor_id: Optional[str] = None,
    response: Response = None,
):
    resolve_used = getattr(getattr(request, "state", None), "resolve_used", None)
    # 로컬 우선: 내 작업(tab=my)은 이 허브 로컬 DB가 정답 → 즉시·서버무관. 팀 공유(tab=team)만
    # 서버 DB로 위임(모두의 발행물이 거기 있음).
    # 복수 우선(합집합이 아니다). 새 프론트의 '전체' 는 둘 다 안 보낸다.
    # ★이 함수는 시험에서 **직접** 호출되기도 한다 — 그때 기본값은 Query 객체 그대로라
    #  바로 순회하면 TypeError 다. 목록일 때만 쓴다.
    raw_ws = workspace_ids if isinstance(workspace_ids, (list, tuple)) else []
    supplied_ws = [*raw_ws, *([workspace_id] if workspace_id is not None else [])]
    if len(raw_ws) > 200 or any(
        not isinstance(w, str) or not w.strip() or len(w.strip()) > 200 for w in supplied_ws
    ):
        raise HTTPException(422, "워크스페이스 ID는 비어 있지 않은 200자 이하 문자열이어야 합니다")
    picked_ws = list(dict.fromkeys(w.strip() for w in raw_ws))
    if not picked_ws and workspace_id is not None:
        picked_ws = [workspace_id.strip()]
    if picked_ws:
        # 구서버로도 정규화된 값을 보낸다. 복수 선택 때 단수 별칭을 남기면 구서버가
        # 그 하나로 먼저 좁혀 다른 공간 결과를 잃으므로 단수 별칭은 1개일 때만 보낸다.
        pairs = [
            (key, value) for key, value in urllib.parse.parse_qsl(request.url.query, keep_blank_values=True)
            if key not in ("workspace_id", "workspace_ids")
        ]
        pairs.extend(("workspace_ids", w) for w in picked_ws)
        if len(picked_ws) == 1:
            pairs.append(("workspace_id", picked_ws[0]))
        request = Request(
            {**request.scope, "query_string": urllib.parse.urlencode(pairs).encode("ascii")},
            receive=request.receive,
        )
    if resolve_used is not None:
        if response is not None:
            response.headers[_proxy.REVIEW_FILTER_HEADER] = "resolve"
        if project_id is not None:
            resolve_used = {pair for pair in resolve_used if pair[0] == project_id and project_id != "none"}
        if not resolve_used or final_only:
            return []
    if tab == "team" and _proxy.proxying():
        review_options = {"required_review_filter": review_filter} if review_filter else {}
        # color/tags 는 작성자 전용이라 서버에 미러하지 않는다(개인 메타). 팀 목록은 서버 데이터라
        # '내 카드'의 개인 색·태그가 빠져 있으므로, 허브가 자기 로컬 DB에서 가져와 덧입힌다(A1 오버레이).
        # 색·태그·전역태그는 개인메타(로컬 전용)라 서버가 못 거른다 → 허브가 그 필터 뺀 요청으로 받아
        # overlay(내 색·태그+shadow) 후 로컬 필터. 나머지(media_type·folder 등)는 서버가 그대로 거름.
        # 한 개 선택은 단수 파라미터가 같이 나가 **서버가 거른다**(옛 서버에서도 동작, 상한 없음).
        # 두 개 이상과 새 personal scope는 허브가 재검증한다(구서버 미지원 방어).
        local_ws = picked_ws if len(picked_ws) > 1 else []
        if resolve_used is not None or colors or tags or auto_tags or local_ws or workspace_scope:
            data = _team_local_filtered(
                request, colors, tags, auto_tags, picked_ws if workspace_scope else local_ws,
                limit, cursor_ts, cursor_id, workspace_scope=workspace_scope,
                review_filter=review_filter,
                resolve_used=resolve_used,
            )
        else:
            data = _overlay_personal_meta(
                _proxy.proxy_get("/api/generations", request, **review_options), request,
            )
        # 원격 이미지·영상 포스터는 목록을 받은 직후 작은 JPEG로 미리 준비한다.
        # 실제 원본 영상은 대상에 넣지 않으며, 캐시는 상한을 넘으면 오래된 것부터 정리된다.
        _schedule_remote_thumb_prewarm(background, data)
        if review_filter and response is not None:
            response.headers[_proxy.REVIEW_FILTER_HEADER] = review_filter
        return _lean_list(data, lean_params, lean_prompt)
    # 로그인 계정이면 그 계정의 생성자 uid 로 '내 작업'을 한정(계정별 분리). 비로그인은 전체.
    account_uid = _account_uid(request)
    # Team 탭: 내가 멤버인 프로젝트의 공유물만(read_all=admin/PM/PD 와 단독 모드는 전체).
    team_member_projects = None
    if tab == "team":
        read_all = (not AUTH_ENABLED) or rbac.has_global_cap(
            account_global_roles(request), "read_all"
        )
        if not read_all:
            team_member_projects = repo.my_member_projects(account_uid or "\x00")
    result = repo.list_generations(
        tab=tab,
        team_member_projects=team_member_projects,
        worker_id=worker_id,
        color=color,
        tag=tag,
        share_dir=share_dir,
        local_only=local_only,
        creator_uid=creator_uid,
        workspace_ids=picked_ws,
        workspace_scope=workspace_scope,
        account_uid=account_uid,
        project_id=project_id,
        folder_path=folder_path,
        search=search,
        include_deleted=include_deleted,
        deleted_only=deleted_only,
        media_type=media_type,
        colors=colors or None,
        tags=tags or None,
        auto_tags=auto_tags or None,
        shared_only=shared_only,
        review_filter=review_filter,
        resolve_used=resolve_used,
        comment_only=comment_only,
        final_only=final_only,
        limit=limit,
        cursor_ts=cursor_ts,
        cursor_id=cursor_id,
        lean_prompt=lean_prompt == 1,  # `== 1` — 직접 호출의 기본값 Query(0) 객체를 참으로 읽지 않게(_lean_list 와 같은 이유)
    )
    _prefer_remote_source_urls(result)
    # 발행본(서버 공유) 카드의 코멘트 뱃지는 로컬 카운트가 아니라 '서버 스레드' 기준으로 보강한다
    # (팀원이 단 새 코멘트가 카드 C 뱃지에 바로 반영되도록). 공유 표식이 있는 카드만 1회 배치 조회.
    if _proxy.proxying():
        # 서버는 공유본을 번들 앵커(job_id)로 안다 → 로컬 id ↔ server id 변환:
        # 요청은 server id 로 보내고 응답(서버 id 키)을 로컬 id 로 되매핑한다. (로컬 id 로 그대로
        # 위임하면 서버가 못 찾아 공유본 C 뱃지가 항상 0 으로 떴다 — 엔드포인트와 동일한 수정.)
        # list_generations가 이미 같은 generation 행의 id·job_id를 반환한다. 이는
        # finalize_id_map의 ``row["job_id"] or row["id"]`` 규칙과 같으므로 행마다
        # 해석 쿼리를 다시 열 필요가 없다.
        srv_of = {g["id"]: g.get("job_id") or g["id"] for g in result if g.get("shared")}
        if srv_of:
            # 서버 코멘트 API 는 500개 상한 — 목록(최대 2,000)은 500씩 순차 chunk(R7 1-F).
            # 종전엔 501건 이상이면 422 를 통째로 삼켜 모든 뱃지가 로컬값으로 남는 결정적
            # 오표시였다. 실패 chunk 만 로컬값 유지(성공 chunk 는 반영)하고 로그를 남긴다.
            server_ids = list(srv_of.values())
            counts: dict = {}
            for chunk_index, offset in enumerate(range(0, len(server_ids), 500)):
                chunk = server_ids[offset:offset + 500]
                try:
                    part = _proxy.proxy_json(
                        "POST", "/api/generations/comment-counts",
                        body={"gen_ids": chunk},
                        timeout=5,  # 비핵심 보강 — 서버가 느리면 목록을 오래 막지 않는다
                    )
                except Exception as exc:  # noqa: BLE001 — 이 chunk 만 로컬 값 유지
                    log.warning(
                        "코멘트 보강 chunk 실패(무시): chunk=%d size=%d",
                        chunk_index, len(chunk),
                    )
                    # 서버 장애(연결 실패·게이트웨이)면 남은 조각은 묻지 않는다 — 장애 비용을 조각 수만큼 곱하지
                    # 않게 하는 정책이다(2026-10-03). 그 밖의 오류는 지금처럼 이 조각만 건너뛴다.
                    if isinstance(exc, HTTPException) and exc.status_code in (502, 503, 504):
                        break
                    continue
                if isinstance(part, dict):
                    counts.update(part)
                else:
                    log.warning(
                        "코멘트 보강 chunk 비정상 응답(무시): chunk=%d size=%d",
                        chunk_index, len(chunk),
                    )
            if counts:
                private_counts = repo.private_generation_comment_counts(
                    list(srv_of), actor_id(request)  # 개인 비공개 수는 1회만 계산
                )
                for g in result:
                    sid = srv_of.get(g["id"])
                    c = counts.get(sid) if sid else None
                    if isinstance(c, dict):
                        g["comment_count"] = int(c.get("comment_count") or 0) + private_counts.get(
                            g["id"], 0
                        )
                        g["has_unread"] = c.get("has_unread", g.get("has_unread"))
    _schedule_remote_thumb_prewarm(background, result)
    if review_filter and response is not None:
        response.headers[_proxy.REVIEW_FILTER_HEADER] = review_filter
    return _lean_list(result, lean_params, lean_prompt)


@router.get("/generations-stats")
def generation_stats(request: Request):
    """패널 파생값(내 실패 수·미확인 코멘트 여부).

    실패 수는 실패 정리 API와 동일한 계정 범위, 미확인 여부는 패널 seen 기록과 동일 신원을 쓴다.
    """
    uid = _account_uid(request)
    # 미확인 수는 알림 센터와 같은 가시성(코덱스 코드 리뷰 P2) — deps.AUTH_ENABLED 를 속성으로 읽어 테스트 patch 가 먹게.
    read_all = (not deps.AUTH_ENABLED) or rbac.has_global_cap(account_global_roles(request), "read_all")
    member_projects = None if (read_all or not uid) else repo.my_member_projects(uid)
    local = (
        repo.generation_stats(viewer_id=uid, account_uid=uid, read_all=read_all, member_projects=member_projects)
        if uid
        else repo.generation_stats()
    )
    if not _proxy.proxying():
        return local
    try:
        remote = _proxy.proxy_json("GET", "/api/generations-stats", timeout=5)
    except HTTPException as exc:
        # 인증 오류는 숨기지 않는다. 일시적인 서버 장애만 로컬 실패 수/코멘트 상태로 폴백한다.
        if exc.status_code in (401, 403):
            raise
        return local
    if not isinstance(remote, dict):
        return local
    has_unread = bool(remote.get("has_unread"))
    unread_count = remote.get("unread_count")
    return {
        **local,
        "has_unread": has_unread,
        # 구팀서버는 has_unread만 준다. 롤링 업데이트 동안 최소 1로 안전하게 폴백한다.
        "unread_count": int(unread_count) if unread_count is not None else int(has_unread),
    }


# ── 휴지통(별도 DB) — 지운 것 검색·복원·영구삭제 ───────────────────────────
def _account_uid(request: Request) -> Optional[str]:
    """deps.account_scope_uid 위임 — '내 작업/내 facet' 쿼리 스코프(미링크 AUTH-on 은 '\\x00')."""
    return account_scope_uid(request)


@router.get("/trash", response_model=list[GenerationOut])
def list_trash(
    request: Request,
    search: Optional[str] = None,
    limit: int = Query(200, ge=1, le=2000),
    offset: int = Query(0, ge=0),
):
    """휴지통 항목 목록(최근 삭제순). 내 휴지통만(다른 사람 삭제물 열람 방지)."""
    rows = repo.list_trash(
        search=search, limit=limit, offset=offset, account_uid=_account_uid(request)
    )
    _prefer_remote_source_urls(rows)  # 다른 목록과 같은 URL-only 응답 — 빠지면 옛 /media 주소가 '원본 없음'이 됐다
    return rows


@router.delete("/trash/{gen_id}")
def purge_trashed_item(gen_id: str, request: Request):
    """휴지통에서 영구 삭제(복원 불가) — 본인 것만."""
    return {"purged": repo.purge_trashed_item(gen_id, account_uid=_account_uid(request))}


@router.get("/generations/{gen_id}", response_model=GenerationOut)
def get_generation(gen_id: str, request: Request):
    account_uid = _account_uid(request)
    gen = repo.get_generation(gen_id, account_uid=account_uid)
    if not gen:
        # 로컬에 없으면 팀(서버) 항목일 수 있음 → 서버로 폴백 조회(로컬우선 + 팀 폴백).
        if _proxy.proxying():
            srv = _proxy.proxy_get(f"/api/generations/{gen_id}", request)
            if isinstance(srv, dict):
                _overlay_personal_meta([srv], request)  # 내 카드면 로컬 개인메타 덧입힘(목록과 동일)
            return srv
        raise HTTPException(status_code=404, detail="generation 없음")
    # 비공개는 본인만, 공유된 것만 남이 열람(원칙). 권한 없으면 404(존재 자체를 숨김).
    require_view_generation(request, gen)
    _prefer_remote_source_urls([gen])
    return gen


class GenerationLocateIn(BaseModel):
    tab: Literal["my", "team"]
    gen_ids: list[Annotated[str, Field(max_length=200)]] = Field(max_length=200)
    project_id: Optional[str] = Field(default=None, max_length=200)
    folder_path: Optional[str] = Field(default=None, max_length=4096)
    workspace_ids: list[Annotated[str, Field(min_length=1, max_length=200, pattern=r"\S")]] = Field(
        default_factory=list, max_length=200,
    )
    workspace_scope: Optional[Literal["personal"]] = None


class GenerationLocateOut(BaseModel):
    items: list[GenerationOut] = Field(max_length=200)
    focus_ids: list[str] = Field(max_length=200)
    project_id: Optional[str]
    folder_path: Optional[str]
    workspace_filter_applied: Optional[StrictBool] = None

    @model_serializer(mode="wrap")
    def omit_unapplied_workspace_marker(self, handler):
        data = handler(self)
        if self.workspace_filter_applied is None:
            data.pop("workspace_filter_applied", None)
        return data


@router.post("/generations/locate", response_model=GenerationLocateOut)
def locate_generation_targets(body: GenerationLocateIn, request: Request):
    """탭을 유지한 Resolve 따라보기용 대상 조회. 폴더 저장·목록 변경·미디어 보존은 하지 않는다."""
    # sync 라우트는 워커 스레드에서 실행된다. 짧은 전환 락으로 DB 키/uid를 함께 고정하고,
    # 원격 왕복 중에는 락을 잡지 않는다(계정 전환이 끼어도 새 계정 DB/토큰을 섞지 않음).
    with active_account.transition_lock:
        account_key = active_account.account_key() or ""
        account_uid = active_account.active_uid()
    account_token = active_account.set_override(account_key)
    uid_token = active_account.set_uid_override(account_uid)
    try:
        team_proxy = body.tab == "team" and _proxy.proxying()
        viewer_uid = _account_uid(request)
        member_projects = None
        if body.tab == "team" and not team_proxy:
            read_all = (not AUTH_ENABLED) or rbac.has_global_cap(
                account_global_roles(request), "read_all"
            )
            if not read_all:
                member_projects = repo.my_member_projects(viewer_uid or "\x00")

        def fetch_team(payload):
            remote = _proxy.proxy_json("POST", "/api/generations/locate", body=payload, timeout=10)
            # 구서버 미지원/원격 장애는 원래 오류로 종료한다. 로컬 성공 응답으로 대체하지 않는다.
            try:
                parsed = GenerationLocateOut.model_validate(remote)
            except ValidationError:
                raise HTTPException(502, "공유 서버의 생성물 위치 응답을 확인할 수 없습니다") from None
            picked_ws = payload.get("workspace_ids") or []
            scope = payload.get("workspace_scope")
            if (picked_ws or scope) and parsed.workspace_filter_applied is not True:
                raise HTTPException(409, "워크스페이스별 다빈치 연동을 사용하려면 공유 서버를 업데이트해 주세요")
            if (
                parsed.focus_ids != [item.id for item in parsed.items]
                or any(not item.shared or item.deleted for item in parsed.items)
                or any(
                    (picked_ws and not (item.workspace_scope == "team" and item.workspace_id in picked_ws))
                    or (scope and item.workspace_scope != scope)
                    for item in parsed.items
                )
            ):
                raise HTTPException(502, "공유 서버의 생성물 위치 응답을 확인할 수 없습니다")
            return parsed.model_dump()

        result = locate_generations(
            tab=body.tab, gen_ids=body.gen_ids, account_uid=viewer_uid,
            team_member_projects=member_projects,
            project_id=body.project_id, folder_path=body.folder_path,
            workspace_ids=body.workspace_ids, workspace_scope=body.workspace_scope,
            fetch_team=fetch_team if team_proxy else None,
        )
        if team_proxy:
            _overlay_personal_meta(result["items"], request)
        _prefer_remote_source_urls(result["items"])
        return result
    finally:
        active_account.reset_uid_override(uid_token)
        active_account.reset_override(account_token)


class GenerationBatchIn(BaseModel):
    gen_ids: list[str]
    authority: Literal["lookup", "local", "team"] = "lookup"
    # 새 캔버스 상태 조회만 켠다(2026-10-03) — 공유 서버 장애 때 로컬 결과를 버리지 않고 못 물어본 id 를
    # unavailable 로 돌려준다. 옛 화면·다른 소비자는 보내지 않으므로 지금처럼 502 를 받는다.
    allow_partial: bool = False


class GenerationBatchOut(BaseModel):
    items: dict[str, GenerationOut]
    materials: dict[str, list[str]]
    missing: list[str]
    unavailable: list[str] = []  # 서버 장애로 확인 못 한 id — 삭제(missing)가 아니다
    authority: Optional[Literal["local", "team"]] = None

    @model_serializer(mode="wrap")
    def omit_legacy_authority(self, handler):
        data = handler(self)
        if self.authority is None:
            data.pop("authority", None)
        return data


@router.post("/generations/batch", response_model=GenerationBatchOut)
def get_generations_batch(body: GenerationBatchIn, request: Request):
    """캔버스용 생성물 상태 + 직접 레퍼런스 부모 일괄 조회.

    단건 GET을 카드 수만큼 호출하던 N+1 요청을 한 번으로 합친다. 로컬에 없는 id도 공유 서버에
    한 번의 배치 요청으로 위임하며, 찾지 못한 id는 missing으로 명시해 클라이언트가 재조회하지 않는다.
    """
    ids = list(dict.fromkeys(str(gen_id).strip() for gen_id in (body.gen_ids or []) if str(gen_id).strip()))
    if len(ids) > 500:
        raise HTTPException(status_code=413, detail="한 번에 조회 가능한 생성물은 최대 500개입니다")
    marker = {"authority": body.authority} if body.authority != "lookup" else {}
    if not ids:
        return {"items": {}, "materials": {}, "missing": [], "unavailable": [], **marker}

    account_uid = _account_uid(request)
    team_proxy = body.authority == "team" and _proxy.proxying()
    local_items, local_materials = ({}, {}) if team_proxy else repo.get_generations_with_materials(ids, account_uid=account_uid)
    # 공유물 권한은 프로젝트 멤버십에만 의존한다. 요청 안에서는 멤버십이 변하지 않으므로
    # 필요한 경우 한 번만 집합으로 고정한다 — 규칙은 deps.batch_view_member_projects 단일 출처.
    member_project_ids = batch_view_member_projects(request, local_items.values())
    visible_items: dict[str, dict] = {}
    visible_materials: dict[str, list[str]] = {}
    for gen_id, gen in local_items.items():
        if body.authority == "team" and (not gen.get("shared") or gen.get("deleted")):
            continue
        if not can_view_generation_with_member_projects(request, gen, member_project_ids):
            continue  # 단건 GET과 같은 존재 은닉 — batch에서는 missing으로 합친다.
        visible_items[gen_id] = gen
        visible_materials[gen_id] = local_materials.get(gen_id, [])

    unresolved = [gen_id for gen_id in ids if gen_id not in visible_items]
    unavailable: list[str] = []
    if unresolved and body.authority != "local" and _proxy.proxying():
        try:
            remote = _proxy.proxy_json(
                "POST",
                "/api/generations/batch",
                body={"gen_ids": unresolved, **({"authority": "team"} if team_proxy else {})},
                timeout=15,
            )
        except HTTPException as exc:
            if team_proxy and exc.status_code in (400, 404, 405, 422, 501):
                raise HTTPException(status_code=409, detail="공유 서버가 출처별 조회를 지원하지 않아 전체 팀 목록을 다시 확인해야 합니다") from None
            # 서버 장애(연결 실패·읽기 시간초과=502, 게이트웨이 503·504)만 부분 응답 — 인증·권한·다른 오류는 그대로.
            if not (body.allow_partial and exc.status_code in (502, 503, 504)):
                raise
            remote, unavailable = None, unresolved
        if team_proxy and not unavailable and not isinstance(remote, dict):
            raise HTTPException(status_code=502, detail="공유 서버의 생성물 조회 응답을 확인할 수 없습니다")
        if isinstance(remote, dict):
            if team_proxy and remote.get("authority") != "team":
                raise HTTPException(status_code=409, detail="공유 서버가 출처별 조회를 지원하지 않아 전체 팀 목록을 다시 확인해야 합니다")
            remote_items = remote.get("items") if isinstance(remote.get("items"), dict) else {}
            _overlay_personal_meta(list(remote_items.values()), request)
            remote_materials = (
                remote.get("materials") if isinstance(remote.get("materials"), dict) else {}
            )
            for requested_id in unresolved:
                gen = remote_items.get(requested_id)
                if isinstance(gen, dict):
                    if team_proxy and (not gen.get("shared") or gen.get("deleted")):
                        continue
                    visible_items[requested_id] = gen
                    parents = remote_materials.get(requested_id)
                    visible_materials[requested_id] = (
                        [str(parent) for parent in parents if parent] if isinstance(parents, list) else []
                    )

    _prefer_remote_source_urls(list(visible_items.values()))
    return {
        "items": visible_items,
        "materials": visible_materials,
        "missing": [gen_id for gen_id in ids if gen_id not in visible_items and gen_id not in unavailable],
        "unavailable": unavailable,
        **marker,
    }


@router.get("/facets", response_model=FacetsOut)
def facets(request: Request, tab: str = Query("my", pattern="^(my|team)$")):
    # 컬러/태그 facet — my=내 로컬 생성물 기준, team=서버(팀 공유물) 기준.
    if tab == "team" and _proxy.proxying():
        srv = _proxy.proxy_get("/api/facets", request)
        # 전역 태그(auto_tag)는 로컬 개인 데이터라 서버 facet 엔 없다 → 내 작업 탭과 같은 목록을
        # 보이도록 로컬 owner 의 auto_tags 로 덮어쓴다. (안 그러면 팀 탭에선 안 보이는데 생성하면
        # '이미 있음'으로 뜨는 불일치. 생성·목록·부여 모두 로컬 /api/auto-tags 라 owner 동일.)
        if isinstance(srv, dict):
            # 일반 태그·색·전역태그 모두 개인메타(로컬 전용)라 서버 facet 엔 없다 → 내 로컬 것으로 대체.
            # get_facets 가 이미 내 카드 태그 ∪ shadow 태그(통합 레지스트리)를 준다 → 내작업/팀/캔버스 동일.
            my_facets = repo.get_facets(account_uid=_account_uid(request))
            srv["tags"] = my_facets.get("tags", [])
            srv["colors"] = my_facets.get("colors", [])
            srv["auto_tags"] = repo.list_auto_tags(_tag_owner(request))
        return srv
    uid = _account_uid(request)
    member_projects = None
    if AUTH_ENABLED and not rbac.has_global_cap(account_global_roles(request), "read_all"):
        member_projects = repo.my_member_projects(uid or "\x00")
    return repo.get_facets(account_uid=uid, team_member_projects=member_projects)


# ── 자동 태그(별도 네임스페이스) — 필터 사이드바에서만 관리 ────────────────
class AutoTagIn(BaseModel):
    name: str


def _tag_owner(request: Request) -> Optional[str]:
    """전역 태그(auto_tag) 소유자 = 로그인 계정 creator_uid. 단독(AUTH off)이면 제공자 my_uid 로
    폴백 → 레거시 태그가 그 소유로 이관됐으므로 단독 사용자도 자기 태그를 그대로 본다."""
    uid = _account_uid(request)
    return uid if uid is not None else repo.get_my_uid()


@router.get("/auto-tags")
def list_auto_tags(request: Request):
    return {"auto_tags": repo.list_auto_tags(_tag_owner(request))}


@router.post("/auto-tags")
def create_auto_tag(body: AutoTagIn, request: Request):
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="빈 이름")
    created = repo.create_auto_tag(name, _tag_owner(request))
    if not created:
        raise HTTPException(status_code=409, detail=f"이미 있는 전역 태그: {name}")
    return {"ok": True, "name": name}


@router.delete("/auto-tags/{name:path}")  # 이름의 '/' 도 받는다(서버셋 설계 ①)
def delete_auto_tag(name: str, request: Request):
    return {"removed": repo.delete_auto_tag(name, _tag_owner(request))}
