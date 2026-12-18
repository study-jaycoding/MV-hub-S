"""Draft의 일반 재사용과 원본 작업 완성을 구분하는 순수 규칙."""
from typing import NamedTuple


class DraftRule(NamedTuple):
    resolution: str
    finishes: tuple[str, ...]
    omit: tuple[str, ...]  # 무료 견적에서만 제외하는 옵션
    expiry: str | None
    remote_options: bool  # 완성 시 공급자가 원본 옵션을 이어받는다.


# 독립 설치되는 agent_push.py와 화면 seedanceDraft.ts도 같은 표를 사용한다.
DRAFT_MODELS = {
    "seedance_2_5": DraftRule("480p", ("1080p", "4k"), (), "Seedance 2.5 draft has expired", False),
    "kling_4_5_preview": DraftRule("480p", ("1080p",), ("duration",), None, True),
}


class DraftResolutionError(ValueError):
    pass


class DraftSourceUnavailable(ValueError):
    def __init__(self):
        super().__init__("드래프트를 찾을 수 없습니다")


class DraftFinishConflict(ValueError):
    def __init__(self, generation_id: str, resolution: str = "1080p"):
        self.generation_id = generation_id
        super().__init__(f"진행 또는 확인 중인 Draft {resolution} 요청이 있습니다. 기존 생성 ID: {generation_id}")


def fresh_params(model: str | None, params: dict | None) -> dict:
    result = dict(params or {})
    result.pop("draft_job_id", None)
    rule = DRAFT_MODELS.get(model)
    if rule and result.get("resolution") == rule.resolution:
        result["draft"] = True
    else:
        result.pop("draft", None)
    return result


def finish_params(generation: dict, resolution: str = "1080p") -> dict:
    rule = DRAFT_MODELS.get(generation.get("model"))
    if rule and resolution not in rule.finishes:
        raise DraftResolutionError(f"Draft 완성 화질은 {' 또는 '.join(rule.finishes)}여야 합니다")
    params = generation.get("params") or {}
    job_id = generation.get("job_id")
    if (
        not rule
        or generation.get("status") != "done"
        or not isinstance(params, dict)
        or params.get("draft") is not True
        or params.get("draft_job_id")
        or not isinstance(job_id, str)
        or not job_id.strip()
        or generation.get("deleted")
        or generation.get("deleted_at")
    ):
        raise ValueError("원격 작업 번호가 확인된 완료 Draft만 고화질로 생성할 수 있습니다")
    result = {} if rule.remote_options else params
    return {**result, "resolution": resolution, "draft": False, "draft_job_id": job_id}
