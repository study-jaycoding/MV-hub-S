"""Seedance의 여러 이미지 — KT 공용 보관함에 한 장씩 등록하고 확인한 ID만 창으로 넘긴다."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from http.client import HTTPException
from typing import Callable
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request

from PIL import Image

from . import kt_catalog, kt_screens, kt_window
from .kt_window import KtFillError
from .upload_limits import MIB

ROOT = "/api/seedance/asset-library"
MAX_IMAGE = 30 * MIB
SECONDS = 300
_lock = threading.Lock()
UNREAD = "KT 보관함 응답을 확인할 수 없음"


def needed(spec: kt_window.Spec) -> bool:
    return kt_screens.SCREENS[spec.model].name == "seedance" and sum(m.kind == "image" for m in spec.media) > 1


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
    count = 0
    page = 1
    while True:
        _left(end)
        result = _get(path, **query, page_number=page, page_size=size)
        items, total = result.get("Items"), result.get("TotalCount")
        if (not isinstance(items, list) or type(total) is not int or total < count + len(items)
                or not all(isinstance(i, dict) for i in items)):
            raise KtFillError(UNREAD)
        yield from items
        count += len(items)
        if count >= total:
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


def _target(images, end):
    status = _get("status")
    if status.get("asset_upload_configured") is not True:
        raise KtFillError("KT 보관함에 올릴 수 없음")
    policy = status["asset_library_policy"]
    if not isinstance(policy, dict) or policy.get("mode") not in ("all", "restricted"):
        raise KtFillError("KT 보관함에 올릴 수 없음")
    project = policy["default_project_name"]
    limits = status["asset_upload_constraints"]["Image"]
    if (not isinstance(project, str) or not project.strip() or project != project.strip() or len(project) > 128
            or re.search(r"[\r\n\0]", project) or not isinstance(limits, dict)):
        raise KtFillError(UNREAD)
    extensions = limits.get("extensions")
    maximum = limits.get("max_mb")
    if type(maximum) is not int or maximum <= 0 or not isinstance(extensions, list) or not all(isinstance(ext, str) for ext in extensions):
        raise KtFillError(UNREAD)
    allowed = {ext.lower().lstrip(".") for ext in extensions}
    for i, item in enumerate(images, 1):
        if item.ext not in allowed or item.file.seek(0, 2) > min(MAX_IMAGE, maximum * MIB):
            raise KtFillError(f"이미지 {i} · KT 보관함 형식이나 크기 확인")
        with Image.open(item.file) as image:
            width, height = image.size
        if not (300 <= width <= 6000 and 300 <= height <= 6000 and 0.4 < width / height < 2.5):
            raise KtFillError(f"이미지 {i} · 크기는 300~6000px, 비율은 0.4 초과 2.5 미만")
    groups = [g for g in _items("groups", 100, end, project_name=project, group_type="AIGC")
              if not _archived(g) and g.get("ProjectName", project) == project and g.get("GroupType", "AIGC") == "AIGC"]
    if len(groups) != 1:
        groups = [g for g in groups if g.get("Name") == "base" or g.get("Id") == "base"]
    if len(groups) != 1:
        raise KtFillError("첨부 저장 Group에 base가 필요함")
    group = _id(groups[0])
    if policy.get("mode") == "restricted" and not any(
            entry["project_name"] == project and entry["group_id"] == group for entry in policy["groups"]):
        raise KtFillError("KT 보관함에 올릴 수 없음")
    return project, group


def _name(item):
    return "mvhub-" + item.sha256[:58]


def _matches(asset, item, project, group):
    return (not _archived(asset) and asset.get("AssetType") == "Image" and asset.get("Name") == _name(item)
            and asset.get("ProjectName", project) == project and asset.get("GroupId") == group)


def _status(asset_id, item, project, group):
    asset = _get(f"assets/{asset_id}", project_name=project)
    if _id(asset) != asset_id or not _matches(asset, item, project, group):
        raise KtFillError("KT 보관함 이미지가 다름")
    return asset.get("Status")


def _same(asset_id, item, project, end) -> bool | None:
    # 이름은 남도 바꿀 수 있다. KT가 돌려준 외부 URL은 따라가지 않는다.
    url = f"{kt_window.KT_ORIGIN}{ROOT}/assets/{asset_id}/annotation-media?" + urlencode({"project_name": project})
    digest = hashlib.sha256()
    size = 0
    try:
        with kt_catalog._opener.open(url, timeout=min(10, _left(end))) as stream:
            while chunk := stream.read1(MIB):
                _left(end)
                size += len(chunk)
                if size > MAX_IMAGE:
                    return False
                digest.update(chunk)
            if stream.length:
                return None  # 예고한 길이보다 먼저 끊겼다
    except HTTPError as error:
        error.close()
        return None
    except (OSError, HTTPException):
        return None
    finally:
        _left(end)
    return digest.hexdigest() == item.sha256


def _upload(item, project, group, end):
    boundary = secrets.token_hex(24)
    fields = {"group_id": group, "name": _name(item), "asset_type": "Image", "moderation_strategy": "Skip", "project_name": project}
    head = "".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n' for key, value in fields.items())
    mime = "jpeg" if item.ext == "jpg" else item.ext
    head = (head + f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{_name(item)}.{item.ext}"\r\n'
            f'Content-Type: image/{mime}\r\n\r\n').encode()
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
        with kt_catalog._opener.open(request, timeout=min(60, _left(end))) as answer:
            result = json.loads(answer.read(MIB))
    except (OSError, HTTPException, ValueError, RecursionError):
        raise KtFillError("KT 보관함 올리기 실패") from None
    if not isinstance(result, dict):
        raise KtFillError(UNREAD)
    return _id(result)


def _wait(asset_id, item, project, group, end, recheck):
    while True:
        _left(end)
        status = _status(asset_id, item, project, group)
        if status == "Active":
            return
        if status == "Failed":
            raise KtFillError("KT 보관함 검수 실패")
        if status != "Processing":
            raise KtFillError(UNREAD)
        recheck()
        time.sleep(min(1, _left(end)))


def _register(item, project, group, end, recheck):
    # 답을 받기 전에 끊긴 앞 등록이 아직 검수 중일 수 있다.
    listed = set()
    for asset in _items("assets", 30, end, project_name=project, group_type="AIGC", group_ids=group,
                        name=_name(item), statuses="Active,Processing,Failed"):
        asset_id = _id(asset)
        listed.add(asset_id)
        if not _matches(asset, item, project, group) or asset.get("Status") == "Failed":
            continue
        if asset.get("Status") not in ("Active", "Processing"):
            raise KtFillError(UNREAD)
        _wait(asset_id, item, project, group, end, recheck)
        if _same(asset_id, item, project, end):
            return asset_id
    recheck()
    asset_id = _upload(item, project, group, end)
    if asset_id in listed:
        raise KtFillError("KT 보관함 이미지가 다름")
    _wait(asset_id, item, project, group, end, recheck)
    # 원본을 못 읽어도 이번 POST와 상세에서 확인한 새 ID는 쓸 수 있다.
    if _same(asset_id, item, project, end) is False:
        raise KtFillError("KT 보관함 이미지가 다름")
    return asset_id


def prepare(spec: kt_window.Spec, recheck: Callable[[], None]) -> kt_window.Library:
    images = [m for m in spec.media if m.kind == "image"]
    if len({m.sha256 for m in images}) != len(images):
        raise KtFillError("KT 보관함에 같은 이미지는 한 번만")
    if kt_window.busy() or not _lock.acquire(blocking=False):
        raise kt_window.KtBusy("다른 KT 보관함 입력이 진행 중")
    try:
        end = time.monotonic() + SECONDS
        recheck()
        project, group = _target(images, end)
        ids = []
        for i, item in enumerate(images, 1):
            recheck()
            try:
                asset_id = _register(item, project, group, end, recheck)
                _left(end)
                if asset_id in ids:
                    raise KtFillError("KT 보관함 이미지가 다름")
                ids.append(asset_id)
            except KtFillError as error:
                raise KtFillError(f"이미지 {i} · {error}") from None
            except (OSError, HTTPException):
                raise KtFillError(f"이미지 {i} · {UNREAD}") from None
        recheck()
        return kt_window.Library(project, group, tuple(ids))
    except (KeyError, TypeError, ValueError, OSError, HTTPException):
        raise KtFillError(UNREAD) from None
    finally:
        _lock.release()


def verify(spec: kt_window.Spec, library: kt_window.Library) -> None:
    if len(library.ids) != sum(m.kind == "image" for m in spec.media):
        raise KtFillError("KT 보관함 이미지가 다름")
    for i, (asset_id, item) in enumerate(zip(library.ids, spec.media), 1):
        try:
            if _status(asset_id, item, library.project, library.group) != "Active":
                raise KtFillError("KT 보관함 상태가 바뀜")
        except KtFillError as error:
            raise KtFillError(f"이미지 {i} · {error}") from None
