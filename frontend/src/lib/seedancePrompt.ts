import type { ChipRef, PromptPart } from "./promptEditor";

export function usesSeedanceMediaRefs(model: string): boolean {
  return model.startsWith("seedance");
}

// mode 가 t2v·omni_reference·video_edit·video_extension 인 영상 모델 — 참고 유무로 앞의 둘을 자동으로 맞춘다(에이전트 _OMNI_MODE_MODELS 와 같은 표).
//  이름이 seedance 로 시작해도 2.0·Mini 의 mode 는 std·fast 라 여기 없다.
export const OMNI_MODE_MODELS: ReadonlySet<string> = new Set(["seedance_2_5", "seedance_2_6", "seedance_2_6_flash", "magi_2_5"]);

// 시작·끝 프레임(@simage·@eimage)을 쓰는 Seedance 밖의 영상 모델 — CLI 가 start_image·end_image 를 받는다(2026-11-19 견적·실생성).
// 모델별 제약(Flash 끝 프레임 없음, Gemini·Wan·MiniMax 는 프레임을 다른 참조와 못 섞음)은 spotlightPromptConfig.videoReferenceError.
export const FRAME_ROLE_MODELS: ReadonlySet<string> = new Set([
  "kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3", "minimax_h3_max", "magi_2", "magi_2_5",
  "happy_wan", "happy_wan_prime", "kling_4_5_preview",
]);
/** 이 모델은 @simage·@eimage 를 시작·끝 프레임으로 읽는다 — Seedance 와 위 모델들. */
export function usesFrameRoles(model: string): boolean {
  return usesSeedanceMediaRefs(model) || FRAME_ROLE_MODELS.has(model);
}
/** 트레이 이미지의 우클릭 역할 메뉴(옴니·시작·끝)를 켤 수 있는 모델·모드. mode 가 있는 모델은 omni_reference 만. */
export function roleMenuAvailable(model: string, mode: unknown): boolean {
  return OMNI_MODE_MODELS.has(model) ? mode === "omni_reference" : FRAME_ROLE_MODELS.has(model);
}

// 2.0/mini의 std·fast는 생성 방식이 아니므로 그대로 둔다. 화면과 제출의 공통 판정.
export function effectiveSeedanceMode<T>(model: string, mode: T, referenceCount: number): T | "t2v" | "omni_reference" {
  if (!OMNI_MODE_MODELS.has(model) || (mode !== "t2v" && mode !== "omni_reference")) return mode;
  return referenceCount > 0 ? "omni_reference" : "t2v";
}

// 레퍼런스 토큰(<<<imageN>>> · @imageN)을 쓰는 모델인가 — 현재 이미지·영상 모델 전부 레퍼런스를 쓴다.
// 이 게이트는 '알약 시각화·@피커·클릭편집·자동 알약화·기본 정규화'를 켠다(이미지 모델도 포함).
// seedance 전용 로직(시작/끝 프레임·검증·역할 배지·번호 remapping)은 usesSeedanceMediaRefs 로 별도 게이트.
// 알약은 제출 시 <<<imageN>>> 원형으로 정규화돼 CLI 로 나가므로 어느 모델이든 왕복이 바이트 단위로 안전하다.
export function usesMediaRefTokens(model: string): boolean {
  return !!model;
}

export type SeedanceRefType = ChipRef["type"] | "audio";
export type SeedanceRefLike = { type: string };
export type SeedanceImageTokenKind = "image" | "start" | "end";
export type SeedanceTrayRole = "omni" | "start" | "end" | "video" | "audio";

// 토큰 번호는 "타입 그룹별 순번"이다: image N = N번째 이미지 ref, video N = N번째 비디오, audio N = N번째 오디오.
// 첫/끝 프레임(simage/eimage)은 이미지 그룹에 속하므로 image 맵에 start/end 역할로 담는다.
export interface SeedanceTokenRoles {
  image: Map<number, Set<SeedanceImageTokenKind>>;
  video: Set<number>;
  audio: Set<number>;
}

export function emptySeedanceTokenRoles(): SeedanceTokenRoles {
  return { image: new Map(), video: new Set(), audio: new Set() };
}

export function seedanceHasTokenRoles(roles: SeedanceTokenRoles): boolean {
  return roles.image.size > 0 || roles.video.size > 0 || roles.audio.size > 0;
}

function seedanceRefType(ref: SeedanceRefLike | undefined): SeedanceRefType | null {
  const type = ref?.type;
  if (type === "image" || type === "video" || type === "audio") return type;
  return null;
}

function addImageRole(roles: SeedanceTokenRoles, idx: number, kind: SeedanceImageTokenKind): void {
  const set = roles.image.get(idx) || new Set<SeedanceImageTokenKind>();
  set.add(kind);
  roles.image.set(idx, set);
}

// 트레이 레퍼런스 토큰 — 두 문법 + 선택 언더바를 모두 인식한다:
//   · <<<image1>>> / <<<image_1>>> (공백 허용)   · @image1 / @image_1 (붙여쓰기)
// 그룹1/2 = <<<>>> 형태(kind, num), 그룹3/4 = @ 형태(kind, num). 둘 다 제출 시 CLI용 <<<>>> 로 정규화된다.
// @ 형태는 앞뒤 경계를 둔다: 앞이 영문/숫자/밑줄이면 토큰 아님(예: foo@image1 은 이메일 등으로 오인 방지),
// 뒤에 영문/숫자/밑줄이 붙어도 토큰 아님(@image1x, @image1_ 거절).
export const SEEDANCE_TOKEN_SRC =
  "<<<\\s*(simage|eimage|image|video|vedio|audio)\\s*_?\\s*(\\d+)\\s*>>>" +
  "|(?<![A-Za-z0-9_])@(simage|eimage|image|video|vedio|audio)_?(\\d+)(?![A-Za-z0-9_])";

// 토큰 원종류 → 색/아이콘용 분류(이미지/시작/끝/비디오/오디오).
export function seedanceAtTokenKind(raw: string): "image" | "start" | "end" | "video" | "audio" {
  const k = raw.toLowerCase();
  if (k === "simage") return "start";
  if (k === "eimage") return "end";
  if (k === "video" || k === "vedio") return "video";
  if (k === "audio") return "audio";
  return "image";
}

// 알약 표시/삽입용 정규 토큰(@kindN) — <<<>>>·언더바·vedio 오타를 @image1 형태로 통일(둘 다 like @).
export function seedanceCanonToken(raw: string, n: string | number): string {
  const k = raw.toLowerCase();
  return "@" + (k === "vedio" ? "video" : k) + n;
}

export function seedanceTokenRoles(text: string): SeedanceTokenRoles {
  const roles = emptySeedanceTokenRoles();
  const re = new RegExp(SEEDANCE_TOKEN_SRC, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const rawKind = (m[1] || m[3]).toLowerCase();
    const idx = Number(m[2] || m[4]);
    if (!Number.isFinite(idx) || idx < 1) continue;
    if (rawKind === "simage") addImageRole(roles, idx, "start");
    else if (rawKind === "eimage") addImageRole(roles, idx, "end");
    else if (rawKind === "image") addImageRole(roles, idx, "image");
    else if (rawKind === "video" || rawKind === "vedio") roles.video.add(idx);
    else if (rawKind === "audio") roles.audio.add(idx);
  }
  return roles;
}

// 트레이 항목의 "타입별 순번"(뱃지 표시용) — 보이는 번호 = 프롬프트에 쓰는 번호.
export function seedanceTrayTypeIndex(trayRefs: SeedanceRefLike[], index: number): number {
  const targetType = seedanceRefType(trayRefs[index]);
  if (!targetType) return index + 1;
  let n = 0;
  for (let i = 0; i <= index && i < trayRefs.length; i++) {
    if (seedanceRefType(trayRefs[i]) === targetType) n += 1;
  }
  return n;
}

// 트레이 항목을 가리키는 @ 토큰 문자열(@image1 / @video1 / @audio1) — @ 피커에서 항목을 고르면 이걸
// 프롬프트에 넣는다(<<<imageN>>> 과 동일하게 해석됨). 번호 = 뱃지에 보이는 타입별 순번.
export function seedanceTrayToken(trayRefs: SeedanceRefLike[], index: number): string {
  const type = seedanceRefType(trayRefs[index]);
  const n = seedanceTrayTypeIndex(trayRefs, index);
  const kind = type === "video" ? "video" : type === "audio" ? "audio" : "image";
  return `@${kind}${n}`;
}

// 이미지 그룹 내 순번(1-based) — simage/eimage/image 토큰의 N 과 매칭하는 좌표.
export function seedanceImageGroupIndex(trayRefs: SeedanceRefLike[], index: number): number {
  let n = 0;
  for (let i = 0; i <= index && i < trayRefs.length; i++) {
    if (seedanceRefType(trayRefs[i]) === "image") n += 1;
  }
  return n;
}

export function seedanceTrayRole(
  trayRefs: SeedanceRefLike[],
  index: number,
  roles: SeedanceTokenRoles,
): SeedanceTrayRole {
  // 첫/끝 역할은 타입 그룹 내 위치를 따른다. 후속 우클릭 지정도 재정렬 시 토큰 번호를 재매핑하지 않는다.
  const type = seedanceRefType(trayRefs[index]);
  if (type === "video") return "video";
  if (type === "audio") return "audio";
  if (type !== "image") return "omni";
  const imageN = seedanceImageGroupIndex(trayRefs, index);
  const marked = roles.image.get(imageN);
  if (marked?.has("start")) return "start";
  if (marked?.has("end")) return "end";
  return "omni";
}

export function seedanceTrayBadge(role: SeedanceTrayRole): string {
  if (role === "start") return "S";
  if (role === "end") return "E";
  if (role === "video") return "V";
  if (role === "audio") return "A";
  return "O";
}

export function seedanceTrayBadgeTitle(role: SeedanceTrayRole): string {
  if (role === "start") return "첫 프레임";
  if (role === "end") return "끝 프레임";
  if (role === "video") return "비디오 레퍼런스";
  if (role === "audio") return "오디오 레퍼런스";
  return "옴니 레퍼런스";
}

function countRefsByType(trayRefs: SeedanceRefLike[], type: SeedanceRefType): number {
  return trayRefs.filter((ref) => seedanceRefType(ref) === type).length;
}

// 토큰 정합 검사와 별개인 모드 계약(OMNI_MODE_MODELS). refs는 전송할 트레이+인라인 전체다.
// Seedance 2.0·Mini 는 오디오 규칙만 본다 — CLI(model get rules)가 과금 전에 거부해 카드가 영어 오류로 실패했다(2026-10-28 견적 실측).
export function validateSeedanceMode(
  model: string,
  mode: unknown,
  refs: SeedanceRefLike[],
  roles: SeedanceTokenRoles,
  extensionMode: unknown,
): string | null {
  if (model === "seedance_2_0" || model === "seedance_2_0_mini") {
    const audioCount = countRefsByType(refs, "audio");
    if (audioCount && !countRefsByType(refs, "image") && !countRefsByType(refs, "video")) {
      return "오디오 레퍼런스는 이미지나 영상 레퍼런스와 함께 넣어야 합니다 — Seedance 2.0·Mini 는 오디오만으로 만들 수 없습니다.";
    }
    return null;
  }
  if (!OMNI_MODE_MODELS.has(model)) return null;
  if (mode === "video_edit" || mode === "video_extension") {
    const hasFrame = [...roles.image.values()].some((kinds) => kinds.has("start") || kinds.has("end"));
    if (hasFrame) {
      const label = mode === "video_edit" ? "영상 고치기" : "영상 이어붙이기";
      return `첫/끝 프레임은 레퍼런스 모드에서만 쓸 수 있습니다 — 지금 모드는 ${label}입니다.`;
    }
  }
  const videoCount = countRefsByType(refs, "video");
  if (mode === "video_edit") {
    if (videoCount === 0) return "고칠 영상을 1개 넣어 주세요 — 영상 고치기 모드는 영상 레퍼런스가 정확히 1개 필요합니다.";
    if (videoCount > 1) return `영상은 1개만 넣을 수 있습니다 — 지금 ${videoCount}개입니다.`;
  }
  if (mode === "video_extension") {
    if (videoCount === 0) return "이어붙일 영상을 넣어 주세요.";
    if (extensionMode == null || String(extensionMode).trim() === "") {
      return "이어붙일 방향(extension_mode)을 선택해 주세요.";
    }
  }
  return null;
}

export function validateSeedanceTokenRoles(
  trayRefs: SeedanceRefLike[],
  roles: SeedanceTokenRoles,
): string | null {
  const imageCount = countRefsByType(trayRefs, "image");
  const videoCount = countRefsByType(trayRefs, "video");
  const audioCount = countRefsByType(trayRefs, "audio");
  let starts = 0;
  let ends = 0;
  for (const [idx, kinds] of roles.image) {
    if (idx > imageCount) return `이미지 레퍼런스 ${idx}번이 없습니다.`;
    if (kinds.has("start") && kinds.has("end")) {
      return `이미지 레퍼런스 ${idx}번을 첫 프레임과 끝 프레임으로 동시에 지정할 수 없습니다.`;
    }
    if ((kinds.has("start") || kinds.has("end")) && kinds.has("image")) {
      return `이미지 레퍼런스 ${idx}번은 옴니와 첫/끝 프레임 중 하나로만 지정해 주세요.`;
    }
    if (kinds.has("start")) starts += 1;
    if (kinds.has("end")) ends += 1;
  }
  for (const idx of roles.video) {
    if (idx > videoCount) return `비디오 레퍼런스 ${idx}번이 없습니다.`;
  }
  for (const idx of roles.audio) {
    if (idx > audioCount) return `오디오 레퍼런스 ${idx}번이 없습니다.`;
  }
  if (starts > 1) return "시작 프레임은 1장만 지정할 수 있습니다.";
  if (ends > 1) return "끝 프레임은 1장만 지정할 수 있습니다.";
  return null;
}

// 편집기 이미지 그룹 순번 → CLI omni 이미지 전용 순번(첫/끝 프레임은 --start/--end 로 빠지므로 제외).
export function seedanceOmniImageIndexMap(
  trayRefs: SeedanceRefLike[],
  roles: SeedanceTokenRoles,
): Map<number, number> {
  const map = new Map<number, number>();
  let imageN = 0;
  let omniN = 0;
  trayRefs.forEach((ref, index) => {
    if (seedanceRefType(ref) !== "image") return;
    imageN += 1;
    if (seedanceTrayRole(trayRefs, index, roles) === "omni") map.set(imageN, ++omniN);
  });
  return map;
}

// 편집기 비디오/오디오 순번 → CLI 순번(이미 타입별이라 항등).
export function seedanceVideoIndexMap(trayRefs: SeedanceRefLike[]): Map<number, number> {
  const map = new Map<number, number>();
  let videoN = 0;
  trayRefs.forEach((ref) => {
    if (seedanceRefType(ref) === "video") map.set(++videoN, videoN);
  });
  return map;
}

export function seedanceAudioIndexMap(trayRefs: SeedanceRefLike[]): Map<number, number> {
  const map = new Map<number, number>();
  let audioN = 0;
  trayRefs.forEach((ref) => {
    if (seedanceRefType(ref) === "audio") map.set(++audioN, audioN);
  });
  return map;
}

// 첫·끝 프레임 이미지는 프롬프트가 아니라 start_image·end_image 값으로 따로 간다(CLI `model get` 규칙, 7개 모델 모두 확인).
// 프롬프트에 남은 @simage·@eimage 는 Seedance 만 지금까지 쓰던 "첫 프레임"·"끝 프레임" 글자로 바꾼다(실사용 검증된 기존 방식).
// Kling·Gemini·Wan·MiniMax 는 프롬프트에 프레임 말이 필요 없어 토큰만 지운다(한국어 단어가 영문 프롬프트에 끼지 않게).
export function frameTokensAsWords(model: string): boolean {
  return usesSeedanceMediaRefs(model);
}

export function normalizeSeedancePromptTokens(
  text: string,
  imageIndexMap?: Map<number, number>,
  videoIndexMap?: Map<number, number>,
  audioIndexMap?: Map<number, number>,
  frameAsWords = true,
): string {
  return text.replace(new RegExp(SEEDANCE_TOKEN_SRC, "gi"), (_m, k1, n1, k2, n2) => {
    const kind = String(k1 || k2).toLowerCase();
    const n = n1 || n2; // <<<>>> 또는 @ 어느 형태든 같은 CLI 토큰(<<<>>>)으로 출력
    const idx = Number(n);
    if (kind === "simage") return frameAsWords ? "첫 프레임" : "";
    if (kind === "eimage") return frameAsWords ? "끝 프레임" : "";
    if (kind === "image") return `<<<image${imageIndexMap?.get(idx) || n}>>>`;
    if (kind === "video" || kind === "vedio") return `<<<video${videoIndexMap?.get(idx) || n}>>>`;
    if (kind === "audio") return `<<<audio${audioIndexMap?.get(idx) || n}>>>`;
    return `<<<${kind}${n}>>>`;
  });
}

// 비-seedance 모델용 단순 정규화 — @imageN·<<<image_N>>> 등을 CLI 용 <<<kindN>>> 원형으로만 바꾼다.
// 번호 remapping·시작/끝 프레임(simage/eimage) 개념은 seedance 전용이라 여기선 image 로 취급한다.
// 알약이 @imageN 으로 serialize 돼도 이 정규화로 <<<imageN>>> 이 나가므로, 손으로 <<<imageN>>> 을 친 경우와
// 바이트 단위로 동일한 CLI 프롬프트가 된다(생성 영향 0).
export function normalizeMediaRefTokensBasic(text: string): string {
  return text.replace(new RegExp(SEEDANCE_TOKEN_SRC, "gi"), (_m, k1, n1, k2, n2) => {
    const raw = String(k1 || k2).toLowerCase();
    const n = n1 || n2;
    const kind = raw === "vedio" ? "video" : raw === "simage" || raw === "eimage" ? "image" : raw;
    return `<<<${kind}${n}>>>`;
  });
}

export function seedancePromptText(
  parts: PromptPart[],
  trayImageCount: number,
  imageIndexMap?: Map<number, number>,
  trayVideoCount = 0,
  videoIndexMap?: Map<number, number>,
  trayAudioCount = 0,
  audioIndexMap?: Map<number, number>,
  frameAsWords = true,
): string {
  let imgN = trayImageCount;
  let videoN = trayVideoCount;
  let audioN = trayAudioCount;
  return parts
    .map((p) => {
      if (p.t === "text") return normalizeSeedancePromptTokens(p.v, imageIndexMap, videoIndexMap, audioIndexMap, frameAsWords);
      const type = p.ref?.type as SeedanceRefType | undefined;
      if (type === "image") return `<<<image${++imgN}>>>`;
      if (type === "video") return `<<<video${++videoN}>>>`;
      if (type === "audio") return `<<<audio${++audioN}>>>`;
      return "";
    })
    .join("")
    // ★CLI 프롬프트는 한 줄이어야 한다 — 줄바꿈이 들어가면 Higgsfield 가 레퍼런스(입력 이미지)를 못 붙인다(실측).
    //  줄바꿈 보존은 display_prompt(partsDisplay)에서만. 여기서 접어야 생성이 정상 동작한다.
    .replace(/\s+/g, " ")
    .trim();
}
