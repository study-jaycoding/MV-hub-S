"""MCP plans describe the same fresh Draft request that submission will send."""
import asyncio

import pytest
from fastapi import HTTPException

from app.routers import mcp_v2 as api


@pytest.fixture
def validate(monkeypatch):
    async def models(*_args):
        return [{"job_set_type": name} for name in ("seedance_2_5", "kling_4_5_preview")]

    async def schema(_model):
        return {"params": [{"name": "resolution", "type": "string", "enum": ["480p", "1080p"]}]}

    monkeypatch.setattr(api, "_models", models)
    monkeypatch.setattr(api.generation, "model_params", schema)
    monkeypatch.setattr(api, "_workspace", lambda *_args: {"scope": "personal", "id": None})
    monkeypatch.setattr(api, "_references", lambda *_args: [])
    monkeypatch.setattr(api, "_still_current", lambda *_args: None)

    def run(params, model="seedance_2_5"):
        item = {"model": model, "params": params, "reference_ids": []}
        asyncio.run(api._validate_items(None, [item], {}))
        return item["params"]

    return run


def test_kling_plan_fresh_only_with_stale_schema(validate):
    model = "kling_4_5_preview"
    assert validate({"resolution": "480p", "draft": False}, model) == {
        "resolution": "480p", "draft": True, "prompt_mode": "director"}
    assert validate({"resolution": "1080p", "draft": True}, model) == {
        "resolution": "1080p", "prompt_mode": "director"}
    with pytest.raises(HTTPException) as failure:
        validate({"resolution": "1080p", "draft_job_id": "old"}, model)
    assert failure.value.status_code == 422


def test_plan_marks_480p_as_draft_without_mutating_caller(validate):
    original = {"resolution": "480p"}
    assert validate(original) == {"resolution": "480p", "draft": True}
    assert original == {"resolution": "480p"}


def test_plan_does_not_turn_fresh_1080p_into_a_finish(validate):
    assert validate({"resolution": "1080p", "draft": True}) == {"resolution": "1080p"}


@pytest.mark.parametrize("given, sent", [({}, {"prompt_mode": "director"}), ({"prompt_mode": "precision"}, {"prompt_mode": "precision"})])
def test_plan_fills_kling_4_5_generation_mode_only_when_missing(monkeypatch, given, sent):
    """Kling 4.5 Preview Generation mode 는 'Default(아무것도 안 보냄)' 없이 늘 보낸다(Jay 2026-12-18) — 고른 값은 그대로."""
    async def models(*_args):
        return [{"job_set_type": "kling_4_5_preview"}]

    async def schema(_model):
        return {"params": [{"name": "prompt_mode", "type": "string|null", "enum": ["director", "precision"]}]}

    monkeypatch.setattr(api, "_models", models)
    monkeypatch.setattr(api.generation, "model_params", schema)
    monkeypatch.setattr(api, "_workspace", lambda *_args: {"scope": "personal", "id": None})
    monkeypatch.setattr(api, "_references", lambda *_args: [])
    monkeypatch.setattr(api, "_still_current", lambda *_args: None)
    item = {"model": "kling_4_5_preview", "params": dict(given), "reference_ids": []}
    asyncio.run(api._validate_items(None, [item], {}))
    assert item["params"] == sent


@pytest.mark.parametrize("extra", [{"draft_job_id": "remote-job"}, {"draft": "true"}, {"unknown": 1}])
def test_plan_rejects_raw_finish_id_or_invalid_options(validate, extra):
    with pytest.raises(HTTPException) as failure:
        validate({"resolution": "480p", **extra})
    assert failure.value.status_code == 422


def test_kling_plan_revalidates_with_schema_missing_generation_mode(validate):
    """배포 1218d 리뷰 B-04 — 준비 때 채운 prompt_mode 가 실행 때 다시 검증돼도 스키마에 칸이 없다고 거절되지 않고, 허용값 밖은 거절한다."""
    model = "kling_4_5_preview"
    prepared = validate({"resolution": "480p"}, model)
    assert prepared == {"resolution": "480p", "draft": True, "prompt_mode": "director"}
    assert validate(dict(prepared), model) == prepared  # 실행 때 두 번째 검증
    assert validate({"resolution": "480p", "prompt_mode": "precision"}, model)["prompt_mode"] == "precision"
    with pytest.raises(HTTPException) as failure:
        validate({"resolution": "480p", "prompt_mode": "bogus"}, model)
    assert failure.value.status_code == 422


def _image(role):
    return {"file_path": "asset:p|a.png", "type": "image", "role": role}


@pytest.mark.parametrize("model,prompt,refs,message", [
    ("kling_4_5_preview", "go", [{"file_path": "asset:p|a.mp4", "type": "video", "role": "@Video1"}], "영상·오디오"),
    ("kling_4_5_preview", "(no text)", [_image("@Image1")], "참고 이미지"),
    ("kling_4_5_preview", "go", [_image("@Start"), _image("@Start")], "한 장씩"),
    ("muse_image_2_0", "(no text)", [_image("@Image1")], "프롬프트 글"),
    ("muse_video_2_0", "  ", [], "프롬프트 글"),
])
def test_plan_rejects_kling_and_muse_rule_breaks(validate, monkeypatch, model, prompt, refs, message):
    """배포 1218d 리뷰 B-06 — MCP 준비도 화면·에이전트·새 생성 접수와 같은 규칙으로 막는다(실행 때 처음 거절되면 '불명확'으로 남는다)."""
    async def models(*_args):
        return [{"job_set_type": model}]

    monkeypatch.setattr(api, "_models", models)
    monkeypatch.setattr(api, "_references", lambda *_args: refs)
    item = {"model": model, "prompt": prompt, "params": {}, "reference_ids": []}
    with pytest.raises(HTTPException) as failure:
        asyncio.run(api._validate_items(None, [item], {}))
    assert failure.value.status_code == 422 and message in failure.value.detail
    assert failure.value.headers["X-MVHub-MCP-Error"] == "invalid_input"
    ok = {"model": "kling_4_5_preview", "prompt": "(no text)", "params": {}, "reference_ids": []}
    monkeypatch.setattr(api, "_models", lambda *_a: asyncio.sleep(0, [{"job_set_type": "kling_4_5_preview"}]))
    monkeypatch.setattr(api, "_references", lambda *_args: [_image("@Start"), _image("@End")])
    asyncio.run(api._validate_items(None, [ok], {}))  # 프레임만이면 글 선택 그대로