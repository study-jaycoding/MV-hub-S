import { ASSET_DESTINATIONS_FEATURE, hubHasFeature } from "./hubFeatures";
import type { GenerationAssetDestination } from "../shared/contracts/generation";
import { tagsProblem } from "./nameGuard";
import { measureImageSize } from "./aspectAuto";
import { refSrc } from "./promptParts";
import { modelOptionError, stripClosedParamGates } from "./modelOptionRules";
import { isSvgWithReferences, SVG_REF_MESSAGE } from "./svgReference";
import { normalizeSeedanceDraftParams } from "./seedanceDraft";
import { t } from "./i18n";
import { audioModelBlocked, audioParamsError, audioReferenceError, DUBBING_LANGUAGES, durationForReferences, isTtsModel, isVideoVoiceModel,
  referenceCountError, summarizeRefs, videoReferenceError, videoVoiceInputRef, videoVoiceReferenceError, type VideoCostContext } from "./spotlightPromptConfig";
import type { ChipRef, PromptPart } from "./promptEditor";
import {
  SEEDANCE_TOKEN_SRC,
  seedanceAtTokenKind,
  emptySeedanceTokenRoles,
  effectiveSeedanceMode,
  frameTokensAsWords,
  normalizeMediaRefTokensBasic,
  normalizeSeedancePromptTokens,
  seedanceAudioIndexMap,
  seedanceOmniImageIndexMap,
  seedancePromptText,
  seedanceTokenRoles,
  seedanceTrayRole,
  seedanceVideoIndexMap,
  usesFrameRoles,
  usesMediaRefTokens,
  usesSeedanceMediaRefs,
  validateSeedanceTokenRoles,
  validateSeedanceMode,
  type SeedanceRefType,
} from "./seedancePrompt";

import { assetIdentity, type AssetReferenceIdentity } from "../shared/contracts/assets";

export interface SpotlightCreateBody {
  prompt: string;
  display_prompt?: string;
  model: string;
  params?: Record<string, unknown>;
  tags?: string[];
  auto_tags?: string[];
  references?: (AssetReferenceIdentity & {
    file_path: string;
    type: string;
    role: string;
    name?: string;
    thumbnail?: string;
    source_gen_id?: string;
  })[];
  project_id?: string;
  folder_path?: string;
  asset_destinations?: GenerationAssetDestination[];
}

// 내레이션(text2speech_v2) 엔진별 대본 글자 한도 — 제출 검증과 대본 칸의 글자 수 표시가 같은 값을 쓴다.
//  백엔드(models.py SPEECH_PROMPT_LIMITS)·에이전트도 같은 값을 따로 검사한다.
export const SPEECH_TEXT_LIMITS: Record<string, number> = {
  elevenlabs: 5000, minimax: 10000, seed_speech: 15000, vibe_voice: 5000, cozy_voice: 5000,
};

type AssignmentParams = Pick<Params, "assignmentError" | "assetDestinations" | "tags" | "armedAutoTags" | "activeProjectId" | "folderPath">;

export function editDestination(params: AssignmentParams) {
  const problem = assignmentProblem(params);
  if (problem) throw new Error(problem);
  return {
    project_id: params.activeProjectId, folder_path: params.folderPath,
    tags: params.tags?.length ? params.tags : undefined, auto_tags: params.armedAutoTags,
    ...(params.assetDestinations?.length ? { asset_destinations: params.assetDestinations } : {}),
  };
}

function assignmentProblem({ assignmentError, assetDestinations, tags }: Pick<Params, "assignmentError" | "assetDestinations" | "tags">) {
  if (assignmentError) return assignmentError;
  if (assetDestinations?.length && !hubHasFeature(ASSET_DESTINATIONS_FEATURE))
    return "이 허브는 어셋 폴더 저장을 지원하지 않습니다. 허브를 업데이트하세요.";
  const problem = tagsProblem(tags ?? []);
  return problem ? `${problem} — Set 카드의 태그를 고친 뒤 생성하세요.` : null;
}

interface Params {
  assetDestinations?: GenerationAssetDestination[];
  assignmentError?: string;
  text: string;
  inlineRefs: ChipRef[];
  trayRefs: ChipRef[];
  parts: PromptPart[];
  displayPrompt: string;
  model: string;
  optionValues: Record<string, unknown>;
  tags?: string[];
  armedAutoTags: string[];
  activeProjectId?: string;
  folderPath?: string; // 무장 폴더(렌더 루트 상대 경로) — 생성물 folder_path 로 저장
  /** 보이스 체인지·번역 — 지금 넣은 영상에서 읽은 길이. 없거나 다른 영상의 것이면 제출을 막는다. */
  costContext?: VideoCostContext | null;
}

export function normalizeSpotlightBatch(
  override: unknown,
  fallback: number,
  maxCount: number,
): number {
  const requested =
    typeof override === "number" && Number.isFinite(override)
      ? Math.floor(override)
      : fallback;
  const finite = Number.isFinite(requested) ? Math.floor(requested) : 1;
  return Math.min(maxCount, Math.max(1, finite));
}

// 비-seedance 이미지 모델(Nano Banana·GPT Image 2 등): 프롬프트의 레퍼런스 토큰(@image3·<<<image3>>>)이
// 실제 첨부 refs(트레이+인라인)의 해당 타입 개수를 넘으면 = 트레이에 없는 번호 → CLI 로 가서 크레딧만
// 쓰고 실패/무시된다. 제출 전에 막는다(seedance 는 validateSeedanceTokenRoles 로 이미 검증).
function validateMediaRefTokenPresence(text: string, refs: { type: string }[]): string | null {
  const counts = {
    image: refs.filter((r) => r.type === "image").length,
    video: refs.filter((r) => r.type === "video").length,
    audio: refs.filter((r) => r.type === "audio").length,
  };
  const re = new RegExp(SEEDANCE_TOKEN_SRC, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = String(m[1] || m[3] || "");
    const n = Number(m[2] || m[4]);
    const kind = seedanceAtTokenKind(raw);
    const type = kind === "video" ? "video" : kind === "audio" ? "audio" : "image";
    const label = type === "video" ? "비디오" : type === "audio" ? "오디오" : "이미지";
    if (!Number.isFinite(n) || n < 1) return `${label} 레퍼런스 토큰 번호가 올바르지 않습니다.`;
    if (n > counts[type]) {
      return `${label} 레퍼런스 ${n}번이 없습니다. 빨간 레퍼런스 토큰을 지우거나 레퍼런스를 추가해 주세요.`;
    }
  }
  return null;
}

// 직접 재생성은 useGenerationCardActions에서 같은 capability 게이트를 적용한다.
export function buildSpotlightCreateBody({
  assetDestinations,
  assignmentError,
  text,
  inlineRefs,
  trayRefs,
  parts,
  displayPrompt,
  model,
  optionValues,
  tags,
  armedAutoTags,
  activeProjectId,
  folderPath,
  costContext,
}: Params): { body: SpotlightCreateBody | null; error: string | null } {
  const problem = assignmentProblem({ assignmentError, assetDestinations, tags });
  if (problem) return { body: null, error: problem };
  const featureError = audioModelBlocked(model);
  if (featureError) return { body: null, error: featureError };
  if (isVideoVoiceModel(model)) {
    // 글은 보내지 않는다(CLI 에 --prompt 없음). 영상은 레퍼런스 한 개(역할 input_video)로만 — params 에 복제하지 않는다.
    const refs = [...trayRefs, ...inlineRefs];
    const inputError = videoVoiceReferenceError(refs);
    if (inputError) return { body: null, error: inputError };
    const params: Record<string, unknown> = model === "voice_change"
      ? { voice_id: optionValues.voice_id, voice_type: optionValues.voice_type }
      : { target_language: optionValues.target_language };
    if (model === "voice_change" && (typeof params.voice_id !== "string" || !params.voice_id || params.voice_type !== "preset")) {
      return { body: null, error: "Voice 에서 목소리를 고르세요." };
    }
    if (model === "dubbing" && !DUBBING_LANGUAGES.some(([code]) => code === params.target_language)) {
      return { body: null, error: "번역할 언어를 고르세요." };
    }
    const ref = refs[0];
    if (!costContext || costContext.input_ref !== videoVoiceInputRef(ref)) {
      return { body: null, error: "영상 길이를 아직 읽지 못했습니다. 잠시 뒤 다시 누르거나 다른 영상을 넣으세요." };
    }
    return { error: null, body: {
      prompt: "", model, params: { ...params, cost_context: costContext },
      references: [{ ...assetIdentity(ref), file_path: ref.file_path, type: "video", role: "input_video",
        name: ref.name, thumbnail: ref.thumb, source_gen_id: ref.source_gen_id }],
      tags: tags?.length ? tags : undefined, auto_tags: armedAutoTags, project_id: activeProjectId, folder_path: folderPath || undefined,
      ...(assetDestinations?.length ? { asset_destinations: assetDestinations } : {}),
    } };
  }
  if (isTtsModel(model) && model !== "text2speech_v2") {
    if (!text.trim()) return { body: null, error: "내레이션 텍스트를 입력하세요." };
    const params = Object.fromEntries(Object.entries(optionValues).filter(([, value]) => value !== "" && value != null));
    const references = [...trayRefs, ...inlineRefs].map((ref) => ({
      ...assetIdentity(ref), file_path: ref.file_path, type: ref.type,
      role: ref.type === "audio" ? "audio_references" : "image_references",
      name: ref.name, thumbnail: ref.thumb, source_gen_id: ref.source_gen_id,
    }));
    const error = audioParamsError(model, params) || audioReferenceError(model, params, references);
    if (error) return { body: null, error };
    return { error: null, body: { prompt: text, display_prompt: displayPrompt || undefined, model, params, references,
      tags: tags?.length ? tags : undefined, auto_tags: armedAutoTags, project_id: activeProjectId, folder_path: folderPath || undefined,
      ...(assetDestinations?.length ? { asset_destinations: assetDestinations } : {}),
    } };
  }
  if (model === "text2speech_v2") {
    if (!text.trim()) return { body: null, error: "내레이션 텍스트를 입력하세요." };
    if (trayRefs.length || inlineRefs.length) return { body: null, error: "내레이션 생성은 텍스트와 목소리만 사용합니다. 레퍼런스를 비운 뒤 생성하세요." };
    if (!optionValues.voice_id || optionValues.voice_type !== "preset") return { body: null, error: "목소리 목록에서 내레이션 목소리를 선택하세요." };
    const variant = String(optionValues.variant ?? "");
    if (!variant) return { body: null, error: "모델 목록에서 음성 엔진을 고르세요." };
    const limit = SPEECH_TEXT_LIMITS[variant];
    if (!limit) return { body: null, error: "지원하는 음성 모델 옵션을 선택하세요." };
    if (text.length > limit) return { body: null, error: `선택한 음성 옵션은 최대 ${limit}자까지 지원합니다.` };
    return { error: null, body: {
      prompt: text, display_prompt: displayPrompt || undefined, model,
      params: { variant, voice_id: optionValues.voice_id, voice_type: "preset" }, references: [],
      tags: tags?.length ? tags : undefined, auto_tags: armedAutoTags,
      project_id: activeProjectId, folder_path: folderPath || undefined,
      ...(assetDestinations?.length ? { asset_destinations: assetDestinations } : {}),
    } };
  }
  // 시작·끝 프레임(@simage·@eimage)·번호 매김·역할 배지는 Seedance 와 시작·끝 프레임을 받는 영상 모델(Kling·Gemini·Wan·MiniMax)이 같이 쓴다.
  // 이름은 옛 그대로 seedanceMode — 모드·오디오·엔진 규칙은 아래에서 모델 이름으로 따로 가른다.
  const seedanceMode = usesFrameRoles(model);
  const tokenRoles = seedanceMode ? seedanceTokenRoles(text) : emptySeedanceTokenRoles();

  let imgN = 0;
  let videoN = 0;
  let audioN = 0;
  const trayWithRoles = trayRefs.map((ref, index) => {
    const refType = ref.type as SeedanceRefType;
    if (refType === "video") return { ...ref, role: `@Video${++videoN}` };
    if (refType === "audio") return { ...ref, role: `@Audio${++audioN}` };
    const role = seedanceMode ? seedanceTrayRole(trayRefs, index, tokenRoles) : "omni";
    if (role === "start") return { ...ref, role: "@Start" };
    if (role === "end") return { ...ref, role: "@End" };
    return { ...ref, role: `@Image${++imgN}` };
  });
  const inlineWithRoles = inlineRefs.map((ref) => {
    const refType = ref.type as SeedanceRefType;
    if (refType === "audio") return { ...ref, role: `@Audio${++audioN}` };
    if (refType === "video") return { ...ref, role: `@Video${++videoN}` };
    return { ...ref, role: `@Image${++imgN}` };
  });
  const refs = [...trayWithRoles, ...inlineWithRoles];
  const countError = referenceCountError(model, refs.map((ref) => ({ type: String(ref.type) })));
  if (countError) return { body: null, error: countError };
  const draftParams = normalizeSeedanceDraftParams(model, optionValues);
  // 옛 Kling 카드(Generation mode 없이 저장)도 힉스필드 기본 Director 로 보낸다 — 다른 모델의 기본값은 건드리지 않는다(배포 1218d 리뷰 F-04)
  if (model === "kling_4_5_preview" && (draftParams.prompt_mode == null || draftParams.prompt_mode === "")) draftParams.prompt_mode = "director";
  const effectiveMode = effectiveSeedanceMode(model, draftParams.mode, refs.length);
  if (effectiveMode !== draftParams.mode) draftParams.mode = effectiveMode;

  const params = stripClosedParamGates(model, draftParams);
  const optionError = modelOptionError(model, params);
  if (optionError) return { body: null, error: t(optionError) };
  if (params.output_format === "svg" && isSvgWithReferences(model, { output_format: params.output_format }, refs.filter((ref) => ref.type === "image").length)) {
    return { body: null, error: t(SVG_REF_MESSAGE) };
  }

  if (seedanceMode) {
    // 기존 토큰 번호의 기준은 트레이다. 인라인은 모드 판정·영상 개수에만 합산한다.
    const tokenError = validateSeedanceTokenRoles(trayRefs, tokenRoles);
    if (tokenError) return { body: null, error: t(tokenError) };
  }
  const modeError = validateSeedanceMode(model, effectiveMode, refs, tokenRoles, params.extension_mode);
  if (modeError) return { body: null, error: modeError };
  if (!usesSeedanceMediaRefs(model)) {
    // Kling·Gemini·Wan·MiniMax 의 레퍼런스·프레임 규칙(CLI 거절) — 못 받는 조합은 이유를 알리고, 참조가 있으면 길이 상한은 칸이 보여 준 값으로 맞춘다
    const refError = videoReferenceError(model, refs.map((ref) => ({ type: String(ref.type), role: ref.role })), params.mode);
    if (refError) return { body: null, error: t(refError) };
    if (params.duration != null) params.duration = durationForReferences(model, params.mode, params.duration, summarizeRefs(refs)) as typeof params.duration;
  }

  // 없는 번호의 레퍼런스 토큰(빨강 알약)이 섞인 채 제출되면 CLI 가 크레딧만 쓰고 실패한다 → 차단.
  if (!seedanceMode && usesMediaRefTokens(model)) {
    const tokenError = validateMediaRefTokenPresence(text, refs);
    if (tokenError) return { body: null, error: tokenError };
  }

  const imageIndexMap = seedanceMode ? seedanceOmniImageIndexMap(trayRefs, tokenRoles) : undefined;
  const videoIndexMap = seedanceMode ? seedanceVideoIndexMap(trayRefs) : undefined;
  const audioIndexMap = seedanceMode ? seedanceAudioIndexMap(trayRefs) : undefined;
  const trayOmniImageCount = seedanceMode
    ? trayRefs.filter((ref, index) => ref.type === "image" && seedanceTrayRole(trayRefs, index, tokenRoles) === "omni").length
    : trayRefs.filter((ref) => ref.type === "image").length;
  const trayVideoCount = seedanceMode ? trayRefs.filter((ref) => ref.type === "video").length : 0;
  const trayAudioCount = seedanceMode ? trayRefs.filter((ref) => (ref.type as SeedanceRefType) === "audio").length : 0;
  const frameAsWords = frameTokensAsWords(model);
  const promptText = seedanceMode
    ? seedancePromptText(parts, trayOmniImageCount, imageIndexMap, trayVideoCount, videoIndexMap, trayAudioCount, audioIndexMap, frameAsWords) ||
      normalizeSeedancePromptTokens(text, imageIndexMap, videoIndexMap, audioIndexMap, frameAsWords)
    : usesMediaRefTokens(model)
      ? normalizeMediaRefTokensBasic(text) // 이미지 모델 등: 알약(@imageN)을 CLI 용 <<<imageN>>> 원형으로(바이트 동일)
      : text;
  // ★CLI 프롬프트는 반드시 한 줄 — 프롬프트에 줄바꿈이 있으면 Higgsfield 가 레퍼런스(입력 이미지)를 못 붙여
  //  '엉뚱한 결과물'이 나온다(실측). 줄바꿈은 display_prompt 에만 남긴다. seedance/비-seedance 두 경로 모두 커버.
  const cliPrompt = (promptText || "").replace(/[^\S\n]*\n[^\S\n]*/g, " ").replace(/[^\S\n]+/g, " ").trim();
  // 프레임 토큰만 쓴 프롬프트는 토큰을 지우면 비는데, 이 모델들은 CLI 가 프롬프트를 필수로 요구한다(`model get` 의 required) → 이유를 알린다.
  if (!cliPrompt && text.trim() && FRAME_PROMPT_REQUIRED_MODELS.has(model)) {
    return { body: null, error: "이 모델은 프롬프트 글이 있어야 합니다 — 첫·끝 프레임 표시만으로는 만들 수 없습니다" };
  }
  // Kling 4.5 Preview 는 참고 이미지(역할 없는 그림)를 쓰면 글이 필수다(힉스필드 설명 2026-12-18) — 프레임만이면 지금처럼 선택. 에이전트 _reference_prompt_error 와 같다.
  if (!cliPrompt && model === "kling_4_5_preview" && refs.some((ref) => ref.role !== "@Start" && ref.role !== "@End")) {
    return { body: null, error: t("참고 이미지를 쓰면 프롬프트 글이 필요합니다") };
  }
  // Muse 두 모델과 MAGI-2.5 는 참고만으로 만들 수 없다 — 글이 늘 필수(배포 1218d 리뷰 F-03, 에이전트 _PROMPT_REQUIRED_MODELS·서버 models 와 같은 표)
  if ((!cliPrompt || cliPrompt === "(no text)") && (model === "muse_image_2_0" || model === "muse_video_2_0" || model === "magi_2_5")) {
    return { body: null, error: t("이 모델은 프롬프트 글이 있어야 합니다") };
  }

  if (model === "happy_wan_prime" && params.resolution === "4k" && Array.from(cliPrompt).length > 20_000) {
    return { body: null, error: t("Happy Wan Prime의 4K 프롬프트는 20,000자까지 입력할 수 있습니다.") };
  }

  return {
    error: null,
    body: {
      prompt: cliPrompt || "(no text)",
      display_prompt: displayPrompt || undefined,
      model,
      params,
      tags: tags?.length ? tags : undefined,
      auto_tags: armedAutoTags,
      references: refs.map((ref) => ({
        ...assetIdentity(ref),
        file_path: ref.file_path,
        type: ref.type,
        role: ref.role,
        name: ref.name,
        thumbnail: ref.thumb,
        source_gen_id: ref.source_gen_id,
      })),
      project_id: activeProjectId,
      folder_path: folderPath || undefined,
      ...(assetDestinations?.length ? { asset_destinations: assetDestinations } : {}),
    },
  };
}

// 이미지 레퍼런스의 최소 변(px) — 이보다 작으면 힉스필드가 사유 없이 실패한다(2026-11-19 유료 실측: Kling 4.0·Flash 299 실패·300 성공,
// Wan 3.0·Prime 224 실패·240 성공). 에이전트(agent_push._reference_image_error)가 같은 값으로 한 번 더 막는다.
// 프롬프트를 필수로 요구하는 프레임 모델(CLI `model get` 의 required: Gemini·Wan·Prime·H3 Max·MAGI-2·Happy Wan·Prime). Kling·Flash·H3 는 선택이다.
const FRAME_PROMPT_REQUIRED_MODELS: ReadonlySet<string> = new Set([
  "gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3_max", "magi_2", "magi_2_5", "happy_wan", "happy_wan_prime",
]);

const MIN_REF_IMAGE_SIDE: Record<string, number> = { kling4_0: 300, kling_4_0_flash: 300, wan3_0: 240, wan3_0_prime: 240 };

/** 제출 직전(비동기): 원본 이미지 크기를 재서 모델의 최소 변보다 작으면 이유를, 아니면 null. 못 재면(원본 로드 실패·시간 초과) 막지 않는다 —
 *  썸네일로 대신 재지 않는다(썸네일은 원본보다 작아 큰 원본을 잘못 막는다). */
export async function referenceImageSizeError(
  model: string,
  refs: readonly { type?: string; file_path?: string; name?: string }[],
): Promise<string | null> {
  const min = MIN_REF_IMAGE_SIDE[model];
  if (!min) return null;
  const images = refs.filter((ref) => ref.type === "image" && ref.file_path);
  const sizes = await Promise.all(images.map((ref) => measureImageSize(refSrc(ref.file_path as string) || "")));
  for (let i = 0; i < images.length; i += 1) {
    const size = sizes[i];
    if (size && Math.min(size.width, size.height) < min) {
      return `이 모델은 이미지 레퍼런스의 가로·세로가 ${min}px 이상이어야 합니다 — "${images[i].name || "이미지"}" 은 ${size.width}×${size.height} 입니다. 더 큰 이미지로 바꿔 주세요.`;
    }
  }
  return null;
}
