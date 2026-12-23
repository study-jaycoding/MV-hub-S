"""캔버스 KT 노드의 'KT 입력' API — 로컬 허브(이 PC)에서만. 값과 이미지 한 장을 받아 KT 창의 칸을 채운다(services/kt_window). 생성은 하지 않는다.

카드가 고를 샷 이름과 모델 목록도 여기서 읽어 준다(services/kt_catalog).
생성 큐 등록(kt-submit)은 따로이고 기본 꺼짐이다(services/kt_submit).
"""

from __future__ import annotations

import io
import os
import re
import warnings
from typing import Callable, Literal, Optional, Union

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StrictInt, TypeAdapter, ValidationError, model_validator

from . import _proxy
from .. import active_account, config
from ..deps import EXPECT_ACCOUNT_HEADER, assert_account_current, current_account, expected_account_differs
from ..services import kt_catalog, kt_submit, kt_window
from ..services.request_guards import require_local_machine_request
from ..services.upload_limits import REFERENCE_UPLOAD_MAX_BYTES

# 앞부분은 옛 허브도 로컬로 다루는 경로다 — 화면만 새 판이어도 프롬프트·이미지가 팀 서버로 중계되지 않고 그 허브에서 거절로 끝난다
router = APIRouter(prefix="/api/app-windows", tags=["kt"])

_IMAGE_EXT = {"PNG": "png", "JPEG": "jpg", "WEBP": "webp", "GIF": "gif", "BMP": "bmp", "TIFF": "tiff"}


class Target(BaseModel):
    url: str = Field(pattern=r"\Ahttp://10\.44\.12\.1:8080/projects/[0-9]{1,9}/sequences/[0-9]{1,9}/shots/[0-9]{1,9}\z", max_length=200)
    prompt: str = Field(max_length=20_000)


class FillIn(Target):
    model: Literal["dreamina-seedance-2-5-260628"]
    ratio: Literal["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
    duration: StrictInt = Field(ge=4, le=30)
    resolution: Literal["480p", "720p", "1080p", "4k"]
    image_role: Literal["reference_image", "first_frame"]


class ImageFillIn(Target):
    model_config = ConfigDict(extra="forbid")  # 넘기지 못하는 값(생각 수준·검색 참고 등)을 조용히 버리지 않는다
    kind: Literal["image"]
    model: Literal["gemini-nano-banana-3:i2i"]
    ratio: Literal["auto", "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"]
    resolution: Literal["1K", "2K", "4K", "8K"]
    format: Literal["png", "jpeg"]
    background: Literal["auto", "opaque", "transparent"]

    @model_validator(mode="after")
    def one_picture(self):
        if self.background == "transparent" and self.format == "jpeg":
            raise ValueError("투명 배경은 png만")
        if any(number != "1" for number in re.findall(r"【\s*image\s*(\d*)", self.prompt, re.I)):
            raise ValueError("그림은 한 장")
        return self


_SPEC = TypeAdapter(Union[ImageFillIn, FillIn])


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


def _account(request: Request) -> tuple[str, Optional[dict]]:
    """이 PC 의, 화면과 같은 계정의 요청인가 — (창을 고를 계정, 로그인한 계정)"""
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
    return account, signed


def _recheck(request: Request, account: str, signed: Optional[dict], epoch: int) -> Callable[[], None]:
    """그사이 로그인·로그아웃·전환·차단이 있었으면 멈추게 한다 — 요청에 적힌 계정만 다시 보면 바뀐 것을 모른다."""
    def check() -> None:
        if active_account.account_epoch() != epoch or _account(request)[0] != account:
            raise HTTPException(409, "화면과 허브의 계정이 다름. 새로 고쳐 주세요.")
        if signed:
            assert_account_current(signed)
    return check


@router.get("/kt-catalog")
def catalog(request: Request):
    _account(request)
    try:
        return kt_catalog.read()
    except kt_window.KtFillError as error:
        raise HTTPException(502, str(error)) from None


def _values(spec: str, image: Optional[UploadFile]) -> kt_window.Spec:
    try:
        body = _SPEC.validate_json(spec)
    except ValidationError:
        raise HTTPException(422, "KT에 넣을 수 없는 값이 있음") from None
    raw = image.file.read(REFERENCE_UPLOAD_MAX_BYTES + 1) if image else None
    if raw is not None and len(raw) > REFERENCE_UPLOAD_MAX_BYTES:
        raise HTTPException(413, "이미지가 너무 큼")
    if raw is None and not body.prompt.strip():
        raise HTTPException(422, "프롬프트나 이미지 필요")
    ext = _image(raw) if raw is not None else "png"
    if isinstance(body, ImageFillIn):
        if raw is None or not body.prompt.strip():
            raise HTTPException(422, "프롬프트와 이미지 필요")
        if ext not in ("png", "jpg", "webp"):
            raise HTTPException(422, "KT에 넣을 수 있는 이미지는 png·jpg·webp")
        return kt_window.KtImageFill(**body.model_dump(exclude={"kind"}), image=raw, image_ext=ext)
    return kt_window.KtFill(**body.model_dump(), image=raw, image_ext=ext)


@router.post("/kt-fill")
def fill(request: Request, spec: str = Form(max_length=100_000), image: Optional[UploadFile] = File(default=None)):
    epoch = active_account.account_epoch()
    account, signed = _account(request)
    values = _values(spec, image)
    try:
        if isinstance(values, kt_window.KtImageFill):
            kt_catalog.check_image(values.model, values.ratio, values.resolution)
        _recheck(request, account, signed, epoch)()  # 그림을 받는 사이 바뀌거나 막힌 계정이면 창을 건드리지 않는다
        kt_window.fill(values, account)
    except kt_window.KtBusy as error:
        raise HTTPException(409, str(error)) from None
    except kt_window.KtFillError as error:
        raise HTTPException(502, str(error)) from None
    return {"ok": True}


@router.post("/kt-submit")
def submit(request: Request, spec: str = Form(max_length=100_000), again: str = Form(default="", max_length=80), image: Optional[UploadFile] = File(default=None)):
    """이미지 변환을 채우고 KT 큐에 한 번 등록한다. state = failed 면 누르지 않은 것, unknown 이면 접수를 모르는 것."""
    epoch = active_account.account_epoch()
    account, signed = _account(request)
    if not kt_submit.enabled():
        raise HTTPException(409, "이 허브에서는 KT 생성 요청이 꺼져 있음")
    values = _values(spec, image)
    if not isinstance(values, kt_window.KtImageFill):
        raise HTTPException(422, "KT 생성 요청은 이미지 모델만")
    if again and not kt_submit.ID.fullmatch(again):
        raise HTTPException(422, "앞 요청 번호가 다름")

    recheck = _recheck(request, account, signed, epoch)  # 창을 열기 전과 누르기 직전에
    try:
        kt_catalog.check_image(values.model, values.ratio, values.resolution)
        recheck()
        return kt_submit.submit(values, account, recheck, again)
    except kt_window.KtFillError as error:
        return {"state": "failed", "note": str(error)}


@router.get("/kt-attempts/{attempt}")
def attempt_state(request: Request, attempt: str):
    account, _signed = _account(request)
    found = kt_submit.look(account, attempt)
    if not found:
        raise HTTPException(404, "KT 생성 요청 기록이 없음")
    return found
