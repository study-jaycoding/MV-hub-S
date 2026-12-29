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
  and?: { param: string; in: readonly string[] };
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
const PRIME_EDIT_MODES = ["video_edit", "video_extend"] as const;

export function prime4kNeedsAuto(model: string, options: Record<string, unknown>): boolean {
  return model === "happy_wan_prime" && options.resolution === "4k"
    && PRIME_EDIT_MODES.some((mode) => options.mode === mode);
}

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
  kling4_0: [KLING_TEXT_FIXED_RATIO, NO_START_IMAGE_MODE, {
    whenParam: "resolution", whenEquals: "720p", param: "dynamic_range", allow: ["sdr"],
    note: "Kling 4.0의 720p는 SDR만 지원합니다.",
  }],
  kling_4_0_flash: [KLING_TEXT_FIXED_RATIO, NO_START_IMAGE_MODE],
  gemini_omni_flash_1_2: [NO_START_IMAGE_MODE],
  // GPT Image 2.6 — jpeg 는 투명을 못 담는다: jpeg+transparent 는 힉스필드에서 **사유 없이 실패**했다(2026-11-19 R&D 시험, png·webp·gif 는 정상).
  gpt_image_2_6: [GPT_JPEG_NO_TRANSPARENT],
  gpt_image_2_6_flare: [GPT_JPEG_NO_TRANSPARENT],
  nano_banana_3: [NB3_JPG_NO_TRANSPARENT, NB3_SVG_NO_TRANSPARENT],
  // Seed Audio 1.5 — CLI 규칙 "Opus requires a sample rate of 48000 Hz"(2026-12-29 견적: 24000 거부·비우면 통과). 1.0 은 24000 도 된다.
  seed_audio_1_5: [{
    whenParam: "format", whenEquals: "ogg_opus", param: "sample_rate", allow: ["48000"],
    note: "ogg_opus 는 48000Hz 로만 만들 수 있습니다.",
  }],
  happy_wan_prime: [
    ...["", "480p", "720p", "1080p"].map((resolution) => ({
      whenParam: "resolution", whenEquals: resolution, param: "aspect_ratio",
      allow: ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      note: "UHD·DCI 비율은 4K에서만 쓸 수 있습니다.",
    })),
    {
      whenParam: "resolution", whenEquals: "4k", and: { param: "mode", in: PRIME_EDIT_MODES },
      param: "aspect_ratio", allow: ["auto"],
      note: "Happy Wan Prime의 4K 영상 고치기·이어붙이기는 비율을 auto로 설정해야 합니다.",
    },
  ],
};

// ── 조건부 파라미터 게이트 ────────────────────────────────────────────────
// "특정 값 조합에서만 허용되는 파라미터" — 스키마(model get)엔 표현이 없고 CLI 가 제출 시
// 명시 거부한다. 조건이 깨지면 UI 에서 숨기고 제출 본문에서도 제외해야 생성이 안 깨진다.
//  예) seedance_2_5.extension_mode: mode=video_extension 에서만 허용 — 실측(generate cost):
//      다른 모드에 실으면 "'extension_mode' is only allowed for mode 'video_extension'" 거부.
//      기본값 규칙(enum 첫값)이 backward 를 자동 선택해 모든 생성이 실패하던 버그의 원인.
const EXTENSION_GATE = { extension_mode: { whenParam: "mode", whenIn: ["video_extension"] } };
export const PARAM_GATES: Record<string, Record<string, { whenParam: string; whenIn: string[] }>> = {
  happy_wan_prime: {
    dynamic_range: { whenParam: "resolution", whenIn: ["4k"] },
  },
  seedance_2_5: EXTENSION_GATE,
  seedance_2_6: EXTENSION_GATE,
  seedance_2_6_flash: EXTENSION_GATE,
  magi_2_5: EXTENSION_GATE,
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
  optionValues: Record<string, unknown>,
): boolean {
  const gate = PARAM_GATES[model]?.[name];
  if (!gate) return true;
  return gate.whenIn.includes(String(optionValues[gate.whenParam] ?? ""));
}

// 닫힌 칸은 제출·견적에 실리지 않게 복사본에서 뺀다.
export function stripClosedParamGates<T>(model: string, options: Record<string, T>): Record<string, T> {
  let next: Record<string, T> | undefined;
  for (const name of Object.keys(PARAM_GATES[model] || {})) {
    if (name in options && !paramGateAllows(model, name, options)) delete (next ??= { ...options })[name];
  }
  return next ?? options;
}

// 현재 옵션값에서 활성화된 제약 → { param: { allow:Set<string>, note } }. 동일 param 은 교집합.
export function activeConstraints(
  model: string,
  optionValues: Record<string, unknown>,
  forSubmission = false,
): Record<string, { allow: Set<string>; note: string }> {
  const out: Record<string, { allow: Set<string>; note: string }> = {};
  for (const c of MODEL_CONSTRAINTS[model] || []) {
    // 시작 프레임 모드는 에이전트가 정하고, 브라우저의 auto 비율은 제출 직전에 확정한다.
    if (forSubmission && (c === NO_START_IMAGE_MODE || c === KLING_TEXT_FIXED_RATIO)) continue;
    if (!c.always && (String(optionValues[c.whenParam] ?? "") !== c.whenEquals
      || (c.and && !c.and.in.includes(String(optionValues[c.and.param] ?? ""))))) continue;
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

// 저장값도 검사하되, 화면에서 하는 값 보정은 적용하지 않는다.
export function modelOptionError(model: string, options: Record<string, unknown>): string | null {
  for (const [name, constraint] of Object.entries(activeConstraints(model, options, true))) {
    const value = options[name];
    if (value != null && value !== "" && !constraint.allow.has(String(value))) return constraint.note;
  }
  if ((model === "wan3_0" || model === "wan3_0_prime") && options.duration != null && options.duration !== "") {
    const duration = Number(options.duration);
    if (!Number.isInteger(duration) || (duration !== -1 && (duration < 2 || duration > 30))) {
      return "영상 길이는 -1 또는 2~30초로 설정해야 합니다.";
    }
  }
  return null;
}
