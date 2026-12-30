"""KT 접수 기록만 원격 경로를 안다. DB와 화면에는 이 허브의 열쇠만 준다."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import tempfile
import threading
import time
import uuid
import warnings
from contextlib import ExitStack, contextmanager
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
from ..repo import asset_sync, generation_rows, generations, identity, manage_schema
from ..ws import manager
from . import asset_io, kt_catalog, kt_screens, kt_library, kt_submit, kt_window, media_cache, mp4_picture, shared_connection, thumbs, release_update
from ..repo._common import KT_RESULT_PREFIX as PREFIX
from .update_activity import UpdateActivityBusy
from .request_guards import require_local_machine_request

INVALID = "KT 결과 파일을 확인할 수 없음"
DB_ERROR = "KT 결과를 DB에 기록하거나 읽지 못했습니다."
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


@contextmanager
def operation():
    try:
        with db.pinned_share_operation():
            yield
    except db.DatabaseEpochChanged:
        raise HTTPException(409, "DB가 바뀜. 새로 고쳐 주세요.") from None
    except UpdateActivityBusy:
        raise HTTPException(503, "프로그램 업데이트 중입니다. 잠시 후 다시 시도해 주세요.") from None
    except sqlite3.Error:
        raise HTTPException(503, DB_ERROR) from None


def register(request, attempt, record):
    with active_account.transition_lock, release_update.local_write():
        account, uid = _owner(request)
        keys = [key_for(account, record["job_id"], item["id"]) for item in record["files"]]
        ids, created, assignments = generations.register_kt_results(record["context"], uid, attempt, keys, PREFIX, _account_hash(account))
        seconds = record.get("elapsed_seconds")
        if created and _valid_elapsed(seconds):
            try:
                with db.share_operation_write(), db.get_connection() as conn:
                    _store_elapsed(conn, ids, seconds)
            except sqlite3.Error:
                pass  # 등록 후 시간 저장에 실패하면 정보 창에서 재시도한다.
        return ids, created, assignments


def _valid_elapsed(seconds):
    return type(seconds) in (int, float) and 0 <= seconds < 1e12


def _store_elapsed(conn, ids, seconds):
    manage_schema.ensure_manage_schema(conn)
    conn.executemany(
        "INSERT INTO generation_metrics(gen_id,elapsed_seconds) VALUES(?,?) "
        "ON CONFLICT(gen_id) DO UPDATE SET elapsed_seconds=excluded.elapsed_seconds "
        "WHERE generation_metrics.elapsed_seconds IS NULL", [(gid, seconds) for gid in ids])


def _receipt(request, gid, conn, *, with_marker=False):
    """저장하면 경로에서 키가 사라진다. 등록표에서 역으로 찾아 접수 기록까지 대조한다."""
    account, uid = _owner(request)
    row = conn.execute(
        "SELECT s.key,json_extract(s.value,'$.attempt'),a.type,a.file_path FROM generation g "
        "JOIN asset a ON a.generation_id=g.id JOIN app_setting s ON s.key GLOB 'kt_result:*' "
        "AND json_valid(s.value) AND json_extract(s.value,'$.id')=g.id "
        "WHERE g.id=? AND g.generator='kt' AND g.origin='local' AND g.deleted_at IS NULL AND "
        + generations.KT_OWNER + " AND json_extract(s.value,'$.owner')=?",
        (gid, uid, not config.AUTH_ENABLED, _account_hash(account))).fetchone()
    if not row or not isinstance(row[1], str) or not kt_submit.ID.fullmatch(row[1]):
        raise HTTPException(403, MISSING)
    marker, attempt, kind, path = row
    record = kt_submit._read(kt_submit.folder(account) / (attempt + ".json"))
    context = record.get("context", {})
    if (record.get("state") != "done" or context.get("database") != asset_sync.storage_id(conn)
            or context.get("kind") != kind):
        raise HTTPException(409, MISSING)
    for item in record.get("files", []):
        key = key_for(account, record["job_id"], item["id"])
        if marker == "kt_result:" + key and (path == PREFIX + key or path.startswith("/media/")):
            return (record, marker) if with_marker else record
    raise HTTPException(409, MISSING)


def info(request, gid):
    with db.get_connection() as conn:
        record, marker = _receipt(request, gid, conn, with_marker=True)
        missing = _missing_roles(conn, marker)
    seconds = (repo.get_generation_metrics(gid) or {}).get("elapsed_seconds")
    if seconds is None:
        seconds = record.get("elapsed_seconds")
        if seconds is None:
            number = record["job_id"]
            try:
                job = kt_submit._job(number)
                if (kt_submit._outcome(job, number) == "done"
                        and kt_submit._results(job, record["context"]) == record["files"]):
                    seconds = kt_submit.elapsed_seconds(job)
            except (kt_window.KtFillError, KeyError, TypeError, AttributeError):
                seconds = None
        if _valid_elapsed(seconds):
            # KT를 기다리는 동안 놓았던 계정·DB를 쓰기 직전에 다시 확인한다.
            with (release_update.local_write(), active_account.transition_lock,
                  db.share_operation_write(), db.get_connection() as conn):
                conn.execute("BEGIN IMMEDIATE")
                if _receipt(request, gid, conn) != record:
                    raise HTTPException(409, MISSING)
                _store_elapsed(conn, [gid], seconds)
        else:
            seconds = None
    _owner(request)
    reply = {"elapsed_seconds": seconds}
    if missing:
        reply["missing_roles"] = missing
    return reply


def _slots(context, params):
    """확인한 두 형식만 허용한다. KT 원격 주소와 보관함 키는 화면에 돌려주지 않는다."""
    if not isinstance(params, dict):
        return None
    images = params.get("reference_image_paths")
    roles = params.get("reference_roles")
    videos = params.get("reference_video_paths", [])
    count = params.get("reference_images_count")
    extra = params.get("extra_params", {})
    if not isinstance(extra, dict) or not isinstance(videos, list):
        return None
    snapshots = extra.get("seedance_asset_snapshots", [])
    if not isinstance(snapshots, list):
        return None
    screen = kt_screens.SCREENS.get(context["model"])
    if not screen:
        return None
    if context["kind"] == "image":
        if (not isinstance(images, list) or type(count) is not int or count != len(images)
                or count > screen.images or roles != ["reference_image"] * count or videos or snapshots
                or screen.picture is True and not images):
            return None
        if any(not isinstance(p, str) or not p.strip() or "://" in p or "\0" in p for p in images):
            return None
        return [("image", f"@Image{i}", path) for i, path in enumerate(images, 1)]
    if screen.name != "seedance":
        return None
    if context["params"].get("image_role") != "reference_image" or images not in (None, []):
        return None
    if not snapshots:
        if (images == [] and type(count) is int and count == 0 and roles == []
                and params.get("reference_video_paths") == []):
            return []
        return None
    if len(snapshots) > screen.images + screen.videos:
        return None
    counts = {"image": 0, "video": 0}
    slots = []
    last = -1
    for item in snapshots:
        kind = item["asset_type"].lower()
        index = item["content_index"]
        if (kind not in counts or item["role"] != "reference_" + kind or type(index) is not int or index <= last
                or not isinstance(item["project_name"], str) or not item["project_name"].strip()
                or not isinstance(item["name"], str) or not item["name"].strip()
                or (kind == "image" and counts["video"])):
            return None
        last = index
        counts[kind] += 1
        remote = kt_library._id({"Id": item["asset_id"]}), item["project_name"]
        slots.append((kind, f"@{kind.title()}{counts[kind]}", remote))
    if (counts["image"] > screen.images or counts["video"] > screen.videos
            or len(videos) != counts["video"] or any(not isinstance(p, str) or not p.strip() for p in videos)
            or count is not None and (type(count) is not int or count != counts["image"])
            or roles is not None and roles != [item["role"] for item in snapshots]):
        return None
    return slots


def _missing_roles(conn, marker):
    raw = conn.execute("SELECT json_extract(value,'$.missing_roles') FROM app_setting WHERE key=?", (marker,)).fetchone()[0]
    return json.loads(raw) if raw is not None else None


def _known_sources(conn, gid, marker):
    refs = []
    generation_rows.attach_references(conn, {gid: {"references": refs}})
    missing = _missing_roles(conn, marker)
    if missing is None and not refs:
        return None
    return {"state": "ok" if refs or missing else "none", "references": refs, "missing_roles": missing or []}


def _stamp(path):
    info = path.stat()
    return info.st_size, info.st_mtime_ns, info.st_dev, info.st_ino  # 접근 시각은 읽기만 해도 바뀌어 비교에서 뺀다


def _existing_source(uid, path, digest):
    # 같은 소유자의 로컬 사본도 이동·교체될 수 있다. 현재 내용까지 일치할 때만 재사용한다.
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT path FROM asset_location WHERE storage_id=? AND owner_uid=? AND asset_content_id=? AND kind='local' "
            "AND state='ready'", (asset_sync.storage_id(conn), uid, "sha256:" + digest)).fetchone()
    if row:
        local = Path(row[0])
        if local.parent == config.MEDIA_DIR and local.is_file() and not local.is_symlink():
            stamp = _stamp(local)
            if stamp[0] == path.stat().st_size and asset_io.sha256_file(local) == digest:
                return local, stamp
    return None


def _source_file(path, existing, created):
    if existing:
        local, stamp = existing
        if local.is_file() and not local.is_symlink() and _stamp(local) == stamp:
            return local
    target = config.MEDIA_DIR / ("kt-ref-" + uuid.uuid4().hex + path.suffix)
    path.rename(target)
    created.append(target)
    return target


def _store_sources(request, gid, record, marker, downloaded, missing):
    created = []
    try:
        with (release_update.local_write(), active_account.transition_lock, db.share_operation_write(),
              db.get_connection() as conn):
            conn.execute("BEGIN IMMEDIATE")
            if _receipt(request, gid, conn, with_marker=True) != (record, marker):
                raise HTTPException(409, MISSING)
            prior = _known_sources(conn, gid, marker)
            if prior:
                return prior
            _, uid = _owner(request)
            refs = []
            saved = {}
            for kind, role, path, digest, existing in downloaded:
                if digest not in saved:
                    target = _source_file(path, existing, created)
                    rel = "/media/" + target.name
                    size = target.stat().st_size
                    asset_sync.register_local(conn, path=target, file_path=rel, digest=digest, size=size,
                                              media_type=kind, owner_uid=uid or config.DEFAULT_WORKER_ID,
                                              account_key=active_account.account_key() or "")
                    saved[digest] = rel, size
                rel, size = saved[digest]
                refs.append(dict(type=kind, role=role, file_path=rel, content_sha=digest, content_bytes=size))
            generations.link_kt_references(conn, gid, refs)
            conn.execute("UPDATE app_setting SET value=json_set(value,'$.missing_roles',json(?)) WHERE key=?",
                         (json.dumps(missing), marker))
            reply = _known_sources(conn, gid, marker)
    except Exception:
        for target in created:
            target.unlink(missing_ok=True)
        raise
    _owner(request)
    manager.notify_mutation_threadsafe(realtime_scope(current_account(request)))
    return reply


_source_locks = [threading.Lock() for _ in range(64)]


def references(request, gid):
    with _source_locks[hash(gid) % len(_source_locks)]:
        with db.get_connection() as conn:
            record, marker = _receipt(request, gid, conn, with_marker=True)
            _, uid = _owner(request)
            known = _known_sources(conn, gid, marker)
            if known:
                return known
        unknown = {"state": "unknown", "references": [], "missing_roles": []}
        downloaded, missing = [], []
        with ExitStack() as stack:
            try:
                number = record["job_id"]
                job = kt_submit._job(number)
                context = record["context"]
                if kt_submit._outcome(job, number) != "done" or kt_submit._results(job, context) != record["files"]:
                    return unknown
                raw = job["result_json"]
                items = [raw] if isinstance(raw, dict) else raw
                inputs = [_slots(context, item["generation_params"]) for item in items]
                if not inputs or inputs[0] is None or any(slots != inputs[0] for slots in inputs):
                    return unknown
                for kind, role, remote in inputs[0]:
                    try:
                        path, digest = stack.enter_context(_download(remote, kind, library=isinstance(remote, tuple)))
                    except HTTPException as exc:
                        if exc.status_code != 404:
                            raise
                        missing.append(role)
                    else:
                        existing = _existing_source(uid or config.DEFAULT_WORKER_ID, path, digest)
                        downloaded.append((kind, role, path, digest, existing))
            except (kt_window.KtFillError, HTTPException, KeyError, TypeError, AttributeError,
                    ValueError, OSError, HTTPError, Image.DecompressionBombError, media_cache.MediaCacheCapacityError):
                return unknown
            try:
                return _store_sources(request, gid, record, marker, downloaded, missing)
            except (sqlite3.Error, ValueError, OSError):
                return unknown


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
            "AND g.deleted_at IS NULL AND " + generations.KT_OWNER, (link["id"], uid, not config.AUTH_ENABLED)).fetchone()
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
        stream = kt_catalog._opener.open(Request(url, headers=headers), timeout=kt_catalog.TIMEOUT_SECONDS)
    except StatusError as exc:
        exc.close()
        if exc.code == 404:
            raise HTTPException(404, "KT에 결과 없음") from None
        raise HTTPException(502, OFFLINE if exc.code >= 500 or exc.code in (408, 429) else INVALID) from None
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
            if media_cache._content_length(stream) not in (None, size):
                raise HTTPException(502, OFFLINE)
            if not size:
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


def _clean_stale_downloads(directory):
    # 강제 종료로 남은 전용 임시 파일만 정리한다. 다른 작업의 임시 폴더는 건드리지 않는다.
    for folder in directory.glob("kt-result-????????"):
        try:
            if folder.is_symlink() or folder.resolve().parent != directory.resolve() or time.time() - folder.stat().st_mtime < 86400:
                continue
            for ext in (*_IMAGES.values(), "mp4", "part"):
                (folder / ("result." + ext)).unlink(missing_ok=True)
            folder.rmdir()
        except OSError:
            continue


@contextmanager
def _download(remote, kind, *, thumbnail=False, library=False):
    limit = media_cache.THUMB_SOURCE_FILE_MAX_BYTES if thumbnail else media_cache._MAX_BYTES
    directory = None if thumbnail else config.MEDIA_DIR.parent
    digest = hashlib.sha256()
    try:
        if directory:
            config.MEDIA_DIR.mkdir(parents=True, exist_ok=True)
            _clean_stale_downloads(directory)
        with tempfile.TemporaryDirectory(dir=directory, prefix="kt-result-") as temp:
            if library:
                asset_id, project = remote
                path = Path(temp) / "result.part"
                with path.open("xb") as output:
                    size, sha = kt_library._original(asset_id, project, range(1, limit + 1),
                                                     time.monotonic() + kt_library.SECONDS, output=output)
                if size == 0:
                    raise HTTPException(404, MISSING)
                if not sha:
                    raise HTTPException(502, INVALID)
                if kind == "image":
                    with warnings.catch_warnings(), Image.open(path) as image:
                        mime = image.get_format_mimetype()
                    if mime not in _IMAGES:
                        raise HTTPException(502, INVALID)
                else:
                    mime = "video/mp4"
                original = path.with_suffix("." + _IMAGES.get(mime, "mp4"))
                path.rename(original)
                _verify(original, mime)
                yield original, sha
                return
            with _open(remote, kind) as stream:
                if (media_cache._content_length(stream) or 0) > limit:
                    raise HTTPException(413, INVALID)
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


def preview(request, key, width=None, *, check=False):
    with operation():
        row, source = _resolve(request, key)
        if check:
            if not isinstance(source, Path):
                with _open(source, row["type"]):
                    _owner(request)
            return {"ok": True}
        if width:
            make = thumbs.ensure_video_poster if row["type"] == "video" else thumbs.ensure_thumb
            if isinstance(source, Path):
                thumb = make(source, width)
            else:
                thumb = thumbs.THUMB_DIR / f"kt-{key}-{width}.jpg"
                with _locks[int(key[:2], 16) % len(_locks)]:
                    if not thumbs._is_complete_file(thumb):
                        row, source = _resolve(request, key)
                        if isinstance(source, Path):
                            thumb = make(source, width)
                        else:
                            with _download(source, row["type"], thumbnail=True) as (file, _):
                                made = make(file, width)
                                if not made:
                                    raise HTTPException(502, INVALID)
                                thumb.parent.mkdir(parents=True, exist_ok=True)
                                made.replace(thumb)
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


@contextmanager
def _commit_file(file, target):
    moved = False
    try:
        with db.get_connection() as conn:
            yield conn
            file.replace(target)
            moved = True
    except Exception:
        if moved:
            target.unlink(missing_ok=True)
        raise


def _save(request, key, gid):
    with _locks[int(key[:2], 16) % len(_locks)], release_update.local_write():
        row, source = _resolve(request, key)
        if row["gid"] != gid:
            raise HTTPException(409, MISSING)
        if isinstance(source, Path):
            return
        uid = None if config.AUTH_ENABLED or row["creator_uid"] else repo.get_my_uid()
        if uid:
            with active_account.transition_lock, db.share_operation_write(), db.get_connection() as conn:
                _owner(request)
                conn.execute("BEGIN IMMEDIATE")
                identity.adopt_kt_results(conn, uid)
            row, source = _resolve(request, key)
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
                    with _commit_file(file, target) as conn:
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
            message["result_url"] = rel
            manager.notify_mutation_threadsafe(scope)
        except HTTPException as exc:
            message["error"] = exc.detail
            raise
        finally:
            manager.broadcast_threadsafe({**message, "running": False}, scope)


def pending(generation):
    return any((asset.get("file_path") or "").startswith(PREFIX) for asset in generation.get("assets") or [])


def ensure_saved(request, ids, failed=None):
    """사용자가 실제로 쓰는 결과만 저장한다. 호출자는 이후 새 어셋을 읽는다."""
    with operation():
        with db.get_connection() as conn:
            pending = []
            targets = list(dict.fromkeys(ids))
            for start in range(0, len(targets), 500):
                chunk = targets[start:start + 500]
                pending.extend((row[0], row[1][len(PREFIX):]) for row in conn.execute(
                    "SELECT generation_id,file_path FROM asset WHERE generation_id IN ("
                    + ",".join("?" * len(chunk)) + ") AND file_path LIKE ?", (*chunk, PREFIX + "%")))
        for gid, key in pending:
            try:
                if not re.fullmatch("[0-9a-f]{64}", key):
                    raise HTTPException(409, MISSING)
                _save(request, key, gid)
            except sqlite3.Error:
                if failed is None:
                    raise
                failed[gid] = DB_ERROR
            except HTTPException as exc:
                if failed is None or exc.status_code in (401, 403) or (exc.status_code == 409 and exc.detail != MISSING):
                    raise
                failed[gid] = str(exc.detail)
        return bool(pending)
