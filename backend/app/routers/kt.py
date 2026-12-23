"""캔버스 KT 노드의 'KT 입력' API — 로컬 허브(이 PC)에서만. 값과 이미지 한 장을 받아 KT 창의 칸을 채운다(services/kt_window). 생성은 하지 않는다."""

from __future__ import annotations

import io
import os
import warnings
from typing import Literal, Optional

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from PIL import Image
from pydantic import BaseModel, Field, StrictInt, ValidationError

from . import _proxy
from .. import active_account, config
from ..deps import EXPECT_ACCOUNT_HEADER, assert_account_current, current_account, expected_account_differs
from ..services import kt_window
from ..services.request_guards import require_local_machine_request
from ..services.upload_limits import REFERENCE_UPLOAD_MAX_BYTES

# 앞부분은 옛 허브도 로컬로 다루는 경로다 — 화면만 새 판이어도 프롬프트·이미지가 팀 서버로 중계되지 않고 그 허브에서 거절로 끝난다
router = APIRouter(prefix="/api/app-windows", tags=["kt"])

_IMAGE_EXT = {"PNG": "png", "JPEG": "jpg", "WEBP": "webp", "GIF": "gif", "BMP": "bmp", "TIFF": "tiff"}


class FillIn(BaseModel):
    url: str = Field(pattern=r"\Ahttp://10\.44\.12\.1:8080/projects/[0-9]{1,9}/sequences/[0-9]{1,9}/shots/[0-9]{1,9}\z", max_length=200)
    model: Literal["dreamina-seedance-2-5-260628"]
    ratio: Literal["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
    duration: StrictInt = Field(ge=4, le=30)
    resolution: Literal["480p", "720p", "1080p", "4k"]
    prompt: str = Field(max_length=20_000)
    image_role: Literal["reference_image", "first_frame"]


def _image(raw: bytes) -> str:
    """진짜 이미지인지 보고 확장자를 정한다 — 이름·종류 표시는 믿지 않는다."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                image.verify()
                return _IMAGE_EXT[image.format or ""]
    except Exception:
        raise HTTPException(422, "KT에 넣을 수 있는 이미지가 아님") from None


@router.post("/kt-fill")
def fill(request: Request, spec: str = Form(max_length=100_000), image: Optional[UploadFile] = File(default=None)):
    require_local_machine_request(request, "이 PC 에서만 쓸 수 있습니다")
    if os.name != "nt" or _proxy.is_shared_team_server():
        raise HTTPException(409, "이 허브에서는 KT 입력을 쓸 수 없음")
    with active_account.pinned_account_scope() as key:
        signed = current_account(request)  # 로그인을 켠 이 PC 의 허브(test_dev)는 요청의 로그인이 계정이다
        if config.AUTH_ENABLED and not signed:
            raise HTTPException(401, "로그인이 필요합니다")
        account = (signed or {}).get("email") if config.AUTH_ENABLED else key
        account = account or "local"
    # 이 머리글은 다른 사이트의 단순 폼이 붙일 수 없다 — 계정 대조와 함께 바깥 페이지의 요청도 막는다
    if not (request.headers.get(EXPECT_ACCOUNT_HEADER) or "").strip() or expected_account_differs(request, account):
        raise HTTPException(409, "화면과 허브의 계정이 다름. 새로 고쳐 주세요.")
    try:
        body = FillIn.model_validate_json(spec)
    except ValidationError:
        raise HTTPException(422, "KT에 넣을 수 없는 값이 있음") from None
    raw = image.file.read(REFERENCE_UPLOAD_MAX_BYTES + 1) if image else None
    if raw is not None and len(raw) > REFERENCE_UPLOAD_MAX_BYTES:
        raise HTTPException(413, "이미지가 너무 큼")
    if raw is None and not body.prompt.strip():
        raise HTTPException(422, "프롬프트나 이미지 필요")
    values = kt_window.KtFill(**body.model_dump(), image=raw, image_ext=_image(raw) if raw is not None else "png")
    if signed:
        assert_account_current(signed)  # 그림을 받는 사이 차단·초기화된 계정이면 창을 건드리지 않는다
    try:
        kt_window.fill(values, account)
    except kt_window.KtBusy as error:
        raise HTTPException(409, str(error)) from None
    except kt_window.KtFillError as error:
        raise HTTPException(502, str(error)) from None
    return {"ok": True}
