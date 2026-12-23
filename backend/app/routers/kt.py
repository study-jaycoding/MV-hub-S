"""캔버스 KT 노드의 'KT 입력' API — 로컬 허브(이 PC)에서만. 값과 이미지 한 장을 받아 KT 창의 칸을 채운다(services/kt_window). 생성은 하지 않는다.

카드가 고를 샷 이름과 모델 목록도 여기서 읽어 준다(services/kt_catalog).
모델마다 받는 값은 services/kt_screens 의 표에 있다. 생성 큐 등록(kt-submit)은 따로이고 기본 꺼짐이다(services/kt_submit).
"""

from __future__ import annotations

from dataclasses import asdict
import io
import os
import re
import sqlite3
import threading
from time import monotonic
import warnings
from typing import Callable, Literal, Optional, Union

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
from ..models import AssignProjectIn, WorkspaceContext
from ..repo import asset_sync, generations
from ..repo.projects import finish_kt_assignment, kt_assignment_state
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


class ResultContext(BaseModel):
    destination: Destination | None = None
    workspace: WorkspaceContext
    scene_id: str = Field(min_length=1, max_length=200)
    card_id: str = Field(min_length=1, max_length=200)
    shot_name: str = Field(max_length=500)


@router.post("/kt-submit")
def submit(request: Request, spec: str = Form(max_length=100_000), again: str = Form(default="", max_length=80), context: str = Form(default="", max_length=20000), image: Optional[UploadFile] = File(default=None)):
    """값을 채우고 KT 큐에 한 번 등록한다. state = failed 면 누르지 않은 것, unknown 이면 접수를 모르는 것."""
    try:
        account, signed = _account(request)
        if not kt_submit.enabled():
            raise HTTPException(409, "이 허브에서는 KT 생성 요청이 꺼져 있음")
        values = _values(spec, image)
        if again and not kt_submit.ID.fullmatch(again):
            raise HTTPException(422, "앞 요청 번호가 다름")

        recheck = _recheck(request, account, signed)  # 창을 열기 전과 누르기 직전에
        if not context:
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
        kt_catalog.check(values)
        recheck()
        params = {k: v for k, v in asdict(values).items() if k not in ("prompt", "url", "image", "image_ext", "model")}
        params["shot_name"] = link.shot_name
        metadata = {**link.model_dump(exclude={"destination"}), "workspace": workspace.model_dump(), "database": database,
                    "model": values.model, "prompt": values.prompt, "params": params,
                    "shot_id": int(values.url.rsplit("/", 1)[1]),
                    "kind": "image" if isinstance(values, kt_window.KtImageFill) else "video"}
        if destination:
            metadata["destination"] = destination
        return kt_submit.submit(values, account, before_press, again, context=metadata)
    except sqlite3.Error:
        return {"state": "failed", "note": "DB 확인 실패 · KT 생성 요청 안 함"}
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
        if gid in _assigning or now < due:
            return "pending", False
        _assigning.add(gid)
    state = None
    try:
        with db.get_connection() as conn:
            now_state = kt_assignment_state(conn, marker)
        if now_state != "pending":  # 기다리는 사이 다른 조회가 끝냈다 — 다시 받지 않는다
            state = now_state or "done"
            return state, False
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
            else:
                _retries.pop(gid, None)


def _try_assignment(request, destination, workspace, marker, gid):
    """파일을 기다리는 동안에는 계정 전환 락과 DB 거래를 열지 않는다."""
    body = AssignProjectIn(generation_ids=[gid], project_id=destination["project_id"],
                           folder_path=destination["folder_path"])
    try:
        with release_update.local_write():
            kt_result._owner(request)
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


def _look(request, account, attempt, *, resume=False):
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
                if state == "pending" and destination:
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
            if keys and all(key in registered and (not registered[key][0] or registered[key][1] != "pending") for key in keys):
                item["gen_ids"] = [registered[key][0] for key in keys if registered[key][0]]
                _assignment_status(item, {registered[key][0]: registered[key][1] for key in keys if registered[key][0]})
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
