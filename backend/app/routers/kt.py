"""캔버스 KT 노드의 'KT 입력' API — 로컬 허브(이 PC)에서만. 값과 참고 파일을 받아 KT 창의 칸을 채운다(services/kt_window). 생성은 하지 않는다.

카드가 고를 샷 이름과 모델 목록도 여기서 읽어 준다(services/kt_catalog).
모델마다 받는 값은 services/kt_screens 의 표에 있다. 생성 큐 등록(kt-submit)은 따로이고 기본 켜짐이다(services/kt_submit).
"""

from __future__ import annotations

import hashlib
from pathlib import Path
import os
import re
import sqlite3
import threading
from time import monotonic
import warnings
from typing import BinaryIO, Callable, Literal, Optional, Union

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StrictInt, TypeAdapter, ValidationError, model_validator

from . import _proxy, projects
from ._delivery import require_delivery_role
from ._set_destination import set_destination, require_set_destination
from ..deps import require_project_role
from ..services import release_update
from ..services.update_activity import UpdateActivityBusy
from .. import active_account, config, db
from ..models import AssignProjectIn, ReferenceIn, WorkspaceContext
from ..repo import asset_sync, generations
from ..repo.projects import finish_kt_assignment, kt_assignment_state
from ..ws import manager
from ..deps import EXPECT_ACCOUNT_HEADER, realtime_scope, assert_account_current, current_account, expected_account_differs
from ..services import mp4_picture, kt_catalog, kt_library, kt_result, kt_screens, kt_submit, kt_window
from ..services.request_guards import require_local_machine_request
from ..services.upload_limits import MIB, KT_UPLOAD_MAX_BYTES, UploadLimitExceeded, validate_upload_batch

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
    media: list[Literal["image", "video"]] = Field(default_factory=list, max_length=60)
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
        return self


SEEDANCE = "dreamina-seedance-2-5-260628"  # 이 모델의 입력은 목록을 못 읽어도 된다(첫 판부터 그랬다). 큐 등록은 늘 확인한다
_SPEC = TypeAdapter(Union[ImageFillIn, FillIn])


def _image(stream: BinaryIO) -> str:
    """진짜 이미지인지 보고 확장자를 정한다 — 이름·종류 표시는 믿지 않는다."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(stream) as image:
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


def _video(upload: UploadFile) -> mp4_picture.Picture:
    def read_at(offset, length):
        upload.file.seek(offset)
        return upload.file.read(length)

    size = upload.size or 0
    try:
        pos = 0
        data = False
        for _ in range(mp4_picture.MAX_TOP_BOXES):
            if pos == size:
                break
            kind, head, length = mp4_picture._peek(read_at(pos, 16), size - pos)
            data |= kind == "mdat" and length > head
            pos += length
        if not data or pos != size:
            raise mp4_picture.PictureError("영상 자료 없음")
        return mp4_picture.read_picture(read_at, size)
    except mp4_picture.PictureError:
        raise HTTPException(422, "영상 길이와 형식을 확인할 수 없음") from None


def _values(spec: str, image: Optional[UploadFile] | list[UploadFile], media: list[UploadFile] | None = None) -> kt_window.Spec:
    try:
        body = _SPEC.validate_json(spec)
    except ValidationError:
        raise HTTPException(422, "KT에 넣을 수 없는 값이 있음") from None
    screen = body.screen()
    if isinstance(image, list):
        if len(image) > 1:
            raise HTTPException(422, "image는 한 장만")
        image = image[0] if image else None
    files = media or []
    if len(files) != len(body.media) or (files and image):
        raise HTTPException(422, "참고 파일 수가 다름")
    images = body.media.count("image") + int(image is not None)
    videos = body.media.count("video")
    frame = isinstance(body, FillIn) and body.image_role == "first_frame"
    most = screen.images if not frame else 2 if screen.ends else 1  # 첫 프레임 역할의 두 장은 [시작, 끝]
    if images > most or videos > (0 if frame else screen.videos):
        raise HTTPException(422, "이 모델의 참고 파일 수를 초과함")
    if body.media != sorted(body.media):
        raise HTTPException(422, "이미지 다음에 영상 필요")
    if not (images or videos):
        if screen.picture:
            raise HTTPException(422, "이 모델에는 참고 파일이 필요함")
        if not body.prompt.strip():
            raise HTTPException(422, "프롬프트나 이미지 필요")
        if isinstance(body, FillIn):
            body.image_role = "reference_image"
    elif isinstance(body, FillIn):
        if body.image_role not in screen.roles:
            raise HTTPException(422, "이 모델에 없는 이미지 역할")
        if frame and body.ratio != "adaptive":
            raise HTTPException(422, "첫 프레임은 비율 자동만")
    if screen.name in ("nano", "seedream", "fal") and not body.prompt.strip():
        raise HTTPException(422, "프롬프트 필요")
    if files and re.search(r"@(simage|eimage|image|video|audio)_?\d|<<<", body.prompt, re.I):
        raise HTTPException(422, "참고 번호가 다름")
    for kind, number in re.findall(r"【\s*(image|video)\s*(\d*)", body.prompt, re.I):
        if not files and (isinstance(body, FillIn) or kind.lower() == "video" or number == "1"):
            continue  # 한 장까지는 전과 같다 — 이미지 모델만 1번인지 본다
        maximum = images if kind.lower() == "image" else videos
        if frame or number not in {str(i + 1) for i in range(maximum)}:
            raise HTTPException(422, "참고 번호가 다름")

    try:
        limit = kt_library.MAX_IMAGE if screen.name == "seedance" and images > 1 else screen.image_bytes
        validate_upload_batch([image] if image else files[:images], max_files=most, max_file_bytes=limit,
                              max_total_bytes=200 * MIB if screen.name == "nano" else KT_UPLOAD_MAX_BYTES)
        validate_upload_batch(files[images:], max_files=screen.videos, max_file_bytes=screen.video_bytes, max_total_bytes=KT_UPLOAD_MAX_BYTES)
    except UploadLimitExceeded:
        raise HTTPException(413, "참고 파일이 너무 큼") from None
    raw, ext, items, seconds = None, "png", [], 0.0
    for kind, upload in zip(["image"] if image else body.media, [image] if image else files):
        suffix = Path(upload.filename or "").suffix.lower().lstrip(".")
        if kind == "image":
            actual = _image(upload.file)
            if actual not in screen.files:
                raise HTTPException(422, "이 모델에 넣을 수 있는 이미지는 " + "·".join(screen.files))
            if images == 1 and not videos:
                upload.file.seek(0)
                raw, ext = upload.file.read(screen.image_bytes + 1), actual
                if len(raw) > screen.image_bytes:
                    raise HTTPException(413, "이미지가 너무 큼")
                continue
            suffix = actual
        else:
            if suffix not in ("mp4", "mov"):
                raise HTTPException(422, "영상은 mp4·mov만")
            picture = _video(upload)
            seconds += picture.seconds
            minimum, total = screen.video_seconds
            if picture.seconds < minimum or (total and seconds > total + 1e-6):
                raise HTTPException(422, "참고 영상 길이를 확인하세요")
            if screen.name == "seedance":
                width, height = picture.width, picture.height
                if not width or not height:
                    raise HTTPException(422, "참고 영상 해상도를 확인할 수 없음")
                if not (300 <= width <= 6000 and 300 <= height <= 6000 and 407696 <= width * height <= 8295044
                        and 0.4 <= width / height <= 2.5):
                    raise HTTPException(422, "참고 영상 해상도나 비율 확인")
            if screen.name in ("fal", "seedance") and not 24 <= picture.fps <= 60:
                raise HTTPException(422, "참고 영상은 24~60fps만")
        upload.file.seek(0)
        digest = hashlib.sha256()
        while chunk := upload.file.read(MIB):
            digest.update(chunk)
        upload.file.seek(0)
        items.append(kt_window.Media(kind, suffix, digest.hexdigest(), upload.file))

    values = body.model_dump(exclude={"kind", "media"})
    cls = kt_window.KtImageFill if isinstance(body, ImageFillIn) else kt_window.KtFill
    return cls(**values, image=raw, image_ext=ext, media=tuple(items))


@router.post("/kt-fill")
def fill(request: Request, spec: str = Form(max_length=100_000), image: list[UploadFile] = File(default=[]), media: list[UploadFile] = File(default=[])):
    account, signed = _account(request)
    values = _values(spec, image, media)
    try:
        if values.model != SEEDANCE or values.media:
            kt_catalog.check(values)
        recheck = _recheck(request, account, signed)
        if kt_window.library_media(values):
            def before_upload():
                recheck()
                if sum(item.kind == "image" for item in values.media) > 1:
                    kt_submit.check_unsubmitted(values, account)

            library = kt_library.prepare(values, before_upload)

            def checked(tab, want):
                kt_library.verify(values, library)
                recheck()
                if tab.value("read") != want:
                    raise kt_window.KtFillError("KT에 들어간 값이 카드와 다름")

            kt_window.fill(values, account, library=library, then=checked)
        else:
            recheck()
            kt_window.fill(values, account)
    except kt_window.KtBusy as error:
        raise HTTPException(409, str(error)) from None
    except kt_window.KtFillError as error:
        raise HTTPException(502, str(error)) from None
    return {"ok": True}


class Destination(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str | None = Field(default=None, min_length=1, max_length=200)
    folder_path: str | None = None
    tags: list[str] = Field(default_factory=list)

    def checked(self):
        target = set_destination(self.project_id, self.folder_path, self.tags)
        if bool(target["project_id"]) != bool(target["folder_path"]) or not (self.project_id or target["tags"]):
            raise HTTPException(422, "KT 저장 위치와 태그를 확인해 주세요.")
        return target


def _check_destination(destination, workspace, request, *, delivery=False):
    require_set_destination(destination, workspace, config.AUTH_ENABLED, request, require_project_role)
    if delivery and destination["project_id"] and _proxy.proxying():
        require_delivery_role(destination["project_id"], strict=True)


def _upload_identity(item):
    try:
        size = item.file.seek(0, 2)
    finally:
        item.file.seek(0)
    return item.kind, item.sha256, size


def _submitted_references(raw, values):
    # 부가 정보 오류로 접수를 막지 않는다. 내용 식별은 허브가 읽은 파일만 신뢰한다.
    try:
        if not isinstance(raw, list) or len(raw) != len(values.media) + int(bool(values.image)):
            return None
        refs = TypeAdapter(list[ReferenceIn]).validate_python(raw)
        uploads = [_upload_identity(item) for item in values.media]
        if values.image:
            uploads.append(("image", hashlib.sha256(values.image).hexdigest(), len(values.image)))
        counts = {"image": 0, "video": 0}
        result = []
        for i, (ref, (kind, digest, size)) in enumerate(zip(refs, uploads)):
            if (kind != ref.type or not ref.file_path.strip() or ref.file_path.startswith("/api/app-windows/kt-results/")
                    or any("\0" in value for value in (ref.file_path, ref.name or "", ref.thumbnail or ""))):
                return None
            counts[kind] += 1
            if getattr(values, "image_role", None) == "first_frame":
                role = ("@Start", "@End")[i]
            else:
                role = f"@{kind.title()}{counts[kind]}"
            result.append(dict(type=kind, role=role, file_path=ref.file_path, name=ref.name,
                               thumbnail=ref.thumbnail, source_url=ref.source_url, content_sha=digest, content_bytes=size))
        return result
    except (ValidationError, OSError, ValueError, IndexError, TypeError):
        return None


class ResultContext(BaseModel):
    references: object = None
    destination: Destination | None = None
    workspace: WorkspaceContext
    scene_id: str = Field(min_length=1, max_length=200)
    card_id: str = Field(min_length=1, max_length=200)
    shot_name: str = Field(max_length=500)


@router.post("/kt-submit")
def submit(request: Request, spec: str = Form(max_length=100_000), again: str = Form(default="", max_length=80), context: str = Form(default="", max_length=200_000), image: list[UploadFile] = File(default=[]), media: list[UploadFile] = File(default=[])):
    """값을 채우고 KT 큐에 한 번 등록한다. state = failed 면 누르지 않은 것, unknown 이면 접수를 모르는 것."""
    try:
        account, signed = _account(request)
        if not kt_submit.enabled():
            raise HTTPException(409, "이 허브에서는 KT 생성 요청이 꺼져 있음")
        values = _values(spec, image, media)
        if again and not kt_submit.ID.fullmatch(again):
            raise HTTPException(422, "앞 요청 번호가 다름")

        recheck = _recheck(request, account, signed)  # 창을 열기 전과 누르기 직전에
        if not context:
            if not kt_window.library_media(values):
                kt_catalog.check(values)
            recheck()
            return kt_submit.submit(values, account, recheck, again)
        from .gen_requests import _validated_generation_workspace
        try:
            link = ResultContext.model_validate_json(context)
        except ValidationError:
            raise HTTPException(422, "KT 결과를 연결할 캔버스 정보를 확인해 주세요.") from None
        recheck()
        workspace = _validated_generation_workspace(link.workspace, account)
        destination = link.destination.checked() if link.destination else None

        with db.get_connection() as conn:
            database = asset_sync.storage_id(conn)

        def before_press():
            recheck()
            if not destination:
                return
            try:
                _check_destination(destination, workspace, request, delivery=True)
            except HTTPException as exc:
                if exc.status_code >= 500:
                    # 이 단계에서는 누르지 않았다. 화면의 접수 불명(5xx)과 구분한다.
                    raise HTTPException(409, "프로젝트 권한을 확인할 수 없습니다") from None
                raise
            recheck()
            with db.get_connection() as conn:
                if asset_sync.storage_id(conn) != database:
                    raise HTTPException(409, "DB가 바뀜. 새로 고쳐 주세요.")

        if destination:
            before_press()
        if not kt_window.library_media(values):
            kt_catalog.check(values)
        recheck()
        params = {k: v for k, v in vars(values).items() if k not in ("media", "prompt", "url", "image", "image_ext", "model")}
        params["shot_name"] = link.shot_name
        metadata = {**link.model_dump(exclude={"destination", "references"}), "workspace": workspace.model_dump(), "database": database,
                    "model": values.model, "prompt": values.prompt, "params": params,
                    "shot_id": int(values.url.rsplit("/", 1)[1]),
                    "kind": "image" if isinstance(values, kt_window.KtImageFill) else "video"}
        references = _submitted_references(link.references, values)
        if references is not None:
            metadata["references"] = references
        if destination:
            metadata["destination"] = destination
        if kt_window.library_media(values):
            return kt_submit.submit(values, account, before_press, again, context=metadata, check_account=recheck)
        return kt_submit.submit(values, account, before_press, again, context=metadata)
    except sqlite3.Error:
        return {"state": "failed", "note": "DB 확인 실패 · KT 생성 요청 안 함"}
    except kt_window.KtBusy as error:  # 누르기 전에만 난다 — 화면이 차례를 지키며 다시 묻는다
        return {"state": "failed", "busy": True, "note": str(error)}
    except kt_window.KtFillError as error:
        return {"state": "failed", "note": str(error)}


@router.get("/kt-attempts/{attempt}")
def attempt_state(request: Request, attempt: str):
    account, _signed = _account(request)
    found = _look(request, account, attempt)
    if not found:
        raise HTTPException(404, "KT 생성 요청 기록이 없음")
    return found


# 진행 중인 파일은 다른 조회에서 기다리지 않는다. 대기 간격만 메모리에 두고
# 실제 담기 완료·확정 실패는 종전대로 등록표에 남긴다.
_assignment_lock = threading.Lock()
_assigning: set[str] = set()
_retries: dict[str, tuple[float, int]] = {}


def _assign_result(request, destination, workspace, marker, gid):
    with _assignment_lock:
        now = monotonic()
        due, delay = _retries.get(gid, (0, 0))
        # 멈춘 담기 하나가 다른 카드를 막지 않되, 느린 내려받기가 끝없이 쌓이지도 않게 세 건까지만 함께 돈다.
        if gid in _assigning or len(_assigning) >= 3 or now < due:
            return "pending", False
        _assigning.add(gid)
    state = None
    try:
        state, moved = _try_assignment(request, destination, workspace, marker, gid)
        return state, moved
    finally:
        with _assignment_lock:
            _assigning.remove(gid)
            if state == "pending":
                now = monotonic()
                # 5분 넘게 재조회가 없던 대기 건(삭제된 결과 등)은 잊는다.
                for key, (due, _) in list(_retries.items()):
                    if due + 300 < now:
                        del _retries[key]
                delay = min(300, delay * 2 or 30)
                _retries[gid] = now + delay, delay
            elif state:
                _retries.pop(gid, None)


def _try_assignment(request, destination, workspace, marker, gid):
    """파일을 기다리는 동안에는 계정 전환 락과 DB 거래를 열지 않는다."""
    body = AssignProjectIn(generation_ids=[gid], project_id=destination["project_id"],
                           folder_path=destination["folder_path"])
    try:
        with release_update.local_write():
            kt_result._owner(request)
            with db.get_connection() as conn:
                state = kt_assignment_state(conn, marker)
            if state != "pending":  # 기다리는 사이 다른 조회가 끝냈다 — 다시 받지 않는다
                return state or "done", False
            _check_destination(destination, workspace, request, delivery=True)
            projects._prepare_assignment(body, request, "my")
            with active_account.transition_lock, db.share_operation_write():
                kt_result._owner(request)
                _check_destination(destination, workspace, request)
                moved = projects._assign_local(body, request, kt_marker=marker)
            if moved:
                projects._record_assignment("my")
            return "done", bool(moved)
    except HTTPException as exc:
        if exc.status_code == 401:
            raise
        if exc.status_code == 409 and not (exc.headers or {}).get("X-MVHub-Submission"):
            kt_result._owner(request)  # 계정 전환은 담기 실패로 확정하지 않는다.
            return "pending", False
        if exc.status_code == 403 and exc.detail == kt_result.MISSING:
            return "pending", False  # 받는 중 휴지통으로 간 결과는 복원한 뒤에만 다시 담는다.
        if exc.status_code in (413, 502) and exc.detail == kt_result.INVALID:
            reason = "file"
        elif exc.status_code >= 500 or exc.status_code in (408, 429):
            return "pending", False
        else:
            reason = {403: "denied", 404: "missing", 409: "workspace"}.get(exc.status_code, "invalid")
    except asset_sync.UndeliverableMove:
        reason = "denied"
    except ValueError:
        reason = "invalid"
    except (OSError, sqlite3.Error, UpdateActivityBusy):
        return "pending", False

    with active_account.transition_lock, release_update.local_write(), db.share_operation_write():
        kt_result._owner(request)
        with db.get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            changed = finish_kt_assignment(conn, marker, gid, reason)
            return (reason if changed else kt_assignment_state(conn, marker) or "done"), False


def _look(request, account, attempt, *, resume=False, defer=False):
    with kt_result.operation():
        states = {}  # 생성물마다의 담기 상태

        def register(number, record):
            link = record["context"]
            destination = link.get("destination")
            wanted = destination is not None
            if wanted:
                try:
                    link["destination"] = destination = Destination.model_validate(destination).checked()
                except (ValidationError, HTTPException):
                    link.pop("destination")
                    destination = None
            ids, changed, assignments = kt_result.register(request, number, record)
            if "destination" not in link and wanted:
                states.update(dict.fromkeys(ids, "invalid"))
            for marker, gid, state in assignments:
                if state == "pending" and destination and not defer:
                    state, moved = _assign_result(request, destination, link["workspace"], marker, gid)
                    changed |= moved
                states[gid] = state
            if changed:
                manager.notify_mutation_threadsafe(realtime_scope(current_account(request)))
            return ids

        item = kt_submit.look(account, attempt, register=register, resume=resume)
        if item:
            _assignment_status(item, states)
        return item


def _assignment_status(item, states):
    states = {gid: state for gid, state in states.items() if state and state != "done"}
    if states:
        item["assignments"] = states


@router.get("/kt-attempts")
def resume(request: Request, defer: bool = False):
    with kt_result.operation():
        account, _ = _account(request)
        _, uid = kt_result._owner(request)
        with db.get_connection() as conn:
            database = asset_sync.storage_id(conn)
            registered = generations.registered_kt_results(conn, uid, kt_result._account_hash(account))
        results = []
        offline = False
        retry = False
        ask_until = monotonic() + 10  # 새 화면은 20초에 목록을 끊는다 — 넘으면 남은 접수는 묻지 않고 주고, 단건 조회가 잇는다
        for file in kt_submit.folder(account).glob("*.json"):
            record = kt_submit._read(file)
            retry |= "denied" in record  # 못 읽은 기록이 있으면 다 받은 것이 아니다
            link = record.get("context")
            if (not link or record["state"] not in ("accepted", "done") or link.get("database") != database
                    or not kt_submit.ID.fullmatch(file.stem)):
                continue
            item = {"id": file.stem, "existing": True, **kt_submit._public(record)}
            if defer and record["state"] == "accepted":
                item["unasked"] = True  # KT 에 물으면 아래에서 item 이 통째로 바뀐다 — 남아 있으면 못 물은 것이다
            files = record["files"] if record["state"] == "done" else []
            keys = [kt_result.key_for(account, record["job_id"], entry["id"]) for entry in files]
            # 새 화면은 목록을 먼저 받고 대기 중인 담기는 단건 조회로 잇는다. 옛 화면은 기존 동작 유지.
            if keys and all(key in registered and (defer or not registered[key][0] or registered[key][1] != "pending") for key in keys):
                item["gen_ids"] = [registered[key][0] for key in keys if registered[key][0]]
                _assignment_status(item, {registered[key][0]: registered[key][1] for key in keys if registered[key][0]})
            elif record["state"] == "done" or not (offline or defer and monotonic() > ask_until):
                try:
                    item = _look(request, account, file.stem, resume=True, defer=defer)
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


@router.post("/kt-generations/{gid}/references")
def result_references(request: Request, gid: str):
    _account(request)
    with kt_result.operation():
        return kt_result.references(request, gid)


@router.post("/kt-generations/{gid}/info")
def result_info(request: Request, gid: str):
    _account(request)
    with kt_result.operation():
        return kt_result.info(request, gid)


@router.post("/kt-results/{key}/save")
def save_result(request: Request, key: str):
    _account(request)
    with kt_result.operation():
        row, _ = kt_result._resolve(request, key)
        kt_result.ensure_saved(request, [row["gid"]])
        return {"file_path": kt_result._resolve(request, key)[0]["file_path"]}
