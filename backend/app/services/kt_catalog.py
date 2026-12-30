"""KT(KTSG)의 샷 이름과 모델 목록 읽기 — 읽기 요청(GET)만 보낸다. KT 는 로그인 없이 이 목록을 내준다(2026-12-23 확인).

못 읽으면 KtFillError 다. 로그인 화면 같은 다른 답도 못 읽은 것으로 본다. 설계: docs/status/캔버스_KT노드_v2_2026-12-23.md
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from urllib.parse import quote
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional

from pydantic import BaseModel, Field, StrictInt, StrictStr, TypeAdapter

from . import kt_screens, kt_window

UNREAD = "KT 목록을 못 읽음"
TIMEOUT_SECONDS = 5
CATEGORIES = ("image-to-image", "text-to-image", "image-to-video")
MAX_BYTES = 16 * 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # KT 밖으로 따라가지 않는다


# 사내 주소라 PC 의 프록시 설정을 타지 않는다
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


class Offline(kt_window.KtFillError):
    """이 회차에는 다른 접수 번호도 묻지 않는다."""


def get(path: str):
    try:
        with _opener.open(kt_window.KT_ORIGIN + path, timeout=TIMEOUT_SECONDS) as answer:
            return json.loads(answer.read(MAX_BYTES))
    except (urllib.error.HTTPError, ValueError):
        raise kt_window.KtFillError(UNREAD) from None
    except OSError:
        raise Offline(UNREAD) from None


class _Named(BaseModel):
    id: StrictInt = Field(gt=0, lt=1_000_000_000)
    name: StrictStr = Field(max_length=500)


class _Model(BaseModel):
    id: StrictStr = Field(min_length=1, max_length=200)
    unavailable_reason: Any = None
    supported_aspect_ratios: Optional[list[StrictStr]] = None
    supported_resolutions: Optional[list[StrictStr]] = None
    generation_constraints: Optional[dict] = None
    default_params: Optional[dict[str, Any]] = None


_NAMED, _MODELS = TypeAdapter(list[_Named]), TypeAdapter(list[_Model])


def _named(path: str) -> list[_Named]:
    return _NAMED.validate_python(get(path))  # 모양이 다르면 ValueError — 추측해서 고치지 않는다


def _models(category: str) -> list[dict]:
    found = _MODELS.validate_python(get(f"/api/generate/models?category={category}"))
    if len({model.id for model in found}) != len(found):
        raise ValueError("같은 모델이 둘")
    return [{
        "id": model.id,
        "blocked": bool(model.unavailable_reason),
        "ratios": model.supported_aspect_ratios or [],
        "resolutions": model.supported_resolutions or [],
        "defaults": model.default_params or {},
        "constraints": {key: value for key, value in (model.generation_constraints or {}).items()
                        if key in ("max_reference_images", "max_reference_videos")},
    } for model in found]


def read() -> dict:
    """샷은 `프로젝트 · 시퀀스 · 샷` 이름과 주소로, 모델은 카드가 쓰는 갈래만."""
    # shortcut: 부를 때마다 모든 시퀀스를 읽는다, 시퀀스가 수백 개로 늘어 느려지면 프로젝트를 고른 뒤 읽게 바꾼다
    try:
        with ThreadPoolExecutor(max_workers=8) as pool:
            models = [pool.submit(_models, category) for category in CATEGORIES]
            projects = _named("/api/projects")
            sequences = pool.map(lambda project: _named(f"/api/projects/{project.id}/sequences"), projects)
            pairs = [(project, sequence) for project, items in zip(projects, sequences) for sequence in items]
            shots = pool.map(lambda pair: _named(f"/api/projects/{pair[0].id}/sequences/{pair[1].id}/shots?sort_by=sort_order&sort_dir=asc"), pairs)
            found = [model for category in models for model in category.result()]
            if len({model["id"] for model in found}) != len(found):
                raise ValueError("같은 모델이 둘")
            return {
                "shots": [{
                    "url": f"{kt_window.KT_ORIGIN}/projects/{project.id}/sequences/{sequence.id}/shots/{shot.id}",
                    "label": " · ".join(item.name for item in (project, sequence, shot)),
                    "names": [project.name, sequence.name, shot.name],
                } for (project, sequence), items in zip(pairs, shots) for shot in items],
                "models": found,
            }
    except ValueError:
        raise kt_window.KtFillError(UNREAD) from None


def _check_limits(spec: kt_window.Spec, screen: kt_screens.Screen, limits: dict) -> None:
    images = sum(item.kind == "image" for item in spec.media) + int(spec.image is not None)
    videos = sum(item.kind == "video" for item in spec.media)

    def check_count(limit, used):
        if limit is None:
            return
        if type(limit) is not int:
            raise ValueError
        if limit < used:
            raise kt_window.KtFillError("KT의 참고 파일 상한이 줄어듦")

    if getattr(spec, "image_role", None) == "first_frame" and (images < 2 or screen.name != "seedance"):
        return  # Seedance 는 보관함에 올리는 시작·끝 프레임도 참조 장수로 센다
    if screen.name == "seedance" and images > 1 and limits.get("max_reference_images") is None:
        raise ValueError  # 공용 보관함에 올리기 전에 KT의 장수 제한을 확인해야 한다
    check_count(limits.get("max_reference_images"), images)
    check_count(limits.get("max_reference_videos"), videos)
    if not spec.media or screen.name not in ("kling", "fal"):
        return
    schema = get(f"/api/settings/models/{quote(spec.model, safe='')}/schema")
    if screen.name == "kling":
        caps = schema["kling_capabilities"]
        limits = {item["role"]: item["max_count"] for item in caps["roles_by_operation"]["omni"]}
        check_count(caps.get("max_total_inputs", schema.get("max_total_inputs")), images + videos)
        check_count(limits["reference_image"], images)
        check_count(limits["reference_video"], videos)
    else:
        limits = {item["media_type"]: item["max_items"] for item in schema["media_fields"]}
        check_count(limits["image"], images)
        check_count(limits["video"], videos)


def check(spec: kt_window.Spec) -> None:
    """채우기 직전에 다시 읽어, 그사이 KT 가 뺀 모델·값이면 창을 열기 전에 멈춘다."""
    try:
        screen = kt_screens.SCREENS[spec.model]
        found = next((model for model in _models(screen.category) if model["id"] == spec.model), None)
        if not found or found["blocked"]:
            raise kt_window.KtFillError("KT가 지금 이 모델을 쓰지 못하게 함")
        _check_limits(spec, screen, found["constraints"])
        # 빈 목록 = KT 가 여기 적지 않는 모델(화면의 선택지로 확인된다). '자동'과 Seedream 의 비율도 화면에만 있다
        ratio = "auto" if screen.name == "seedream" else spec.ratio
        resolution = kt_screens.options(spec)["resolution"]
        if (found["ratios"] and ratio not in ("auto", *found["ratios"])) or (found["resolutions"] and resolution not in found["resolutions"]):
            raise kt_window.KtFillError("KT에 없는 비율이나 해상도")
        # 접힌 '고급 설정' 안이라 화면에서 확인하지 못한다 — KT 의 기본값이 카드에 적힌 '보통'일 때만 보낸다
        if screen.name == "nano" and found["defaults"].get("thinking_level") != "medium":
            raise kt_window.KtFillError("KT의 생각 수준 기본값이 바뀜")
    except (ValueError, KeyError, TypeError):
        raise kt_window.KtFillError(UNREAD) from None
