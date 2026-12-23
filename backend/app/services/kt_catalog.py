"""KT(KTSG)의 샷 이름과 모델 목록 읽기 — 읽기 요청(GET)만 보낸다. KT 는 로그인 없이 이 목록을 내준다(2026-12-23 확인).

못 읽으면 KtFillError 다. 로그인 화면 같은 다른 답도 못 읽은 것으로 본다. 설계: docs/status/캔버스_KT노드_v2_2026-12-23.md
"""

from __future__ import annotations

import json
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional

from pydantic import BaseModel, Field, StrictInt, StrictStr, TypeAdapter

from . import kt_window

UNREAD = "KT 목록을 못 읽음"
TIMEOUT_SECONDS = 5
MAX_BYTES = 16 * 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # KT 밖으로 따라가지 않는다


# 사내 주소라 PC 의 프록시 설정을 타지 않는다
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def get(path: str):
    try:
        with _opener.open(kt_window.KT_ORIGIN + path, timeout=TIMEOUT_SECONDS) as answer:
            return json.loads(answer.read(MAX_BYTES))
    except (OSError, ValueError):
        raise kt_window.KtFillError(UNREAD) from None


class _Named(BaseModel):
    id: StrictInt = Field(gt=0, lt=1_000_000_000)
    name: StrictStr = Field(max_length=500)


class _Model(BaseModel):
    id: StrictStr = Field(min_length=1, max_length=200)
    unavailable_reason: Any = None
    supported_aspect_ratios: Optional[list[StrictStr]] = None
    supported_resolutions: Optional[list[StrictStr]] = None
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
    } for model in found]


def read() -> dict:
    """샷은 `프로젝트 · 시퀀스 · 샷` 이름과 주소로, 모델은 카드가 쓰는 두 종류만."""
    # shortcut: 부를 때마다 모든 시퀀스를 읽는다, 시퀀스가 수백 개로 늘어 느려지면 프로젝트를 고른 뒤 읽게 바꾼다
    try:
        with ThreadPoolExecutor(max_workers=8) as pool:
            models = [pool.submit(_models, category) for category in ("image-to-image", "image-to-video")]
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
                } for (project, sequence), items in zip(pairs, shots) for shot in items],
                "models": found,
            }
    except ValueError:
        raise kt_window.KtFillError(UNREAD) from None


def check_image(model_id: str, ratio: str, resolution: str) -> None:
    """채우기 직전에 다시 읽어, 그사이 KT 가 뺀 모델·값이면 창을 열기 전에 멈춘다."""
    try:
        found = next((model for model in _models("image-to-image") if model["id"] == model_id), None)
        if not found or found["blocked"]:
            raise kt_window.KtFillError("KT가 지금 이 모델을 쓰지 못하게 함")
        # '자동'은 화면의 선택지에만 있다
        if (ratio != "auto" and ratio not in found["ratios"]) or resolution not in found["resolutions"]:
            raise kt_window.KtFillError("KT에 없는 비율이나 해상도")
        # 접힌 '고급 설정' 안이라 화면에서 확인하지 못한다 — KT 의 기본값이 카드에 적힌 '보통'일 때만 보낸다
        if found["defaults"].get("thinking_level") != "medium":
            raise kt_window.KtFillError("KT의 생각 수준 기본값이 바뀜")
    except ValueError:
        raise kt_window.KtFillError(UNREAD) from None
