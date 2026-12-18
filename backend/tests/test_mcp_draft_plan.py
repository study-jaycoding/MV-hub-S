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
