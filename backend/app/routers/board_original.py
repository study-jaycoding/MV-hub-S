"""전용 열쇠로 원본 한 개를 읽는다. 일반 API의 인증 범위는 바꾸지 않는다."""
from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import re
from typing import Annotated, Literal
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, TypeAdapter, ValidationError, field_validator
from starlette.responses import FileResponse, JSONResponse, Response

from .. import db
from ..deps import EXPECT_ACCOUNT_HEADER
from ..mcp_models import StrictModel
from ..services import mvboard_connection
from ..services.async_tools import to_thread_non_abandon
from ..services.media_types import asset_content_type
from ..services.request_guards import require_loopback_browser_request
from . import assets

router = APIRouter(tags=["mvboard"])
_log = logging.getLogger(__name__)


def _relative(value):
    if (any(ord(char) < 32 for char in value) or re.match(r"^[A-Za-z]:", value)
            or value.startswith(("//", "\\")) or ".." in value.replace("\\", "/").split("/")):
        raise ValueError("Hub 상대 경로가 필요합니다")
    return value


def _url(value):
    parts = urlsplit(value)
    if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None
            or parts.password is not None or any(ord(char) <= 32 for char in value)):
        raise ValueError("HTTP 원본 주소가 필요합니다")
    parts.port
    return value


class Item(StrictModel):
    name: str | None = Field(default=None, max_length=1024)
    type: str | None = Field(default=None, max_length=80)


class Generation(Item):
    kind: Literal["generation"]
    generation_id: str = Field(min_length=1, max_length=200)
    file_path: str | None = Field(default=None, min_length=1, max_length=4096)

    @field_validator("file_path")
    @classmethod
    def path_valid(cls, value):
        return _url(value) if value and value.startswith(("http://", "https://")) else _relative(value) if value else value


class Asset(Item):
    kind: Literal["asset"]
    project: str = Field(min_length=1, max_length=200)
    path: str = Field(min_length=1, max_length=4096)

    @field_validator("path", "project")
    @classmethod
    def path_valid(cls, value):
        return _relative(value)


class Url(Item):
    kind: Literal["url"]
    url: str = Field(min_length=1, max_length=4096)

    @field_validator("url")
    @classmethod
    def url_valid(cls, value):
        return _url(value)


_item = TypeAdapter(Annotated[Generation | Asset | Url, Field(discriminator="kind")])


def _drag_input(item):
    values = {"started_at_ms": 0, "prepare": True}
    if isinstance(item, Generation):
        if item.file_path:
            values["generation_assets"] = [{"generation_id": item.generation_id, "file_path": item.file_path}]
        else:
            values["generation_ids"] = [item.generation_id]
    elif isinstance(item, Asset):
        values["assets"] = [{"project": item.project, "path": item.path}]
    else:
        values["urls"] = [item.url]
    return assets.NativeGenerationDragIn(**values)


class OriginalResponse(Response):
    def __init__(self, item, request, binding):
        super().__init__()
        self.item, self.request, self.binding = item, request, binding

    async def __call__(self, scope, receive, send):
        started = False
        ambiguous = False
        try:
            with db.pinned_share_operation(self.binding.operation):
                await to_thread_non_abandon(mvboard_connection.check, self.binding)
                async with assets._generation_request(self.request) as (cancelled, check_context):
                    def check():
                        mvboard_connection.check(self.binding)
                        check_context()

                    paths, _, _, _ = await assets._generation_drag_files(
                        _drag_input(self.item), self.request, check, strict=True, web_download=True)
                    await to_thread_non_abandon(check)
                    if not paths:
                        raise HTTPException(404, "원본 파일을 찾을 수 없습니다")
                    if len(paths) != 1:
                        ambiguous = True
                        raise HTTPException(409, "원본 하나를 선택해 주세요")
                    path = Path(paths[0])
                    info = await asyncio.to_thread(path.stat)
                    content_type = asset_content_type(path.name)
                    if not content_type:
                        raise HTTPException(404, "지원하는 원본 파일을 찾을 수 없습니다")
                    source = self.item.model_dump(exclude={"name", "type"}, exclude_none=True)
                    source["local_path"] = str(path)
                    response = FileResponse(path, stat_result=info, media_type=content_type, headers={
                        "Content-Length": str(info.st_size), "X-MVBoard-Name": quote(path.name, safe=""),
                        "X-MVBoard-Source": quote(json.dumps(source, ensure_ascii=False), safe=""),
                        "Cache-Control": "no-store"})
                    for name in ("Accept-Ranges", "ETag", "Last-Modified"):
                        del response.headers[name]

                    async def guarded_send(message):
                        nonlocal started
                        await to_thread_non_abandon(check)
                        if message["type"] == "http.response.start":
                            started = True
                        await send(message)

                    async def monitor():
                        while not cancelled.is_set():
                            await asyncio.sleep(0.02)
                            await to_thread_non_abandon(check)
                        raise RuntimeError("원본 전송 문맥이 끝났습니다")

                    # 느린 수신자가 send를 붙잡아도 전환·취소를 감시하고 전송 작업을 회수한다.
                    # Range와 서버 sendfile 확장은 쓰지 않아 원본 전체의 매 청크를 검사한다.
                    response_scope = {**scope, "headers": [(key, value) for key, value in scope["headers"]
                        if key.lower() not in (b"range", b"if-range")], "extensions": {}}
                    transfer = asyncio.create_task(response(response_scope, receive, guarded_send))
                    watcher = asyncio.create_task(monitor())
                    try:
                        done, _ = await asyncio.wait((transfer, watcher), return_when=asyncio.FIRST_COMPLETED)
                        if watcher in done:
                            await watcher
                        await transfer
                    finally:
                        transfer.cancel()
                        watcher.cancel()
                        await asyncio.gather(transfer, watcher, return_exceptions=True)
        except (HTTPException, db.DatabaseEpochChanged, OSError, RuntimeError) as exc:
            error_kind = type(exc).__name__
            if isinstance(exc, (db.DatabaseEpochChanged, RuntimeError)) or isinstance(exc, HTTPException) and exc.status_code == 409:
                try:
                    await to_thread_non_abandon(mvboard_connection.check, self.binding)
                except HTTPException as cause:
                    exc = cause
            code = exc.status_code if isinstance(exc, HTTPException) else 502
            if code not in (401, 403, 404, 409, 422, 502) or code == 409 and not ambiguous:
                code = 502
            _log.debug("board_original_failed error_kind=%s status=%s kind=%s", error_kind, code, self.item.kind)
            if started:
                raise RuntimeError("원본 전송이 중단됐습니다") from None
            detail = {401: "Hub 연결 열쇠가 없거나 만료됐습니다", 403: "원본을 읽을 권한이 없습니다",
                      404: "원본 파일을 찾을 수 없습니다", 409: "원본 하나를 선택해 주세요",
                      422: "원본 항목 형식이 올바르지 않습니다", 502: "원본을 준비하지 못했습니다"}[code]
            await JSONResponse({"detail": detail}, status_code=code)(scope, receive, send)


@router.post("/api/board/original")
async def original(request: Request):
    require_loopback_browser_request(request, "원본은 이 PC에서만 받을 수 있습니다")
    keys = request.headers.getlist("X-MVBoard-Key")
    binding = await to_thread_non_abandon(mvboard_connection.authenticate, keys[0] if len(keys) == 1 else None)
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 256 * 1024:
            raise HTTPException(422, "원본 항목 형식이 올바르지 않습니다")
        raw.extend(chunk)
    try:
        item = _item.validate_json(raw, strict=True)
    except (ValidationError, ValueError):
        raise HTTPException(422, "원본 항목 형식이 올바르지 않습니다") from None
    # 기존 해석기의 화면 계정 검사를, 열쇠에서 얻은 신원으로 이 요청에서만 채운다.
    headers = [(key, value) for key, value in request.scope["headers"] if key.lower() != EXPECT_ACCOUNT_HEADER.lower().encode()]
    expected = "acct:" + binding.account_id if binding.account_id else "local"
    headers.append((EXPECT_ACCOUNT_HEADER.lower().encode(), expected.encode("utf-8")))
    trusted_request = Request({**request.scope, "headers": headers}, request.receive)
    trusted_request.state.account = binding.account
    return OriginalResponse(item, trusted_request, binding)
