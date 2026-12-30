// 캔버스 KT 노드의 입력 계산과 실행 상태. 'KT 입력'은 KT 창을 채우고(lib/ktApi), 생성 요청은 허브가 켰을 때만 보낸다.
//  입력은 저장하지 않고 연결에서 매번 새로 읽는다. 실행 상태도 씬에 저장하지 않는다(복제·되돌리기·불러오기로 요청이 되살아나지 않게).
import { gatherCanvasReferences } from "../features/canvas/api";
import { collectListInputs, listGenItems, resolvePortEdges } from "./sceneEdges";
import { collectSceneGenerationAssignment, type SceneGenerationAssignment } from "./sceneGenerationInputs";
import { hubHasFeature, KT_FRAMES_FEATURE, KT_LIBRARY_FEATURE, KT_MEDIA_FEATURE, KT_SET_FEATURE, KT_RESULT_FEATURE } from "./hubFeatures";
import { getAccountNamespace } from "./accountScope";
import type { Generation } from "../types";
import type { SceneCard, SceneEdge, SceneRef } from "./scenes";
import { generationForCard } from "./sceneMedia";
import { ownEntry } from "./ownEntry";
import { normalizeFolder } from "./sceneSet";
import { textNodeRefs } from "./textNodeRefs";
import { TEXT_TOKEN_SRC, textTokenInfo } from "./textNodeTokens";

export const KT_IMAGE_ROLES = { reference_image: "레퍼런스", first_frame: "첫 프레임" } as const;
type KtRole = keyof typeof KT_IMAGE_ROLES;
type KtKind = "video" | "image";

// MV 모델 id → KT 모델과 그 화면이 받는 값(2026-12-23 KT 화면에서 읽음). 이름이 비슷하다고 잇지 않고 여기 적힌 것만 쓴다.
//  허브의 services/kt_screens.py 표와 같아야 한다. 영상은 roles·seconds 가 있다.
interface KtModel {
  label: string;
  kind: KtKind;
  /** 그림이 있는지·역할에 따라 KT 모델이 갈리는 것이 있다 */
  id: (picture: boolean, role: KtRole) => string;
  ratios: readonly string[];
  resolutions: readonly string[];
  roles: readonly KtRole[];
  seconds: readonly [number, number];
  /** Model 의 mode 가운데 KT 로 넘겨도 뜻이 같은 것 */
  modes?: readonly string[];
  limits: { image: number; video: number; total?: number };
  needsPicture?: boolean;
  /** 시작 프레임과 함께 끝 프레임도 받는다 */
  ends?: boolean;
  /** 글이 꼭 있어야 하는 역할 */
  needsText?: readonly KtRole[];
  /** 이 모델의 KT 화면에 더 있는 칸 */
  extras?: readonly KtExtra[];
}
type Params = Record<string, string | number | boolean>;
type KtExtra = "stage" | "bitrate" | "tier" | "audio" | "last_frame" | "watermark" | "seed" | "range" | "style" | "grounding";
const OFF_ON = { off: "끔", on: "켬" };
// KT 화면에 더 있는 칸 — 값은 맨 앞이 기본값이고 허브의 kt_screens.EXTRAS 와 같아야 한다. linked = 이은 Model 의 값(정하지 않았으면 undefined)
export const KT_EXTRAS: Readonly<Record<KtExtra, { label: string; values: Readonly<Record<string, string>>; params?: readonly string[]; linked?: (params: Params) => unknown }>> = {
  stage: { label: "생성 단계", values: { normal: "normal", draft: "draft" } },
  bitrate: { label: "비트레이트", values: { high: "high", standard: "standard" }, params: ["bitrate_mode"], linked: params => setValue(params.bitrate_mode) },
  tier: { label: "Service Tier", values: { default: "default", flex: "flex" } },
  audio: { label: "오디오 생성", values: { on: "켬", off: "끔" }, params: ["generate_audio"], linked: params => onOff(params.generate_audio) },
  last_frame: { label: "마지막 프레임", values: OFF_ON },
  watermark: { label: "워터마크", values: OFF_ON },
  seed: { label: "Seed", values: { "": "" } }, // 고르는 값이 아니라 적는 정수
  range: { label: "다이내믹 레인지", values: { sdr: "sdr", hdr: "hdr · 추가 요금" }, params: ["dynamic_range"], linked: params => setValue(params.dynamic_range) },
  style: { label: "프롬프트 모드", values: { director: "director", precision: "precision · 승인 계정만" }, params: ["prompt_mode"], linked: params => setValue(params.prompt_mode) },
  grounding: { label: "검색 참고", values: { off: "off", web: "web", image: "image", web_image: "web_image" }, params: ["enable_web_search", "enable_image_search"], linked: params => {
    const web = onOff(params.enable_web_search), image = onOff(params.enable_image_search);
    if (web === undefined && image === undefined) return undefined;
    return web === "" || image === "" ? "" : web === "on" ? image === "on" ? "web_image" : "web" : image === "on" ? "image" : "off";
  } },
};
const setValue = (value: unknown) => value === "" ? undefined : value;
/** 켜고 끄는 Model 값. 빈 글자 = 알 수 없는 값 */
function onOff(value: unknown): string | undefined {
  if (setValue(value) === undefined) return undefined;
  return String(value) === "true" ? "on" : String(value) === "false" ? "off" : "";
}
const SEED_MAX = 2 ** 32 - 1;
const extraDefault = (key: KtExtra) => Object.keys(KT_EXTRAS[key].values)[0];
const extraOk = (key: KtExtra, value: string) => Object.prototype.hasOwnProperty.call(KT_EXTRAS[key].values, value)
  || (key === "seed" && /^(-1|0|[1-9]\d{0,9})$/.test(value) && Number(value) <= SEED_MAX);
const WIDE = ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], KLING = ["adaptive", "16:9", "9:16", "1:1", "21:9"];
const HD = ["480p", "720p", "1080p"], BOTH: readonly KtRole[] = ["reference_image", "first_frame"];
const KLING_MODES = ["text-to-video", "image-to-video", "reference-to-video"]; // 그림과 역할은 카드가 정한다
const FRAME = { image: 1, video: 0 }, OMNI = { image: 10, video: 5, total: 15 };
const video = (label: string, id: KtModel["id"], rest: Partial<KtModel>): KtModel => ({ label, id, kind: "video", ratios: WIDE, resolutions: HD, roles: BOTH, limits: FRAME, seconds: [4, 30], ...rest });
const happy = (label: string, path: string, resolutions: readonly string[]) => video(label, (_picture, role) => `alibaba/happy-wan/${path}${role === "first_frame" ? "image" : "reference"}-to-video`,
  { limits: { image: 50, video: 10 }, resolutions, seconds: [2, 45], modes: ["generate"], needsPicture: true, ends: true, needsText: BOTH });
const SEEDANCE_EXTRAS = ["audio", "last_frame", "watermark", "seed"] as const;
/** 기존 한 장 입력은 모델 목록을 못 읽어도 된다 */
const SEEDANCE_ID = "dreamina-seedance-2-5-260628";
const SEEDANCE = video("Seedance 2.5", () => SEEDANCE_ID, { limits: { image: 30, video: 10 }, resolutions: [...HD, "4k"], modes: ["t2v", "omni_reference"], ends: true, extras: ["stage", ...SEEDANCE_EXTRAS] });
const KT_MODELS: Readonly<Record<string, KtModel>> = {
  seedance_2_5: SEEDANCE,
  seedance_2_0: video("Seedance 2.0", () => "dreamina-seedance-2-0-260128", { limits: { image: 9, video: 3 }, resolutions: [...HD, "4k"], seconds: [4, 15], modes: ["std"], ends: true, extras: ["bitrate", "tier", ...SEEDANCE_EXTRAS] }),
  kling_4_5_preview: video("Kling 4.5 Preview", () => "kling-v4-5-preview", { resolutions: ["480p", "1080p"], seconds: [3, 42], roles: ["first_frame"], ends: true, extras: ["style", "watermark"] }),
  kling4_0: video("Kling 4.0", () => "kling-v4", { limits: OMNI, ratios: KLING, resolutions: ["720p", "1080p", "4k"], seconds: [3, 30], modes: KLING_MODES, ends: true, needsText: ["reference_image"], extras: ["range", "watermark"] }),
  kling_4_0_flash: video("Kling 4.0 Flash", () => "kling-v4-flash", { limits: OMNI, ratios: KLING, resolutions: ["720p"], seconds: [3, 20], modes: KLING_MODES, needsText: ["reference_image"], extras: ["watermark"] }),
  happy_wan: happy("Happy Wan", "", HD),
  happy_wan_prime: happy("Happy Wan Prime", "prime/", [...HD, "4k"]),
  nano_banana_3: { label: "Nano Banana 3", limits: { image: 14, video: 0 }, kind: "image", id: picture => picture ? "gemini-nano-banana-3:i2i" : "gemini-nano-banana-3", roles: [], seconds: [0, 0], extras: ["grounding"],
    ratios: ["auto", "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"], resolutions: ["1K", "2K", "4K", "8K"] },
  seedream_5_5: { label: "Seedream 5.5", limits: { image: 10, video: 0 }, kind: "image", id: () => "dola-seedream-5-5-261028", roles: [], seconds: [0, 0], ratios: ["auto"], resolutions: ["1K", "1.5K", "2K", "4K"], extras: ["watermark"] },
};
const SEEDREAM_4K = ["16:9", "9:16"]; // KT 의 Seedream 은 비율 칸이 없고 4K 만 가로·세로 크기가 따로 있다
export function ktModelName(id?: string | null) {
  if (!id?.startsWith("kt:")) return undefined;
  const name = id.slice(3);
  return Object.values(KT_MODELS).find(model =>
    [model.id(false, "reference_image"), model.id(true, "reference_image"), model.id(true, "first_frame")].includes(name))?.label ?? name;
}
const ktModelOf = (id: string | undefined) => id && Object.prototype.hasOwnProperty.call(KT_MODELS, id) ? KT_MODELS[id] : undefined;

export const KT_FORMATS = { png: "png", jpeg: "jpeg" } as const;
export const KT_BACKGROUNDS = { auto: "자동", opaque: "불투명", transparent: "투명" } as const;

/** KT 에서 읽은 샷과 모델. undefined = 아직 안 읽음, null = 못 읽음 */
export interface KtCatalog {
  /** names = 프로젝트·시퀀스·샷 이름 */
  shots: readonly { url: string; names: readonly string[] }[];
  models: readonly { id: string; blocked: boolean; ratios: readonly string[]; resolutions: readonly string[] }[];
}

// 허브(routers/kt)도 같은 꼴만 받는다
const KT_SHOT = /^http:\/\/10\.44\.12\.1:8080\/projects\/(\d{1,9})\/sequences\/(\d{1,9})\/shots\/(\d{1,9})$/;
/** KT 샷 주소면 저장할 주소(끝의 / 와 ? 뒤는 뺀다), 아니면 null */
export function ktShotUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim().replace(/[?#].*$/, "").replace(/\/$/, "") : "";
  return KT_SHOT.test(url) ? url : null;
}
export const SHOT_STEPS = ["프로젝트", "시퀀스", "샷"] as const;
/** 샷마다 세 단계의 주소와 보일 이름. 한 자리에 같은 이름이 있으면 그 자리의 모두에 KT 번호를 붙인다(일부만 붙이면 'MV (1)' 이라는 진짜 이름과 겹친다) */
function ktPaths({ shots }: KtCatalog) {
  const seen = new Map<string, string>(), mixed = new Set<string | undefined>();
  const paths = shots.map(({ url, names }) => {
    const keys = [url.replace(/\/sequences\/.*/, ""), url.replace(/\/shots\/.*/, ""), url];
    names.forEach((name, i) => {
      const spot = JSON.stringify([keys[i - 1], name]);
      if ((seen.get(spot) ?? keys[i]) !== keys[i]) mixed.add(keys[i - 1]);
      seen.set(spot, keys[i]);
    });
    return { url, names, keys };
  });
  return paths.map(({ url, names, keys }) => ({ url, keys, names: names.map((name, i) => mixed.has(keys[i - 1]) ? `${name} (${keys[i].split("/").pop()})` : name) }));
}
function ktTarget(id: unknown, catalog?: KtCatalog | null): KtInputs["target"] {
  const url = ktShotUrl(id), parts = url?.match(KT_SHOT);
  if (!url || !parts) return null;
  const names = (catalog ? ktPaths(catalog) : []).find(shot => shot.url === url)?.names ?? SHOT_STEPS.map((step, i) => `${step} ${parts[i + 1]}`);
  return { id: url, names, label: names.join(" · ") };
}
/** 샷 고르기 세 칸 — 값은 주소의 앞부분이라 이름이 같아도 섞이지 않는다. at = 지금까지 고른 곳(샷 주소이거나 그 앞부분) */
export function ktShotSteps(catalog: KtCatalog, at: string): { name: string; value: string; options: (readonly [string, string])[] }[] {
  const under = (key: string) => at === key || at.startsWith(key + "/");
  const paths = ktPaths(catalog);
  return SHOT_STEPS.map((name, i) => {
    const options = [...new Map(paths.filter(({ keys }) => i === 0 || under(keys[i - 1])).map(({ keys, names }) => [keys[i], names[i]] as const))];
    return { name, options, value: options.find(([key]) => under(key))?.[0] ?? "" };
  });
}

export const KT_SET_UNAVAILABLE = "KT에 SET을 쓰려면 MV Hub를 업데이트하세요.";
export const KT_MEDIA_UNAVAILABLE = "여러 파일이나 영상은 MV Hub 업데이트 필요";
export const KT_FRAMES_UNAVAILABLE = "끝 프레임은 MV Hub 업데이트 필요";
const FRAME_MIX = "시작·끝 프레임은 다른 레퍼런스와 함께 못 씀";
const FRAME_MARK = /(?:@|<<<)[se]image\d/i;
export interface KtInputs {
  /** 글의 @simage·@eimage 로 정한 프레임 — media 는 [시작] 또는 [시작, 끝] */
  framed?: boolean;
  setLinked?: boolean;
  setShot?: boolean;
  assignment?: SceneGenerationAssignment;
  projectName?: string; // 화면에 보일 이름 — SET 에 이름이 없으면 번호(SET 카드와 같음)
  setIssue?: string; // KT 입력은 허용하고 생성만 막는다.
  /** id = 샷 주소 */
  target: { id: string; label: string; names: readonly string[] } | null;
  kind: KtKind;
  /** id 가 빈 글자 = Model 을 잇지 않았거나(label 도 빈 글자) KT 에 없는 모델. label 은 이은 Model 의 이름이다(다른 모델로 바꿔 보이지 않는다) */
  model: { id: string; label: string };
  media: SceneRef[];
  image: SceneRef | null;
  ktIds: string[];
  imageRole: KtRole;
  /** 이 모델에서 고를 수 있는 값. thinking = 생각 수준이 있는 모델 */
  choices: { ratios: readonly string[]; resolutions: readonly string[]; seconds: readonly [number, number]; roles: readonly KtRole[]; thinking: boolean };
  /** 원문은 두고 KT 번호로 바꾼 글 */
  prompt: string;
  ratio: string;
  /** 영상만 */
  duration: number;
  resolution: string;
  /** 이미지만 */
  format: string;
  background: string;
  /** 이 모델의 추가 칸(KT_EXTRAS) 값 모두 */
  extras: Readonly<Partial<Record<KtExtra, string>>>;
  /** 이은 Model 의 값(칸 이름별). 시작값일 뿐 카드에서 고른 값이 앞선다 */
  given: Readonly<Record<string, string>>;
  /** 빠졌거나 쓸 수 없는 것. 하나라도 있으면 보내지 못한다 */
  issues: string[];
  /** Model 에 있지만 KT 로 넘기지 않는 값의 이름 */
  ignored: string[];
}

const VIDEO_PARAMS = ["aspect_ratio", "duration", "resolution", "mode", "dynamic_range", "prompt_mode"];
const IMAGE_PARAMS = ["aspect_ratio", "resolution", "image_size", "output_format", "background", "thinking_level", "enable_web_search", "enable_image_search"];
// 배열 [5] 같은 값이 "5" 로 읽히지 않게 — 글자·숫자가 아니면 빈 글자(= 쓸 수 없는 값)
const plainText = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";

function original(card: SceneCard, slot: number, genId?: string, path?: string) {
  return card.kind === "reference" ? JSON.stringify(["ref", card.id, slot]) : JSON.stringify(["gen", genId, path]);
}

function ktPrompt(texts: SceneCard[], cards: Map<string, SceneCard>, links: SceneEdge[], generations: Record<string, Generation>,
  numbers: Map<string, number>, limits: { image: number; video: number }, frame: boolean, happy: boolean, marks: boolean,
  issues: Set<string>, missingIds?: ReadonlySet<string>, frames?: { start: Set<number>; end: Set<number>; words: boolean }): string {
  return texts.map(text => {
    const from = links.filter(edge => edge.to === text.id).map(edge => cards.get(edge.from));
    if (from.some(item => !item || !(item.kind === "reference" || ((item.kind === "generation" || item.kind === "kt") && (item.genId || item.genIds?.length))
      || (item.kind === "list" && ["reference", "generation"].includes(collectListInputs(item.id, cards, links).kind)))))
      issues.add("다른 노드가 이어진 Text는 못 씀");
    const known = new Map<string, number | undefined>();
    for (const item of textNodeRefs(text.id, cards, links, generations, missingIds)) {
      if (item.genId && !item.gen?.assets?.[0]) issues.add("Text의 참고 파일을 확인하세요");
      const n = numbers.get(original(item.card, item.slot, item.genId, item.gen?.assets?.[0]?.file_path));
      known.set(item.label, n);
    }
    const raw = text.text ?? "";
    if (!marks && /【\s*image/i.test(raw)) issues.add("【Image】는 직접 못 씀");
    if (!marks && /【\s*video/i.test(raw)) issues.add("【Video】는 직접 못 씀");
    const out = raw.replace(new RegExp(TEXT_TOKEN_SRC, "gi"), (...found) => {
      const { label, kind: word, key } = textTokenInfo(found as unknown as RegExpExecArray);
      const edge = frames && (word === "start" || word === "end") ? word : undefined, kind = edge ? "image" : word;
      if (frames && !edge && kind !== "audio") {
        issues.add(FRAME_MIX);
        return "";
      }
      if ((frame && !edge) || (kind !== "image" && kind !== "video")) {
        issues.add(label + "은 못 씀");
        return "";
      }
      const n = from.length ? known.get(key) : Number(key.slice(kind.length + 1));
      if (!n || n > limits[kind]) {
        const name = kind === "image" ? "이미지" : "영상";
        issues.add(known.has(key) ? (kind === "image" ? "Text와 KT의 이미지가 다름" : "Text와 KT의 영상이 다름") : label + "에 맞는 " + name + " 없음");
        return "";
      }
      if (edge) {
        frames![edge].add(n);
        return frames!.words ? (edge === "start" ? "첫 프레임" : "끝 프레임") : ""; // New 의 글과 같다
      }
      const name = (kind === "image" ? "Image " : "Video ") + n;
      return happy ? name + (/\d/.test(raw.charAt(found[found.length - 2] + label.length)) ? " " : "") : "【" + name + "】";
    });
    if (/@(simage|eimage|audio)\b|@(simage|eimage|image|video|audio)_?\d|<<</i.test(out)) issues.add("@이미지 표기는 못 씀");
    return out;
  }).filter(text => text.trim()).join("\n").replace(/\r\n?/g, "\n");
}

export function ktSetInputs(sources: SceneCard[], cards: Map<string, SceneCard>, resolved: SceneEdge[]) {
  const lists = new Map(sources.filter(item => item.kind === "list").map(item => [item.id, collectListInputs(item.id, cards, resolved)]));
  const ids = sources.flatMap(item => item.kind === "set" ? [item.id] : lists.get(item.id)?.setCardIds ?? []);
  return { lists, ids };
}

export function setShotDisplay(card: SceneCard, catalog?: KtCatalog | null) {
  const shot = card.setCfg?.ktShot;
  if (shot === undefined) return { names: [] };
  const url = ktShotUrl(shot?.url);
  if (!url || !shot || !Array.isArray(shot.names) || shot.names.length !== 3 ||
      !shot.names.every(name => typeof name === "string" && name.trim())) return { names: [], issue: "SET 샷 주소 확인 필요" };
  const match = catalog?.shots.find(item => item.url === url);
  return { url, names: match?.names ?? shot.names, issue: catalog && !match ? "KT에 없는 샷" : undefined };
}

export function resolveKtInputs(card: SceneCard, cardsById: ReadonlyMap<string, SceneCard>, edges: readonly SceneEdge[], catalog?: KtCatalog | null, generations: Record<string, Generation> = {}, missingIds?: ReadonlySet<string>): KtInputs {
  const cfg = card.ktCfg ?? {};
  const issues: string[] = [];
  const incoming = edges.filter(edge => edge.to === card.id);
  const sources = incoming.map(edge => cardsById.get(edge.from)).filter((item): item is SceneCard => !!item)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  // 연결 규칙(canConnect)이 막지만 손으로 고친 씬 파일로는 들어올 수 있다. 조용히 빼지 않는다.
  if (sources.length !== incoming.length || sources.some(item => !["model", "reference", "generation", "text", "kt", "set", "list"].includes(item.kind)))
    issues.push("쓸 수 없는 연결이 있음");

  const map = new Map(cardsById), resolved = resolvePortEdges(map, [...edges]);
  const { lists, ids } = ktSetInputs(sources, map, resolved);
  const shots = ids.map(id => setShotDisplay(map.get(id)!)).filter(shot => shot.url || shot.issue);
  const setShot = shots.length > 0;
  const invalid = shots.find(shot => shot.issue);
  const first = shots[0];
  const conflict = shots.some(shot => shot.url !== first.url);
  const targetId = setShot ? first.url : cfg.targetId;
  const target = invalid || conflict ? null : ktTarget(targetId, catalog);
  if (invalid?.issue) issues.push(invalid.issue);
  else if (conflict) issues.push("SET 샷이 서로 다름");
  else if (!target) issues.push("대상 샷 필요");
  else {
    const missing = catalog && !catalog.shots.some(shot => shot.url === target.id);
    if (setShot && (!catalog || missing)) {
      target.names = first.names;
      target.label = target.names.join(" · ");
      if (!catalog) issues.push(catalog === null ? "KT 목록을 못 읽음" : "KT 목록을 읽는 중");
    }
    if (missing) issues.push("KT에 없는 샷");
  }
  if ([...lists.values()].some(list => !["reference", "generation", "set"].includes(list.kind)))
    issues.push("List에는 참고 파일이나 SET만");
  const assignment = sources.some(item => item.kind === "set" || item.kind === "list") ? collectSceneGenerationAssignment(card.id, map, resolved) : undefined;
  const setLinked = !!assignment?.error || ids.length > 0;
  let setIssue: string | undefined, projectName: string | undefined;
  if (setLinked) {
    projectName = ids
      .map(id => normalizeFolder(map.get(id)?.setCfg?.folder))
      .find(folder => folder?.projectName && folder.projectId === assignment?.projectId)?.projectName ?? assignment?.projectId;
    if (!hubHasFeature(KT_SET_FEATURE) || !hubHasFeature(KT_RESULT_FEATURE)) setIssue = KT_SET_UNAVAILABLE;
    else if (assignment?.error) setIssue = assignment.error;
    else if (assignment?.assetDestinations?.length) setIssue = "KT는 어셋 폴더 SET을 지원하지 않습니다.";
  }

  // 카드에서 고른 값 → Model 의 값 → 카드에 남은 쓸 수 없는 값(까닭을 보이고 막는다) → 기본값
  const given: Record<string, string> = {};
  const choose = (name: string, own: unknown, linked: string | undefined, usable: (value: string) => boolean, first: string): string => {
    if (linked !== undefined) given[name] = linked;
    const mine = own === undefined ? undefined : plainText(own);
    return mine !== undefined && (linked === undefined || usable(mine)) ? mine : linked ?? first;
  };

  const models = sources.filter(item => item.kind === "model");
  const linked = models.length === 1 ? models[0].modelCfg : undefined;
  const mapped = ktModelOf(linked?.model);
  const spec = mapped ?? SEEDANCE;
  const image = spec.kind === "image", nano = mapped === KT_MODELS.nano_banana_3, seedream = mapped === KT_MODELS.seedream_5_5;
  const references = sources.filter(item => ["reference", "kt", "generation"].includes(item.kind)
    || ["reference", "generation"].includes(lists.get(item.id)?.kind ?? ""));
  const empty = references.some(source => {
    const items = source.kind === "list" ? listGenItems(lists.get(source.id)!, map, generations) : [source];
    return !items.length || items.some(item => {
      if (item.kind === "reference") return !item.refs?.length;
      const id = item.genId || item.genIds?.[0];
      return !id || missingIds?.has(id) || !generationForCard(item, ownEntry(generations, id))?.assets?.[0] || generations[id]?.deleted;
    });
  });
  const origins = new Map<SceneRef, string>();
  const refs = references.length ? gatherCanvasReferences(card.id, [...map.values()], [...edges], generations, undefined, (ref, source, slot) => {
    const id = ref.source_gen_id ?? undefined;
    const path = id && generationForCard(source, ownEntry(generations, id))?.assets?.[0]?.file_path;
    origins.set(ref, original(source, slot, id, path));
  }) : [];
  const images = refs.filter(ref => ref.type === "image"), videos = refs.filter(ref => ref.type === "video");
  const numbers = new Map<string, number>();
  for (const group of [images, videos]) group.forEach((ref, index) => {
    const key = origins.get(ref)!;
    if (!numbers.has(key)) numbers.set(key, index + 1);
  });
  const texts = sources.filter(item => item.kind === "text");
  const framed = !image && texts.some(text => FRAME_MARK.test(text.text ?? ""));
  const imageRole = framed ? "first_frame" : cfg.imageRole !== undefined && spec.roles.includes(cfg.imageRole) ? cfg.imageRole : spec.roles[0] ?? "reference_image";
  const modelId = spec.id(references.length > 0, imageRole); // 빈 Reference 는 아래에서 막는다 — 글만으로 만들기로 바꾸지 않는다
  if (!models.length) issues.push("Model 필요");
  else if (models.length > 1) issues.push("Model은 하나만");
  else if (!linked?.model) issues.push("Model 설정 필요");
  else if (!mapped) issues.push("KT에 없는 모델", linked.modelName || linked.model);
  const listed = mapped ? catalog?.models.find(item => item.id === modelId) : undefined;
  if (mapped && catalog && !listed) issues.push("KT에 없는 모델", mapped.label);
  else if (listed?.blocked) issues.push("KT가 지금 막은 모델");
  else if (mapped && (modelId !== SEEDANCE_ID || videos.length || images.length > 1) && catalog === null) issues.push("KT 모델 목록을 못 읽음");
  const params: Params = mapped ? linked?.params ?? {} : {}, keys = mapped?.extras ?? [];
  if (!image && params.mode !== undefined && params.mode !== "" && !spec.modes?.includes(String(params.mode))) issues.push(params.mode === "fast" ? "빠른 모드는 못 씀" : "영상 수정 모드는 못 씀");
  if (!keys.includes("range") && ![undefined, "", "sdr"].includes(params.dynamic_range as string)) issues.push("다이내믹 레인지는 SDR만");
  if (!keys.includes("style") && ![undefined, "", "director"].includes(params.prompt_mode as string)) issues.push("프롬프트 모드는 director만");
  // draft: true 는 MV 가 480p 에 붙이는 표시라 읽지 않는다(생성 단계는 아래에서 해상도로 정한다). 완성 작업은 옛 Draft 를 가리켜 KT 로 옮길 수 없다.
  if (params.draft_job_id) issues.push("Draft 완성은 못 씀");
  const pick = (name: string) => params[name] === undefined || params[name] === "" ? undefined : plainText(params[name]);
  const seconds = spec.seconds, inside = (value: string) => /^\d+$/.test(value) && Number(value) >= seconds[0] && Number(value) <= seconds[1];
  // Nano Banana 는 KT 의 목록에 비율·해상도가 있다('자동'은 화면의 선택지에만 있다). 빈 목록은 허브처럼 제한이 없는 것으로 본다
  const resolutions = nano && listed?.resolutions.length ? listed.resolutions : spec.resolutions;
  const linkedSize = pick("resolution") ?? (image ? pick("image_size") : undefined);
  const resolution = choose("resolution", image ? cfg.imageSize : cfg.resolution, image ? linkedSize?.toUpperCase() : linkedSize, value => resolutions.includes(value),
    image ? "1K" : spec.resolutions.includes("720p") ? "720p" : spec.resolutions[0]);
  const ratios = seedream && resolution === "4K" ? SEEDREAM_4K : nano && listed?.ratios.length ? ["auto", ...listed.ratios] : spec.ratios;
  const linkedRatio = pick("aspect_ratio");
  const ratio = choose("ratio", image ? cfg.imageRatio : cfg.ratio, !image && linkedRatio === "auto" ? "adaptive" : linkedRatio, value => ratios.includes(value),
    !image ? "adaptive" : seedream && resolution !== "4K" ? "auto" : "16:9");
  const length = image ? "5" : choose("duration", cfg.duration, pick("duration"), inside, "5");
  const duration = /^\d+$/.test(length) ? Number(length) : NaN;
  const known = (list: object) => (value: string) => Object.prototype.hasOwnProperty.call(list, value);
  const linkedFormat = pick("output_format");
  const format = image ? choose("format", cfg.format, linkedFormat === "jpg" ? "jpeg" : linkedFormat, known(KT_FORMATS), "png") : "png";
  const background = image ? choose("background", cfg.background, pick("background"), known(KT_BACKGROUNDS), "auto") : "auto";
  const extras: Partial<Record<KtExtra, string>> = {};
  for (const key of keys) {
    const linkedValue = KT_EXTRAS[key].linked?.(params), draft = key === "stage" && resolution === "480p";
    // New 처럼 480p 면 저절로 draft 다. 카드에서 고른 normal 은 남고, 남아 있던 draft 는 다른 해상도에서 꺼진다
    const own = key === "stage" && !draft && cfg.extras?.stage === "draft" ? undefined : cfg.extras?.[key];
    extras[key] = choose(key, own, linkedValue === undefined ? undefined : plainText(linkedValue), value => extraOk(key, value), draft ? "draft" : extraDefault(key));
    if (!extraOk(key, extras[key]!)) issues.push(key === "seed" ? `Seed는 -1~${SEED_MAX} 정수` : `KT에 없는 ${KT_EXTRAS[key].label}`);
  }
  // 어느 모델인지 모르면 옵션을 따지지 않는다
  if (mapped) {
    if (!ratios.includes(ratio)) issues.push(!seedream ? "KT에 없는 비율" : resolution === "4K" ? "Seedream 4K는 16:9나 9:16만" : "Seedream은 비율 자동만");
    if (!image && !inside(length)) issues.push(`길이는 ${seconds[0]}~${seconds[1]}초`);
    if (!resolutions.includes(resolution)) issues.push("KT에 없는 해상도");
    if (extras.range === "hdr" && resolution === "720p") issues.push("hdr은 1080p나 4k만");
  }
  if (image) {
    const size = pick("image_size");
    if (size !== undefined && size.toUpperCase() !== linkedSize?.toUpperCase()) issues.push("Model의 해상도 값이 서로 다름");
    if (!Object.prototype.hasOwnProperty.call(KT_FORMATS, format)) issues.push("KT에 없는 출력 형식");
    if (!Object.prototype.hasOwnProperty.call(KT_BACKGROUNDS, background)) issues.push("KT에 없는 배경");
    else if (background === "transparent" && format === "jpeg") issues.push("투명 배경은 png만");
    // KT 에서는 접힌 '고급 설정' 안에 있어 열지 않는다. KT 기본값(보통)과 같을 때만 보낸다.
    if ((pick("thinking_level") ?? "medium") !== "medium") issues.push("생각 수준은 보통만");
    if (!keys.includes("grounding") && ["enable_web_search", "enable_image_search"].some(name => !["undefined", "false"].includes(String(params[name])))) issues.push("검색 참고는 못 씀");
  }

  const frame = imageRole === "first_frame", seedance = modelId.startsWith("dreamina-");
  const frames = framed ? { start: new Set<number>(), end: new Set<number>(), words: seedance } : undefined;
  const textIssues = new Set<string>();
  const written = ktPrompt(texts, map, resolved, generations, numbers, { image: images.length, video: videos.length },
    // 한 장까지의 영상 요청은 직접 쓴 표기를 전처럼 그대로 보낸다
    frame, modelId.startsWith("alibaba/"), !image && !framed && images.length < 2 && !videos.length, textIssues, missingIds, frames);
  const prompt = framed ? written.trim() : written; // 표기를 뺀 자리의 빈칸 — Kling 은 제출 때 스스로 지워 큐의 글과 어긋난다
  const [start] = frames?.start ?? [], [end] = frames?.end ?? [];
  const media = start ? [images[start - 1], ...(end ? [images[end - 1]] : [])] : [...images, ...videos];
  const limits: KtModel["limits"] = frame ? FRAME : spec.limits;
  if (empty || refs.some(ref => !ref.file_path?.trim())) issues.push("Reference가 비었음");
  else if (images.length + videos.length !== refs.length) issues.push("이미지와 영상만 가능");
  else if (frames) {
    if (frames.start.size > 1 || frames.end.size > 1) issues.push("시작·끝 프레임은 한 장씩만");
    else if (end && !start) issues.push("끝 프레임은 시작 프레임과 함께만");
    else if (end && !spec.ends) issues.push("이 모델은 끝 프레임을 못 씀");
    else if (end && !hubHasFeature(KT_FRAMES_FEATURE)) issues.push(KT_FRAMES_UNAVAILABLE);
    else if (end && seedance && !hubHasFeature(KT_LIBRARY_FEATURE)) issues.push("Seedance는 이미지 한 장만");
    else if (end && seedance && (media[0].file_path === media[1].file_path || (media[0].content_sha && media[0].content_sha === media[1].content_sha))) issues.push("시작과 끝에 같은 그림은 못 씀");
    // 이어 두고 프레임으로 쓰지 않은 것을 말없이 빼지 않는다
    else if (start && refs.some(ref => ref.type === "video" || ![start, end].includes(numbers.get(origins.get(ref)!)!))) issues.push(FRAME_MIX);
    else if (ratio !== "adaptive") issues.push("첫 프레임은 비율 자동만");
  }
  else if (!frame && seedance && images.length > 1 && !hubHasFeature(KT_LIBRARY_FEATURE)) issues.push("Seedance는 이미지 한 장만");
  else if (images.length > limits.image) issues.push("이미지는 최대 " + limits.image + "장");
  else if (videos.length > limits.video) issues.push(limits.video ? "영상은 최대 " + limits.video + "개" : "이 모델은 영상을 못 넣음");
  else if (limits.total && media.length > limits.total) issues.push("참고 파일은 최대 " + limits.total + "개");
  else if (spec.needsPicture && !refs.length) issues.push("Reference 필요");
  else if (mapped && !image && refs.length && cfg.imageRole !== undefined && cfg.imageRole !== imageRole) issues.push("이미지 역할 고르기");
  else if (mapped && refs.length && imageRole === "first_frame" && ratio !== "adaptive") issues.push("첫 프레임은 비율 자동만");

  if ((media.length > 1 || videos.length) && !hubHasFeature(KT_MEDIA_FEATURE)) issues.push(KT_MEDIA_UNAVAILABLE);
  issues.push(...[...textIssues].filter(issue => !issues.includes(issue)));
  if (texts.some(text => !text.text?.trim())) issues.push("연결한 Text가 비었음");
  if (framed && !prompt && spec.needsText?.includes(imageRole)) issues.push("프롬프트 필요");
  if (!texts.length && (image || spec.needsPicture || (references.length && spec.needsText?.includes(imageRole)))) issues.push("프롬프트 필요");
  else if (!texts.length && !references.length) issues.push("프롬프트나 이미지 필요");

  return {
    ...(setLinked && { setLinked, assignment, setIssue, projectName }),
    ...(setShot && { setShot }),
    target, kind: image ? "image" : "video",
    model: !mapped ? { id: "", label: models.length ? linked?.modelName || linked?.model || "없음" : "" } : { id: modelId, label: nano && !references.length ? spec.label + " · 글만" : spec.label },
    choices: { ratios, resolutions, seconds: spec.seconds, roles: spec.roles, thinking: nano },
    ktIds: media.flatMap(ref => ref.source_gen_id && ownEntry(generations, ref.source_gen_id)?.generator === "kt" ? [ref.source_gen_id] : []),
    ...(framed && { framed }),
    media, image: media.length !== 1 || !images.length ? null : (images.length === 1 && references[0]?.kind === "reference" && references[0].refs?.[0]) || media[0], imageRole, prompt, ratio, duration, resolution, format, background,
    extras, given,
    issues, ignored: Object.keys(params).filter(name => !(image ? IMAGE_PARAMS : VIDEO_PARAMS).includes(name) && !keys.some(key => KT_EXTRAS[key].params?.includes(name))),
  };
}

export function ktLibraryCount({ model, media }: KtInputs): number {
  const count = media.filter(ref => ref.type === "image").length;
  return model.id.startsWith("dreamina-") && count > 1 ? count : 0;
}

export function ktLibraryVideo({ model, media }: KtInputs): boolean {
  return model.id.startsWith("dreamina-") && media.some(ref => ref.type === "video");
}

/** 기본값이 아닌 추가 값만(열쇠 순서로) — 기본값뿐이면 추가 칸이 없던 때와 같은 요청이다 */
export const ktChosen = ({ extras }: KtInputs) => (Object.entries(extras) as [KtExtra, string][]).filter(([key, value]) => value !== extraDefault(key)).sort(([a], [b]) => a < b ? -1 : 1);
/** 보낼 값의 지문 — 이 값이 달라지면 앞 실행의 상태는 지금 입력의 것이 아니다. */
export function ktFingerprint(inputs: KtInputs): string {
  const { target, kind, model, image, imageRole, prompt, ratio, duration, resolution, format, background } = inputs, chosen = ktChosen(inputs);
  // KT 결과는 보내는 사이 저장되어 경로와 내용 번호가 바뀐다 — 생성물 번호로 같은 것을 알아본다
  const ktId = (ref: SceneRef) => ref.source_gen_id && inputs.ktIds.includes(ref.source_gen_id) ? ref.source_gen_id : undefined;
  const files = image ? [ktId(image) ?? image.file_path, image.content_sha, imageRole] : inputs.media.length
    ? inputs.media.map(ref => ktId(ref) ? [ref.type, ktId(ref), imageRole] : [ref.type, ref.file_path, ref.content_sha, ref.asset_content_id, ref.source_gen_id, imageRole]) : null;
  return JSON.stringify([target?.id, model.id, files, prompt, ratio, resolution, ...(kind === "image" ? [format, background] : [duration]),
    ...(chosen.length ? [chosen] : [])]);
}

// ── 실행 상태(메모리만) ──
export type KtRunState = "waiting" | "filling" | "filled" | "queued" | "done" | "unknown" | "failed";
/** note = 실패한 까닭 한 줄. attempt = KT 큐에 등록한 기록 번호(허브). kept = 다른 일을 하는 동안 지켜 둔 등록 상태 */
export interface KtRun { submitting?: boolean; existing?: boolean; genIds?: string[]; state: KtRunState; note?: string; attempt?: string; kept?: KtRun }
/** 허브가 알려 주는 등록 상태. existing = 이번에 누르지 않은 앞 기록. busy = 다른 창이 KT 창을 쓰고 있어 누르지 않음 */
export interface KtAttempt { busy?: boolean; assignments?: Record<string, string>; restored?: boolean; unasked?: boolean; gen_ids?: string[]; state: "accepted" | "done" | "failed" | "unknown"; id?: string; note?: string; existing?: boolean }
// 카드마다 보낸 값(지문)별로 기억한다 — 다른 값을 보낸 뒤 되돌아와도 "접수 모름"인 값을 다시 보내지 않게.
const runs = new Map<string, Map<string, KtRun>>();
const listeners = new Set<() => void>();
const runKey = (sceneId: string, cardId: string) => JSON.stringify([getAccountNamespace(), sceneId, cardId]);
let runVersion = 0;
export const ktRunVersion = () => runVersion;
export function activeKtRuns() {
  const active: Array<{ key: string; run: KtRun }> = [];
  const scope = getAccountNamespace();
  for (const [key, byFingerprint] of runs) {
    const [account, scene, card] = JSON.parse(key);
    if (account !== scope) continue;
    for (const [fingerprint, run] of byFingerprint) {
      if (run.state === "waiting" || run.submitting) active.push({ key: JSON.stringify([scene, card, fingerprint]), run });
      const queued = run.kept ?? run;
      if (queued.state === "queued" && queued.attempt) active.push({ key: queued.attempt, run: queued });
    }
  }
  return active;
}

export const subscribeKtRuns = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const ktRunOf = (sceneId: string, cardId: string, fingerprint: string) => runs.get(runKey(sceneId, cardId))?.get(fingerprint);

/** 'KT에 입력 끝'은 방금 일을 알리고 사라진다 — KT 창은 하나라 다른 카드·창이 바로 바꿀 수 있어 상태로 남기지 않는다(Jay 2026-12-23). */
export const KT_FILLED_MS = 4000;
function putKtRun(key: string, fingerprint: string, run: KtRun) {
  runs.set(key, new Map([...runs.get(key) ?? [], [fingerprint, run]]));
  runVersion += 1;
  listeners.forEach(listener => listener());
}
/** KT 창은 하나다 — 한 번에 하나만 보낸다. 앞일이 어떻게 끝나든 다음이 시작한다(보내기마다 시한이 있다) */
let line: Promise<unknown> = Promise.resolve(), inLine = 0;
function takeTurn(job: () => Promise<void>): Promise<void> {
  const mine = (inLine++ ? line.then(job) : job()).finally(() => { inLine--; });
  line = mine.catch(() => {});
  return mine;
}
/** KT 창을 쓰는 일 하나를 카드에 적을 준비 — 결과는 누른 카드·누른 값에만 적는다. 이미 하는 중이거나 접수를 모르면 null */
function startKtRun(sceneId: string, cardId: string, inputs: KtInputs): ((run: KtRun) => void) | null {
  const key = runKey(sceneId, cardId), fingerprint = ktFingerprint(inputs), before = runs.get(key)?.get(fingerprint);
  if (inputs.issues.length || before?.state === "waiting" || before?.state === "filling" || before?.state === "unknown") return null;
  // 이미 큐에 등록한 값이면 새 일이 실패해도 그 상태로 돌아가 계속 따라간다(까닭만 덧붙인다)
  const kept = before?.kept ?? (before?.attempt ? before : undefined);
  return run => putKtRun(key, fingerprint, run.state === "failed" && !run.attempt && kept ? { ...kept, note: run.note }
    : { ...(kept && !run.attempt ? { kept, attempt: kept.attempt } : {}), ...run });
}
const noteOf = (error: unknown) => error instanceof Error ? error.message : "KT 입력 안 됨";
/** KT 입력 — KT 창을 채운다. 생성은 누르지 않으므로 실패하면 다시 눌러도 된다. send 는 lib/ktApi 의 fillKt. */
export async function runKtFill(sceneId: string, cardId: string, inputs: KtInputs, send: (inputs: KtInputs) => Promise<void>): Promise<void> {
  const key = runKey(sceneId, cardId), fingerprint = ktFingerprint(inputs);
  const put = startKtRun(sceneId, cardId, inputs);
  if (!put) return;
  if (inLine) return put({ state: "failed", note: "다른 KT 입력이 진행 중" });
  put({ state: "filling" });
  return takeTurn(async () => {
    try {
      await send(inputs);
      put({ state: "filled" });
      const done = runs.get(key)?.get(fingerprint);
      setTimeout(() => {
        const map = runs.get(key);
        if (map?.get(fingerprint) !== done) return; // 그사이 다시 눌렀다
        // 앞서 큐에 등록한 값이면 그 상태로 돌아간다
        runs.set(key, new Map([...map!].flatMap(([value, run]) => run !== done ? [[value, run] as const] : run.kept ? [[value, run.kept] as const] : [])));
        runVersion += 1;
        listeners.forEach(listener => listener());
      }, KT_FILLED_MS);
    } catch (error) {
      put({ state: "failed", note: noteOf(error) });
    }
  });
}

const runOfAttempt = ({ state, id, note, gen_ids }: KtAttempt): KtRun => ({ ...(gen_ids && { genIds: gen_ids }), state: state === "accepted" ? "queued" : state, ...(id ? { attempt: id } : {}), note: note ?? (state === "failed" && id ? "KT에서 만들지 못함" : undefined) });
/** 다른 창이 KT 창을 쓰는 동안 차례를 지키며 다시 묻는 간격과 상한(요청 하나의 가장 긴 시한과 같다) */
export const KT_BUSY_MS = 5000;
const KT_BUSY_LIMIT_MS = 660_000;
/** 보내기 전에 안 된 까닭만 카드에 적는다(줄을 서지 않는다) */
export const failKtRun = (sceneId: string, cardId: string, inputs: KtInputs, error: unknown) => startKtRun(sceneId, cardId, inputs)?.({ state: "failed", note: noteOf(error) });
/** KT 생성 요청 — 사람이 확인 창에서 누른 한 번. 앞 요청이 접수될 때까지 줄을 선다. 이미 등록한 값이면 허브가 새로 누르지 않고 그 기록을 준다. send 는 lib/ktApi 의 submitKt. */
export async function runKtSubmit(sceneId: string, cardId: string, inputs: KtInputs, send: (inputs: KtInputs, again?: string, until?: number) => Promise<KtAttempt>): Promise<void> {
  if (inputs.setIssue) return;
  const again = ktRunOf(sceneId, cardId, ktFingerprint(inputs))?.attempt;
  const put = startKtRun(sceneId, cardId, inputs);
  if (!put) return;
  if (inLine) put({ state: "waiting" });
  return takeTurn(async () => {
    try {
      const end = Date.now() + KT_BUSY_LIMIT_MS;
      put({ state: "filling", submitting: true });
      let attempt = await send(inputs, again);
      // busy 만 다시 보낸다 — 누르지 않은 것이 확실한 답이다. 접수를 모르면(unknown) 다시 보내지 않는다
      while (attempt.busy && !attempt.id) {
        put({ state: "waiting" });
        await new Promise(done => setTimeout(done, KT_BUSY_MS));
        if (Date.now() > end) break; // PC 가 잠들었다 깨도 늦은 요청은 보내지 않는다
        put({ state: "filling", submitting: true });
        attempt = await send(inputs, again, end);
      }
      put({ ...runOfAttempt(attempt), existing: attempt.existing });
    } catch (error) {
      put({ state: "failed", note: noteOf(error) });
    }
  });
}
/** 등록된 요청을 그 번호로만 따라간다. 못 읽으면 그대로 둔다. ask 는 lib/ktApi 의 checkKt. */
export async function followKtRun(sceneId: string, cardId: string, fingerprint: string, ask: (attempt: string) => Promise<KtAttempt | null>): Promise<void> {
  const run = ktRunOf(sceneId, cardId, fingerprint);
  if (!run?.attempt || run.state !== "queued") return;
  const got = await ask(run.attempt);
  // 조회는 새 접수에도 existing을 돌려준다. 생성 요청 때 받은 값만 유지한다.
  if (got && got.state !== "accepted" && ktRunOf(sceneId, cardId, fingerprint) === run)
    putKtRun(runKey(sceneId, cardId), fingerprint, { ...runOfAttempt(got), existing: run.existing });
}
