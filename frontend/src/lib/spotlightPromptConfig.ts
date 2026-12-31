// SpotlightPrompt 옵션 표시/검증 보조값.
import { hubHasFeature } from "./hubFeatures";

export const AUDIO_MODELS_V1 = ["seed_audio", "seed_audio_1_5", "elevenlabs_v4", "elevenlabs_v4_turbo", "qwen_audio_tts"] as const;
/** 목소리 없이 참고 자료로도 만드는 음성 모델. */
export const isSeedAudio = (model: string): boolean => model === "seed_audio" || model === "seed_audio_1_5";
export const AUDIO_PARAMS: Record<string, readonly string[]> = {
  text2speech_v2: ["variant", "voice_id", "voice_type"],
  seed_audio: ["voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"],
  seed_audio_1_5: ["voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"],
  elevenlabs_v4: ["voice_id", "voice_type", "stability", "similarity_boost"],
  elevenlabs_v4_turbo: ["voice_id", "voice_type", "stability", "similarity_boost"],
  qwen_audio_tts: ["voice_id", "voice_type", "instruction", "language", "speech_rate", "pitch_rate", "volume", "format", "sample_rate", "seed"],
};
export const isTtsModel = (model: string): boolean => Object.prototype.hasOwnProperty.call(AUDIO_PARAMS, model);

// ElevenLabs 오디오 태그 — 힉스필드 웹 v4 대사 칸의 `+ 태그` 목록 그대로(2026-10-28 웹 번들). 대본 글자([sighing])로 들어간다.
//  웹은 v4 에서만 태그 단추를 보이지만, 유료 시험에서 v3(text2speech_v2·elevenlabs)도 태그대로 연기했다(10-28 Jay 판정).
//  같은 모델의 MiniMax·Seed Speech, v4 Turbo 는 확인 안 함 — 켜지 않는다.
export const AUDIO_TAG_GROUPS: [string, string[]][] = [
  ["Emotion", ["weak", "angry", "bored", "menacing", "playful", "tired", "excited"]],
  ["Vocalizations", ["clears throat", "coughing", "chuckling", "sighing", "sniffling", "yawning", "laughing", "sharp exhale", "scoffing", "humming", "panting", "gasping"]],
  ["Delivery", ["whispering", "singing", "slowly", "softly", "pause", "voice breaking"]],
  ["Character", ["sleepy drowsy voice", "witch voice", "drunken voice"]],
  ["Sound effects", ["keyboard typing", "echoing", "knocking on door", "bell ringing", "phone ringing", "dog barking", "crowd cheering", "applause", "rain falling", "drum roll", "heartbeat", "engine starting"]],
];
export const audioTagModel = (model: string, variant?: unknown): boolean =>
  model === "elevenlabs_v4" || (model === "text2speech_v2" && variant === "elevenlabs");
/** `[` 목록 — 검색어를 담은 태그(묶음 순서), 똑같은 태그가 없으면 검색어 그대로를 끝에(Custom — 웹과 같다). */
export function audioTagMatches(query: string): { group: string; tag: string }[] {
  const q = query.trim().toLowerCase();
  const hits = AUDIO_TAG_GROUPS.flatMap(([group, tags]) => tags.filter((tag) => tag.includes(q)).map((tag) => ({ group, tag })));
  return q && !hits.some((h) => h.tag === q) ? [...hits, { group: "Custom", tag: query.trim() }] : hits;
}

// 보이스 체인지·번역(2-B) — 영상 1개를 받는 프롬프트 없는 워크플로. backend/app/models.py VIDEO_VOICE_* 와 같아야 한다
//  (언어 표는 백엔드 정의 일치 시험이 직접 읽는다 — 형식 ["코드", "이름"] 을 유지할 것).
export const VIDEO_VOICE_MODELS = ["voice_change", "dubbing"] as const;
export const isVideoVoiceModel = (model: string): boolean => (VIDEO_VOICE_MODELS as readonly string[]).includes(model);
/** Audio 의 세 가지 일 ↔ 실행 키. 일은 모델에서 나온다 — 재사용·복원이 모델만 돌려줘도 같은 일로 돌아온다. */
export const AUDIO_TASK_MODELS: Record<string, string> = { "voice-change": "voice_change", translate: "dubbing" };
export const audioTaskOf = (model: string): string => model === "voice_change" ? "voice-change" : model === "dubbing" ? "translate" : "tts";
export const DUBBING_LANGUAGES: [string, string][] = [
  ["kor", "한국어"], ["eng", "영어"], ["jpn", "일본어"], ["cmn", "중국어(표준)"], ["spa", "스페인어"], ["fra", "프랑스어"],
  ["deu", "독일어"], ["ita", "이탈리아어"], ["por", "포르투갈어"], ["rus", "러시아어"], ["hin", "힌디어"], ["ara", "아랍어"],
  ["tur", "튀르키예어"], ["pol", "폴란드어"], ["ind", "인도네시아어"], ["fil", "필리핀어"], ["swe", "스웨덴어"], ["fin", "핀란드어"],
];
export const VIDEO_VOICE_INPUT_ERROR = "영상 1개를 넣으세요";
export function videoVoiceReferenceError(refs: { type: string; file_path?: string }[]): string | null {
  return refs.length !== 1 || refs[0].type !== "video" || !refs[0].file_path ? VIDEO_VOICE_INPUT_ERROR : null;
}
/** 견적 문맥 — 실제 입력 파일에서 읽은 길이(초)와 그 입력의 식별자. 번역 fps 는 모르면 넣지 않는다(CLI 기본 25). */
export interface VideoCostContext { duration: number; fps?: number; input_ref: string }
export const videoVoiceInputRef = (ref: { asset_content_id?: string | null; file_path: string }): string => ref.asset_content_id || ref.file_path;

export const audioModelBlocked = (model: string): string | null =>
  ((AUDIO_MODELS_V1 as readonly string[]).includes(model) && !hubHasFeature("audio-models-v1"))
  || (isVideoVoiceModel(model) && !hubHasFeature("video-voice-v1")) ? "서버 업데이트 필요" : null;

// 모델별 '추천' 목소리 — CLI voices list 에는 모델 구분이 없어, 힉스필드 웹 목록을 이름→CLI id 로 고정한다(2026-10-28 비로그인 화면,
//  끝까지 스크롤해 센 값: Qwen 만 47개, 나머지 엔진은 114 전부라 표가 없다). 추천만 표시하고 나머지를 막지 않는다(Jay 결정 ①·Codex A6).
//  shortcut: 힉스필드가 목록을 바꾸면 낡는다 — CLI 가 모델별 목소리를 줄 때 이 표를 없앤다.
const QWEN_WEB_VOICE_IDS: ReadonlySet<string> = new Set([
  "30fc8796-ceb6-4a66-b3a7-4a145ef7f346", "d8ba9f14-8a24-44db-932b-99e16c45bd32", "6b3e3642-f7b7-4cb8-9688-51e233c4b92f",
  "6b528d43-c056-4a2f-9d82-1591a7ba13b0", "caeba733-3c17-43db-863e-69c7025512cd", "858499d9-fef5-40e1-bc29-b4dc661dc283",
  "8911390e-4b59-459b-ba84-19010917e1df", "549ff70a-3ee7-4f04-a4d9-89a24fab7709", "0178ef57-ada4-43d9-992b-8d9221045bb4",
  "b9c5c5db-4eb7-468a-a0b7-d06423af0335", "6f98d3dd-324f-4845-8c28-c1d1647a06cd", "9eb5a147-c322-4f8a-8bc5-a30679dfaf5c",
  "023ebf5e-1970-40d8-825c-a5ef6a1dd4ff", "75e72cd5-011b-4130-a474-e8b1ab341f04", "f6448975-768e-4327-b932-1b7c973d58e9",
  "c2acff45-84b2-4974-892d-89fa2d4e5598", "f32c8f51-449e-4ddf-bdf7-1527e11df917", "c25f78a0-714e-42af-8da3-a399cef94968",
  "1ad38ba4-9cc4-4f2f-9fde-b0fefdf67ae5", "1fb253b8-928b-4d29-a349-f242a71eaddf", "fa64fba4-ad02-405e-99d0-1f085d87c706",
  "dc382508-c8bd-443c-8cb2-46e57b8d2e6f", "b0f766b7-8703-4bd1-b973-f857c36837b6", "80914268-dfae-4f76-8306-36f2d55f58f8",
  "573e5163-59b3-4926-aab1-951ef2985f81", "3811e986-0891-47cf-a1f5-78a1d62a547a", "d0374db1-44b9-4f05-939e-0a9ae9dbbe6a",
  "d9d5c263-f84e-4752-97b5-3750fcc6fd2f", "f1373f24-3b96-433f-9a68-e595810ef608", "530df032-c311-483b-a750-cb3c9e1bcdfd",
  "b57b22a0-f287-405b-bc82-6f08f5e6bb1f", "ef70cc83-3015-4bad-9359-0ea968c43ec0", "375a3398-e3b4-4f91-845d-42181e352899",
  "95429266-c0ac-4137-a209-63b8812b0f23", "27c04473-84a9-4b60-a41f-c8e8458bd4f1", "c3204739-4084-41a3-9dc5-c805b307ec18",
  "ed69c516-92d2-4b30-a967-617737a342e5", "f1e8226e-2248-4d5f-b43c-0a79e9949dbf", "e9cfbbf0-4476-46be-b396-596eb774b165",
  "43173c95-3ec8-446a-a162-6504332c578b", "e5666b9c-99a2-4fac-8b4e-abee078b186d", "ca83ca7f-c186-493d-bd69-0d765fa861b2",
  "d081b915-6623-4a44-bacf-80d0f1c90a03", "41023a48-71ab-478a-bea7-c7b5a78f6b36", "7c2133e5-68ab-511f-9aed-9a67664382b1",
  "80924413-1ea8-4e64-9719-e00b86796f05", "73a45c18-0c56-4642-a61e-f6b303f8ded1",
]);
export function recommendedVoiceIds(model: string): ReadonlySet<string> | null {
  return model === "qwen_audio_tts" ? QWEN_WEB_VOICE_IDS : null;
}

/** 레퍼런스 칸을 보일까 — 레퍼런스를 안 받는 음성 모델이라도 남은 것이 있으면 보인다. 숨기면 지울 길 없이 제출만 막힌다(Codex A-1). */
export const refTrayShown = (model: string, refCount: number): boolean => !isTtsModel(model) || isSeedAudio(model) || refCount > 0;
/** Seed Audio 가 받는 오디오 참고 수 — 1.5 는 목소리와 합쳐 6개(2026-12-29 견적), 1.0 은 3개. */
export const seedAudioRefMax = (model: string, voice: boolean): number => (model === "seed_audio_1_5" ? 6 : 3) - (voice ? 1 : 0);

export function audioReferenceError(model: string, params: Record<string, unknown>, refs: { type: string; file_path?: string }[]): string | null {
  if (!isTtsModel(model)) return null;
  if (!isSeedAudio(model)) return refs.length ? "이 음성 모델에는 레퍼런스를 사용할 수 없습니다" : null;
  if (model === "seed_audio_1_5") { // 이미지 참고 없음(CLI "Model does not accept --image-references")
    if (refs.some((r) => r.type !== "audio" || !r.file_path)) return "Seed Audio 1.5에는 오디오 파일만 사용할 수 있습니다";
    return refs.length > seedAudioRefMax(model, !!params.voice_id)
      ? "Seed Audio 1.5의 오디오 레퍼런스는 목소리 선택 시 5개, 미선택 시 6개까지 사용할 수 있습니다" : null;
  }
  const images = refs.filter((r) => r.type === "image").length;
  const audios = refs.filter((r) => r.type === "audio").length;
  if (images + audios !== refs.length || refs.some((r) => !r.file_path)) return "Seed Audio에는 이미지 또는 오디오 파일만 사용할 수 있습니다";
  if (images && audios) return "Seed Audio의 이미지와 오디오 레퍼런스는 함께 사용할 수 없습니다";
  if (images > 1) return "Seed Audio의 이미지 레퍼런스는 1개까지 사용할 수 있습니다";
  if (images && params.voice_id) return "Seed Audio의 목소리와 이미지 레퍼런스는 함께 사용할 수 없습니다";
  if (audios > (params.voice_id ? 2 : 3)) return "Seed Audio의 오디오 레퍼런스는 목소리 선택 시 2개, 미선택 시 3개까지 사용할 수 있습니다";
  return null;
}

export function audioParamsError(model: string, params: Record<string, unknown>): string | null {
  if (!isTtsModel(model)) return null;
  if (Object.keys(params).some((key) => !AUDIO_PARAMS[model].includes(key))) return "지원하지 않는 음성 생성 옵션입니다";
  if (!isSeedAudio(model) || params.voice_id != null || params.voice_type != null) {
    if (typeof params.voice_id !== "string" || !params.voice_id.trim() || params.voice_type !== "preset") return "공식 프리셋 목소리를 선택하세요";
  }
  for (const [key, value] of Object.entries(params)) {
    if (["stability", "similarity_boost", "speech_rate", "pitch_rate", "loudness_rate", "volume", "sample_rate", "seed"].includes(key)) {
      const integer = ["volume", "sample_rate", "seed", "loudness_rate"].includes(key) || isSeedAudio(model);
      if (typeof value !== "number" || !Number.isFinite(value) || integer && !Number.isSafeInteger(value)) return "음성 생성 숫자 옵션을 확인하세요";
      if (["stability", "similarity_boost"].includes(key) && (value < 0 || value > 1)) return "안정성과 유사도는 0~100% 범위에서 선택하세요";
    } else if (typeof value !== "string") return "음성 생성 옵션의 형식이 올바르지 않습니다";
  }
  if (model === "seed_audio_1_5" && params.format === "ogg_opus" && params.sample_rate != null && params.sample_rate !== 48000) return "ogg_opus 는 48000Hz 로만 만들 수 있습니다";
  if (params.language != null && !["zh", "en", "fr", "de", "ja", "ko", "ru", "pt", "th", "id", "vi", "it", "ms"].includes(String(params.language))) return "지원하지 않는 음성 언어입니다";
  return null;
}

// duration 초 범위 — CLI 스키마(model get)에 min/max 가 없어 모델 스펙(models_explore)으로 보강.
const DURATION_RANGE: Record<string, { min: number; max: number }> = {
  seedance_2_5: { min: 4, max: 30 }, // 실측(generate cost): 3 거부·30 허용·31 거부. 6.5크레딧/초(720p)
  seedance_2_6: { min: 4, max: 30 }, // 2026-12-29 견적·힉스필드 설명. 7크레딧/초(720p)
  seedance_2_6_flash: { min: 4, max: 30 }, // 같은 날. 1.5크레딧/초(720p)
  seedance_2_0: { min: 4, max: 15 },
  seedance_2_0_mini: { min: 4, max: 15 },
  gemini_omni: { min: 4, max: 10 }, // 실측(generate cost): 4 미만/10 초과 거부
  // 2026-11-19 R&D 견적(generate cost, 글→영상 기준) — 허용·거부 경계를 직접 쟀다. 칸 밖 값은 견적이 '없음'으로 나온다.
  kling4_0: { min: 3, max: 30 }, // 1·2 거부, 3·4·30 허용, 31 거부
  kling_4_0_flash: { min: 3, max: 20 }, // 3~20 허용, 22·25·30 거부(21 은 재지 않음)
  gemini_omni_flash_1_2: { min: 3, max: 15 }, // 3~15 허용, 16·18·20·30 거부. 참조·처음끝 그림·이어 붙이기는 10초까지(CLI 규칙)
  wan3_0: { min: 2, max: 30 }, // 1 거부, 2·4·30 허용, 31 거부(CLI 규칙: -1 스마트 길이 또는 2~30)
  wan3_0_prime: { min: 2, max: 30 }, // 2·4·30 허용
  minimax_h3: { min: 5, max: 15 }, // 견적: 2·3 거부, 4·5·10·15 허용, 16·20 거부 — 그러나 4초는 실제 생성이 세 번 실패(11-19 R&D)해 5초부터
  minimax_h3_max: { min: 5, max: 15 }, // 2·3·4 거부, 5·6·10·15 허용(15 위는 재지 않음)
  magi_2: { min: 4, max: 30 }, // 2026-11-27 견적: 3·31 거부, 4·30 허용(정수)
  magi_2_5: { min: 4, max: 30 }, // 2026-12-29 견적: 3·31 거부, 4·30 허용
  happy_wan: { min: 2, max: 45 }, // 2026-12-08 견적: 1·46 거부, 2·45 허용(정수)
  happy_wan_prime: { min: 2, max: 45 }, // 같은 날 견적: 1·46 거부, 2·45 허용
  kling_4_5_preview: { min: 3, max: 45 }, // 2026-12-15 견적: 1·2·60 거부, 3·45 허용(힉스필드 설명도 3~45)
  muse_video_2_0: { min: 4, max: 30 }, // 2026-12-18 견적: 1·2·3·31 거부, 4·30 허용(힉스필드 설명도 4~30, 늘리기는 새 구간 길이)
};

// 참조가 붙으면 길이 상한이 더 낮은 모델 — CLI 가 "References, first/last frames and extensions support at most 10 seconds" 로 거절한다
// (2026-11-19 generate cost 실측: Gemini Omni Flash 1.2 의 reference-to-video·extend 는 10초 · 11초부터 거절, edit 은 15초까지 통과).
// 글만 쓰는 모드(text-to-video)는 15초까지. 그림을 넣으면 에이전트가 reference-to-video 로 맞추므로(agent_push) 참조가 있으면 같은 상한을 쓴다.
const REF_DURATION_CAP: Record<string, { max: number; modes: readonly string[] }> = {
  gemini_omni_flash_1_2: { max: 10, modes: ["reference-to-video", "extend"] },
};
const REF_AUTO_MODES: ReadonlySet<string> = new Set(["", "text-to-video", "image-to-video", "reference-to-video"]);

/** 지금 붙은 레퍼런스 요약 — 개수(종류 무관)와 시작·끝 프레임 지정 여부. */
export interface RefSummary { count: number; start: boolean; end: boolean }
export const NO_REFS: RefSummary = { count: 0, start: false, end: false };
const roleOf = (ref: { role?: string }, prefix: string) => String(ref.role ?? "").toLowerCase().startsWith(prefix);
/** 제출 직전 레퍼런스(역할 포함)에서 요약을 만든다. */
export function summarizeRefs(refs: readonly { role?: string }[]): RefSummary {
  return { count: refs.length, start: refs.some((r) => roleOf(r, "@start")), end: refs.some((r) => roleOf(r, "@end")) };
}

/** 지금 모드·참조에서 길이 상한(초) — 따로 상한이 없으면 null.
 *  Gemini: 시작 프레임 한 장만(이미지→영상)은 15초까지, 시작+끝·참조·이어붙이기는 10초까지(CLI 실측). */
export function referenceDurationCap(model: string, mode: unknown, refs: RefSummary): number | null {
  const cap = REF_DURATION_CAP[model];
  if (!cap) return null;
  const m = String(mode ?? "");
  if (cap.modes.includes(m) && (m !== "reference-to-video" || refs.count > 0)) return cap.max;
  if (refs.count === 0 || !REF_AUTO_MODES.has(m)) return null;
  return refs.start && !refs.end && refs.count === 1 ? null : cap.max;
}

export function durationRange(model: string, fallback: number, ctx?: { mode?: unknown; refs?: RefSummary }): { min: number; max: number } {
  const base = DURATION_RANGE[model] || { min: 1, max: Math.max(12, fallback * 2) };
  const cap = ctx ? referenceDurationCap(model, ctx.mode, ctx.refs ?? NO_REFS) : null;
  return cap == null ? base : { min: base.min, max: Math.min(base.max, cap) };
}

// 이 영상 모델들이 받지 않는 참조 — CLI 가 제출 때 거절한다(2026-11-19 generate cost 실측). 칸은 막지 않고 제출 전에 이유를 알린다.
//  · Kling 4.0·Flash·Gemini: 오디오 참조 없음("Model does not accept --audio-references")
//  · MiniMax H3·H3 Max: 오디오 참조는 이미지나 영상 참조가 함께 있어야 한다
const NO_AUDIO_REFERENCE: ReadonlySet<string> = new Set(["kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2"]);
const AUDIO_NEEDS_VISUAL: ReadonlySet<string> = new Set(["minimax_h3", "minimax_h3_max"]);
// 시작·끝 프레임(2026-11-19 generate cost 실측): Kling 4.0·Flash 는 프레임과 다른 참조를 함께 쓸 수 있지만(Flash 는 끝 프레임 없음),
//  Gemini·Wan·MiniMax 는 프레임을 다른 참조와 못 섞는다("cannot be mixed/combined with reference media"). 끝 프레임은 시작 프레임이 있어야 한다.
//  Kling 4.5 Preview 도 프레임과 참고 이미지를 못 섞는다(힉스필드 설명 "Cannot be combined with start_image or end_image", 2026-12-18).
const NO_FRAME_MIX: ReadonlySet<string> = new Set(["gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3", "minimax_h3_max", "magi_2", "magi_2_5",
  "happy_wan", "happy_wan_prime", "kling_4_5_preview"]);
// Happy Wan·Prime 은 끝 프레임만 넣어도 된다(힉스필드 설명 "end_image can be used alone" · 2026-12-08 견적 통과) — '끝은 시작과 함께' 검사에서 뺀다.
//  Kling 4.5 Preview 도 끝 프레임 단독 견적 통과(2026-12-15).
const END_FRAME_ALONE: ReadonlySet<string> = new Set(["happy_wan", "happy_wan_prime", "kling_4_5_preview"]);
// 이미지만 받는 영상 모델 — Kling 4.5 Preview(2026-12-18 견적: --video-references "Model does not accept video media inputs").
//  에이전트 _IMAGE_REFS_ONLY_MODELS 와 같은 규칙.
const IMAGE_REFS_ONLY: ReadonlySet<string> = new Set(["kling_4_5_preview"]);
// 고치기·이어붙이기의 영상 수와 함께 넣을 수 있는 종류는 CLI 모델마다 다르다.
const WAN_EDIT = { video: "one", noFrames: true } as const;
const WAN_EXTEND = { video: "any", onlyVideo: true } as const;
const VIDEO_MODE_REFS: Record<string, Record<string, {
  video: "one" | "any"; noFrames?: boolean; noAudio?: boolean; onlyVideo?: boolean;
}>> = {
  happy_wan: { video_edit: WAN_EDIT, video_extend: WAN_EXTEND },
  happy_wan_prime: { video_edit: WAN_EDIT, video_extend: WAN_EXTEND },
  // 늘리기는 첫 영상을 이어 가고 나머지 영상·이미지·오디오를 참고로 받는다(2026-12-22 model get 규칙·힉스필드 설명)
  muse_video_2_0: { video_edit: { video: "one", noAudio: true }, video_extend: { video: "any", noFrames: true } },
  gemini_omni_flash_1_2: { edit: WAN_EDIT, extend: { video: "one", onlyVideo: true } },
  kling4_0: { "video-edit": { video: "any" } },
  kling_4_0_flash: { "video-edit": { video: "any" } },
};

function videoModeReferenceError(
  model: string, mode: unknown, refs: readonly { type: string; role?: string }[],
): string | null {
  const rule = VIDEO_MODE_REFS[model]?.[String(mode ?? "")];
  if (!rule) return null;
  const videos = refs.filter((ref) => ref.type === "video").length;
  if (rule.video === "one" && videos !== 1) return "이 모드에는 영상 레퍼런스가 정확히 1개 필요합니다.";
  if (!videos) return "이 모드에는 영상 레퍼런스가 1개 이상 필요합니다.";
  if (rule.onlyVideo && refs.length !== videos) return "이 모드에는 영상 레퍼런스만 넣을 수 있습니다.";
  if (rule.noFrames && refs.some((ref) => roleOf(ref, "@start") || roleOf(ref, "@end"))) {
    return "이 모드에는 시작·끝 프레임을 넣을 수 없습니다.";
  }
  if (rule.noAudio && refs.some((ref) => ref.type === "audio")) return "이 모드에는 오디오 레퍼런스를 넣을 수 없습니다.";
  return null;
}

export function videoReferenceError(model: string, refs: readonly { type: string; role?: string }[], mode?: unknown): string | null {
  const modeError = videoModeReferenceError(model, mode, refs);
  if (modeError) return modeError;
  if (IMAGE_REFS_ONLY.has(model) && refs.some((r) => r.type !== "image")) return "이 모델은 영상·오디오 레퍼런스를 받지 않습니다. 이미지만 넣으세요.";
  // Kling 4.5 Preview 는 start_image·end_image 를 한 장씩만 받는다(배포 1218d 리뷰 B-05 — 에이전트·서버와 같은 규칙)
  if (IMAGE_REFS_ONLY.has(model) && (refs.filter((r) => roleOf(r, "@start")).length > 1 || refs.filter((r) => roleOf(r, "@end")).length > 1))
    return "시작·끝 프레임은 한 장씩만 넣을 수 있습니다.";
  const audio = refs.filter((r) => r.type === "audio").length;
  if (audio && NO_AUDIO_REFERENCE.has(model)) return "이 모델은 오디오 레퍼런스를 받지 않습니다. 오디오를 빼고 생성하세요.";
  if (audio && AUDIO_NEEDS_VISUAL.has(model) && audio === refs.length) return "오디오 레퍼런스는 이미지나 영상 레퍼런스와 함께 넣어야 합니다.";
  const start = refs.some((r) => roleOf(r, "@start"));
  const end = refs.some((r) => roleOf(r, "@end"));
  const others = refs.filter((r) => !roleOf(r, "@start") && !roleOf(r, "@end")).length;
  if (NO_FRAME_MIX.has(model) || model === "kling4_0" || model === "kling_4_0_flash") { // NO_FRAME_MIX 에 Kling 4.5 Preview 포함
    if (end && !start && !END_FRAME_ALONE.has(model)) return "끝 프레임(@eimage)은 시작 프레임(@simage)과 함께 넣어야 합니다.";
    if (end && model === "kling_4_0_flash") return "Kling 4.0 Flash 는 끝 프레임을 받지 않습니다. 시작 프레임만 쓰세요.";
    if ((start || end) && others && NO_FRAME_MIX.has(model)) return "이 모델은 시작·끝 프레임을 다른 레퍼런스와 함께 쓸 수 없습니다. 프레임만 남기거나 레퍼런스만 쓰세요.";
  }
  return null;
}

// 레퍼런스 개수 한도 — 넘으면 힉스필드(CLI 검증)가 거절하는데 거절이 제출 허가 뒤라 '확인 필요' 기록이 남는다. 제출 전에 막는다.
//  2026-11-19 실측(generate cost·generate create): Kling 4.0·Flash 이미지 10(시작·끝 프레임 포함)·영상 5 · Gemini 이미지 7·영상 3 ·
//  Wan 3.0·Prime 이미지 10·영상 5 · MiniMax H3·Max 이미지 9·영상 3·오디오 3(H3 는 CLI 검증, Max 는 10·4·4 가 생성 단계에서 실패, 9·3·3 은 통과) ·
//  Seedance 2.0·Mini 이미지 9(프레임 포함)·영상 3·오디오 3 · Seedance 2.5 이미지 30 · Nano Banana 2 Lite·Pro 이미지 14 · Seedream 5.5·Pro·Flash 이미지 10.
//  한도가 안 나온 종류는 적지 않았다(Wan 오디오는 1개만 통과 — 길이 합계 한도로 보이나 개수로는 못 정했다).
const REF_COUNT_LIMITS: Record<string, { image?: number; video?: number; audio?: number }> = {
  kling4_0: { image: 10, video: 5 }, kling_4_0_flash: { image: 10, video: 5 },
  gemini_omni_flash_1_2: { image: 7, video: 3 },
  wan3_0: { image: 10, video: 5 }, wan3_0_prime: { image: 10, video: 5 },
  minimax_h3: { image: 9, video: 3, audio: 3 }, minimax_h3_max: { image: 9, video: 3, audio: 3 },
  seedance_2_0: { image: 9, video: 3, audio: 3 }, seedance_2_0_mini: { image: 9, video: 3, audio: 3 },
  seedance_2_5: { image: 30, video: 10, audio: 10 }, // 영상·오디오는 힉스필드 모델 설명 값
  // 2026-12-29 CLI 규칙·힉스필드 설명 값(2.6 이미지 31·합계 51, Flash 이미지 11·영상 6 은 견적이 거부)
  seedance_2_6: { image: 30, video: 10, audio: 10 }, seedance_2_6_flash: { image: 10, video: 5, audio: 5 },
  nano_banana_2_lite: { image: 14 }, nano_banana_pro: { image: 14 },
  nano_banana_3: { image: 14, video: 10 }, // 힉스필드 모델 설명 값(2026-12-09) — 견적·생성으로 경계는 재지 않았다
  seedream_5_5: { image: 10 }, seedream_v5_pro: { image: 10 }, seedream_5_0_flash: { image: 10 },
  // MAGI-2 — 힉스필드 모델 목록에 적힌 값(2026-11-27). 견적은 개수를 검사하지 않아(11장 통과) 실제 거절 경계는 재지 않았다.
  magi_2: { image: 10, video: 5, audio: 5 },
  magi_2_5: { image: 50, video: 10, audio: 10 }, // 힉스필드 공식 글 값(2026-12-28, 합계 70) — 견적은 영상 11 만 거부하고 이미지·오디오는 안 재 실제 경계는 미확인
  // Happy Wan·Prime — 힉스필드 모델 정보 값(이미지 50·영상 10(합계 45초)·오디오 10). 2026-12-08 실제 생성으로 확인: 50+10+10 을 함께 넣어도 생성됨, 이미지 51·오디오 11 은 거절.
  happy_wan: { image: 50, video: 10, audio: 10 }, happy_wan_prime: { image: 50, video: 10, audio: 10 },
  kling_4_5_preview: { image: 10 }, // 힉스필드 설명 "Up to 10 reference images"(2026-12-18) — 견적은 개수를 안 재 실제 경계는 미확인 · 영상·오디오는 videoReferenceError
  // Muse(Meta) 2.0 — 힉스필드 모델 설명 값(2026-12-18): 이미지 2.0 = 참고 이미지 10 · 영상 2.0 = 이미지 20·영상 5(각 4초 이상·합계 30초)·오디오 5. 실제 거절 경계는 재지 않았다.
  muse_image_2_0: { image: 10 }, muse_video_2_0: { image: 20, video: 5, audio: 5 },
};
const REF_TOTAL_LIMITS: Record<string, number> = { seedance_2_0: 12, seedance_2_0_mini: 12, minimax_h3_max: 12, seedance_2_5: 50,
  seedance_2_6: 50, seedance_2_6_flash: 50 };
// 모든 모델 공통 레퍼런스 합계 상한 — 서버 제출 허가(models.MAX_SUBMITTED_REFS)·에이전트 _MAX_TOTAL_REFS 와 같은 값.
const MAX_TOTAL_REFS = 70;
const COUNT_LABEL = { image: "이미지", video: "영상", audio: "오디오" } as const;

/** 모델 목록에는 종류별 한도와 모델 고유 합계 한도만 표시한다. */
export function modelReferenceLimits(model: string) {
  const limits = REF_COUNT_LIMITS[model];
  const items = (["image", "video", "audio"] as const).flatMap((kind) => {
    const max = limits?.[kind];
    return max ? [{ kind, label: COUNT_LABEL[kind], max }] : [];
  });
  return { items, total: REF_TOTAL_LIMITS[model] };
}

/** 넘침 줄 한 칸 — "이미지 11/10" */
export interface RefCountItem { kind: keyof typeof COUNT_LABEL; label: string; count: number; max: number; over: boolean }
/** 종류별 개수·한도 → 하나라도 넘치면 줄에 적을 칸들, 아니면 null(평소엔 숨김 — 넘칠 때만 보인다, Jay 11-27).
 *  한도가 없는 종류는 뺀다. 한도 0 인 종류는 넣은 것이 있을 때만 적는다(Comfy 칸 없는 영상). */
export function overLimitItems(
  counts: Partial<Record<RefCountItem["kind"], number>>,
  limits: Partial<Record<RefCountItem["kind"], number>> | undefined,
): RefCountItem[] | null {
  if (!limits) return null;
  const items = (["image", "video", "audio"] as const).flatMap((kind) => {
    const max = limits[kind];
    const count = counts[kind] ?? 0;
    return max == null || (max === 0 && count === 0) ? [] : [{ kind, label: COUNT_LABEL[kind], count, max, over: count > max }];
  });
  return items.some((item) => item.over) ? items : null;
}
/** 모델의 레퍼런스 한도(REF_COUNT_LIMITS)를 넘었는지 — 하단 바·캔버스 생성 카드의 넘침 줄. 시작·끝 프레임은 이미지로 센다(제출 검사와 같다). */
export function referenceOverLimit(model: string, refs: readonly { type: string }[]): RefCountItem[] | null {
  const count = (kind: string) => refs.filter((ref) => ref.type === kind).length;
  return overLimitItems({ image: count("image"), video: count("video"), audio: count("audio") }, REF_COUNT_LIMITS[model]);
}
/** 종류별 개수가 모델 한도를, 또는 합계가 공통 상한을 넘으면 이유를, 아니면 null. 시작·끝 프레임은 이미지로 센다. */
export function referenceCountError(model: string, refs: readonly { type: string }[]): string | null {
  const limits = REF_COUNT_LIMITS[model] ?? {};
  for (const kind of ["image", "video", "audio"] as const) {
    const max = limits[kind];
    const count = refs.filter((ref) => ref.type === kind).length;
    if (max != null && count > max) {
      if (kind === "audio" && (model === "seedance_2_0" || model === "seedance_2_0_mini")) {
        return `오디오 레퍼런스는 ${max}개까지 넣을 수 있습니다 — 지금 ${count}개입니다.`;
      }
      return `이 모델은 ${COUNT_LABEL[kind]} 레퍼런스를 ${max}개까지 넣을 수 있습니다`;
    }
  }
  const total = REF_TOTAL_LIMITS[model];
  if (total != null && refs.length > total) return `이 모델은 레퍼런스를 모두 합쳐 ${total}개까지 넣을 수 있습니다`;
  if (refs.length > MAX_TOTAL_REFS) return `레퍼런스는 모두 합쳐 ${MAX_TOTAL_REFS}개까지 넣을 수 있습니다`;
  return null;
}

/** 길이 칸은 상한으로 줄여 보여 주니(SpotlightOptionsBar) 보내는 값도 같게 — 화면 10초인데 15초가 나가지 않게. */
export function durationForReferences(model: string, mode: unknown, duration: unknown, refs: RefSummary): unknown {
  const cap = referenceDurationCap(model, mode, refs);
  const seconds = Number(duration);
  return cap != null && Number.isFinite(seconds) && seconds > cap ? cap : duration;
}

// 자주 바꾸는 핵심 파라미터만 인라인 칩으로 두고, 나머지는 고급 팝오버로 모은다.
export const SPOTLIGHT_PRIMARY_PARAMS = new Set(["aspect_ratio", "resolution", "duration"]);

// 허용값 제한/표시 게이트와 별개: 유효하지만 CLI가 이 모드에서 무시하는 값.
// 화면에서는 흐리게 + 조작 불가로 두고(2026-09-15 Jay), 값과 전송은 그대로 유지한다
// — 모드를 되돌리면 고르던 값이 살아 있어야 하고, CLI 는 어차피 이 값을 버린다.
export function spotlightIgnoredOptions(model: string, mode: unknown): {
  params: readonly string[];
  note: string | null;
  billingNote?: string;
} {
  // MAGI-2.5 도 고치기 요금은 넣은 영상 길이로 매겨진다(2026-12-29 견적). 비율을 무시한다는 근거는 없어 길이만 잠근다.
  if (model === "magi_2_5" && mode === "video_edit") return {
    params: ["duration"],
    note: "길이는 넣은 영상을 따릅니다.",
    billingNote: "요금도 그 영상 길이로 매겨집니다.",
  };
  if (model === "seedance_2_5" || model === "seedance_2_6" || model === "seedance_2_6_flash") {
    if (mode === "video_edit") return {
      params: ["duration", "aspect_ratio"],
      note: "길이·비율은 넣은 영상을 따릅니다.",
      billingNote: "요금도 그 영상 길이로 매겨집니다.",
    };
    if (mode === "video_extension") return {
      params: ["aspect_ratio"],
      note: "비율은 넣은 영상을 따릅니다.",
    };
  }
  return { params: [], note: null };
}

// ── 모델 드롭다운 '변형' ────────────────────────────────────────────────────
// CLI 모델 하나를 옵션 고정값으로 갈라 **드롭다운에서만** 별도 항목처럼 보여준다. 힉스필드 웹이
// Seedance 2.0 / 2.0 Fast 를 따로 내놓는 것과 같은 표시다.
// ★CLI 에는 `seedance_2_0_fast` 라는 job_type 이 **없다**. 제출·견적·DB 저장은 그대로
//   (model=seedance_2_0, mode=fast) 로 나가므로 카탈로그 대조·재생성·씬 노드·팩트 집계가 전부
//   종전대로 동작한다. 가짜 모델 키를 만들면 저 경로 전부에 번역기를 달아야 한다 — 그래서 화면에서만 가른다.
// 표시명은 CLI 카탈로그 display_name 에 suffix 를 붙여 만든다(힉스필드가 이름을 바꿔도 따라간다).
//  · 2026-09-15 견적 실측(4초): std 480p 12 · 720p 18 · 1080p 36 · 4k 88 / fast 480p 6 · 720p 14.
//    fast 는 1080p·4k 를 CLI 가 명시 거부 → 해상도는 MODEL_CONSTRAINTS(useModels) 가 함께 좁힌다.
//  ★seedance_2_5.mode 는 가르지 않는다 — 속도가 아니라 생성 방식(t2v/omni_reference/video_edit/
//    video_extension)이 갈려 모델 이름으로 표현할 성질이 아니고, 기본값이 틀어지면 레퍼런스가 거부된다.
//  · text2speech_v2.variant(2026-10-28 Jay·Codex 합의): 엔진을 '고급'에 날 값으로 두던 것을 모델 줄로 꺼낸다.
//    표시명은 웹 제품명 — 웹 번들의 엔진 표가 elevenlabs=ElevenLabs v3 · minimax=MiniMax Speech 2.8 HD 로 쓴다(10-28 확인, Jay "이름 바꾸기").
//    vibe_voice·cozy_voice 는 웹에 없는 엔진이라 새 선택지에서 빼되(legacy), 저장된 값은 '기존 설정' 줄로 보존한다.
//    requireChoice: 값이 비면 첫 항목으로 간주하지 않는다 — 복원값에 엔진이 빠졌으면 고를 때까지 막는다(Codex B1).
type ModelVariantEntry = { value: string; suffix: string; name?: string; legacy?: boolean };
type ModelVariantConfig = { param: string; entries: ModelVariantEntry[]; requireChoice?: boolean };
const MODEL_VARIANTS: Record<string, ModelVariantConfig> = {
  seedance_2_0: {
    param: "mode",
    entries: [
      { value: "std", suffix: "" },
      { value: "fast", suffix: " Fast" },
    ],
  },
  text2speech_v2: {
    param: "variant",
    requireChoice: true,
    entries: [
      { value: "elevenlabs", suffix: "", name: "ElevenLabs v3" },
      { value: "minimax", suffix: "", name: "MiniMax Speech 2.8 HD" },
      { value: "seed_speech", suffix: "", name: "Seed Speech" },
      { value: "vibe_voice", suffix: "", name: "Vibe Voice", legacy: true },
      { value: "cozy_voice", suffix: "", name: "Cozy Voice", legacy: true },
    ],
  },
};

const LEGACY_LABEL = " (기존 설정)";

function entryLabel(baseName: string, e: ModelVariantEntry): string {
  return (e.name ?? baseName + e.suffix) + (e.legacy ? LEGACY_LABEL : "");
}

/** 드롭다운 한 줄. 평범한 모델이면 1줄, 변형이 있으면 값마다 1줄(param/value 가 붙는다). */
export type ModelRow = {
  key: string;
  model: string;
  display_name: string;
  param?: string;
  value?: string;
  description?: string;
};

/** legacy 변형은 지금 고른 값일 때만 '기존 설정' 줄로 끼운다(새 선택지로는 내놓지 않는다). */
export function modelRows(
  models: { job_set_type: string; display_name: string }[],
  current?: { model: string; optionValues: Record<string, string | number | boolean> },
): ModelRow[] {
  const out: ModelRow[] = [];
  for (const m of models) {
    const v = MODEL_VARIANTS[m.job_set_type];
    if (!v) {
      out.push({ key: m.job_set_type, model: m.job_set_type, display_name: m.display_name });
      continue;
    }
    const cur = current?.model === m.job_set_type ? String(current.optionValues[v.param] ?? "") : "";
    for (const e of v.entries) {
      if (e.legacy && e.value !== cur) continue;
      out.push({
        key: `${m.job_set_type}:${e.value}`,
        model: m.job_set_type,
        display_name: entryLabel(m.display_name, e),
        param: v.param,
        value: e.value,
      });
    }
  }
  const audioOrder = ["seed_audio", "seed_audio_1_5", "elevenlabs_v4", "elevenlabs_v4_turbo", "text2speech_v2:elevenlabs", "qwen_audio_tts", "text2speech_v2:minimax", "text2speech_v2:seed_speech"];
  if (models.every((m) => isTtsModel(m.job_set_type))) {
    const rank = (key: string) => audioOrder.includes(key) ? audioOrder.indexOf(key) : audioOrder.length;
    out.sort((a, b) => rank(a.key) - rank(b.key));
    for (const row of out) row.description = AUDIO_DESCRIPTIONS[row.key] ?? "저장된 음성 엔진 설정";
  }
  return out;
}

const AUDIO_DESCRIPTIONS: Record<string, string> = {
  seed_audio: "목소리 또는 오디오·이미지 참고로 음성 생성",
  seed_audio_1_5: "목소리 또는 오디오 참고(6개까지)로 음성 생성",
  elevenlabs_v4: "안정성과 목소리 유사도를 조절하는 음성 생성",
  elevenlabs_v4_turbo: "빠른 v4 음성 생성",
  "text2speech_v2:elevenlabs": "ElevenLabs 엔진으로 대본 읽기",
  qwen_audio_tts: "언어와 말하는 방식을 조절하는 음성 생성",
  "text2speech_v2:minimax": "MiniMax 엔진으로 대본 읽기",
  "text2speech_v2:seed_speech": "Seed Speech 엔진으로 대본 읽기",
};

/** 지금 옵션값이 가리키는 변형 값. 아직 안 실렸으면 첫 항목(=기본)으로 본다 — requireChoice 면 빈 값 그대로(""). */
export function currentVariantValue(
  model: string,
  optionValues: Record<string, string | number | boolean>,
): string | null {
  const v = MODEL_VARIANTS[model];
  if (!v) return null;
  const cur = String(optionValues[v.param] ?? "");
  return v.requireChoice ? cur : cur || v.entries[0].value;
}

/** 꼭 골라야 하는 변형이 비었는가 — 제출·씬 저장을 막는 근거(복원값에 엔진이 빠진 경우). */
export function variantChoiceMissing(
  model: string,
  optionValues: Record<string, string | number | boolean>,
): boolean {
  return !!MODEL_VARIANTS[model]?.requireChoice && currentVariantValue(model, optionValues) === "";
}

/** 꼭 골라야 하는 변형 파라미터 이름 — 복원 때 기본값으로 메우지 않을 키. */
export function requiredVariantParam(model: string): string | null {
  const v = MODEL_VARIANTS[model];
  return v?.requireChoice ? v.param : null;
}

/** 생성물 하나의 엔진 표시명(카드·정보 창 등). 변형 이름이 없는 모델이면 null — 호출측이 모델 이름을 쓴다. */
export function variantDisplayName(model: string | null | undefined, params: Record<string, unknown> | null | undefined): string | null {
  const v = model ? MODEL_VARIANTS[model] : undefined;
  const e = v?.entries.find((x) => x.value === params?.[v.param]);
  return e?.name ?? null;
}

/** 모델 칩 글자 — 이름 있는 변형은 그 이름, 꼭 골라야 하는데 비었으면 '엔진 선택'. */
export function modelChipLabel(
  modelName: string,
  model: string,
  optionValues: Record<string, string | number | boolean>,
): string {
  const v = MODEL_VARIANTS[model];
  if (!v) return modelName;
  if (variantChoiceMissing(model, optionValues)) return "엔진 선택"; // 칩 글자 칸(150px)에 들어가게 짧게
  const cur = currentVariantValue(model, optionValues);
  const e = v.entries.find((x) => x.value === cur);
  return e ? entryLabel(modelName, e) : modelName;
}

/** 이 파라미터를 모델 드롭다운이 대신 맡고 있는가 — 맞으면 '고급'에서 감춘다(같은 설정 두 곳 방지). */
export function isVariantParam(model: string, name: string): boolean {
  return MODEL_VARIANTS[model]?.param === name;
}

const ADVANCED_PARAM_ORDER = ["mode", "genre", "bitrate_mode", "thinking_level", "enable_web_search", "enable_image_search", "seed"];

export function spotlightAdvancedParamRank(name: string): number {
  const index = ADVANCED_PARAM_ORDER.indexOf(name);
  return index === -1 ? ADVANCED_PARAM_ORDER.length : index;
}

const PARAM_LABEL: Record<string, string> = {
  aspect_ratio: "비율",
  resolution: "해상도",
  duration: "길이",
  bitrate_mode: "비트레이트",
  genre: "장르",
  mode: "모드",
  prompt_mode: "프롬프트 방식",
  quality: "품질",
  thinking_level: "생각 수준",
  enable_web_search: "웹 검색",
  enable_image_search: "이미지 검색",
  seed: "시드",
  stability: "안정성",
  similarity_boost: "목소리 유사도",
  instruction: "말하는 방식",
  language: "언어",
  target_language: "번역 언어",
  speech_rate: "말하기 속도",
  pitch_rate: "음높이",
  loudness_rate: "음량 조절",
  volume: "음량",
  format: "출력 형식",
  sample_rate: "샘플레이트",
};

export function spotlightParamLabel(name: string): string {
  return PARAM_LABEL[name] || name;
}

const VALUE_LABEL: Record<string, string> = {
  std: "표준(std)",
  fast: "빠름(fast)",
  standard: "표준(standard)",
  high: "고화질(high)",
  auto: "자동(auto)",
};

// 같은 값이 옵션마다 뜻이 다르다 — thinking_level 의 high 는 '고화질'이 아니다.
const PARAM_VALUE_LABEL: Record<string, Record<string, string>> = {
  thinking_level: { minimal: "최소(minimal)", medium: "보통(medium)", high: "깊게(high)" },
  format: { ogg_opus: "OGG", wav: "WAV", mp3: "MP3", pcm: "PCM" },
  language: { "": "자동", zh: "중국어", en: "영어", fr: "프랑스어", de: "독일어", ja: "일본어", ko: "한국어", ru: "러시아어", pt: "포르투갈어", th: "태국어", id: "인도네시아어", vi: "베트남어", it: "이탈리아어", ms: "말레이어" },
  target_language: Object.fromEntries(DUBBING_LANGUAGES),
};

export function spotlightValueLabel(value: string, param = ""): string {
  return PARAM_VALUE_LABEL[param]?.[value] || VALUE_LABEL[value] || value;
}
