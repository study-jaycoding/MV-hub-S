"""KT 접수 기록만 원격 경로를 안다. DB와 화면에는 이 허브의 열쇠만 준다."""
from __future__ import annotations

import hashlib
import json
import re
import tempfile
import threading
import warnings
from contextlib import contextmanager
from http.client import HTTPException as HTTPError
from pathlib import Path
from urllib.error import HTTPError as StatusError
from urllib.parse import urlencode
from urllib.request import Request

from fastapi import HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image

from .. import active_account, config, db, repo
from ..deps import account_actor_uid, assert_account_current, current_account, expected_account_differs, realtime_scope
from ..repo import asset_sync, generations
from ..ws import manager
from . import kt_catalog, kt_submit, kt_window, media_cache, mp4_picture, shared_connection, thumbs, release_update
from ..repo._common import KT_RESULT_PREFIX as PREFIX
from .request_guards import require_local_machine_request

INVALID = "KT 결과 파일을 확인할 수 없음"
MISSING = "이 PC에서 KT 결과를 확인할 수 없음"
OFFLINE = "KT에 연결 안 됨"
HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_locks = [threading.Lock() for _ in range(64)]
_IMAGES = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}


def _account_hash(account):
    return hashlib.sha256(account.strip().lower().encode()).hexdigest()


def key_for(account, job, version):
    return hashlib.sha256(f"{account.strip().lower()}:{job}:{version}".encode()).hexdigest()


def _owner(request):
    require_local_machine_request(request, MISSING)
    if shared_connection.is_shared_team_server():
        raise HTTPException(403, MISSING)
    account = active_account.account_key() or "local"
    if config.AUTH_ENABLED:
        signed = current_account(request)
        if not signed:
            raise HTTPException(401, MISSING)
        assert_account_current(signed)
        account, uid = signed["email"], account_actor_uid(request)
    else:
        uid = repo.get_my_uid()
    if expected_account_differs(request, account) or active_account.account_epoch() != request.state.account_epoch:
        raise HTTPException(409, "계정이 바뀜. 새로 고쳐 주세요.")
    return account, uid


def register(request, attempt, record):
    with active_account.transition_lock, release_update.local_write():
        account, uid = _owner(request)
        keys = [key_for(account, record["job_id"], item["id"]) for item in record["files"]]
        return generations.register_kt_results(record["context"], uid, attempt, keys, PREFIX, _account_hash(account))


def _resolve(request, key):
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise HTTPException(404, MISSING)
    account, uid = _owner(request)
    with db.get_connection() as conn:
        marker = conn.execute("SELECT value FROM app_setting WHERE key=?", ("kt_result:" + key,)).fetchone()
        if not marker:
            raise HTTPException(404, MISSING)
        link = json.loads(marker[0])
        if link.get("owner") != _account_hash(account):
            raise HTTPException(403, MISSING)
        row = conn.execute(
            "SELECT a.id,a.type,a.file_path,g.id gid,g.creator_uid,g.project_id FROM asset a "
            "JOIN generation g ON a.generation_id=g.id WHERE g.id=? AND g.generator='kt' "
            "AND g.creator_uid IS ? AND g.deleted_at IS NULL", (link["id"], uid)).fetchone()
        if not row or not kt_submit.ID.fullmatch(link["attempt"]):
            raise HTTPException(403, MISSING)
        database = asset_sync.storage_id(conn)
    path = row["file_path"]
    if path.startswith("/media/"):
        local = (config.MEDIA_DIR / path[7:]).resolve()
        if local.is_relative_to(config.MEDIA_DIR) and local.is_file():
            return dict(row), local
    if path == PREFIX + key:
        record = kt_submit._read(kt_submit.folder(account) / (link["attempt"] + ".json"))
        context = record.get("context", {})
        if context.get("database") == database and context.get("kind") == row["type"]:
            for item in record.get("files", []):
                if key_for(account, record["job_id"], item["id"]) == key:
                    return dict(row), item["path"]
    raise HTTPException(409, MISSING)


def _open(remote, kind, interval=None):
    url = kt_window.KT_ORIGIN + "/api/files/by-path?" + urlencode({"path": remote})
    headers = {"Accept-Encoding": "identity"}
    if interval:
        if kind != "video" or not re.fullmatch(r"bytes=(?:[0-9]{1,16}-[0-9]{0,16}|-[0-9]{1,16})", interval):
            raise HTTPException(416, INVALID)
        headers["Range"] = interval
    try:
        stream = kt_catalog._opener.open(Request(url, headers=headers), timeout=20)
    except StatusError as exc:
        exc.close()
        if exc.code == 404:
            raise HTTPException(404, "KT에 결과 없음") from None
        raise HTTPException(502, OFFLINE if exc.code >= 500 else INVALID) from None
    except (OSError, HTTPError):
        raise HTTPException(502, OFFLINE) from None
    info = stream.headers
    mime = info.get_content_type()
    size = media_cache._content_length(stream)
    valid = (stream.status == (206 if interval else 200) and info.get("Content-Encoding", "identity") == "identity"
             and (mime in _IMAGES if kind == "image" else mime == "video/mp4")
             and ("Content-Length" not in info or size is not None and 0 < size <= media_cache._MAX_BYTES))
    if interval:
        match = re.fullmatch(r"bytes (\d{1,16})-(\d{1,16})/(\d{1,16})", info.get("Content-Range", ""))
        if match:
            start, end, total = map(int, match.groups())
            lo, hi = interval[6:].split("-")
            valid = (valid and start <= end < total and size == end - start + 1
                     and start == (int(lo) if lo else max(0, total - int(hi)))
                     and end == (min(total - 1, int(hi)) if lo and hi else total - 1))
        else:
            valid = False
    if not valid:
        stream.close()
        raise HTTPException(502, INVALID)
    return stream


def _chunks(stream, limit):
    size = 0
    try:
        with stream:
            while chunk := stream.read(256 * 1024):
                size += len(chunk)
                if size > limit:
                    raise HTTPException(413, INVALID)
                yield chunk
            if not size or media_cache._content_length(stream) not in (None, size):
                raise HTTPException(502, INVALID)
    except (OSError, HTTPError):
        raise HTTPException(502, OFFLINE) from None


def _verify(path, mime):
    try:
        if mime == "video/mp4":
            # shortcut: 상자 구조가 끝까지 온전한지만 본다(ffprobe 는 없는 PC 가 많다). 그림까지 풀어 봐야 하면 ffmpeg 확인을 더한다
            size, pos, kinds = path.stat().st_size, 0, []
            with path.open("rb") as video:
                while pos < size:
                    video.seek(pos)
                    kind, _first, length = mp4_picture._peek(video.read(16), size - pos)
                    kinds.append(kind)
                    pos += length
            if kinds[0] == "ftyp" and {"moov", "mdat"} <= set(kinds):
                return
        else:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(path) as image:
                    if image.get_format_mimetype() != mime:
                        raise ValueError
                    image.verify()
                with Image.open(path) as image:
                    image.load()
                return
    except Exception:
        pass
    raise HTTPException(502, INVALID)


@contextmanager
def _download(remote, kind, *, thumbnail=False):
    limit = media_cache.THUMB_SOURCE_FILE_MAX_BYTES if thumbnail else media_cache._MAX_BYTES
    directory = None if thumbnail else config.MEDIA_DIR.parent
    digest = hashlib.sha256()
    try:
        if directory:
            config.MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=directory) as temp:
            with _open(remote, kind) as stream:
                mime = stream.headers.get_content_type()
                path = Path(temp) / ("result." + _IMAGES.get(mime, "mp4"))
                with path.open("xb") as file:
                    for chunk in _chunks(stream, limit):
                        media_cache._ensure_disk_space(temp, len(chunk))
                        file.write(chunk)
                        digest.update(chunk)
            _verify(path, mime)
            yield path, digest.hexdigest()
    except (OSError, media_cache.MediaCacheError):
        raise HTTPException(507, "KT 결과를 저장할 공간과 권한을 확인해 주세요.") from None


def preview(request, key, width=None):
    with db.pinned_share_operation():
        row, source = _resolve(request, key)
        if width:
            make = thumbs.ensure_video_poster if row["type"] == "video" else thumbs.ensure_thumb
            if isinstance(source, Path):
                thumb = make(source, width)
            else:
                with _download(source, row["type"], thumbnail=True) as (file, _):
                    thumb = make(file, width)
            _owner(request)
            if not thumb:
                raise HTTPException(502, INVALID)
            return FileResponse(thumb, headers=HEADERS)
        if isinstance(source, Path):
            return FileResponse(source, headers=HEADERS)
        stream = _open(source, row["type"], request.headers.get("range"))
        headers = {name: stream.headers[name] for name in ("Content-Length", "Content-Range") if name in stream.headers}
        return StreamingResponse(_chunks(stream, media_cache._MAX_BYTES), status_code=stream.status,
                                 media_type=stream.headers.get_content_type(),
                                 headers={**HEADERS, **headers, "Accept-Ranges": "bytes"})


def _save(request, key, gid):
    with _locks[int(key[:2], 16) % len(_locks)], release_update.local_write():
        row, source = _resolve(request, key)
        if row["gid"] != gid:
            raise HTTPException(409, MISSING)
        if isinstance(source, Path):
            return
        scope = realtime_scope(current_account(request))
        message = {"type": "kt_result_save", "generation_id": gid, "key": key}
        manager.broadcast_threadsafe({**message, "running": True}, scope)
        try:
            with _download(source, row["type"]) as (file, digest):
                target = config.MEDIA_DIR / ("kt-" + row["id"] + file.suffix)
                rel = "/media/" + target.name
                with active_account.transition_lock, db.share_operation_write():
                    if _resolve(request, key) != (row, source):
                        raise HTTPException(409, MISSING)
                    with db.get_connection() as conn:
                        conn.execute("BEGIN IMMEDIATE")
                        changed = conn.execute(
                            "UPDATE asset SET file_path=?,source_url=NULL,thumbnail_path=NULL WHERE id=? AND file_path=? "
                            "AND generation_id=? AND EXISTS(SELECT 1 FROM generation WHERE id=? AND deleted_at IS NULL "
                            "AND generator='kt' AND creator_uid IS ?)",
                            (rel, row["id"], PREFIX + key, gid, gid, row["creator_uid"]))
                        if not changed.rowcount:
                            raise HTTPException(409, MISSING)
                        location = asset_sync.register_local(
                            conn, path=target, file_path=rel, digest=digest, size=file.stat().st_size,
                            media_type=row["type"], owner_uid=row["creator_uid"] or config.DEFAULT_WORKER_ID,
                            account_key=active_account.account_key() or "")
                        conn.execute("UPDATE asset SET asset_content_id=? WHERE id=?", (location["asset_content_id"], row["id"]))
                        file.replace(target)
            message["result_url"] = rel
            manager.notify_mutation_threadsafe(scope)
        except HTTPException as exc:
            message["error"] = exc.detail
            raise
        finally:
            manager.broadcast_threadsafe({**message, "running": False}, scope)


def pending(generation):
    return any((asset.get("file_path") or "").startswith(PREFIX) for asset in generation.get("assets") or [])


def ensure_saved(request, ids):
    """사용자가 실제로 쓰는 결과만 저장한다. 호출자는 이후 새 어셋을 읽는다."""
    with db.pinned_share_operation():
        with db.get_connection() as conn:
            pending = []
            targets = list(dict.fromkeys(ids))
            for start in range(0, len(targets), 500):
                chunk = targets[start:start + 500]
                pending.extend((row[0], row[1][len(PREFIX):]) for row in conn.execute(
                    "SELECT generation_id,file_path FROM asset WHERE generation_id IN ("
                    + ",".join("?" * len(chunk)) + ") AND file_path LIKE ?", (*chunk, PREFIX + "%")))
        for gid, key in pending:
            if not re.fullmatch("[0-9a-f]{64}", key):
                raise HTTPException(409, MISSING)
            _save(request, key, gid)
        return bool(pending)
