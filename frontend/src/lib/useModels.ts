// 모델/파라미터/비용 로직 — SpotlightPrompt 본문에서 그대로 추출한 커스텀 훅.
//  · 훅 호출 순서·effect deps 를 SpotlightPrompt 와 동일하게 유지(동작 100% 보존).
//  · 모델 로드 실패 시 주입받은 onError 로 보고(기존 setError 자리).
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { autoRatioForCost } from "./aspectAuto";
import { EMPTY_MODEL_SET, modelAllowed } from "./modelPolicyCore";
import type { CostEstimate, ModelInfo, ModelParam, ModelParamsOut } from "../types";
import { fetchModelCatalog } from "./modelCatalogCache";
import { normalizeSeedanceDraftParams } from "./seedanceDraft";
import { audioModelBlocked, audioParamsError, isTtsModel, isVideoVoiceModel, requiredVariantParam, variantChoiceMissing,
  type VideoCostContext } from "./spotlightPromptConfig";

// 노출 모델 화이트리스트(타입별, 표시 순서대로).
//  이미지: Nano Banana 2(nano_banana_flash) · Nano Banana 2.1(nano_banana_2_1, 2026-10-14 추가 — 첫 자리는 그대로 두어 기본 모델이 안 바뀐다) · Nano Banana 2 Lite(nano_banana_2_lite) · Nano Banana Pro(nano_banana_pro) · GPT Image 2.6(gpt_image_2_6)·2.6 Flare(gpt_image_2_6_flare)·2.5(gpt_image_2_5)·2(gpt_image_2) · Seedream 5.5(seedream_5_5)·5.0 Pro(seedream_v5_pro)·5.0 Flash(seedream_5_0_flash)·5.0 Lite(seedream_v5_lite)
//   ※ 2026-12-09 Nano Banana 3(nano_banana_3, CLI 1.2.2 카탈로그) 추가 — Jay "2와 3의 순서를 바꾸자" 로 **첫 자리 = 기본 이미지 모델**, 2 는 2.1 뒤.
//   ※ 2026-11-19 GPT 2.6 두 개·Seedream 네 개 추가(Jay). Seedream 5.0 Pro 는 부분 수정 기본 모델이기도 해서 `POLICY_EXEMPT_MODELS` 면제가 그대로다 —
//     그룹이 생성 창에서 막지 못하고(수정 결과 재생성·복구가 막히지 않게), 그룹 허용 선택 목록(CreditPlanFields)에서는 뺀다.
//  비디오: Seedance 2.5(seedance_2_5, duration 4~30s·오디오 생성 지원·480p/720p/1080p) · Seedance 2.0(seedance_2_0) · Seedance 2.0 Mini(seedance_2_0_mini, 저가·빠름·최대 720p)
//        · 2026-11-19 Jay 추가: Kling 4.0(kling4_0)·4.0 Flash(kling_4_0_flash) · Gemini Omni Flash 1.2(gemini_omni_flash_1_2) · Wan 3.0(wan3_0)·3.0 Prime(wan3_0_prime) · MiniMax H3(minimax_h3)·H3 Max(minimax_h3_max)
//        · 2026-11-27 Jay 추가: MAGI-2(magi_2, Sand AI — 1080p 하나·4~30초·소리, CLI 1.2.2 카탈로그)
//        · 2026-11-27 Jay: 계열 순서 = Seedance·MAGI·MiniMax·Kling·Google(Gemini)·Wan — 타일은 이 목록에 처음 나오는 계열 순서로 선다(첫 자리 Seedance 2.5 = 기본 모델 그대로)
//        · 2026-12-08 Jay 추가: Happy Wan(happy_wan)·Happy Wan Prime(happy_wan_prime, Falcon — 2~45초·소리·480p/720p/1080p, CLI 1.2.2 카탈로그) — Wan 과 따로 계열, 자리는 MAGI 오른쪽(Jay)
//        · 2026-12-15 Jay 추가: Kling 4.5 Preview(kling_4_5_preview — 3~45초·480p/1080p·시작/끝 프레임만·소리 없음, CLI 1.2.2 카탈로그) — Kling 계열 맨 앞
//        · 2026-12-16 Jay: Kling 계열을 Happy Wan 바로 다음으로 → 계열 순서 = Seedance·Happy Wan·Kling·MAGI·MiniMax·Google(Gemini)·Wan
//   ※ Gemini Omni Flash(gemini_omni)는 2026-09-15 노출 제외(Jay 요청). CLI 카탈로그엔 남아 있고 이 목록에서만 뺐다 —
//     이 모델로 만든 생성물은 0건이라 기존 카드 표시엔 영향 없다(DB 대조 확인).
// 각 모델의 옵션은 CLI 스키마(get_model_params)로 동적 렌더 — 모델마다 다른 파라미터 자동 반영.
// ※ CLI 업데이트로 Nano Banana Pro 코드가 nano_banana_2 → nano_banana_pro 로 개명됨(옛 코드는 CLI 목록에서 사라져 매칭 실패→드롭다운 누락이었음).
//   ai_stylist/skin_enhancer/shots 변형도 표시명은 "Nano Banana Pro"지만 프리셋 전용(프롬프트 없음)이라 일반 드롭다운엔 제외.
export const ALLOWED: Record<"image" | "video" | "audio", string[]> = {
  image: ["nano_banana_3", "nano_banana_2_1", "nano_banana_flash", "nano_banana_2_lite", "nano_banana_pro", "gpt_image_2_6", "gpt_image_2_6_flare", "gpt_image_2_5", "gpt_image_2", "seedream_5_5", "seedream_v5_pro", "seedream_5_0_flash", "seedream_v5_lite"],
  video: ["seedance_2_5", "seedance_2_0", "seedance_2_0_mini", "happy_wan", "happy_wan_prime", "kling_4_5_preview", "kling4_0", "kling_4_0_flash", "magi_2", "minimax_h3", "minimax_h3_max", "gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime"],
  audio: ["seed_audio", "elevenlabs_v4", "elevenlabs_v4_turbo", "text2speech_v2", "qwen_audio_tts"],
};

/** 모델 키로 이미지/영상을 판정한다 — **한쪽 목록에만** 속할 때만 확정한다.
 *
 * ★왜(2026-09-13): 씬의 모델 노드를 열면 저장된 `type` 이 없거나 틀릴 수 있다. 그때 훅의
 *  기본 타입(image)이 남으면, 아래 자동 선택이 "이 타입의 모델이 아니다" 라며 **영상 모델을
 *  첫 이미지 모델로 갈아치운다**(코덱스가 실제 화면에서 재현: seedance_2_0_mini → Nano Banana 2).
 *  모델 키가 곧 타입의 근거이므로, 저장값보다 **모델을 먼저** 믿는다.
 * ★양쪽에 없거나(옛 키·개명) 양쪽에 다 있으면 **확정하지 않는다** — 억지로 image 로 떨어뜨리면
 *  같은 사고가 난다. 호출측이 저장값·사용자 선택으로 메운다.
 */
export function inferModelType(model: string | null | undefined): "image" | "video" | "audio" | undefined {
  if (model && (ALLOWED.audio.includes(model) || isVideoVoiceModel(model))) return "audio";
  if (!model) return undefined;
  const isImage = ALLOWED.image.includes(model);
  const isVideo = ALLOWED.video.includes(model);
  if (isImage === isVideo) return undefined; // 둘 다거나 둘 다 아니면 모른다
  return isImage ? "image" : "video";
}

// 생성 카드 모델 라벨 — raw job_set_type 휴머나이즈가 CLI 카탈로그 표시명과 어긋나는 모델을
// 카탈로그 이름으로 교정한다. 힉스필드는 nano_banana_flash 를 "Nano Banana 2", nano_banana_pro 를
// "Nano Banana Pro" 로 부른다(혼동 주의) — 휴머나이즈하면 "Nano Banana Flash"/"Nano Banana Pro"로
// 어긋나 카드와 선택 드롭다운이 달라 보인다. 이 맵은 lib/modelCatalog 의 폴백으로 쓰인다
// (우선순위: CLI 카탈로그 display_name > 이 교정맵 > 휴머나이즈). 모든 화면이 modelCatalog 로 일원화.
export const MODEL_DISPLAY_NAMES: Record<string, string> = {
  seed_audio: "Seed Audio 1.0",
  elevenlabs_v4: "ElevenLabs v4",
  elevenlabs_v4_turbo: "ElevenLabs v4 Turbo",
  qwen_audio_tts: "Qwen Audio 3.0 TTS",
  voice_change: "Voice Change",
  dubbing: "Translate",
  nano_banana_flash: "Nano Banana 2",
  nano_banana_2_1: "Nano Banana 2.1",
  nano_banana_3: "Nano Banana 3",
  nano_banana_2_lite: "Nano Banana 2 Lite",
  nano_banana_pro: "Nano Banana Pro",
  nano_banana_2: "Nano Banana Pro", // 레거시(개명 전 코드)로 만든 과거 카드 표시용 — CLI 목록엔 더 없음
  nano_banana: "Nano Banana",
  gpt_image_2_5: "GPT Image 2.5", // 휴머나이즈는 "Gpt Image 2 5"(소문자 pt·마침표 소실)라 표기 교정
  gpt_image_2: "GPT Image 2", // 휴머나이즈는 "Gpt Image 2"(소문자 pt)라 표기 교정
  seedream_v5_pro: "Seedream 5.0 Pro",
  gpt_image_2_6: "GPT Image 2.6",
  gpt_image_2_6_flare: "GPT Image 2.6 Flare",
  seedream_5_5: "Seedream 5.5",
  seedream_5_0_flash: "Seedream 5.0 Flash",
  seedream_v5_lite: "Seedream 5.0 Lite",
  seedance_2_5: "Seedance 2.5",
  seedance_2_0: "Seedance 2.0",
  seedance_2_0_mini: "Seedance 2.0 Mini",
  kling_4_5_preview: "Kling 4.5 Preview",
  kling4_0: "Kling 4.0",
  kling_4_0_flash: "Kling 4.0 Flash",
  gemini_omni_flash_1_2: "Gemini Omni Flash 1.2",
  wan3_0: "Wan 3.0",
  wan3_0_prime: "Wan 3.0 Prime",
  minimax_h3: "MiniMax H3",
  minimax_h3_max: "MiniMax H3 Max",
  magi_2: "MAGI-2",
  happy_wan: "Happy Wan",
  happy_wan_prime: "Happy Wan Prime",
};
// 동적 옵션에서 제외(프롬프트·미디어·내부용)
//  · batch_size: "한 번에 N장"은 앱 레벨 count(1/4)로 일원화 → UI 에서 숨김(중복·곱셈 함정 제거).
//    숨기면 init/카드복원/body 어디서도 안 실리고 CLI 기본값(1)로 처리된다(gpt_image_2 default=1).
//    ※ 한 generation = asset 1개 파이프라인이라 batch_size>1 은 첫 장만 남고 나머지는 버려짐 — count 로만 N장.
// CLI 1.x 는 seedance 의 옛 단일 `medias` 를 역할별 참조 param(image/video/audio_references,
// start/end_image)으로 쪼개 model 스키마에 노출한다. 이들은 '참조 픽커'가 담당하는 미디어라
// 옵션(스칼라) UI 에 뜨면 안 된다 — 안 숨기면 정체불명 텍스트칸으로 렌더돼 오입력 함정이 된다.
// (generate_audio 는 boolean 토글로 정상 노출 — 숨기지 않는다.)
// is_inpaint/mask: 힉스필드 미문서·미사용 파라미터(2026-09-01 실측 — 웹 편집기도 안 쓴다).
// 노출하면 효과 없는 옵션이 떠서 혼란만 준다.
export const HIDDEN_PARAMS = new Set([
  "prompt", "dialogue", "medias", "input_images", "folder_id", "batch_size",
  "image_references", "video_references", "audio_references", "start_image", "end_image",
  "video", "ref_image", "input_video",
  "is_inpaint", "mask", "draft", "draft_job_id", "draft_upscale_model", // Draft 완성용 내부 칸(Kling 4.5 Preview) — 첫 값이 자동으로 실리지 않게
]);

// 모델별 숨김 파라미터 — 그 모델에서만 칸을 보이지 않는다(2026-11-19 R&D 제이/101 실측).
//  · seedream_v5_pro: width·height 를 주면 **생성 실패**(768×512), remove_bg=true 는 전송돼도 **배경이 안 지워진다**(효과 없는 칸).
//  · seedream_5_0_flash: width·height 는 **무시**된다(비율·해상도가 크기를 정한다 — 768×512 요청이 1248×832 로 나옴).
//  · gpt_image_2_6(·flare): size 는 형식·효과를 확인하지 못했다(자유 글자 칸) — 잘못 넣으면 거절된다.
// 값 없는 기본이라 평소엔 안 실리고, 옛 카드·복원값으로 되살아오는 것은 correctedOptions 가 걷어 낸다.
export const MODEL_HIDDEN_PARAMS: Record<string, ReadonlySet<string>> = {
  seedream_v5_pro: new Set(["width", "height", "remove_bg"]),
  seedream_5_0_flash: new Set(["width", "height"]),
  gpt_image_2_6: new Set(["size"]),
  gpt_image_2_6_flare: new Set(["size"]),
  // Kling 4.0 계열 kling_element_ids 는 '요소 ID 목록'이라 글자 칸으로 넣을 수 없다(넣으면 문자열로 가서 거절) — 요소 고르기가 생길 때까지 숨긴다.
  kling4_0: new Set(["kling_element_ids"]),
  kling_4_0_flash: new Set(["kling_element_ids"]),
};
export const isModelHiddenParam = (model: string, name: string): boolean => MODEL_HIDDEN_PARAMS[model]?.has(name) === true;

// GPT Image 2.6 은 GIF 로 만들면 해상도 값과 상관없이 **288×288** 이 나온다(2026-11-19 R&D 실측 — 1k 요청이 288×288 GIF).
//  그래서 GIF 일 때 해상도 칸을 이 크기로 바꿔 보이고 잠근다(Jay 1-A 안). 옵션값(resolution)은 그대로 둔다 — png 로 돌아오면 고르던 값이 살아 있다.
// SVG + 참조 이미지 판정은 가벼운 따로 모듈(svgReference)에 있다 — 씬 보드도 쓰는데 이 파일은 무겁다. 기존 import 자리를 위해 다시 내보낸다.
export { SVG_REF_MESSAGE, isSvgWithReferences, withSvgReferenceConstraint } from "./svgReference";

export const GIF_FIXED_SIZE_LABEL = "288×288";
const GIF_FIXED_SIZE_MODELS: ReadonlySet<string> = new Set(["gpt_image_2_6", "gpt_image_2_6_flare"]);
export const isGifFixedSize = (model: string, optionValues: Record<string, string | number | boolean>): boolean =>
  GIF_FIXED_SIZE_MODELS.has(model) && optionValues.output_format === "gif";

// 외부에서 들어오는 옵션 덩어리(씬 카드 저장분·initial.params 등)에서 숨김 파라미터 제거 —
// setOptionValues/pending 경로로 숨김 키가 되살아나 요청 body 에 실리는 것을 막는다(코덱스).
export function stripHiddenParams<T>(opts: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(opts)) {
    if (!HIDDEN_PARAMS.has(k)) out[k] = v;
  }
  return out;
}

// 기본값 오버라이드 — 모델 스키마 기본값 대신 우리가 쓸 기본값.
//  · bitrate_mode: 힉스필드 네이티브 UI 와 동일하게 'high' 를 기본으로(high 가 standard 와 크레딧
//    동일 → 화질만 올라가는 '공짜' 개선). 해당 enum 에 그 값이 있을 때만 적용(타 모델 안전).
//    2026-09-15 재실측(generate cost): seedance_2_5 32.5=32.5 · seedance_2_0 22.5=22.5 ·
//    seedance_2_0_mini 12.5=12.5 · ad_multiplier 32.5=32.5 — 넷 다 여전히 동일.
//    ★위 MODEL_CONSTRAINTS 의 '가격이 같다고 숨기지 말라' 와 혼동 금지(2026-09-15 Jay 결정):
//      값이 같다고 **선택지를 뺏는 것**은 금지. 값이 같을 때 **유리한 쪽을 기본으로 골라주는 것**은 유지 —
//      사용자가 언제든 바꿀 수 있으므로 선택을 뺏지 않는다. 가격이 갈리면 이 기본값을 다시 판단할 것.
//  · duration: 비디오 기본 길이를 4s 로(스키마/CLI 기본 5s 대신 — 최소·최저 크레딧). duration 파라미터를
//    가진 비디오 모델(seedance_2_0·seedance_2_0_mini, 모두 min 4s)에 적용된다. enum 없는 수치.
export const DEFAULT_OVERRIDE: Record<string, string> = { bitrate_mode: "high", duration: "4" };
export const MODEL_DEFAULT_OVERRIDE: Record<string, Record<string, string>> = {
  seedance_2_5: { mode: "omni_reference" },
  // 새로 고를 때의 엔진 — 모델 줄의 첫 줄과 같은 값을 옵션값에도 명시한다(CLI enum 순서에 기대지 않게 — Codex A5).
  text2speech_v2: { variant: "elevenlabs" },
  // MiniMax H3 Max 는 5초가 최소다(4초는 거부 — 2026-11-19 R&D 견적). 공통 기본 4초를 쓰면 처음부터 견적·제출이 안 된다.
  minimax_h3_max: { duration: "5" },
  // MiniMax H3 는 4초가 견적엔 통과하지만 **실제 생성이 세 번 모두 실패**했다(2K, 2026-11-19 R&D) — 5초는 정상. 기본을 5초로.
  minimax_h3: { duration: "5" },
};

// 기본값이 없는(null) 선택지를 enum 첫 값으로 채우지 않는 칸 — 고르기 전엔 보내지 않아 힉스필드 기본을 쓴다(고급 창에 'Default').
//  · Kling 4.5 Preview prompt_mode(director·precision): CLI 기본 null, 공식 설명 없음 · 2026-12-15 견적은 두 값·없음 모두 같은 값.
const NULL_DEFAULT_PARAMS: Record<string, ReadonlySet<string>> = { kling_4_5_preview: new Set(["prompt_mode"]) };
export const keepsNullDefault = (model: string, name: string): boolean => NULL_DEFAULT_PARAMS[model]?.has(name) === true;

// 파라미터의 '실효 기본값' — 오버라이드(enum 에 존재할 때) > 스키마 default > enum 첫값.
export function effectiveDefault(p: {
  name: string;
  default?: unknown;
  enum?: string[] | null;
}, model = ""): string | number | undefined {
  const ov = MODEL_DEFAULT_OVERRIDE[model]?.[p.name] ?? DEFAULT_OVERRIDE[p.name];
  if (ov != null && (!p.enum?.length || p.enum.includes(ov))) return ov;
  if (p.default != null) return p.default as string | number;
  if (isTtsModel(model) || keepsNullDefault(model, p.name)) return undefined;
  if (p.enum?.length) return p.enum[0];
  return undefined;
}

// ── 모델별 파라미터 조합 제약 ──────────────────────────────────────────────
// 힉스필드가 **명시적으로 거부**하는 조합만 UI 에서 막는다. 막지 않으면 사용자가 제출에서 실패한다.
//  예) seedance_2_0 mode=fast + 1080p → CLI 가 거부(2026-09-15 실측):
//      "mode 'fast' supports only 480p/720p; use mode 'std' for 1080p/4k"
// ★금지(2026-09-15 Jay 결정): **견적 크레딧이 같다**는 이유로 옵션을 숨기지 않는다.
//   값이 같아도 실제 결과물은 다를 수 있고, 같은지 확인하려면 실제 생성=과금이 필요하다.
//   그 근거로 gpt_image_2 의 quality=low → resolution 1k 제한을 제거했다(low 는 1k·2k 가 0.5 로
//   같지만 4k 는 0.75 로 다르다 — 값이 같다는 것만으로 무효라고 단정할 수 없다).
//  규칙: whenParam==whenEquals 이면 param 의 허용값을 allow 로 제한. 동일 param 다중 규칙은 교집합.
export type ParamConstraint = {
  whenParam: string;
  whenEquals: string;
  /** true 면 조건과 상관없이 늘 적용(whenParam·whenEquals 는 무시) — 값 하나가 늘 못 쓰일 때. */
  always?: boolean;
  param: string;
  allow: string[];
  note: string;
};
const KLING_TEXT_FIXED_RATIO: ParamConstraint = {
  whenParam: "mode",
  whenEquals: "text-to-video",
  param: "aspect_ratio",
  allow: ["21:9", "16:9", "9:16", "1:1"],
  note: "글만으로 영상을 만들 때는 비율을 정해야 합니다 (auto 는 그림·영상을 넣는 모드에서만).",
};
// 참조(시작·끝 이미지 칸 없음)로만 이미지를 받으니 시작 이미지 모드는 못 쓴다 — Flash·Gemini 는 image-to-video 에 --start-image 가 필요해 거절된다(2026-11-19 generate cost).
// 그림을 넣으면 제출 직전에 에이전트가 reference-to-video 로, 안 넣으면 text-to-video 로 맞춘다(agent_push._reference_mode_for_refs).
const NO_START_IMAGE_MODE: ParamConstraint = {
  whenParam: "mode", whenEquals: "", always: true,
  param: "mode",
  allow: ["text-to-video", "reference-to-video", "video-edit", "edit", "extend"],
  note: "시작 이미지 칸이 없어 쓸 수 없습니다. 그림을 넣으면 자동으로 참조 모드로 만들어집니다.",
};
const GPT_JPEG_NO_TRANSPARENT: ParamConstraint = {
  whenParam: "output_format",
  whenEquals: "jpeg",
  param: "background",
  allow: ["auto", "opaque"],
  note: "jpeg 는 투명 배경을 담을 수 없습니다 (투명은 png·webp·gif 에서).",
};
// Nano Banana 3 — 투명은 png·webp 만(CLI 규칙, 2026-12-09 model get). svg 는 연다(Jay 12-09): 카드는 힉스필드 webp 썸네일,
//  크게 보기는 힉스필드 주소를 <img> 로 보인다 — 어셋 복사·리졸브 보내기는 svg 를 아직 못 한다.
const NB3_JPG_NO_TRANSPARENT: ParamConstraint = {
  whenParam: "output_format",
  whenEquals: "jpg",
  param: "background",
  allow: ["auto", "opaque"],
  note: "jpg 는 투명 배경을 담을 수 없습니다 (투명은 png·webp 에서).",
};
const NB3_SVG_NO_TRANSPARENT: ParamConstraint = {
  whenParam: "output_format",
  whenEquals: "svg",
  param: "background",
  allow: ["auto", "opaque"],
  note: "svg 는 투명 배경을 고를 수 없습니다 (투명은 png·webp 에서).",
};
export const MODEL_CONSTRAINTS: Record<string, ParamConstraint[]> = {
  seedance_2_0: [
    {
      whenParam: "mode",
      whenEquals: "fast",
      param: "resolution",
      allow: ["480p", "720p"],
      note: "Fast 모드는 720p 초과 해상도(1080p·4k)를 지원하지 않습니다 (최대 720p).",
    },
  ],
  // Kling 4.0 계열 — 글→영상은 비율을 고정해야 한다("Text-to-video requires a fixed aspect ratio", R&D 견적에서 auto 는 거부 확인).
  kling4_0: [KLING_TEXT_FIXED_RATIO, NO_START_IMAGE_MODE],
  kling_4_0_flash: [KLING_TEXT_FIXED_RATIO, NO_START_IMAGE_MODE],
  gemini_omni_flash_1_2: [NO_START_IMAGE_MODE],
  // GPT Image 2.6 — jpeg 는 투명을 못 담는다: jpeg+transparent 는 힉스필드에서 **사유 없이 실패**했다(2026-11-19 R&D 시험, png·webp·gif 는 정상).
  gpt_image_2_6: [GPT_JPEG_NO_TRANSPARENT],
  gpt_image_2_6_flare: [GPT_JPEG_NO_TRANSPARENT],
  nano_banana_3: [NB3_JPG_NO_TRANSPARENT, NB3_SVG_NO_TRANSPARENT],
};

// ── 조건부 파라미터 게이트 ────────────────────────────────────────────────
// "특정 값 조합에서만 허용되는 파라미터" — 스키마(model get)엔 표현이 없고 CLI 가 제출 시
// 명시 거부한다. 조건이 깨지면 UI 에서 숨기고 제출 본문에서도 제외해야 생성이 안 깨진다.
//  예) seedance_2_5.extension_mode: mode=video_extension 에서만 허용 — 실측(generate cost):
//      다른 모드에 실으면 "'extension_mode' is only allowed for mode 'video_extension'" 거부.
//      기본값 규칙(enum 첫값)이 backward 를 자동 선택해 모든 생성이 실패하던 버그의 원인.
export const PARAM_GATES: Record<string, Record<string, { whenParam: string; whenIn: string[] }>> = {
  seedance_2_5: {
    extension_mode: { whenParam: "mode", whenIn: ["video_extension"] },
  },
  // GPT Image 2.6 — 프레임 옵션은 GIF 출력에서만(CLI 규칙 "Frame parameters are only supported for GIF output", 2026-11-19 스키마·R&D 시험).
  gpt_image_2_6: {
    frame_count: { whenParam: "output_format", whenIn: ["gif"] },
    frame_duration_ms: { whenParam: "output_format", whenIn: ["gif"] },
  },
  gpt_image_2_6_flare: {
    frame_count: { whenParam: "output_format", whenIn: ["gif"] },
    frame_duration_ms: { whenParam: "output_format", whenIn: ["gif"] },
  },
};

// 이 파라미터가 현재 옵션 조합에서 허용되는가 — 게이트 없는 파라미터는 항상 허용.
export function paramGateAllows(
  model: string,
  name: string,
  optionValues: Record<string, string | number | boolean>,
): boolean {
  const gate = PARAM_GATES[model]?.[name];
  if (!gate) return true;
  return gate.whenIn.includes(String(optionValues[gate.whenParam] ?? ""));
}

// 정수 파라미터의 허용 범위 — CLI 가 강제하지만 스키마(model get)엔 min/max 가 없는 것.
//  (duration 은 슬라이더 전용 DURATION_RANGE 가 따로 처리 — 여기엔 두지 않는다.)
//  Set 창은 범위를 아는 숫자 옵션을 끌기 막대로 보인다(Jay 2026-10-28). CLI 스키마·견적(generate cost)은 범위를 안 알려 줘
//  공급자 문서 값을 쓴다 — Seed Audio 1.0(AIML API 문서), Qwen TTS 속도·음높이(Alibaba Model Studio)·볼륨(기본 50, 0~100).
export const NUMERIC_RANGE: Record<string, Record<string, { min: number; max: number }>> = {
  seed_audio: { speech_rate: { min: -50, max: 100 }, pitch_rate: { min: -12, max: 12 }, loudness_rate: { min: -50, max: 100 } },
  qwen_audio_tts: { speech_rate: { min: 0.5, max: 2 }, pitch_rate: { min: 0.5, max: 2 }, volume: { min: 0, max: 100 } },
};
export function numericRange(
  model: string,
  name: string,
): { min: number; max: number } | null {
  return NUMERIC_RANGE[model]?.[name] || null;
}

/** 받아 둔 옵션을 지금 칩으로 그려도 되는가 — 탭을 바꾼 첫 그림(모델이 아직 옛 탭 것)과 새 모델의 옵션을 받는 동안은 아니다.
 *  그때 옛 칩이 새 탭 단추와 함께 그려져 아래 줄이 두 줄로 접혔다 펴지며 창이 튀었다(Jay 2026-10-28). */
export function optionsMatchModel(type: "image" | "video" | "audio", model: string, paramsModel: string): boolean {
  return paramsModel === model && !(Object.keys(ALLOWED) as (keyof typeof ALLOWED)[]).some((t) => t !== type && ALLOWED[t].includes(model));
}

// 현재 옵션값에서 활성화된 제약 → { param: { allow:Set<string>, note } }. 동일 param 은 교집합.
export function activeConstraints(
  model: string,
  optionValues: Record<string, string | number | boolean>,
): Record<string, { allow: Set<string>; note: string }> {
  const out: Record<string, { allow: Set<string>; note: string }> = {};
  for (const c of MODEL_CONSTRAINTS[model] || []) {
    if (!c.always && String(optionValues[c.whenParam] ?? "") !== c.whenEquals) continue;
    const ex = out[c.param];
    if (ex) {
      ex.allow = new Set([...ex.allow].filter((v) => c.allow.includes(v)));
      ex.note = ex.note ? ex.note + " " + c.note : c.note;
    } else {
      out[c.param] = { allow: new Set(c.allow), note: c.note };
    }
  }
  return out;
}

// 모델 파라미터의 실효 기본값으로 초기 옵션 객체 구성(숨김 파라미터 제외).
//  apply()(모델 선택 시 초기화)와 프리페치(첫 토글 비용 예열)에서 공용 — 둘이 같은 키를 내도록 일원화.
export function defaultOptions(
  params: ModelParam[],
  model = "",
): Record<string, string | number | boolean> {
  const init: Record<string, string | number | boolean> = {};
  for (const p of params) {
    if (HIDDEN_PARAMS.has(p.name) || isModelHiddenParam(model, p.name)) continue;
    const dv = effectiveDefault(p, model); // 공통·모델별 오버라이드 반영
    if (dv != null) init[p.name] = dv;
  }
  // 기본값 조합에서 게이트 조건이 깨진 파라미터는 처음부터 싣지 않는다
  // (예: mode 기본 t2v 인데 extension_mode=backward 가 자동 세팅되는 것 방지).
  for (const [pname, gate] of Object.entries(PARAM_GATES[model] || {})) {
    if (!gate.whenIn.includes(String(init[gate.whenParam] ?? ""))) delete init[pname];
  }
  return init;
}

// 저장된 옵션(모델 카드 등)을 하단 바에 적용할 때 — 통째로 바꿔치기하지 않고 실효 기본값 위에 얹는다.
//  힉스필드 잡 기록엔 mode 가 없어 옛 생성물에서 복사한 설정은 mode 가 빈다(2026-09-09). 통째로 바꾸면 화면은
//  기본값(omni_reference)이 켜진 것처럼 보이는데 실제 전송값은 비어 CLI 기본 t2v 로 제출되던 불일치를 막는다.
//  모델 카드 편집창(pendingOpts → {...init, ...opts})과 같은 규칙.
export function withEffectiveDefaults(
  params: ModelParam[],
  model: string,
  saved: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const merged = { ...defaultOptions(params, model), ...saved };
  // 꼭 골라야 하는 엔진이 복원값에 없으면 기본값으로 메우지 않는다 — 고를 때까지 제출·씬 저장이 막힌다(Codex B1).
  const required = requiredVariantParam(model);
  if (required && (saved[required] == null || saved[required] === "")) merged[required] = "";
  return merged;
}

// 옵션값에 모델 제약을 1회 적용해 보정된 새 객체를 반환(변경 없으면 입력 ref 그대로).
//  ① enum 조합 제약 위반 → 허용값으로 스냅  ② 정수 범위 밖 → 클램프. 멱등.
//  보정 effect 와 프리페치(정착 기본값 산출)가 동일 로직을 쓰도록 추출 — 키 불일치 방지.
export function correctedOptions(
  model: string,
  params: ModelParam[],
  optionValues: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const constraints = activeConstraints(model, optionValues);
  let next: Record<string, string | number | boolean> | null = null;
  // ⓪ 모델별 숨김 파라미터 — 옛 카드·복원값으로 되살아온 값은 걷어 낸다(CLI 가 거부하거나 효과가 없다)
  for (const name of MODEL_HIDDEN_PARAMS[model] ?? []) {
    if (name in optionValues) {
      next ||= { ...optionValues };
      delete next[name];
    }
  }
  // ① enum 조합 제약 → 금지값이면 허용값으로 스냅
  for (const [pname, c] of Object.entries(constraints)) {
    const cur = String(optionValues[pname] ?? "");
    if (cur && !c.allow.has(cur)) {
      const p = params.find((x) => x.name === pname);
      const ordered = (p?.enum || []).filter((v) => c.allow.has(v));
      const snap = ordered.length ? ordered[ordered.length - 1] : [...c.allow][0];
      if (snap != null) (next ||= { ...optionValues })[pname] = snap;
    }
  }
  // ② 정수 범위 제약 → 범위 밖이면 클램프
  for (const [pname, rg] of Object.entries(NUMERIC_RANGE[model] || {})) {
    const v = optionValues[pname];
    if (v === undefined || v === "") continue;
    const n = Number(v);
    if (Number.isNaN(n)) continue;
    const cl = Math.min(rg.max, Math.max(rg.min, n));
    if (cl !== n) (next ||= { ...optionValues })[pname] = cl;
  }
  // ③ 조건부 게이트 — 조건이 깨진 파라미터는 제거(CLI 가 거부), 조건이 성립했는데 값이
  //    없으면 실효 기본값을 채운다(모드 전환으로 다시 나타날 때 빈 값 방지). 멱등.
  for (const [pname, gate] of Object.entries(PARAM_GATES[model] || {})) {
    const base = next ?? optionValues;
    const ok = gate.whenIn.includes(String(base[gate.whenParam] ?? ""));
    if (!ok && pname in base) {
      next ||= { ...optionValues };
      delete next[pname];
    } else if (ok && base[pname] == null) {
      const p = params.find((x) => x.name === pname);
      const dv = p ? effectiveDefault(p, model) : undefined;
      if (dv != null) (next ||= { ...optionValues })[pname] = dv;
    }
  }
  return next ?? optionValues;
}

// cost 캐시 키 — model + 정렬된 옵션값. prompt 는 비용에 무관(현재 호출도 prompt 미전달)하므로 제외.
export function costKey(
  model: string,
  opts: Record<string, unknown>,
): string {
  const norm = Object.keys(opts)
    .sort()
    .map((k) => k + "=" + String(opts[k]))
    .join("&");
  return model + "|" + norm;
}

// ── 모델 파라미터·비용 캐시(모듈 스코프) ──────────────────────────────────
// 훅 인스턴스(ref)에 두면 모델 모달을 닫았다 열 때마다(=리마운트) 같은 17~18건을 다시 받는다.
// 모듈 스코프면 창이 살아 있는 동안 한 번만 받는다. ★계정 전환은 useHubAuth 가 location.reload()
// 하므로(계정 email 변경·프록시 연결·범위 변경 모두) 이 캐시가 다른 계정으로 새지 않는다.
const paramsCache = new Map<string, ModelParamsOut>(); // 완료된 결과 — 동기 적중(토글 딜레이 0)
const paramsInflight = new Map<string, Promise<ModelParamsOut>>(); // 진행 중 요청 — 중복 요청 흡수
const costCache = new Map<string, CostEstimate>();
const costInflight = new Map<string, Promise<CostEstimate>>();
const warmQueue = new Map<string, () => Promise<void>>();
const warming = new Set<string>();
function drainWarmups(): void {
  while (warming.size < 2 && warmQueue.size) {
    const [model, run] = warmQueue.entries().next().value!;
    warmQueue.delete(model);
    warming.add(model);
    void run().catch(() => {}).finally(() => { warming.delete(model); drainWarmups(); });
  }
}
const PARAMS_TTL_SECONDS = 3600;
const COST_TTL_SECONDS = 12 * 3600;
// 구 서버의 메타데이터 없는 응답은 수신 시각으로 재조회만 예약하고, 서버 저장시각을 만들지 않는다.
const legacyReceivedAt = new WeakMap<object, number>();
function cacheFresh(value: { saved_at?: number; stale?: boolean }, ttl: number): boolean {
  const timestamp = value.saved_at ?? legacyReceivedAt.get(value);
  return value.stale !== true && timestamp !== undefined &&
    Number.isFinite(timestamp) && Date.now() / 1000 - timestamp < ttl;
}

function olderThan(value: { saved_at?: number }, previous?: { saved_at?: number }): boolean {
  return previous?.saved_at !== undefined &&
    (value.saved_at === undefined || value.saved_at < previous.saved_at);
}
// 모델별 잇단 실패 수·마지막 실패 시각 — **자동 예열만** 이만큼 기다린다(1초에서 두 배씩, 최대 1분 — modelCatalog 와 같다).
//  CLI 가 깨진 PC 에서 서버는 실패를 캐시하지 않아, 창을 열 때마다 허용 모델 수만큼 CLI 를 다시 띄웠다(81회차 S-1). 실제 선택의 조회는 막지 않는다.
const paramsFailures = new Map<string, { count: number; at: number }>();
const noteParamsFailure = (model: string) =>
  paramsFailures.set(model, { count: (paramsFailures.get(model)?.count ?? 0) + 1, at: Date.now() });
function warmDue(model: string): boolean {
  const f = paramsFailures.get(model);
  return !f || Date.now() - f.at >= Math.min(60_000, 1000 * 2 ** (f.count - 1));
}

// 같은 모델 요청이 겹치면 하나로 합친다(모달과 프리페치가 동시에 부르는 경우).
function loadModelParams(model: string, fresh = false): Promise<ModelParamsOut> {
  const done = paramsCache.get(model);
  if (done && cacheFresh(done, PARAMS_TTL_SECONDS)) return Promise.resolve(done);
  const key = `${model}:${fresh}`;
  const flying = paramsInflight.get(`${model}:true`) ?? paramsInflight.get(key);
  if (flying) return flying;
  const p = (fresh ? api.modelParams(model, true) : api.modelParams(model))
    .then((r) => {
      // 빈 스키마는 서버의 폴백(CLI 출력 이상 — 서버도 캐시 안 함)이다 — 성공으로 저장하지 않는다
      if (r.params.length > 0) {
        if (r.saved_at === undefined) legacyReceivedAt.set(r, Date.now() / 1000);
        if (!olderThan(r, paramsCache.get(model))) paramsCache.set(model, r);
        paramsFailures.delete(model);
      } else noteParamsFailure(model);
      paramsInflight.delete(key);
      return r.params.length ? paramsCache.get(model)! : r;
    })
    .catch((e) => {
      paramsInflight.delete(key); // 실패는 캐시하지 않는다 — 다음 시도에 재요청
      noteParamsFailure(model);
      throw e;
    });
  paramsInflight.set(key, p);
  return p;
}

// 캐시 삽입 공통 관문 — 크기 상한(장기 세션 무한 누적 방지). 넘으면 통째 리셋(재조회 싼 캐시라 LRU 불필요).
//  ★모든 삽입은 이 함수로 — 경로별로 직접 대입하면 상한이 절반만 작동한다(코덱스 리뷰).
function putCost(key: string, value: CostEstimate): CostEstimate {
  const previous = costCache.get(key);
  if (olderThan(value, previous)) return previous!;
  if (costCache.size >= 500) costCache.clear();
  if (value.saved_at === undefined) legacyReceivedAt.set(value, Date.now() / 1000);
  costCache.set(key, value);
  return value;
}

function loadCost(
  key: string, model: string, opts: Record<string, unknown>, fresh = false, prompt = "", videoRef = "",
): Promise<CostEstimate> {
  const cached = costCache.get(key);
  if (cached && cacheFresh(cached, COST_TTL_SECONDS)) return Promise.resolve(cached);
  const requestKey = `${key}:${fresh}`;
  const flying = costInflight.get(`${key}:true`) ?? costInflight.get(requestKey);
  if (flying) return flying;
  const request = (videoRef ? api.estimateCost(model, opts, prompt, fresh, videoRef)
    : fresh ? api.estimateCost(model, opts, prompt, true) : prompt ? api.estimateCost(model, opts, prompt) : api.estimateCost(model, opts))
    .then((value) => {
      if (!Number.isFinite(value.credits) || value.credits < 0) throw new Error("견적 금액을 확인할 수 없습니다.");
      return putCost(key, value);
    }).finally(() => costInflight.delete(requestKey));
  costInflight.set(requestKey, request);
  return request;
}

// 편집 창도 생성창과 같은 12시간 캐시와 단일 조회를 사용한다. videoRef(영상 수정의 고칠 영상)마다 값이 달라 키에 넣는다.
export function sharedCostEstimate(model: string, opts: Record<string, unknown>, prompt = "", fresh = false, videoRef = "") {
  return loadCost(`${costKey(model, opts)}:${prompt}${videoRef ? `:${videoRef}` : ""}`, model, opts, fresh, prompt, videoRef);
}

function invalidSelection(params: ModelParam[], values: Record<string, string | number | boolean>): boolean {
  return Object.entries(values).some(([key, value]) => {
    if (HIDDEN_PARAMS.has(key)) return false;
    const param = params.find((p) => p.name === key);
    if (!param || !!param.enum?.length && !param.enum.includes(String(value))) return true;
    if (value === "") return false;
    const type = param.type.replace(/\|null$/, "");
    if (type === "boolean") return typeof value !== "boolean" && value !== "true" && value !== "false";
    if (type === "integer" || type === "number") {
      const number = Number(value);
      return !Number.isFinite(number) || type === "integer" && !Number.isInteger(number);
    }
    return false;
  }) || params.some((p) => !HIDDEN_PARAMS.has(p.name) && p.required &&
    (values[p.name] === undefined || values[p.name] === ""));
}

export function useModels(
  onError: (msg: string) => void,
  // 그룹별 사용 모델 정책(modelPolicy). allowed 가 **비어 있으면 제한 없음**(전부 사용). ready=첫 조회가 끝남
  // (워밍 프리페치를 그 뒤로 미룬다).
  policy?: {
    allowed: ReadonlySet<string>;
    ready: boolean;
    // ★복원값은 **초기 상태**로 받는다(2026-09-13). effect 로 나중에 넣으면 카탈로그 도착과 경쟁한다 —
    //  `setModel` 이 `explicitRef` 를 동기로 바꾸는 동안 `model` 상태는 아직 낡아 있어서,
    //  그 틈에 도는 자동 선택이 낡은 값으로 판단해 **복원한 모델을 덮었다**(실측 로그로 확인).
    //  마운트 때 이미 올바른 값이면 그 틈이 아예 없다. 안 넘기면 종전과 똑같다.
    initialType?: "image" | "video" | "audio";
    initialModel?: string;
    initialOpts?: Record<string, string | number | boolean>;
    costPrompt?: string;
    /** 보이스 체인지·번역의 견적 문맥(실제 입력 영상의 길이). 없으면 견적을 묻지 않는다(기본 길이를 만들지 않는다). */
    costContext?: VideoCostContext | null;
    costEnabled?: boolean;
  },
) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [type, setType] = useState<"image" | "video" | "audio">(policy?.initialType ?? "image");
  const [model, setModelState] = useState(policy?.initialModel ?? "");
  const allowed = policy?.allowed ?? EMPTY_MODEL_SET;
  const policyReady = policy ? policy.ready : true;
  const costPrompt = isTtsModel(model) ? policy?.costPrompt ?? "" : "";
  const costContextKey = isVideoVoiceModel(model) && policy?.costContext ? JSON.stringify(policy.costContext) : "";
  const costEnabled = policy?.costEnabled !== false;
  // 이 모델이 지금 그룹에서 막혔는가 — 판정은 **공통 함수 하나**로만 한다.
  // ★조건식을 여기 복제하면 안 된다(2026-09-13, 코덱스 실측): 종전엔
  //  `allowed.size > 0 && !allowed.has(jt)` 를 따로 갖고 있어 **면제 모델**
  //  (`POLICY_EXEMPT_MODELS` — 부분 수정 전용 고정 모델)에서 답이 갈렸다. 그 결과
  //  모달의 저장 버튼은 `selectedBlocked` 로 **막히는데** 안내 문구는
  //  `submitBlockMessage`(=`modelAllowed`) 로 계산돼 **null** 이라, 이유 없이 저장이
  //  거부됐다(카드 표시는 `modelAllowed` 라 '안 막힘' 으로 보였다). 3/3 재현.
  const blocked = (jt: string) => !modelAllowed({ allowed }, jt);
  // 지금 model 을 누가 골랐나 — true=사용자·복원(재사용·씬 바인딩·모델 노드)이 명시적으로, false=훅이 자동으로.
  // 명시 선택은 나중에 못 쓰게 돼도 바꾸지 않는다(selectedBlocked 로 알리고 제출만 막는다 — Jay). 자동 선택은 다시 고른다.
  // 복원값을 받았으면 **처음부터 명시 선택**이다 — 자동 선택이 갈아치우지 못하게.
  const explicitRef = useRef(!!policy?.initialModel);
  // explicit=false 로 부르면 '자동 대체'(예: 지원 목록 밖 모델을 재사용할 때의 폴백)라 나중에 정책이 바뀌면 다시 고른다.
  // 다른 모델로 옮기면 복원 대기 옵션을 버린다 — 나중에 원래 모델로 돌아와도 되살아나지 않게.
  // ★`setModel` 과 **자동 선택의 직접 호출** 둘 다에서 불러야 한다(2026-09-13, 코덱스 재현):
  //  탭을 눌러(Image→Video) 자동 선택이 모델을 바꾸면 `setModel` 을 안 거치므로, 그 길로 나갔다
  //  드롭다운으로 원래 모델을 다시 고르면 **옛 옵션이 부활**했다.
  const dropStalePendingOpts = useCallback((next: string) => {
    if (pendingOptsRef.current && pendingOptsRef.current.model !== next) {
      pendingOptsRef.current = null;
    }
  }, []);

  const setModel = useCallback((m: string, explicit = true) => {
    explicitRef.current = explicit;
    dropStalePendingOpts(m);
    setModelState(m);
  }, [dropStalePendingOpts]);
  // 같은 모델로 복원하는 경로(setModel 이 no-op)도 선택 출처를 기록한다 — 명시 복원이면 true(제한돼도 안 바뀜),
  // 자동 대체면 false(정책이 바뀌면 다시 고름). 둘 다 기록해야 이전 값이 잘못 남지 않는다(코덱스 P2).
  // 자동 선택으로 되돌린 순간에는 지금 정책으로 다시 평가해야 한다(모델 값이 그대로여도) — 그 트리거.
  const [selectionTick, setSelectionTick] = useState(0);
  const markModelSelection = useCallback((explicit: boolean) => {
    if (explicitRef.current === explicit) return;
    explicitRef.current = explicit;
    if (!explicit) setSelectionTick((t) => t + 1);
  }, []);
  /** 지금 모델을 사용자·복원이 명시적으로 골랐는가(false=훅이 자동 선택). 저장·복원 경로가 출처를 함께 보존할 때 쓴다. */
  const modelPickedByUser = useCallback(() => explicitRef.current, []);
  // 비동기(`await`) 뒤에 읽어야 하는 값들 — 렌더 클로저를 잡으면 그 사이 바뀐 정책·모델을 놓친다(코덱스 P1).
  // 대입은 effect 에서 한다(렌더 본문 대입은 중단된 렌더의 값이 새어 나갈 수 있다).
  const allowedRef = useRef(allowed);
  const modelRef = useRef(model);
  useEffect(() => {
    allowedRef.current = allowed;
    modelRef.current = model;
  }, [allowed, model]);
  /** 이 타입에서 지금 고를 수 있는 첫 모델 — 재사용·복원 폴백이 못 쓰는 모델을 집지 않게.
   *  ★여기도 같은 공통 함수를 쓴다. 카탈로그(`ALLOWED`)에 면제 모델(Seedream 5.0 Pro, 2026-11-19 추가)이 들어와
   *   이 판정이 실제로 갈린다 — 판정을 두 벌로 두면 또 어긋난다(코덱스). */
  const firstAllowed = useCallback(
    (t: "image" | "video" | "audio") =>
      ALLOWED[t].find((jt) => !audioModelBlocked(jt) && modelAllowed({ allowed: allowedRef.current }, jt)) ?? "",
    [],
  );
  /** 지금 고른 모델 — 비동기 작업이 끝난 뒤 '현재' 모델과 비교할 때 쓴다(시작 시점 값이 아니라). */
  const currentModel = useCallback(() => modelRef.current, []);
  // 받아 둔 스키마가 어느 모델 것인지 — 비동기(재사용 응답) 뒤에는 렌더 클로저 대신 이것을 읽는다(그사이 바뀐 모델의 스키마를 쓰지 않게).
  const loadedParamsRef = useRef<{ model: string; params: ModelParam[] }>({ model: "", params: [] });
  /** 이 모델의 스키마를 받아 두었으면 그 파라미터, 아니면 null(받는 중·실패). */
  const loadedParams = useCallback(
    (m: string) => (loadedParamsRef.current.model === m ? loadedParamsRef.current.params : null),
    [],
  );
  const [params, setParams] = useState<ModelParam[]>([]);
  const [optionValues, setOptionValues] = useState<Record<string, string | number | boolean>>({});
  const [cost, setCost] = useState<number | null>(null);
  const [costLoading, setCostLoading] = useState(false);
  // 현재 params/optionValues 가 '어느 모델' 것인지 + 로딩 중인지 — 모델 전환 직후 스키마가 바뀌기 전
  // stale 옵션으로 제출·견적하는 것을 막는다(제출은 paramsModel===model 일 때만).
  const [paramsModel, setParamsModel] = useState("");
  // ★파라미터 조회가 **실패**했나 — 성공한 빈 스키마(`params: []`)와 구별해야 한다(코덱스).
  //  종전에는 실패해도 `paramsModel=model` 로 두어 "정합" 으로 보였고, 그대로 저장하면
  //  옵션이 `{}` 로 덮였다. 이제 실패면 정합을 깨고(저장 차단) 이 깃발로 안내한다.
  const [paramsError, setParamsError] = useState(false);
  const [paramsLoading, setParamsLoading] = useState(false);
  const optionValuesRef = useRef(optionValues);
  const onErrorRef = useRef(onError);
  const validateRefreshedModel = useRef<string | null>(null);
  const invalidNotified = useRef(false);
  useEffect(() => {
    optionValuesRef.current = optionValues;
    onErrorRef.current = onError;
  }, [optionValues, onError]);
  // 카드 드롭 복원 시: 모델 변경 effect 가 기본값으로 옵션을 덮어쓰기 전, 복원할 옵션을 임시 보관.
  // 드롭/재사용이 '이 모델로 바꾼 뒤 이 옵션을 덮어라'를 예약. model 스탬프로 — 빠른 연속 재사용 시
  // 다른 생성물의 옵션이 엉뚱한 모델에 적용되던 경쟁을 막는다(model 일치할 때만 소비).
  const pendingOptsRef = useRef<{
    model: string;
    opts: Record<string, string | number | boolean>;
  } | null>(
    policy?.initialModel && policy?.initialOpts
      ? { model: policy.initialModel, opts: policy.initialOpts }
      : null,
  );
  // 모델별 파라미터·cost 캐시는 모듈 스코프(paramsCache/costCache) — 위 정의 참고.
  // 드롭다운 닫기 브리지 — open/setOpen 은 컴포넌트 UI 상태로 남으므로,
  // setOpt 가 옵션 선택 후 드롭다운을 닫도록 컴포넌트가 setOpen 을 여기 등록한다.
  const setOpenRef = useRef<((v: string | null) => void) | null>(null);

  // 화이트리스트 모델만 노출(타입별 다중, 화이트리스트 순서 유지) — 그룹이 쓸 수 없는 모델은 목록에서 뺀다.
  const typeModels = ALLOWED[type]
    .filter((jt) => !blocked(jt))
    .map((jt) => models.find((m) => m.job_set_type === jt) ?? (type === "audio" ? { job_set_type: jt, display_name: MODEL_DISPLAY_NAMES[jt] ?? "Text to Speech V2", type: "audio" } : undefined))
    .filter((m): m is ModelInfo => !!m);
  // 지금 고른 모델이 막혔는가 — 목록에는 없지만 값은 남아 있는 상태(안내·제출 차단의 근거).
  const selectedBlocked = !!model && (blocked(model) || !!audioModelBlocked(model));
  // 이 타입이 통째로 막혔는가 — 카탈로그가 아직 안 와서 목록이 빈 것과 구별해야 안내 문구가 정직하다(코덱스).
  const typeFullyBlocked = ALLOWED[type].every((jt) => blocked(jt));
  const modelName =
    models.find((m) => m.job_set_type === model)?.display_name || "모델 선택";
  // 동적 옵션으로 보여줄 파라미터(프롬프트·미디어 제외)
  const tunable = params.filter((p) => !HIDDEN_PARAMS.has(p.name) && !isModelHiddenParam(model, p.name));

  useEffect(() => {
    // 훅 인스턴스마다 같은 목록을 다시 받지 않는다 — 단일비행 + 짧은 TTL(`modelCatalogCache`).
    fetchModelCatalog().then(setModels).catch((e) => onError(String(e)));
  }, []);

  useEffect(() => {
    // 명시적으로 고른 **지원 목록 밖** 모델은 특수 목적(부분 수정의 고정 모델 등)이라 건드리지 않는다.
    //  보이스 체인지·번역은 Audio 의 일이라 예외 — Image/Video 탭으로 옮기면 그 타입의 모델로 바꾼다.
    if (model && explicitRef.current && !isVideoVoiceModel(model) && !Object.values(ALLOWED).some((list) => list.includes(model))) return;
    // 유지: 이 타입의 모델이고 (막히지 않았거나 명시적으로 고른 것). 그 밖엔 첫 사용 가능 모델로 자동 선택.
    const inType = ALLOWED[type].includes(model) || (type === "audio" && isVideoVoiceModel(model) && explicitRef.current);
    if (inType && (!blocked(model) || explicitRef.current)) return;
    const first = typeModels.find((m) => !audioModelBlocked(m.job_set_type))?.job_set_type ?? "";
    if (!first) {
      // 목록이 아직 없거나 이 타입을 전부 못 씀 — 다른 타입의 모델이 남아 있으면 비워 엉뚱한 타입으로 제출되지 않게 한다.
      if (!inType && model) {
        explicitRef.current = false;
        // ★이 줄은 **이중 방어**다 — 여기서 모델을 비운 뒤 다시 고르려면 반드시 아래 교체 분기를
        //  거치고 거기서 이미 정리되므로, 되돌려 확인으로 관측되지 않는다(검출됐다고 적지 않는다).
        dropStalePendingOpts("");
        setModelState("");
      }
      return;
    }
    if (first !== model) {
      explicitRef.current = false;
      dropStalePendingOpts(first);
      setModelState(first);
    }
    // model·selectionTick 도 본다 — 복원으로 '자동 선택된, 지금은 못 쓰는 모델'이 되돌아왔을 때 다시 고르게(코덱스 P2).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, models, allowed, model, selectionTick]);

  // 모델 바뀌면 CLI 파라미터 로드 + 기본값으로 옵션 초기화.
  useEffect(() => {
    validateRefreshedModel.current = null;
    invalidNotified.current = false;
    if (!model) {
      loadedParamsRef.current = { model: "", params: [] };
      setParams([]);
      setOptionValues({});
      setParamsModel("");
      setParamsError(false);
      setParamsLoading(false);
      return;
    }
    // 파라미터 → params + 기본값 옵션 적용. 드롭 복원이 대기 중이면 기본값 위에 덮음.
    let applied = false;
    const apply = (r: ModelParamsOut) => {
      if (applied && !r.params.length) return;
      loadedParamsRef.current = { model, params: r.params };
      setParams((previous) => JSON.stringify(previous) === JSON.stringify(r.params) ? previous : r.params);
      if (applied) {
        validateRefreshedModel.current = model;
        const invalid = invalidSelection(r.params, optionValuesRef.current);
        setParamsModel(invalid ? "" : model);
        setParamsError(invalid);
        setParamsLoading(false);
        return;
      }
      applied = true;
      const init = defaultOptions(r.params, model);
      // 이 모델용 예약 옵션일 때만 덮는다(다른 모델용이면 그 모델 로드 때 적용되도록 보존).
      const pend = pendingOptsRef.current;
      if (pend && pend.model === model) {
        setOptionValues(withEffectiveDefaults(r.params, model, pend.opts));
        // ★여기서 **비우지 않는다**(코덱스 반례). StrictMode 는 effect 를 실행→정리→재실행하는데,
        //  파라미터가 캐시 적중이면 두 번째 실행이 곧바로 다시 돈다. 그때 비어 있으면
        //  **기본값만** 들어가 복원한 옵션이 사라진다. 같은 모델의 재적용은 결과가 같다(멱등).
        //  비우는 것은 아래 `setModel` 이 **다른 모델로 옮길 때** 한다.
      } else {
        setOptionValues(init);
      }
      setParamsModel(model); // 이제 params/optionValues 가 이 model 것으로 정합
      setParamsError(false);
      setParamsLoading(false);
    };
    // 캐시 적중 → 네트워크 없이 즉시 적용(토글 딜레이 제거).
    const cached = paramsCache.get(model);
    if (cached) {
      apply(cached);
      if (cacheFresh(cached, PARAMS_TTL_SECONDS)) return;
    }
    if (!cached) setParamsLoading(true);
    let alive = true;
    loadModelParams(model)
      .then(async (r) => {
        if (!alive) return;
        apply(r);
        if (r.params.length && !cacheFresh(r, PARAMS_TTL_SECONDS)) {
          const fresh = await loadModelParams(model, true);
          if (alive) apply(fresh);
        }
      })
      .catch(() => {
        if (alive) {
          if (applied) {
            onErrorRef.current("모델 옵션을 새로 확인하지 못했습니다. 기존 옵션을 유지합니다.");
            return;
          }
          loadedParamsRef.current = { model: "", params: [] };
          setParams([]);
          setOptionValues({});
          // ★정합을 **깬다**(2026-09-13). 종전엔 `model` 을 넣어 성공과 구별되지 않았고,
          //  `paramsModel === model` 을 저장 조건으로 쓰는 곳들(모델 노드 모달·부분 수정·
          //  Spotlight 제출)이 **빈 옵션을 정상으로 보고 저장·제출**할 수 있었다.
          setParamsModel("");
          setParamsError(true);
          setParamsLoading(false);
          // 복원 대기 옵션은 **소비하지 않는다** — 다시 조회에 성공하면 그때 덮는다.
        }
      });
    return () => {
      alive = false;
    };
  }, [model]);

  useEffect(() => {
    if (validateRefreshedModel.current !== model) return;
    const invalid = invalidSelection(params, optionValues);
    setParamsError(invalid);
    setParamsModel(invalid ? "" : model);
    if (invalid && !invalidNotified.current) {
      onErrorRef.current("모델 옵션이 변경되었습니다. 현재 선택값을 확인한 뒤 다시 생성하세요.");
    }
    invalidNotified.current = invalid;
  }, [model, params, optionValues, paramsModel]);

  // 두 모델(이미지/비디오) 파라미터를 미리 받아 캐시 → 첫 토글부터 즉시 전환.
  // 추가로 각 모델 '정착 기본옵션'의 비용도 미리 추정해 cost 캐시에 넣어 둠(B) → 첫 토글의 비용 멈칫도 제거.
  // 그룹 정책의 첫 조회가 끝난 뒤(ready) 쓸 수 있는 모델만 예열한다 — 못 쓰는 모델의 params·cost 조회를 헛되이 시작하지 않게.
  useEffect(() => {
    if (!policyReady) return;
    // 기본옵션을 제약 보정까지 적용해 '정착' 상태로 만든 뒤 그 비용을 예열(모델 선택 시 cost effect 가 낼 키와 일치).
    const warmCost = async (m: string, params: ModelParam[]) => {
      let opts = defaultOptions(params, m);
      for (let i = 0; i < 4; i++) {
        const c = correctedOptions(m, params, opts);
        if (c === opts) break; // 정착(멱등)
        opts = c;
      }
      const key = costKey(m, opts);
      const cached = costCache.get(key);
      if (cached && cacheFresh(cached, COST_TTL_SECONDS)) return;
      try {
        const result = await loadCost(key, m, normalizeSeedanceDraftParams(m, opts));
        if (!cacheFresh(result, COST_TTL_SECONDS)) await loadCost(key, m, normalizeSeedanceDraftParams(m, opts), true);
      } catch { /* 비용 실패가 스키마 갱신을 막지 않는다. */ }
    };
    for (const m of [...ALLOWED.image, ...ALLOWED.video].filter((jt) => !blocked(jt))) {
      if (warming.has(m) || warmQueue.has(m)) continue;
      // Queued models are not in paramsInflight: a user's selection can query immediately.
      warmQueue.set(m, async () => {
        if (!modelAllowed({ allowed: allowedRef.current }, m)) return;
        const cached = paramsCache.get(m);
        if (cached) {
          await warmCost(m, cached.params);
          if (cacheFresh(cached, PARAMS_TTL_SECONDS)) return;
        }
        if (!warmDue(m)) return;
        const result = await loadModelParams(m);
        await warmCost(m, result.params);
        if (result.params.length && !cacheFresh(result, PARAMS_TTL_SECONDS)) await warmCost(m, (await loadModelParams(m, true)).params);
      });
    }
    drainWarmups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyReady, allowed]);

  // 모델/옵션 바뀌면 예상 크레딧 재추정. 같은 조합은 캐시 적중 → 즉시(디바운스·CLI 생략), 새 조합만 debounce 250ms + CLI.
  useEffect(() => {
    if (!model || !costEnabled) {
      setCost(null);
      setCostLoading(false); // 이 타입을 전부 못 써서 모델이 비는 경우에도 '계산 중…'이 남지 않게(코덱스 P2)
      return;
    }
    // 모델 전환 직후 새 params 로드 전(stale)이면 이전 스키마로 견적하지 않는다 — 로드 완료 시 재실행된다.
    // 그동안 이전 모델의 cost 가 남아 보이지 않게 '계산 중'으로 둔다(오해 방지).
    // ★파라미터 조회가 실패했으면 견적을 시도하지 않고 '계산 중' 도 끝낸다(2026-09-13).
    //  실패 시 `paramsModel` 이 비므로 아래 조건만으론 영영 '계산 중' 으로 남는다(코덱스 지적).
    if (paramsError) {
      setCost(null);
      setCostLoading(false);
      return;
    }
    if (paramsModel !== model || paramsLoading) {
      setCostLoading(true);
      return;
    }
    // 엔진을 아직 안 골랐으면(복원값에 빠짐) 견적도 묻지 않는다 — 빈 variant 로는 CLI 가 거부한다.
    if ((isTtsModel(model) && (!costPrompt.trim() || audioParamsError(model, optionValues) || audioModelBlocked(model)))
        || (isVideoVoiceModel(model) && (!costContextKey || audioModelBlocked(model))) || variantChoiceMissing(model, optionValues)) {
      setCost(null);
      setCostLoading(false);
      return;
    }
    const key = `${costKey(model, optionValues)}${costPrompt ? `:${costPrompt}` : ""}${costContextKey ? `:${costContextKey}` : ""}`;
    const hit = costCache.get(key);
    if (hit !== undefined) {
      // 캐시 적중(토글 왕복·이전 본 옵션 재선택) → 멈칫 없이 즉시 표시.
      setCost(hit.credits);
      setCostLoading(false);
      if (cacheFresh(hit, COST_TTL_SECONDS)) return;
    }
    let alive = true;
    if (!hit) setCostLoading(true);
    const t = window.setTimeout(() => {
      const base = normalizeSeedanceDraftParams(model, autoRatioForCost(optionValues, params));
      const opts = costContextKey ? { ...base, cost_context: JSON.parse(costContextKey) } : base;
      const applyCost = (r: CostEstimate) => {
        if (alive) {
          setCost(r.credits);
          setCostLoading(false);
        }
      };
      loadCost(key, model, opts, false, costPrompt)
        .then(async (r) => {
          applyCost(r);
          if (!cacheFresh(r, COST_TTL_SECONDS)) applyCost(await loadCost(key, model, opts, true, costPrompt));
        })
        .catch(() => {
          if (alive) {
            setCost(costCache.get(key)?.credits ?? null);
            setCostLoading(false);
          }
        });
    }, hit ? 0 : 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [model, optionValues, paramsModel, paramsLoading, paramsError, costPrompt, costContextKey, costEnabled]);

  // 현재 옵션에서 활성화된 조합 제약(예: fast → resolution 480p/720p 만).
  const constraints = activeConstraints(model, optionValues);

  // 제약 자동 보정 — 제약으로 금지된 값이 현재 선택돼 있으면 허용값으로 스냅(enum 순서상 가장 높은 것).
  //  예) resolution=1080p 인데 mode 를 fast 로 바꾸면 → 720p 로 자동 하향(헛 생성·오해 방지).
  //  멱등(보정 후엔 유효 → 재실행해도 변화 없음)이라 루프 없음.
  //  옵션이 지금 모델 것일 때만 — 스키마 캐시 적중으로 모델이 바뀐 그 그림에선 옵션·스키마가 아직 옛 모델 것이라
  //  옛 값을 새 모델 범위로 보정해 새 기본값을 덮었다(Seed Audio→Qwen 속도 0→0.5·loudness_rate 잔류, Codex E-1).
  useEffect(() => {
    if (paramsModel !== model || paramsLoading) return;
    if (validateRefreshedModel.current === model && invalidSelection(params, optionValues)) return;
    const next = correctedOptions(model, params, optionValues);
    if (next !== optionValues) setOptionValues(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, optionValues, params, paramsModel, paramsLoading]);

  const setOpt = (name: string, value: string | number) => {
    setOptionValues((prev) => ({ ...prev, [name]: value }));
    setOpenRef.current?.(null);
  };

  return { models, type, setType, model, setModel, markModelSelection, modelPickedByUser, firstAllowed, currentModel, loadedParams,
           params, tunable, constraints,
           typeModels, modelName, optionValues, setOptionValues, setOpt, cost, costLoading, paramsModel, paramsLoading, paramsError,
           pendingOptsRef, setOpenRef, selectedBlocked, typeFullyBlocked };
}
