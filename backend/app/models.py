"""Pydantic 모델 — API 요청/응답 스키마 (Phase 2).

API 응답은 snake_case JSON — 이 모듈의 응답 모델 필드명이 그 계약이다.
DB row(sqlite3.Row) → 응답 모델 변환은 라우터의 직렬화 헬퍼에서 처리한다.
"""

from __future__ import annotations

import math
from typing import Any, Literal, Optional
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# ── 공통 타입 ────────────────────────────────────────────────────────────
MediaType = Literal["image", "video", "audio"]
ReferenceMediaType = Literal["image", "video", "audio"]

MEDIA_V2_MODELS = frozenset({"draw_to_video", "text2speech_v2"})
# 업스케일(크게 보기 [⤢ Upscale], docs/status/업스케일_크게보기_2026-11-20.md) — 모델 → 원본 종류. 원본 1개만 받고 prompt 는
# CLI 로 보내지 않는다(CLI 1.2.2 가 거절). 에이전트(agent_push.UPSCALE_MODELS)·화면(lib/upscaleModels)과 같은 목록.
UPSCALE_MODELS: dict[str, str] = {
    "bytedance_image_upscale": "image", "topaz_image": "image", "topaz_image_generative": "image",
    "bytedance_video_upscale": "video", "topaz_video": "video", "topaz_hyperion_2_5": "video",
}
SEED_AUDIO_MODELS = frozenset({"seed_audio", "seed_audio_1_5"})  # 목소리 없이 참고로도 만드는 음성 모델
AUDIO_MODELS_V1 = SEED_AUDIO_MODELS | {"elevenlabs_v4", "elevenlabs_v4_turbo", "qwen_audio_tts"}
TTS_MODELS = AUDIO_MODELS_V1 | {"text2speech_v2"}
SEED_AUDIO_RANGES = {"speech_rate": (-50, 100), "pitch_rate": (-12, 12), "loudness_rate": (-50, 100)}
AUDIO_PARAMS = {
    "text2speech_v2": {"variant", "voice_id", "voice_type"},
    "seed_audio": {"voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"},
    "seed_audio_1_5": {"voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"},
    "elevenlabs_v4": {"voice_id", "voice_type", "stability", "similarity_boost"},
    "elevenlabs_v4_turbo": {"voice_id", "voice_type", "stability", "similarity_boost"},
    "qwen_audio_tts": {"voice_id", "voice_type", "instruction", "language", "speech_rate", "pitch_rate", "volume", "format", "sample_rate", "seed"},
}


def audio_reference_error(model: str, params: dict, references: list) -> str | None:
    if model not in TTS_MODELS:
        return None
    if model not in SEED_AUDIO_MODELS:
        return "이 음성 모델에는 레퍼런스를 사용할 수 없습니다" if references else None
    if model == "seed_audio_1_5":  # 이미지 참고 없음 · 목소리와 오디오를 합쳐 6개(2026-12-29 CLI 규칙)
        if any(r.get("type") != "audio" or not r.get("file_path") for r in references):
            return "Seed Audio 1.5에는 오디오 파일만 사용할 수 있습니다"
        if len(references) > (5 if params.get("voice_id") else 6):
            return "Seed Audio 1.5의 오디오 레퍼런스는 목소리 선택 시 5개, 미선택 시 6개까지 사용할 수 있습니다"
        return None
    images = sum(r.get("type") == "image" for r in references)
    audios = sum(r.get("type") == "audio" for r in references)
    if images + audios != len(references) or any(not r.get("file_path") for r in references):
        return "Seed Audio에는 이미지 또는 오디오 파일만 사용할 수 있습니다"
    if images and audios:
        return "Seed Audio의 이미지와 오디오 레퍼런스는 함께 사용할 수 없습니다"
    if images > 1:
        return "Seed Audio의 이미지 레퍼런스는 1개까지 사용할 수 있습니다"
    if images and params.get("voice_id"):
        return "Seed Audio의 목소리와 이미지 레퍼런스는 함께 사용할 수 없습니다"
    if audios > (2 if params.get("voice_id") else 3):
        return "Seed Audio의 오디오 레퍼런스는 목소리 선택 시 2개, 미선택 시 3개까지 사용할 수 있습니다"
    return None


# Seedance 2.0·Mini 의 CLI 오디오 규칙(model get rules) — 프런트 validateSeedanceMode 와 같은 문구.
#  CLI 가 작업 id 없이 거부하면 에이전트는 카드를 '제출 확인 필요'로 격리하므로 제출 전에 막는다.
SEEDANCE_AUDIO_LIMITED_MODELS = frozenset({"seedance_2_0", "seedance_2_0_mini"})


def seedance_media_kind(ref: dict) -> str:
    """에이전트가 실제로 싣는 플래그 기준 — agent_push 의 첫/끝 프레임 판정·_media_role 과 같아야 한다.
    type·role 이 엇갈린 저장값(type image · role @Audio1)도 제출되는 대로 센다(Codex G 재검수)."""
    role = str(ref.get("role") or "").lower()
    if role.startswith(("@start", "@end")):
        return "image"
    if role.startswith("@video") or ref.get("type") == "video":
        return "video"
    if role.startswith("@audio") or ref.get("type") == "audio":
        return "audio"
    return "image"


def reference_submit_path(ref: dict):
    """레시피(repo.gen_requests.gen_recipe)가 에이전트에게 넘기는 경로 — 서버 보관 위치·asset-sync 는 file_path,
    아니면 source_url 이 None 이 아닌 한(빈 글자라도) 그것, 없으면 file_path. 레시피와 검사가 이 함수 하나를 쓴다."""
    file_path = ref.get("file_path")
    if ref.get("server_location") or str(file_path).startswith("asset-sync:"):
        return file_path
    return ref["source_url"] if ref.get("source_url") is not None else file_path


def seedance_submitted_refs(references: list) -> list:
    """에이전트가 CLI 에 실제로 넘기는 참조만 — agent_push 가 조용히 건너뛰는 것(사전이 아닌 것 · 레시피가 고른 경로가 비었거나 없는 것)을 뺀다.
    못 받거나 못 올린 참조는 건너뛰지 않고 요청 전체를 실패시키므로 여기서는 센다(Codex G 2·3차 재검수)."""
    return [r for r in references if isinstance(r, dict) and reference_submit_path(r)]


def seedance_audio_reference_error(model: str, references: list) -> str | None:
    if model not in SEEDANCE_AUDIO_LIMITED_MODELS:
        return None
    kinds = [seedance_media_kind(r) for r in seedance_submitted_refs(references)]
    audios = kinds.count("audio")
    if audios > 3:
        return f"오디오 레퍼런스는 3개까지 넣을 수 있습니다 — 지금 {audios}개입니다."
    if audios and audios == len(kinds):
        return "오디오 레퍼런스는 이미지나 영상 레퍼런스와 함께 넣어야 합니다 — Seedance 2.0·Mini 는 오디오만으로 만들 수 없습니다."
    return None


def audio_cli_params(model: str, prompt: str, params: dict) -> dict:
    """저장 대본/목소리를 공급자 단일 대사로 변환한다."""
    out = dict(params)
    if model in {"elevenlabs_v4", "elevenlabs_v4_turbo"}:
        out["dialogue"] = [{"text": prompt, "voice_id": out.pop("voice_id"), "voice_type": out.pop("voice_type")}]
    return out


def audio_stored_params(model: str, params: dict) -> dict:
    """단일 대사만 역변환한다. 여러 화자는 원문을 보존하고 자동 복구하지 않는다."""
    out = dict(params)
    if model in {"elevenlabs_v4", "elevenlabs_v4_turbo"} and "dialogue" in out:
        dialogue = out["dialogue"]
        if (isinstance(dialogue, list) and len(dialogue) == 1 and isinstance(dialogue[0], dict)
                and set(dialogue[0]) == {"text", "voice_id", "voice_type"}
                and all(isinstance(v, str) for v in dialogue[0].values())):
            line = out.pop("dialogue")[0]
            out.update(prompt=line["text"], voice_id=line["voice_id"], voice_type=line["voice_type"])
        else:
            out.pop("prompt", None)
    return out
SPEECH_PROMPT_LIMITS = {"elevenlabs": 5000, "minimax": 10000, "seed_speech": 15000,
                        "vibe_voice": 5000, "cozy_voice": 5000}

# 영상 1개를 받는 프롬프트 없는 워크플로(2026-10-28 오디오 2-B). 아래 정의는 agent_push.py 와 같아야 한다.
VIDEO_VOICE_MODELS = frozenset({"voice_change", "dubbing"})
VIDEO_VOICE_PARAMS = {"voice_change": {"voice_id", "voice_type", "cost_context"},
                      "dubbing": {"target_language", "cost_context"}}
DUBBING_LANGUAGES = frozenset({"eng", "cmn", "fra", "hin", "ita", "jpn", "kor", "por", "rus",
                               "tur", "spa", "deu", "ara", "pol", "ind", "fil", "swe", "fin"})


# Kling 4.5 Preview·Muse 입력 규칙 — 화면 spotlightSubmit·에이전트 _reference_rule_error/_reference_prompt_error 와 같은 표(배포 1218d 리뷰 B-06·F-03).
#  새 생성 접수(GenerationCreate)와 MCP 계획 준비가 같이 부른다. 견적은 빈 글로도 불리므로 부르지 않는다.
IMAGE_REFS_ONLY_MODELS = frozenset({"kling_4_5_preview"})
PROMPT_REQUIRED_MODELS = frozenset({"muse_image_2_0", "muse_video_2_0", "magi_2_5"})


def prompt_reference_rule_error(model: str, prompt: str, references: list) -> str | None:
    empty = (prompt or "").strip() in ("", "(no text)")
    if model in PROMPT_REQUIRED_MODELS:
        return "이 모델은 프롬프트 글이 있어야 합니다" if empty else None
    if model not in IMAGE_REFS_ONLY_MODELS:
        return None
    roles = [str(ref.get("role") or "").lower() for ref in references]
    # 종류는 에이전트 _ref_kind 처럼 type 과 역할(@Video·@Audio)을 함께 본다 — type 을 빼고 역할만 준 요청도 같은 판정
    if any(ref.get("type") in ("video", "audio") or role.startswith(("@video", "@audio"))
           for ref, role in zip(references, roles)):
        return "이 모델은 영상·오디오 레퍼런스를 받지 않습니다"
    starts = sum(role.startswith("@start") for role in roles)
    ends = sum(role.startswith("@end") for role in roles)
    if starts > 1 or ends > 1:
        return "시작·끝 프레임은 한 장씩만 넣을 수 있습니다"
    if empty and len(roles) > starts + ends:
        return "참고 이미지를 쓰면 프롬프트 글이 필요합니다"
    return None


def _positive_number(value) -> bool:
    return (not isinstance(value, bool) and isinstance(value, (int, float))
            and math.isfinite(value) and value > 0)


def video_voice_cost_context(model: str, params: dict) -> dict | None:
    """견적 문맥 {duration, fps(번역만), input_ref} — 형식이 틀리거나 없으면 None(견적 미상)."""
    ctx = params.get("cost_context") if isinstance(params, dict) else None
    if not isinstance(ctx, dict) or set(ctx) - {"duration", "fps", "input_ref"}:
        return None
    if not _positive_number(ctx.get("duration")):
        return None
    if "fps" in ctx and (model != "dubbing" or not _positive_number(ctx["fps"])):
        return None
    if not isinstance(ctx.get("input_ref"), str) or not ctx["input_ref"]:
        return None
    return ctx


def video_voice_cli_params(params: dict) -> dict:
    """견적 문맥은 CLI 생성 인자가 아니다."""
    return {key: value for key, value in params.items() if key != "cost_context"}


def video_voice_reference_error(references: list) -> str | None:
    if (len(references) != 1 or references[0].get("type") != "video"
            or references[0].get("role") != "input_video" or not references[0].get("file_path")):
        return "영상 1개를 넣으세요"
    return None


def validate_media_request(model: str, prompt: str, params: dict, references: list) -> None:
    """새 미디어 계약만 검사한다. 기존 모델의 옵션/입력 정책은 바꾸지 않는다."""
    seedance_error = seedance_audio_reference_error(model, references)
    if seedance_error:
        raise ValueError(seedance_error)
    upscale_kind = UPSCALE_MODELS.get(model)
    # 역할은 보지 않는다 — MCP 계획은 @Image1·@Video1 로 보내고, CLI 플래그는 에이전트가 종류로 고른다(Codex 설계 확인 P1-2)
    if upscale_kind and (len(references) != 1 or references[0].get("type") != upscale_kind or not references[0].get("file_path")):
        raise ValueError(f"업스케일에는 원본 {'영상' if upscale_kind == 'video' else '이미지'} 1개가 필요합니다")
    if model in MEDIA_V2_MODELS | AUDIO_MODELS_V1 and not prompt.strip():
        raise ValueError("수정 설명 또는 내레이션 내용을 입력하세요")
    if model in VIDEO_VOICE_MODELS:
        # prompt 는 CLI 로 보내지 않는다 — 동기화 행의 '(제목 없음)' 같은 값이 있어도 재생성을 막지 않는다.
        if set(params) - VIDEO_VOICE_PARAMS[model]:
            raise ValueError("지원하지 않는 보이스 체인지·번역 옵션입니다")
        error = video_voice_reference_error(references)
        if error:
            raise ValueError(error)
        if model == "voice_change":
            if params.get("voice_type") != "preset" or not isinstance(params.get("voice_id"), str) or not params["voice_id"].strip():
                raise ValueError("공식 프리셋 목소리를 선택하세요")
        elif params.get("target_language") not in DUBBING_LANGUAGES:
            raise ValueError("번역할 언어를 선택하세요")
        if video_voice_cost_context(model, params) is None:
            raise ValueError("영상 길이를 확인할 수 없습니다")
    if model in AUDIO_MODELS_V1:
        if set(params) - AUDIO_PARAMS[model]:
            raise ValueError("지원하지 않는 음성 생성 옵션입니다")
        voice = params.get("voice_id")
        voice_type = params.get("voice_type")
        if model not in SEED_AUDIO_MODELS or voice is not None or voice_type is not None:
            if not isinstance(voice, str) or not voice.strip() or voice_type != "preset":
                raise ValueError("공식 프리셋 목소리를 선택하세요")
        error = audio_reference_error(model, params, references)
        if error:
            raise ValueError(error)
        for key, value in params.items():
            if key in {"stability", "similarity_boost", "speech_rate", "pitch_rate", "loudness_rate", "volume", "seed", "sample_rate"}:
                integer = key in {"volume", "seed", "loudness_rate", "sample_rate"} or model in SEED_AUDIO_MODELS
                if (isinstance(value, bool) or not isinstance(value, (int, float)) or isinstance(value, float) and not math.isfinite(value)
                        or integer and not isinstance(value, int)):
                    raise ValueError("음성 생성 숫자 옵션을 확인하세요")
                if model == "seed_audio_1_5" and key in SEED_AUDIO_RANGES and not SEED_AUDIO_RANGES[key][0] <= value <= SEED_AUDIO_RANGES[key][1]:
                    raise ValueError("속도·높낮이·소리 크기가 고를 수 있는 범위를 벗어났습니다")
                if key in {"stability", "similarity_boost"} and not 0 <= value <= 1:
                    raise ValueError("안정성과 유사도는 0~100% 범위에서 선택하세요")
            elif not isinstance(value, str):
                raise ValueError("음성 생성 옵션의 형식이 올바르지 않습니다")
        if model == "seed_audio_1_5" and params.get("format") == "ogg_opus" and params.get("sample_rate") not in (None, 48000):
            raise ValueError("ogg_opus 는 48000Hz 로만 만들 수 있습니다")
        if "language" in params and params["language"] not in {"zh", "en", "fr", "de", "ja", "ko", "ru", "pt", "th", "id", "vi", "it", "ms"}:
            raise ValueError("지원하지 않는 음성 언어입니다")
    if model == "draw_to_video":
        expected = {("video", "video"), ("image", "image_references")}
        if len(references) != 2 or {(r.get("type"), r.get("role")) for r in references} != expected:
            raise ValueError("영상 수정에는 원본 영상 1개와 수정 그림 1장이 필요합니다")
        if any(not r.get("file_path") for r in references):
            raise ValueError("영상 수정 입력 파일이 필요합니다")
        if set(params) - {"duration", "resolution", "aspect_ratio", "enhancer", "generate_audio"}:
            raise ValueError("영상 수정에서 지원하지 않는 옵션입니다")
        duration = params.get("duration")
        if duration is not None and (isinstance(duration, bool) or not isinstance(duration, (int, float)) or not 0 < duration < float("inf")):
            raise ValueError("영상 길이가 올바르지 않습니다")
        for key in ("enhancer", "generate_audio"):
            if key in params and not isinstance(params[key], bool):
                raise ValueError("영상 수정 옵션의 형식이 올바르지 않습니다")
        resolution = params.get("resolution", "720p")
        if not isinstance(resolution, str) or resolution not in {"480p", "720p", "1080p"}:
            raise ValueError("영상 해상도가 올바르지 않습니다")
        aspect_ratio = params.get("aspect_ratio", "auto")
        if not isinstance(aspect_ratio, str) or aspect_ratio not in {"auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"}:
            raise ValueError("영상 비율이 올바르지 않습니다")
    elif model == "text2speech_v2":
        variant = params.get("variant")
        limit = SPEECH_PROMPT_LIMITS.get(variant) if isinstance(variant, str) else None
        if set(params) - {"variant", "voice_id", "voice_type"} or references:
            raise ValueError("내레이션 생성 옵션이 올바르지 않습니다")
        if limit is None or not prompt.strip() or len(prompt) > limit:
            raise ValueError("내레이션 모델 또는 입력 글자 수를 확인하세요")
        if params.get("voice_type") != "preset" or not isinstance(params.get("voice_id"), str) or not params["voice_id"].strip():
            raise ValueError("공식 프리셋 목소리를 선택하세요")


def video_voice_input_mismatch(model: str, params: dict, references: list) -> bool:
    """새 요청의 견적 문맥이 지금 넣은 영상의 것인지. 재생성은 저장된 같은 참조 행을 쓰므로 묻지 않는다
    (저장 뒤 file_path 가 출처 URL 로 바뀌거나 지문이 나중에 채워져도 같은 영상이다)."""
    ctx = video_voice_cost_context(model, params)
    ref = references[0] if len(references) == 1 else {}
    return ctx is not None and ctx["input_ref"] not in {ref.get("asset_content_id"), ref.get("file_path")}


AccountType = Literal["personal", "team"]
WorkspaceScope = Literal["team", "personal", "unknown"]


class WorkspaceContext(BaseModel):
    """생성 요청/동기화 묶음이 캡처한 워크스페이스.

    team만 실제 workspace id를 갖는다. personal은 CLI workspace unset 컨텍스트이고,
    unknown은 워크스페이스 메타데이터가 없던 레거시/미검증 데이터다.
    """

    scope: WorkspaceScope = "unknown"
    id: Optional[str] = None
    name: Optional[str] = None

    @model_validator(mode="after")
    def validate_identity(self):
        self.id = (self.id or "").strip() or None
        self.name = (self.name or "").strip() or None
        if self.scope == "team" and not self.id:
            raise ValueError("team 워크스페이스에는 id가 필요합니다")
        if self.scope != "team" and self.id is not None:
            raise ValueError("personal/unknown 컨텍스트에는 workspace id를 넣을 수 없습니다")
        if self.scope == "unknown":
            self.name = None
        return self


# ── 응답 모델 ────────────────────────────────────────────────────────────
class WorkerOut(BaseModel):
    id: str
    name: str
    account_type: AccountType = "personal"


class AssetOut(BaseModel):
    id: str
    generation_id: str
    type: MediaType
    file_path: str
    thumbnail_path: Optional[str] = None
    source_url: Optional[str] = None  # 원본 원격 URL(로컬 캐시 후에도 출처 보존)
    asset_content_id: Optional[str] = None
    target_project_id: Optional[str] = None
    server_location: Optional[dict[str, Any]] = None
    cached: bool = False  # file_path 가 로컬(/media)인지


class ReferenceOut(BaseModel):
    id: str
    type: ReferenceMediaType
    file_path: str
    thumbnail_path: Optional[str] = None
    source: Optional[str] = None
    role: Optional[str] = None  # gen_reference.role (조회 맥락에 따라 채워짐)
    source_url: Optional[str] = None  # 원본 원격 URL
    content_sha: Optional[str] = None
    content_bytes: Optional[int] = None
    registry_asset_id: Optional[str] = None
    version_verified: Optional[int] = None
    asset_content_id: Optional[str] = None
    position: Optional[int] = None
    target_project_id: Optional[str] = None
    server_location: Optional[dict[str, Any]] = None
    cached: bool = False


class GenerationOut(BaseModel):
    id: str
    generator: Optional[str] = None  # 실제 생성 도구를 보관 봉투까지 전달(NULL은 기존 힉스필드).
    worker_id: str
    worker_name: Optional[str] = None
    prompt: str
    display_prompt: Optional[str] = None  # UI 표시용(칩 자리에 @소스명). 없으면 prompt
    model: Optional[str] = None
    params: Optional[dict[str, Any]] = None
    color: Optional[str] = None
    # 동기화 status 를 그대로 노출 — 힉스필드가 'nsfw' 등 4종 외 상태를 줄 수 있어 비제약(str).
    # (Literal 로 묶으면 예상 못 한 상태 1개가 목록 전체 응답을 500 으로 깨뜨린다.)
    status: str
    created_at: str
    sort_ts: Optional[float] = None  # 정렬 정밀 epoch — 키셋 페이지네이션의 다음 커서(클라가 사용)
    assets: list[AssetOut] = Field(default_factory=list)
    references: list[ReferenceOut] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)
    auto_tags: list[str] = Field(default_factory=list)  # 별도 네임스페이스(사이드바 필터 전용)
    share_revision: int | None = None
    remote_share_revision: int | None = None
    shared: bool = False
    # 마지막 공유 시각(UTC "YYYY-MM-DD HH:MM:SS") — 팀 탭 '새로 들어옴'(글로우) 판정 축.
    # ★response_model 이 모르는 키는 직렬화에서 잘려나간다 — repo 가 붙여도 여기 없으면 프론트에 안 간다.
    shared_at: Optional[str] = None
    parent_gen_id: Optional[str] = None  # history 상 파생(derived) 부모(있으면 재생성·가져오기본)
    child_count: int = 0  # 이 결과물을 부모로 한 파생/사용 수(히스토리 ⑂N 뱃지)
    source_count: int = 0  # 이 결과물이 @소스로 쓴 재료(reference 부모) 수
    is_source: bool = False  # 소스 라이브러리 등록 여부(@ 참조 대상)
    source_name: Optional[str] = None  # @이름
    comment: Optional[str] = None  # 카드 코멘트(메모, 레거시 — UI 미사용)
    error: Optional[str] = None  # 실패 사유(status=failed 일 때)
    execution_phase: Optional[str] = None  # preparing|pending|claimed|submitting|tracking|verifying|blocked|recovery_required|done|failed
    provider_status: Optional[str] = None  # Higgsfield 원시 상태(진단용)
    recovery_probe_status: Optional[str] = None  # 모호 제출 자동조사 결론(no_match|unique|multiple|unreachable) — 복구 안내 문구용
    last_checked_at: Optional[str] = None
    next_check_at: Optional[str] = None
    check_failures: int = 0
    comment_count: int = 0  # 공유 코멘트 스레드 글 수
    has_unread: bool = False  # 미확인 코멘트 존재(뷰어 기준 — C 뱃지)
    local_only: bool = False  # 힉스필드에 없고 로컬에만 있음(흐림 처리 + '로컬 보기' 필터)
    invalid_input_result: bool = False  # 개인 로컬 표식: 입력 검증 실패지만 이미 생성된 유료 결과
    creator_uid: Optional[str] = None  # 생성자 식별자(팀 워크스페이스)
    creator_name: Optional[str] = None  # 사용자 지정 이름(uid→이름)
    is_mine: bool = True  # 내 생성물인가(아니면 팀원)
    workspace_scope: WorkspaceScope = "unknown"  # team|personal|unknown(레거시/미검증)
    workspace_id: Optional[str] = None  # team일 때 Higgsfield workspace UUID
    workspace_name: Optional[str] = None  # 현재 귀속 표시 이름(생성 시 기본값, 수동 변경 가능)
    project_id: Optional[str] = None  # 귀속 프로젝트(작업 묶음·내부 식별자). NULL=미분류
    project_name: Optional[str] = None  # 프로젝트 표시 이름 — UI 는 이것만 보여준다(uuid 노출 금지)
    folder_path: Optional[str] = None  # 렌더 루트 기준 상대 폴더 경로(예 'ep001/c0010'). NULL=미지정
    deleted: bool = False  # 휴지통(soft delete) — 우리 카탈로그에서만 숨김. 힉스필드 원본 영향 없음
    is_final: bool = False  # v02 CMS: Supervisor 가 지정한 최종(골드)
    is_held: bool = False  # 공유 검토 보류 — shared && !is_final에서만 유효
    final_by: Optional[str] = None  # 최종 지정자 creator_uid
    job_id: Optional[str] = None  # 힉스필드 잡 앵커 — 팀 카드(서버 UUID)↔로컬 행 매핑·확인(ack) 키(단건·목록 모두 채움)
    media_preservation_reason: Optional[str] = None  # shared|final|manual|admin
    media_preservation_status: str = "none"  # none|pending|running|complete|partial|failed|capacity
    media_preservation_attempts: int = 0
    media_preservation_cached: int = 0
    media_preservation_failed: int = 0
    media_preservation_error: Optional[str] = None  # 안전한 분류값(URL·예외 원문 아님)
    media_preservation_next_retry_at: Optional[str] = None
    media_preservation_updated_at: Optional[str] = None


class EditVersionOut(GenerationOut):
    # 이 응답에서만 parent_gen_id 는 수정 부모다. 보이지 않는 부모의 id 는 보내지 않는다.
    parent_hidden: bool = False
    has_edit_state: bool = False


class EditHistoryOut(BaseModel):
    focus_id: str
    versions: list[EditVersionOut]
    truncated: bool
    local_source: bool = True


class HistoryOut(BaseModel):
    """한 결과물의 가계(히스토리) — relation 별 분리."""

    ancestors: list[GenerationOut] = Field(default_factory=list)  # 파생 부모 → … → 루트
    materials: list[GenerationOut] = Field(default_factory=list)  # 쓴 @소스(재료 ⬆)
    target: GenerationOut
    children: list[GenerationOut] = Field(default_factory=list)  # 파생 버전 ⬇(최신순)
    used_by: list[GenerationOut] = Field(default_factory=list)  # 이걸 @소스로 쓴 것(사용처)
    siblings: list[GenerationOut] = Field(default_factory=list)  # 같은 입력소스 공유(약한 형제, Phase C)


class HistoryEdgeIn(BaseModel):
    """수동 히스토리 연결/해제 — 자동 히스토리가 없는(동기화) 결과물을 손으로 묶기."""

    parent_gen_id: str
    relation: str = "derived"  # 'derived' | 'reference'


class HistoryEdgeOut(BaseModel):
    parent_gen_id: str
    child_gen_id: str
    relation: str = "derived"


class HistoryGraphOut(BaseModel):
    """연결된 가계 전체 그래프 — 구성탭 히스토리 트리(노드+엣지+루트)."""

    nodes: list[GenerationOut] = Field(default_factory=list)
    edges: list[HistoryEdgeOut] = Field(default_factory=list)
    root_ids: list[str] = Field(default_factory=list)  # 원본(부모 없는 노드)
    focus_id: str  # 진입(포커스)한 결과물 — 하이라이트용
    truncated: bool = False  # BFS 안전상한(limit)에 닿아 계보 일부가 생략됐는가(무음 절단 방지 표식)


class FacetsOut(BaseModel):
    """좌측 필터 사이드바용 패싯(DESIGN.md §4)."""

    colors: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)
    auto_tags: list[str] = Field(default_factory=list)  # 자동 태그(별도 네임스페이스)
    workers: list[WorkerOut] = Field(default_factory=list)


class ModelOut(BaseModel):
    display_name: str
    job_set_type: str
    type: str  # 'image' | 'video' | 'text'


# ── 요청 모델 ────────────────────────────────────────────────────────────
class ReferenceIn(BaseModel):
    """생성 모달의 레퍼런스 슬롯(@Image/@Video)."""

    file_path: str  # 로컬 경로/업로드 UUID 또는 asset:proj|path 토큰
    type: ReferenceMediaType = "image"
    role: str = "@Image1"
    name: Optional[str] = None  # 칩 표시 이름(@소스명) — 프롬프트 인라인 칩 복원/매칭용
    thumbnail: Optional[str] = None  # 표시용 썸네일 URL(에셋 소스 칩의 썸네일)
    source_url: Optional[str] = None  # 출처 URL(있으면 보존)
    source_gen_id: Optional[str] = None  # 이 @소스가 온 generation id → 히스토리 reference 엣지 기록용
    asset_content_id: Optional[str] = Field(default=None, pattern=r"^sha256:[0-9a-f]{64}$")


class GenerationAssetDestination(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project: str = Field(min_length=1, max_length=255)
    dir: str = Field(default="", max_length=2048)
    project_id: Optional[str] = Field(default=None, min_length=1, max_length=100)


class GenerationCreate(BaseModel):
    prompt: str  # 1자 이상 — 프롬프트 없는 워크플로(VIDEO_VOICE_MODELS)만 빈 값(validate_media)
    display_prompt: Optional[str] = None  # UI 표시용(칩 자리에 @소스명)
    model: str  # job_set_type, 예: 'nano_banana_2'
    params: dict[str, Any] = Field(default_factory=dict)
    color: Optional[str] = None
    tags: list[str] = Field(default_factory=list)
    auto_tags: list[str] = Field(default_factory=list)  # 무장된 자동 태그(별도 네임스페이스)
    references: list[ReferenceIn] = Field(default_factory=list)
    edit_source_gen_id: Optional[str] = None
    # 바깥 model·params 정규화 뒤 참조와 함께 검증한다. 예약·실행용 dump 에서는 제외한다.
    edit_state: Any = Field(default=None, exclude=True)
    worker_id: Optional[str] = None  # 없으면 기본 작업자
    project_id: Optional[str] = None  # 생성 시 보던 프로젝트로 자동 귀속(없으면 미분류)
    folder_path: Optional[str] = None  # 생성 시 무장된 폴더(렌더 루트 기준 상대 경로). 없으면 미지정
    asset_destinations: list[GenerationAssetDestination] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_media(self):
        source = self.edit_source_gen_id
        if source is not None and (not source.strip() or not any(r.source_gen_id == source for r in self.references)):
            raise ValueError("수정 원본과 참조가 일치하지 않습니다")
        if not self.prompt and self.model not in VIDEO_VOICE_MODELS:
            raise ValueError("프롬프트를 입력하세요")
        references = [r.model_dump() for r in self.references]
        validate_media_request(self.model, self.prompt, self.params, references)
        rule_error = prompt_reference_rule_error(self.model, self.prompt, references)
        if rule_error:
            raise ValueError(rule_error)
        if self.model in VIDEO_VOICE_MODELS and video_voice_input_mismatch(self.model, self.params, references):
            raise ValueError("영상 길이 정보가 지금 넣은 영상과 다릅니다")
        return self


class RegenerateIn(BaseModel):
    """기존 generation 을 재활용해 새 잡 생성(프롬프트·레퍼런스 복제)."""

    prompt: Optional[str] = None  # 없으면 부모 프롬프트 그대로
    model: Optional[str] = None
    color: Optional[str] = None
    worker_id: Optional[str] = None
    auto_tags: Optional[list[str]] = None  # 재생성 시점 무장된 자동태그(부모 자동태그에 더해 적용)
    finish_draft: bool = False  # 원본 원격 Draft 작업을 고화질로 완성
    finish_resolution: Optional[Literal["1080p", "4k"]] = None


class CanvasGenerationLinkIn(BaseModel):
    """프로그램 종료 후에도 생성 결과를 원래 캔버스 카드로 되돌리는 로컬 연결표식."""

    attempt_id: str = Field(min_length=16, max_length=80, pattern=r"^[A-Za-z0-9_-]+$")
    generation_id: str = Field(min_length=16, max_length=80, pattern=r"^[A-Za-z0-9_-]+$")
    scene_id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_-]+$")
    card_id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_-]+$")


class CanvasLinkResolveIn(BaseModel):
    attempt_ids: list[str] = Field(min_length=1, max_length=200)

    @field_validator("attempt_ids")
    @classmethod
    def validate_attempt_ids(cls, values: list[str]) -> list[str]:
        cleaned = list(dict.fromkeys(str(value).strip() for value in values))
        if any(not value or len(value) > 80 or not value.replace("-", "").replace("_", "").isalnum() for value in cleaned):
            raise ValueError("캔버스 복구 ID 형식이 올바르지 않습니다")
        return cleaned


class CanvasLinkRepairIn(BaseModel):
    links: list[CanvasGenerationLinkIn] = Field(min_length=1, max_length=100)


class CanvasManualClaimIn(BaseModel):
    generation_id: str = Field(min_length=1, max_length=80)
    scene_id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_-]+$")
    card_id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_-]+$")


# ── 로컬 실행 생성요청(gen-request) — 버튼은 요청만, 실행은 각자 로컬 에이전트 ──────
class GenerationDeploymentPauseIn(BaseModel):
    """혼합 배포 창 동안 생성 접수·claim을 멈추는 관리자 스위치."""

    paused: bool


class GenRequestIn(BaseModel):
    """허브의 생성/재생성 버튼이 서버에 남기는 '로컬 실행 요청'. 서버는 placeholder 카드만
    즉시 만들고, 요청자의 PC 에이전트가 가져가 자기 로컬 CLI 로 실행한다."""

    kind: str = Field(default="create", pattern="^(create|regenerate)$")
    workspace: WorkspaceContext = Field(default_factory=WorkspaceContext)
    create: Optional[GenerationCreate] = None  # kind=create 일 때
    source_gen_id: Optional[str] = None  # kind=regenerate 일 때 원본
    regenerate: Optional[RegenerateIn] = None  # kind=regenerate 옵션(프롬프트/모델/색 덮어쓰기)
    canvas_link: Optional[CanvasGenerationLinkIn] = None  # 캔버스 재시작 복구용(로컬 전용)
    idempotency_key: Optional[str] = None  # 일반 제출 1회 의도 UUID(캔버스는 attempt_id 사용)

    @field_validator("idempotency_key", mode="before")
    @classmethod
    def normalize_idempotency_key(cls, value):
        if value is None:
            return None
        try:
            return str(UUID(str(value)))
        except (TypeError, ValueError, AttributeError) as exc:
            raise ValueError("idempotency_key는 UUID여야 합니다") from exc


class PendingRequestOut(BaseModel):
    """에이전트가 가져가는 대기 요청 — 로컬 CLI 실행에 필요한 레시피."""

    id: str
    gen_id: str
    kind: str
    model: Optional[str] = None
    prompt: Optional[str] = None
    params: dict[str, Any] = Field(default_factory=dict)
    references: list[dict[str, Any]] = Field(default_factory=list)  # [{file_path(url), type, role}]
    workspace: WorkspaceContext = Field(default_factory=WorkspaceContext)
    claim_phase: Optional[str] = None  # 신 서버 claimed, 구 서버 응답에는 없음(혼합 배포 호환)
    asset_content_protocol: Optional[int] = None
    media_protocol: Optional[str] = None
    project_id: Optional[str] = None


# 한 생성에 넣을 수 있는 레퍼런스 합계 상한 — 힉스필드 최대 조합(Happy Wan 이미지 50+영상 10+오디오 10, 2026-12-08 실제 생성).
# 에이전트 _MAX_TOTAL_REFS·화면 MAX_TOTAL_REFS 와 같은 값. 바꾸면 세 곳을 함께, 서버를 먼저 배포한다.
MAX_SUBMITTED_REFS = 70


class SubmissionFingerprintIn(BaseModel):
    """실제 create 직전 명령의 비교 가능한 지문. 프롬프트 원문 대신 sha256만 저장한다."""

    version: int = 1
    model: str = Field(min_length=1, max_length=200)
    prompt_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    params: dict[str, Any] = Field(default_factory=dict)
    reference_roles: list[str] = Field(default_factory=list, max_length=MAX_SUBMITTED_REFS)
    ref_digests: dict[str, dict[str, Any]] = Field(default_factory=dict, max_length=MAX_SUBMITTED_REFS)
    submitted_refs: list[dict[str, Any]] = Field(default_factory=list, max_length=MAX_SUBMITTED_REFS)
    arg_order: list[int] = Field(default_factory=list, max_length=MAX_SUBMITTED_REFS)


class RecoveryProbeResultIn(BaseModel):
    """에이전트의 읽기 전용 최신 목록 조사 결과."""

    outcome: str = Field(pattern="^(unique|multiple|no_match|unreachable)$")
    candidate_count: int = Field(ge=0, le=100)
    job_id: Optional[str] = Field(default=None, min_length=1, max_length=200)
    submission_token: Optional[str] = None


class AnchorIn(BaseModel):
    from_probe: bool = False
    submission_token: Optional[str] = None


class RecoveryDecisionIn(BaseModel):
    """외부 Higgsfield 기록에서 미제출을 직접 확인한 뒤에만 재큐잉하는 명시적 승인."""

    confirmed_not_submitted: bool = False


class FulfillIn(BaseModel):
    """에이전트가 로컬 실행 완료 후 결과를 보고 — raw 는 `generate get/list` 의 한 잡(dict)."""

    job: dict[str, Any]


class TagsIn(BaseModel):
    tags: list[str]


class AutoTagsIn(BaseModel):
    auto_tags: list[str]


class ColorIn(BaseModel):
    color: Optional[str] = None


class SourceIn(BaseModel):
    """선택한 생성본을 소스 라이브러리에 등록(@이름)."""

    name: Optional[str] = None  # @이름. is_source=False 면 무시
    is_source: bool = True


class CommentIn(BaseModel):
    comment: Optional[str] = None  # 빈 문자열/None 이면 코멘트 제거


class PublishIn(BaseModel):
    visibility: str = "team"
    shared_by: Optional[str] = None  # 없으면 기본 작업자


class IntentRefIn(BaseModel):
    intent_id: str
    seq: int
    scope: Optional[str] = None


class IntentOutcomesIn(BaseModel):
    """늦은 요청의 끝을 한 번에 묻는다(Jay 결정 10A — 묶음 발행 2,000장이면 하나씩 묻기는 한 바퀴 2,000 요청, Codex 63회차)."""

    refs: list[IntentRefIn] = Field(default_factory=list, max_length=500)


class FinalReviewIn(BaseModel):
    """최종 카드 검토 메뉴의 명시적인 목적 상태."""

    state: Literal["unshared", "shared", "held"]




# ── 프로젝트(작업 묶음) ───────────────────────────────────────────────────
class ProjectOut(BaseModel):
    former_names: list[str] = Field(default_factory=list)
    local_sync_warning: Optional[str] = None
    id: str
    name: str
    kind: str = "team"  # 'team' | 'personal'
    created_by: Optional[str] = None
    created_at: str
    archived: bool = False
    count: int = 0  # 내 작업(viewer) 기준 결과물 수 — 사이드바 My Work 용
    total: int = 0  # 프로젝트 전체 결과물 수(작성자 무관) — 관리자 탭에서 표시
    render_root_path: Optional[str] = None  # 팀 공유 렌더 폴더 경로(각 PC 가 자기 디스크에서 읽음)
    asset_root_path: Optional[str] = None
    workspace_scope: WorkspaceScope = "unknown"
    workspace_id: Optional[str] = None
    workspace_name: Optional[str] = None


class ProjectsOut(BaseModel):
    projects: list[ProjectOut] = Field(default_factory=list)
    unassigned: int = 0  # 미분류(project_id IS NULL) 결과물 수
    archived_count: int = 0  # 보관된 프로젝트 수(사이드바 보관함 지연 로딩 판단용)


class ProjectCreate(BaseModel):
    name: str = Field(min_length=1)
    kind: str = "team"
    workspace: WorkspaceContext = Field(default_factory=WorkspaceContext)
    asset_root_path: Optional[str] = Field(default=None, max_length=4096)


class ProjectUpdate(BaseModel):
    name: Optional[str] = None
    archived: Optional[bool] = None
    render_root_path: Optional[str] = None  # 팀 공유 렌더 폴더 경로 설정(빈 문자열=연결 해제)
    asset_root_path: Optional[str] = Field(default=None, max_length=4096)
    workspace: Optional[WorkspaceContext] = None


class ReorderProjectsIn(BaseModel):
    """프로젝트 표시 순서 — 관리자 탭 ↑/↓. 위→아래 순서대로의 project id 목록."""

    project_ids: list[str] = Field(default_factory=list)


class AssignProjectIn(BaseModel):
    """결과물들을 프로젝트에 귀속(또는 project_id=None 으로 미분류 해제).
    folder_path: 담을 때 함께 지정하는 폴더(렌더 루트 상대 경로). None=폴더 미지정(루트)."""

    generation_ids: list[str] = Field(default_factory=list)
    project_id: Optional[str] = None
    folder_path: Optional[str] = None
    resume_work: bool = False  # 명시 복원일 때만 동일 위치의 보관 작업도 재개


# ── 멤버 전역 역할(복수) — v02 RBAC PART 1 ────────────────────────────────
class MemberOut(BaseModel):
    uid: str
    name: Optional[str] = None
    # 전역 역할(복수 가능): admin/product_manager/production_director/member
    global_roles: list[str] = Field(default_factory=lambda: ["member"])
    is_mine: bool = False
    count: int = 0  # 생성물 수
    email: Optional[str] = None  # 로그인 계정 멤버면 채워짐(외부 creator 는 None)
    status: Optional[str] = None  # 계정 상태(approved/pending/…) — 계정 멤버만. creator-only=None


class GlobalRolesIn(BaseModel):
    """v02 전역 역할(복수) 부여 — 빈 리스트면 member 로 간주."""

    global_roles: list[str] = Field(default_factory=list)


# ── push 적재(ingest) — 각자 로컬 CLI 결과물을 서버로 밀어올림 ────────────────
class IngestIn(BaseModel):
    """팀원 PC의 push 에이전트가 보내는 묶음. jobs = 로컬 `generate list --json` 원본 배열.
    creator_uid 는 비우면 서버가 결과 URL에서 자동 추출(가장 많은 uid = 푸시한 사람)."""

    jobs: list[dict] = Field(default_factory=list)
    creator_uid: Optional[str] = None  # 명시하면 그 uid 로 귀속(없으면 자동 추출)
    workspace: WorkspaceContext = Field(default_factory=WorkspaceContext)
    account_status: Optional[dict] = None  # {email, credits, plan, workspaces} — 크레딧 집계용
    account_transactions: Optional[list] = None  # PM: account transactions 원본(실제 차감액 매칭용). 선택.
    list_fetched: Optional[int] = None  # 차집합 전 generate list 원본 수 — 100-window gap 판정용

    @field_validator("workspace", mode="before")
    @classmethod
    def _lenient_workspace(cls, v):
        # 에이전트 push 는 워크스페이스 필드 하나가 깨져도 배치 전체를 422 로 거부하지 않는다
        # (규격 규칙① — 불완전 team 은 unknown 으로 축소 수용). UI 유래 모델은 엄격 유지.
        from .workspace_context import normalize_workspace_context

        return normalize_workspace_context(v)


class IngestMcpIn(BaseModel):
    """과거 백필 — MCP show_generations 원시 아이템 배열(100개 밖 이력). Claude 가 cursor 순회 POST.
    items 는 mcp_item_to_cli 로 CLI 형태 변환 후 /ingest 와 동일 코어로 적재."""

    items: list[dict] = Field(default_factory=list)
    workspace: WorkspaceContext = Field(default_factory=WorkspaceContext)
    account_status: Optional[dict] = None

    @field_validator("workspace", mode="before")
    @classmethod
    def _lenient_workspace(cls, v):
        # IngestIn 과 동일 — 백필 배치도 워크스페이스 필드로 전체 거부하지 않는다.
        from .workspace_context import normalize_workspace_context

        return normalize_workspace_context(v)


class AccountReportIn(BaseModel):
    """작업자 로컬 outbox가 공유 서버에 재시도하는 계정·거래 보고."""

    account_status: dict
    account_transactions: list[dict] = Field(default_factory=list)
    creator_uid: Optional[str] = None


class AccountReportOut(BaseModel):
    accepted: bool = True
    transactions_inserted: int = 0
    transactions_matched: int = 0


class IngestOut(BaseModel):
    inserted: int = 0
    updated: int = 0
    unchanged: int = 0
    skipped: int = 0  # 파싱 불가·중복 등 데이터 사유로 스테이징에서 걸러진 것
    errors: int = 0   # 업서트 중 예외로 반영 못 한 것(SAVEPOINT 롤백) — skipped 와 구분
    linked_uid: Optional[str] = None  # 이 계정에 연결된 힉스필드 생성자 uid
    # 크레딧 거래가 실제로 장부에 들어갔나. 에이전트는 이 값이 True 일 때만 수집 기준을 옮긴다 —
    # 200 만 보고 옮기면 서버가 삼킨 적재 실패 구간이 영영 다시 안 읽힌다(코덱스 P1).
    # None = 이 필드를 모르는 옛 서버(에이전트가 종전대로 판단한다).
    transactions_recorded: Optional[bool] = None


# ── 프로젝트 역할(복수, v02 RBAC PART 1) ──────────────────────────────────
class ProjectMemberOut(BaseModel):
    uid: str
    name: Optional[str] = None
    roles: list[str] = Field(default_factory=list)  # project_manager/supervisor/editor (복수)


class ProjectRolesIn(BaseModel):
    creator_uid: str
    project_roles: list[str] = Field(default_factory=list)  # 빈 리스트면 역할만 비움(멤버 유지)
    # 누른 순간 화면에 보이던 역할(null = 참여 안 함) — 지금 값과 다르면 409. 안 보내면(옛 앱) 대조하지 않으므로 생략과 null 을 가른다
    expected_roles: Optional[list[str]] = None


class ShareCommandIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation_id: str = Field(min_length=1, max_length=160, pattern=r"^[A-Za-z0-9:_-]+$")
    target_id: str = Field(min_length=1, max_length=240)
    workspace_scope: str = Field(min_length=1, max_length=240)
    workspace_id: str | None = None
    expected_revision: int = Field(ge=0, strict=True)
    db_generation: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    command_kind: Literal["publish_bundle", "publish", "unpublish", "finalize", "edit_finalize", "edit_release", "unfinalize", "final_review", "hold", "unhold"]
    parameters: dict[str, Any] = Field(default_factory=dict)

    def as_command(self) -> dict[str, Any]:
        # Keep legacy receipt hashes unchanged when the optional field is absent.
        return self.model_dump(exclude={"db_generation"} if self.db_generation is None else set())

    @model_validator(mode="after")
    def validate_parameters(self):
        allowed = {"publish_bundle": {"item", "provider", "final_project"}, "publish": {"visibility"}, "unfinalize": {"restore_held"}, "final_review": {"state"}}.get(self.command_kind, set())
        if self.command_kind in {"edit_finalize", "edit_release"}:
            allowed = {"project_id", "folder_path"}
            if self.command_kind == "edit_release":
                allowed.update({"replacement_id", "generation_id"})
                if not self.db_generation or any(not isinstance(self.parameters.get(k), str) or not self.parameters[k]
                                                 for k in ("replacement_id", "generation_id")):
                    raise ValueError("invalid edit replacement")
            project = self.parameters.get("project_id")
            folder = self.parameters.get("folder_path")
            if (not isinstance(project, str) or not project.strip() or not isinstance(folder, str)
                    or folder != folder.strip().strip("/")):
                raise ValueError("invalid edit scope")
        if self.command_kind == "publish_bundle" and not isinstance(self.parameters.get("item"), dict):
            raise ValueError("publish item required")
        if "final_project" in self.parameters and not isinstance(self.parameters["final_project"], str):  # 빈 글자 = 미분류
            raise ValueError("invalid final project")
        if set(self.parameters) - allowed:
            raise ValueError("unsupported command parameters")
        if self.command_kind == "final_review" and self.parameters.get("state") not in {"unshared", "shared", "held"}:
            raise ValueError("invalid review state")
        if "restore_held" in self.parameters and type(self.parameters["restore_held"]) is not bool:
            raise ValueError("restore_held must be boolean")
        if "visibility" in self.parameters and self.parameters["visibility"] != "team":
            raise ValueError("unsupported visibility")
        return self
