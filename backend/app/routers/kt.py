"""캔버스 KT 노드의 'KT 입력' API — 로컬 허브(이 PC)에서만. 값과 이미지 한 장을 받아 KT 창의 칸을 채운다(services/kt_window). 생성은 하지 않는다.

카드가 고를 샷 이름과 모델 목록도 여기서 읽어 준다(services/kt_catalog).
모델마다 받는 값은 services/kt_screens 의 표에 있다. 생성 큐 등록(kt-submit)은 따로이고 기본 꺼짐이다(services/kt_submit).
"""

from __future__ import annotations

from dataclasses import asdict
import io
import os
import re
import warnings
from typing import Callable, Literal, Optional, Union

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StrictInt, TypeAdapter, ValidationError, model_validator

from . import _proxy
from .. import active_account, config, db
from ..models import WorkspaceContext
from ..repo import asset_sync, generations
from ..ws import manager
from ..deps import EXPECT_ACCOUNT_HEADER, realtime_scope, assert_account_current, current_account, expected_account_differs
from ..services import kt_catalog, kt_result, kt_screens, kt_submit, kt_window
from ..services.request_guards import require_local_machine_request
from ..services.upload_limits import REFERENCE_UPLOAD_MAX_BYTES

# 앞부분은 옛 허브도 로컬로 다루는 경로다 — 화면만 새 판이어도 프롬프트·이미지가 팀 서버로 중계되지 않고 그 허브에서 거절로 끝난다
router = APIRouter(prefix="/api/app-windows", tags=["kt"])

_IMAGE_EXT = {"PNG": "png", "JPEG": "jpg", "WEBP": "webp", "GIF": "gif", "BMP": "bmp", "TIFF": "tiff"}


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")  # 넘기지 못하는 값(생각 수준 등)을 조용히 버리지 않는다
    url: str = Field(pattern=r"\Ahttp://10\.44\.12\.1:8080/projects/[0-9]{1,9}/sequences/[0-9]{1,9}/shots/[0-9]{1,9}\z", max_length=200)
    prompt: str = Field(max_length=20_000)
    model: str
    ratio: str
    resolution: str
    extras: dict[str, str] = Field(default={}, max_length=len(kt_screens.EXTRAS))  # 모델마다 더 고른 값(kt_screens.EXTRAS)

    def screen(self) -> kt_screens.Screen:
        found = kt_screens.SCREENS.get(self.model)
        if not found or bool(found.roles) != isinstance(self, FillIn) or self.ratio not in found.ratios or self.resolution not in found.resolutions:
            raise ValueError("이 모델에 없는 값")
        self.extras = kt_screens.chosen(found, self.extras, self.resolution)
        return found


class FillIn(Target):
    duration: StrictInt
    image_role: Literal["reference_image", "first_frame"]

    @model_validator(mode="after")
    def known(self):
        low, high = self.screen().seconds
        if not low <= self.duration <= high:
            raise ValueError("이 모델에 없는 길이")
        return self


class ImageFillIn(Target):
    kind: Literal["image"]
    format: Literal["png", "jpeg"]
    background: Literal["auto", "opaque", "transparent"]

    @model_validator(mode="after")
    def one_picture(self):
        screen = self.screen()
        if self.background == "transparent" and self.format == "jpeg":
            raise ValueError("투명 배경은 png만")
        if screen.name == "seedream" and (self.resolution == "4K") != (self.ratio in kt_screens.SEEDREAM_4K):
            raise ValueError("Seedream 의 비율은 4K 에만")
        if any(number != "1" for number in re.findall(r"【\s*image\s*(\d*)", self.prompt, re.I)):
            raise ValueError("그림은 한 장")
        return self


SEEDANCE = "dreamina-seedance-2-5-260628"  # 이 모델의 입력은 목록을 못 읽어도 된다(첫 판부터 그랬다). 큐 등록은 늘 확인한다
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


def _recheck(request: Request, account: str, signed: Optional[dict]) -> Callable[[], None]:
    """그사이 로그인·로그아웃·전환·차단이 있었으면 멈추게 한다 — 요청에 적힌 계정만 다시 보면 바뀐 것을 모른다."""
    def check() -> None:
        if active_account.account_epoch() != request.state.account_epoch or _account(request)[0] != account:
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
    screen = body.screen()
    if (raw is None and screen.picture is True) or (raw is not None and screen.picture is False):
        raise HTTPException(422, "이 모델에는 이미지가 필요함" if raw is None else "이 모델에는 이미지를 넣을 수 없음")
    if raw is not None and ext not in screen.files:
        raise HTTPException(422, "이 모델에 넣을 수 있는 이미지는 " + "·".join(screen.files))
    if screen.name in ("nano", "seedream", "fal") and not body.prompt.strip():
        raise HTTPException(422, "프롬프트 필요")
    if raw is not None and screen.roles and body.image_role not in screen.roles:
        raise HTTPException(422, "이 모델에 없는 이미지 역할")
    if raw is not None and screen.roles and body.image_role == "first_frame" and body.ratio != "adaptive":
        raise HTTPException(422, "첫 프레임은 비율 자동만")
    if isinstance(body, ImageFillIn):
        return kt_window.KtImageFill(**body.model_dump(exclude={"kind"}), image=raw, image_ext=ext)
    # 그림이 없으면 역할은 KT 로 가지 않는다 — 같은 요청이 다른 지문이 되지 않게 하나로 맞춘다
    return kt_window.KtFill(**{**body.model_dump(), **({} if raw else {"image_role": "reference_image"})}, image=raw, image_ext=ext)


@router.post("/kt-fill")
def fill(request: Request, spec: str = Form(max_length=100_000), image: Optional[UploadFile] = File(default=None)):
    account, signed = _account(request)
    values = _values(spec, image)
    try:
        if values.model != SEEDANCE:
            kt_catalog.check(values)
        _recheck(request, account, signed)()  # 그림을 받는 사이 바뀌거나 막힌 계정이면 창을 건드리지 않는다
        kt_window.fill(values, account)
    except kt_window.KtBusy as error:
        raise HTTPException(409, str(error)) from None
    except kt_window.KtFillError as error:
        raise HTTPException(502, str(error)) from None
    return {"ok": True}


class ResultContext(BaseModel):
    workspace: WorkspaceContext
    scene_id: str = Field(min_length=1, max_length=200)
    card_id: str = Field(min_length=1, max_length=200)
    shot_name: str = Field(max_length=500)


@router.post("/kt-submit")
def submit(request: Request, spec: str = Form(max_length=100_000), again: str = Form(default="", max_length=80), context: str = Form(default="", max_length=5000), image: Optional[UploadFile] = File(default=None)):
    """값을 채우고 KT 큐에 한 번 등록한다. state = failed 면 누르지 않은 것, unknown 이면 접수를 모르는 것."""
    account, signed = _account(request)
    if not kt_submit.enabled():
        raise HTTPException(409, "이 허브에서는 KT 생성 요청이 꺼져 있음")
    values = _values(spec, image)
    if again and not kt_submit.ID.fullmatch(again):
        raise HTTPException(422, "앞 요청 번호가 다름")

    recheck = _recheck(request, account, signed)  # 창을 열기 전과 누르기 직전에
    try:
        kt_catalog.check(values)
        recheck()
        if not context:
            return kt_submit.submit(values, account, recheck, again)
        from .gen_requests import _validated_generation_workspace
        try:
            link = ResultContext.model_validate_json(context)
        except ValidationError:
            raise HTTPException(422, "KT 결과를 연결할 캔버스 정보를 확인해 주세요.") from None
        workspace = _validated_generation_workspace(link.workspace, account)
        with db.get_connection() as conn:
            database = asset_sync.storage_id(conn)
        params = {k: v for k, v in asdict(values).items() if k not in ("prompt", "url", "image", "image_ext", "model")}
        params["shot_name"] = link.shot_name
        metadata = {**link.model_dump(), "workspace": workspace.model_dump(), "database": database,
                    "model": values.model, "prompt": values.prompt, "params": params,
                    "shot_id": int(values.url.rsplit("/", 1)[1]),
                    "kind": "image" if isinstance(values, kt_window.KtImageFill) else "video"}
        return kt_submit.submit(values, account, recheck, again, context=metadata)
    except kt_window.KtFillError as error:
        return {"state": "failed", "note": str(error)}


@router.get("/kt-attempts/{attempt}")
def attempt_state(request: Request, attempt: str):
    account, _signed = _account(request)
    found = _look(request, account, attempt)
    if not found:
        raise HTTPException(404, "KT 생성 요청 기록이 없음")
    return found


def _look(request, account, attempt, *, resume=False):
    with kt_result.operation():
        def register(number, record):
            ids, created = kt_result.register(request, number, record)
            if created:
                manager.notify_mutation_threadsafe(realtime_scope(current_account(request)))
            return ids
        return kt_submit.look(account, attempt, register=register, resume=resume)


@router.get("/kt-attempts")
def resume(request: Request):
    with kt_result.operation():
        account, _ = _account(request)
        _, uid = kt_result._owner(request)
        with db.get_connection() as conn:
            database = asset_sync.storage_id(conn)
            registered = generations.registered_kt_results(conn, uid, kt_result._account_hash(account))
        results = []
        offline = False
        retry = False
        for file in kt_submit.folder(account).glob("*.json"):
            record = kt_submit._read(file)
            link = record.get("context")
            if (not link or record["state"] not in ("accepted", "done") or link.get("database") != database
                    or not kt_submit.ID.fullmatch(file.stem)):
                continue
            item = {"id": file.stem, "existing": True, **kt_submit._public(record)}
            files = record["files"] if record["state"] == "done" else []
            keys = [kt_result.key_for(account, record["job_id"], entry["id"]) for entry in files]
            if keys and all(key in registered for key in keys):
                item["gen_ids"] = [registered[key] for key in keys if registered[key]]
            elif not offline or record["state"] == "done":
                try:
                    item = _look(request, account, file.stem, resume=True)
                except kt_catalog.Offline:
                    offline = True
                except HTTPException as exc:
                    if exc.status_code in (401, 403, 409):
                        raise
                    retry = True
                    continue
                except (OSError, ValueError, KeyError, TypeError, RuntimeError):
                    retry = True
                    continue
            if item:
                results.append({**item, "scene_id": link["scene_id"], "card_id": link["card_id"]})
        kt_result._owner(request)
        if offline or retry:
            from fastapi.responses import JSONResponse
            return JSONResponse(results, headers={"X-KT-Retry": "1"})
        return results


@router.get("/kt-results/{key}")
def preview(request: Request, key: str, w: Optional[int] = Query(None, ge=32, le=2048), check: bool = False):
    if (check and w) or any(name not in ("w", "check") for name in request.query_params):
        raise HTTPException(400, kt_result.MISSING)
    return kt_result.preview(request, key, w, check=check)


@router.post("/kt-results/{key}/save")
def save_result(request: Request, key: str):
    _account(request)
    with kt_result.operation():
        row, _ = kt_result._resolve(request, key)
        kt_result.ensure_saved(request, [row["gid"]])
        return {"file_path": kt_result._resolve(request, key)[0]["file_path"]}
