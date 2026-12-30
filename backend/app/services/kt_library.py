"""Seedance 참고 이미지와 영상 — 같은 원본은 KT 공용 보관함에서 다시 쓴다."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPException
from pathlib import Path
from typing import Callable
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request

from PIL import Image

from . import kt_catalog, kt_window
from .atomic_io import atomic_write_text
from .kt_window import KtFillError
from .upload_limits import MIB

ROOT = "/api/seedance/asset-library"
MAX_IMAGE = 30 * MIB
SECONDS = 300
_lock = threading.Lock()
UNREAD = "KT 보관함 응답을 확인할 수 없음"


def _cache_path():
    return kt_window.profile_dir("any", "").parent / "library" / "assets.json"


def _left(end):
    left = end - time.monotonic()
    if left <= 0:
        raise KtFillError("KT 보관함 대기 시간 초과")
    return left


def _get(path, **query):
    try:
        result = kt_catalog.get(f"{ROOT}/{path}" + ("?" + urlencode(query) if query else ""))
    except (HTTPException, RecursionError):
        raise KtFillError(UNREAD) from None
    if not isinstance(result, dict):
        raise KtFillError(UNREAD)
    return result


def _items(path, size, end, **query):
    seen = set()
    expected = None
    page = 1
    while True:
        _left(end)
        result = _get(path, **query, page_number=page, page_size=size)
        items, total = result.get("Items"), result.get("TotalCount")
        if (not isinstance(items, list) or type(total) is not int or total < len(seen) + len(items)
                or (expected is not None and total != expected)
                or not all(isinstance(i, dict) for i in items)):
            raise KtFillError(UNREAD)
        expected = total
        for item in items:
            asset_id = _id(item)
            if asset_id in seen:
                raise KtFillError(UNREAD)
            seen.add(asset_id)
            yield item
        if len(seen) == total:
            return
        if not items:
            raise KtFillError(UNREAD)
        page += 1


def _id(item):
    value = item.get("Id")
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value):
        raise KtFillError(UNREAD)
    return value


def _archived(item):
    return any(item.get(k) for k in ("Archived", "IsArchived", "ArchivedAt", "archived", "archived_at", "is_archived"))


def _labels(media):
    counts = {"image": 0, "video": 0}
    for item in media:
        counts[item.kind] += 1
        name = "이미지" if item.kind == "image" else "영상"
        yield f"{name} {counts[item.kind]}", item


def _target(media, end):
    status = _get("status")
    if status.get("asset_upload_configured") is not True:
        raise KtFillError("KT 보관함에 올릴 수 없음")
    policy = status["asset_library_policy"]
    if not isinstance(policy, dict) or policy.get("mode") not in ("all", "restricted"):
        raise KtFillError("KT 보관함에 올릴 수 없음")
    project = policy["default_project_name"]
    if (not isinstance(project, str) or not project.strip() or project != project.strip() or len(project) > 128
            or re.search(r"[\r\n\0]", project)):
        raise KtFillError(UNREAD)
    for label, item in _labels(media):
        limits = status["asset_upload_constraints"][item.kind.title()]
        if not isinstance(limits, dict):
            raise KtFillError(UNREAD)
        extensions, maximum = limits.get("extensions"), limits.get("max_mb")
        if type(maximum) is not int or maximum <= 0 or not isinstance(extensions, list) or not all(isinstance(ext, str) for ext in extensions):
            raise KtFillError(UNREAD)
        allowed = {ext.lower().lstrip(".") for ext in extensions}
        limit = MAX_IMAGE if item.kind == "image" else 200_000_000
        if item.ext not in allowed or item.file.seek(0, 2) > min(limit, maximum * MIB):
            raise KtFillError(f"{label} · KT 보관함 형식이나 크기 확인")
        if item.kind == "image":
            with Image.open(item.file) as image:
                width, height = image.size
            if not (300 <= width <= 6000 and 300 <= height <= 6000 and 0.4 < width / height < 2.5):
                raise KtFillError(f"{label} · 크기는 300~6000px, 비율은 0.4 초과 2.5 미만")
    groups = [g for g in _items("groups", 100, end, project_name=project, group_type="AIGC")
              if not _archived(g) and g.get("ProjectName", project) == project and g.get("GroupType", "AIGC") == "AIGC"]
    if len(groups) != 1:
        groups = [g for g in groups if g.get("Name") == "base" or g.get("Id") == "base"]
    if len(groups) != 1:
        raise KtFillError("KT 보관함을 고를 수 없음")
    group = _id(groups[0])
    if policy.get("mode") == "restricted" and not any(
            entry["project_name"] == project and entry["group_id"] == group for entry in policy["groups"]):
        raise KtFillError("KT 보관함에 올릴 수 없음")
    return project, group


def _name(item):
    return "mvhub-" + item.sha256[:58]


def _detail(asset_id, item, project, group):
    asset = _get(f"assets/{asset_id}", project_name=project)
    if (_id(asset) != asset_id or _archived(asset) or asset.get("AssetType") != item.kind.title()
            or asset.get("ProjectName") != project or asset.get("GroupId") != group):
        raise KtFillError("KT 보관함 파일이 다름")
    return asset


def _original(asset_id, project, sizes, end, *, output=None):
    url = kt_window.KT_ORIGIN + ROOT
    path = f"/assets/{asset_id}/prepare-download?" + urlencode({"project_name": project})
    size = None
    if output is not None:
        from . import media_cache
        directory = str(Path(output.name).parent)
    try:
        with kt_catalog._opener.open(Request(url + path, method="POST"), timeout=min(30, _left(end))) as stream:
            if stream.status != 200:
                return None, None
            while line := stream.readline(65536):
                _left(end)
                step = json.loads(line)
                if not isinstance(step, dict) or step.get("phase") == "failed":
                    return size, None
                if step.get("phase") == "ready":
                    size = step.get("size_bytes")
                    if type(size) is not int or size <= 0:
                        return None, None
                    key = step.get("download_id")
                    if size not in sizes or not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", key):
                        return size, None
                    break
                total = step.get("total_bytes")
                if type(total) is int and total > 0:
                    size = total
                    if size not in sizes:
                        return size, None
            else:
                return size, None
        digest = hashlib.sha256()
        count = 0
        with kt_catalog._opener.open(f"{url}/prepared-downloads/{key}", timeout=min(30, _left(end))) as stream:
            if stream.status != 200:
                return size, None
            while chunk := stream.read1(MIB):
                _left(end)
                count += len(chunk)
                if count > size:
                    return size, None
                if output is not None:
                    media_cache._ensure_disk_space(directory, len(chunk))
                    output.write(chunk)
                digest.update(chunk)
            if count == size and not stream.length:
                return size, digest.hexdigest()
    except HTTPError as error:
        error.close()
        if output is not None and error.code == 404 and error.url == url + path:
            return 0, None  # 준비된 임시 주소의 만료는 원본 삭제를 뜻하지 않는다.
    except (OSError, HTTPException, ValueError, RecursionError):
        pass
    finally:
        _left(end)
    return size, None


def _remember(cache, project, asset, size, digest):
    if size is None or not asset.get("UpdateTime"):
        return
    cache.setdefault(project, {})[asset["Id"]] = {"UpdateTime": asset["UpdateTime"], "size": size, "sha256": digest}
    try:
        atomic_write_text(_cache_path(), json.dumps(cache))
    except OSError:
        pass  # 기록을 못 남기면 다음에 다시 읽는다.


def _scan(media, project, group, cache, end, skip=()):
    sizes = {}
    for item in media:
        sizes.setdefault(item.kind.title(), set()).add(item.file.seek(0, 2))
    assets = list(_items("assets", 30, end, project_name=project, group_type="AIGC", group_ids=group,
                         statuses="Active,Processing,Failed"))
    names = {_name(item) for item in media}
    found, pending = {}, {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for asset in sorted(assets, key=lambda a: a.get("Name") not in names):
            key, kind = asset["Id"], asset.get("AssetType")
            if key in skip or kind not in sizes or _archived(asset) or asset.get("Status") == "Failed":
                continue
            if asset.get("ProjectName", project) != project or asset.get("GroupId", group) != group:
                continue
            if not asset.get("ProjectName") or not asset.get("GroupId") or asset.get("Status") not in ("Active", "Processing"):
                raise KtFillError(UNREAD)
            record = cache.get(project, {}).get(key)
            if isinstance(record, dict) and record.get("UpdateTime") == asset.get("UpdateTime") and asset.get("UpdateTime"):
                size, digest = record.get("size"), record.get("sha256")
                hashed = isinstance(digest, str) and re.fullmatch("[0-9a-f]{64}", digest)
                if type(size) is int and size > 0 and (hashed or digest is None and size not in sizes[kind]):
                    found[key] = size, digest
                    continue
            pending[pool.submit(_original, key, project, sizes[kind], end)] = asset
        for future in as_completed(pending):
            asset = pending[future]
            size, digest = found[asset["Id"]] = future.result()
            _remember(cache, project, asset, size, digest)
    return {a["Id"] for a in assets}, [(a, *found[a["Id"]]) for a in sorted(assets, key=_order) if a["Id"] in found]


def _order(asset):
    return asset.get("CreateTime") or "", asset["Id"]


class _UnreadProcessing(KtFillError):
    def __init__(self, message, asset_id):
        super().__init__(message)
        self.asset_id = asset_id


def _choose(item, found, project, group, end, recheck, uploaded=None):
    size = item.file.seek(0, 2)
    unread = None
    for asset, length, digest in found:
        if asset["AssetType"] != item.kind.title():
            continue
        if uploaded and _order(asset) >= _order(uploaded):
            break
        if length == size and digest == item.sha256:
            return _wait(asset["Id"], item, project, group, end, recheck)
        if length in (None, size) and digest is None:
            unread = asset
    if uploaded:
        return uploaded
    if unread:
        name = " ".join(str(unread.get("Name") or unread["Id"]).split())[:64]
        message = f"KT 보관함 원본을 읽지 못함 · {name}"
        if unread["Status"] == "Processing":
            raise _UnreadProcessing(message, unread["Id"])
        raise KtFillError(message)


def _upload(item, project, group, end):
    boundary = secrets.token_hex(24)
    fields = {"group_id": group, "name": _name(item), "asset_type": item.kind.title(), "moderation_strategy": "Skip", "project_name": project}
    head = "".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n' for key, value in fields.items())
    mime = {"jpg": "jpeg", "mov": "quicktime"}.get(item.ext, item.ext)
    head = (head + f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{_name(item)}.{item.ext}"\r\n'
            f'Content-Type: {item.kind}/{mime}\r\n\r\n').encode()
    tail = f"\r\n--{boundary}--\r\n".encode()
    size = item.file.seek(0, 2)
    item.file.seek(0)

    def parts():
        yield head
        while chunk := item.file.read(MIB):
            _left(end)
            yield chunk
        yield tail

    request = Request(f"{kt_window.KT_ORIGIN}{ROOT}/assets/upload", data=parts(), headers={
        "Content-Type": f"multipart/form-data; boundary={boundary}", "Content-Length": str(len(head) + size + len(tail))})
    try:
        with kt_catalog._opener.open(request, timeout=_left(end)) as answer:
            result = json.loads(answer.read(MIB))
    except (OSError, HTTPException, ValueError, RecursionError):
        raise KtFillError("KT 보관함 올리기 실패") from None
    if not isinstance(result, dict):
        raise KtFillError(UNREAD)
    return _id(result)


def _wait(asset_id, item, project, group, end, recheck):
    while True:
        _left(end)
        asset = _detail(asset_id, item, project, group)
        status = asset.get("Status")
        if status == "Active":
            return asset
        if status == "Failed":
            raise KtFillError("KT 보관함 검수 실패")
        if status != "Processing":
            raise KtFillError(UNREAD)
        recheck()
        time.sleep(min(1, _left(end)))


def _find(media, project, group, cache, end, recheck):
    unread_end = None
    for delay in (2, 4, 0):
        recheck()
        label = ""
        try:
            listed, found = _scan(media, project, group, cache, end)
            selected = []
            for label, item in _labels(media):
                selected.append(_choose(item, found, project, group, end, recheck))
            return listed, selected
        except KtFillError as error:
            if delay and isinstance(error, _UnreadProcessing):
                if unread_end is None:
                    unread_end = min(end, time.monotonic() + 30)
                try:
                    _wait(error.asset_id, item, project, group, unread_end, recheck)
                except KtFillError:
                    pass  # 삭제·검수 실패 여부도 다음 목록에서 다시 확인한다.
                if time.monotonic() >= unread_end:
                    raise KtFillError(f"{label} · {error}") from None
            left = _left(end)
            if not delay:
                raise KtFillError(f"{label} · {error}" if label else str(error)) from None
            time.sleep(min(delay, left))


def _register(item, project, group, listed, cache, end, recheck):
    recheck()
    asset_id = _upload(item, project, group, end)
    if asset_id in listed:
        raise KtFillError("KT 보관함 파일이 다름")
    listed.add(asset_id)
    asset = _wait(asset_id, item, project, group, end, recheck)
    size = item.file.seek(0, 2)
    length, digest = _original(asset_id, project, {size}, end)
    if length not in (None, size) or digest not in (None, item.sha256):
        raise KtFillError("KT 보관함 파일이 다름")
    # 이번 등록으로 받은 ID는 원본을 못 읽어도 쓴다.
    if digest:
        _remember(cache, project, asset, size, digest)
    return asset


def prepare(spec: kt_window.Spec, recheck: Callable[[], None]) -> kt_window.Library:
    media = kt_window.library_media(spec)
    seen = set()
    for item in media:
        key = item.kind, item.sha256
        if key in seen:
            raise KtFillError("KT 보관함에 같은 이미지는 한 번만" if item.kind == "image" else "KT 보관함에 같은 영상은 한 번만")
        seen.add(key)
    if kt_window.busy() or not _lock.acquire(blocking=False):
        raise kt_window.KtBusy("다른 KT 보관함 입력이 진행 중")
    try:
        end = time.monotonic() + SECONDS
        recheck()
        project, group = _target(media, end)
        try:
            cache = json.loads(_cache_path().read_text(encoding="utf-8"))
            if not isinstance(cache, dict) or not isinstance(cache.get(project, {}), dict):
                cache = {}
        except (OSError, ValueError, RecursionError):
            cache = {}
        listed, selected = _find(media, project, group, cache, end, recheck)
        uploaded = {}
        for i, (label, item) in enumerate(_labels(media)):
            if selected[i]:
                continue
            try:
                selected[i] = _register(item, project, group, listed, cache, end, recheck)
                uploaded[selected[i]["Id"]] = i
            except KtFillError as error:
                raise KtFillError(f"{label} · {error}") from None
        if uploaded:
            recheck()
            try:
                _, found = _scan([media[i] for i in uploaded.values()], project, group, cache, end, uploaded)
            except KtFillError:
                found = []
            for i in uploaded.values():
                try:
                    selected[i] = _choose(media[i], found, project, group, end, recheck, selected[i])
                except KtFillError:
                    pass  # 동시 등록 확인이 안 되면 방금 올린 것을 쓴다.
        _left(end)
        recheck()
        return kt_window.Library(project, group, tuple(asset["Id"] for asset in selected))
    except (KeyError, TypeError, ValueError, OSError, HTTPException):
        raise KtFillError(UNREAD) from None
    finally:
        _lock.release()


def verify(spec: kt_window.Spec, library: kt_window.Library) -> None:
    media = kt_window.library_media(spec)
    if len(library.ids) != len(media):
        raise KtFillError("KT 보관함 파일이 다름")
    for asset_id, (label, item) in zip(library.ids, _labels(media)):
        try:
            if _detail(asset_id, item, library.project, library.group).get("Status") != "Active":
                raise KtFillError("KT 보관함 상태가 바뀜")
        except KtFillError as error:
            raise KtFillError(f"{label} · {error}") from None
