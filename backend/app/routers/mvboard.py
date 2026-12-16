"""이 PC의 MV Board 설치·실행과 Hub 연결 식별 값."""
from __future__ import annotations

import asyncio
from functools import partial
import threading
from typing import Literal
import zipfile
import subprocess

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field

from ..mcp_models import StrictModel
from ..services import mvboard_install, mvboard_connection, mvboard_watch
from ..services.async_tools import to_thread_non_abandon
from ..services.request_guards import require_loopback_browser_request
from .board_original import router as original_router


def local_guard(request: Request):
    require_loopback_browser_request(request, "MV Board는 이 PC에서만 관리할 수 있습니다")


router = APIRouter(prefix="/api/mvboard", tags=["mvboard"], dependencies=[Depends(local_guard)])


class CurrentIn(StrictModel):
    expect_current: str | None = Field(..., max_length=80, pattern=r"^[0-9][0-9A-Za-z.+_-]{0,79}$")


class InstallIn(CurrentIn):
    manifest_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class LaunchIn(StrictModel):
    pass


async def call(function, *args, mutate=False, cancelled=None):
    try:
        return await (to_thread_non_abandon(function, *args, on_cancel=cancelled.set if cancelled else None)
                      if mutate else asyncio.to_thread(function, *args))
    except (OSError, ValueError, zipfile.BadZipFile, subprocess.TimeoutExpired, mvboard_install.release_update.ReleaseUpdateError) as exc:
        raise HTTPException(409 if mutate else 503, "MV Board 작업을 마치지 못했습니다. 설치 상태와 폴더 연결을 다시 확인하세요") from exc


@router.get("/status")
async def status(request: Request, scope: Literal["local", "source", "full"] = "full", indicator: bool = False):
    identity = await asyncio.to_thread(mvboard_connection.identity, getattr(request.state, "account", None))
    read = partial(mvboard_install.status, indicator=True) if indicator and scope == "local" else mvboard_install.status
    return {**await call(read, scope), **identity}


@router.post("/install")
async def install(body: InstallIn):
    cancelled = threading.Event()
    operation = partial(mvboard_install.install, body.manifest_sha256, body.expect_current, cancelled=cancelled.is_set)
    return await call(operation, mutate=True, cancelled=cancelled)


@router.post("/rollback")
async def rollback(body: CurrentIn):
    return await call(mvboard_install.rollback, body.expect_current, mutate=True)


@router.post("/launch")
async def launch(body: LaunchIn, request: Request):
    server = request.scope.get("server")
    port = server[1] if server and server[1] else request.url.port or 80
    operation = partial(mvboard_install.launch, hub_url=f"http://127.0.0.1:{port}",
                        account=getattr(request.state, "account", None))
    result = await call(operation, mutate=True)
    mvboard_watch.watch.launched()
    return result
