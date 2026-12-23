// 캔버스 KT 노드의 입력 계산과 실행 상태. 대상이 KT 샷 주소면 'KT 입력'이 실제로 KT 창을 채운다(lib/ktApi). 진짜 생성 요청은 허브가 켰을 때 이미지 모델만.
//  입력은 저장하지 않고 연결에서 매번 새로 읽는다. 실행 상태도 씬에 저장하지 않는다(복제·되돌리기·불러오기로 요청이 되살아나지 않게).
import type { SceneCard, SceneEdge, SceneRef } from "./scenes";
import { textNodeRefs } from "./textNodeRefs";
import { TEXT_TOKEN_SRC, textTokenInfo } from "./textNodeTokens";

export const KT_RATIOS = ["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
export const KT_RESOLUTIONS = ["480p", "720p", "1080p", "4k"];
export const KT_DURATION = { min: 4, max: 30 };
export const KT_IMAGE_ROLES = { reference_image: "레퍼런스", first_frame: "첫 프레임" } as const;

// MV 모델 id → KT 모델 id. 이름이 비슷하다고 잇지 않고 여기 적힌 것만 쓴다.
type KtKind = "video" | "image";
const SEEDANCE = { id: "dreamina-seedance-2-5-260628", label: "Seedance 2.5", kind: "video" as KtKind };
const KT_MODELS: Readonly<Record<string, typeof SEEDANCE>> = {
  seedance_2_5: SEEDANCE,
  // 이미지 변환용 id 다. 글만으로 만드는 KT 모델은 id 가 달라, 이미지가 없으면 그쪽으로 바꾸지 않고 막는다.
  nano_banana_3: { id: "gemini-nano-banana-3:i2i", label: "Nano Banana 3", kind: "image" },
};
const ktModelOf = (id: string | undefined) => id && Object.prototype.hasOwnProperty.call(KT_MODELS, id) ? KT_MODELS[id] : undefined;
export const isKtImageModel = (card: SceneCard) => card.kind === "model" && ktModelOf(card.modelCfg?.model)?.kind === "image";

// 이미지 화면의 선택지(2026-12-23 KT 화면에서 읽음). 비율·해상도는 읽은 목록이 있으면 그것을 쓴다.
export const KT_IMAGE_RATIOS = ["auto", "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];
export const KT_IMAGE_SIZES = ["1K", "2K", "4K", "8K"];
export const KT_FORMATS = { png: "png", jpeg: "jpeg" } as const;
export const KT_BACKGROUNDS = { auto: "자동", opaque: "불투명", transparent: "투명" } as const;

/** KT 에서 읽은 샷과 모델. undefined = 아직 안 읽음, null = 못 읽음 */
export interface KtCatalog {
  shots: readonly { url: string; label: string }[];
  models: readonly { id: string; blocked: boolean; ratios: readonly string[]; resolutions: readonly string[] }[];
}

/** 모의 대상 샷 — 상태 다섯 가지를 모두 볼 수 있게 결과가 정해져 있다. 실제 KT 샷이 아니다. */
export const KT_MOCK_TARGETS: readonly { id: string; label: string; outcome: KtRunState }[] = [
  { id: "mock-ok", label: "모의 샷 1 · 등록됨", outcome: "queued" },
  { id: "mock-unknown", label: "모의 샷 2 · 접수 모름", outcome: "unknown" },
  { id: "mock-fail", label: "모의 샷 3 · 실패", outcome: "failed" },
];

// 허브(routers/kt)도 같은 꼴만 받는다
const KT_SHOT = /^http:\/\/10\.44\.12\.1:8080\/projects\/(\d{1,9})\/sequences\/(\d{1,9})\/shots\/(\d{1,9})$/;
/** 붙여 넣은 글이 KT 샷 주소면 저장할 주소(끝의 / 와 ? 뒤는 뺀다), 아니면 null */
export function ktShotUrl(value: unknown): string | null {
  const url = typeof value === "string" ? value.trim().replace(/[?#].*$/, "").replace(/\/$/, "") : "";
  return KT_SHOT.test(url) ? url : null;
}
function ktTarget(id: unknown, catalog?: KtCatalog | null): KtInputs["target"] {
  const mock = KT_MOCK_TARGETS.find(item => item.id === id);
  if (mock) return { id: mock.id, label: mock.label, real: false };
  const url = ktShotUrl(id), parts = url?.match(KT_SHOT);
  const label = catalog?.shots.find(shot => shot.url === url)?.label;
  return url && parts ? { id: url, label: label ?? `프로젝트 ${parts[1]} · 시퀀스 ${parts[2]} · 샷 ${parts[3]}`, real: true } : null;
}

export interface KtInputs {
  /** real = 진짜 KT 샷(id 가 주소). 아니면 모의 샷 */
  target: { id: string; label: string; real: boolean } | null;
  kind: KtKind;
  /** id 가 빈 글자 = KT 에 없는 모델. label 은 이은 Model 의 이름이다(다른 모델로 바꿔 보이지 않는다) */
  model: { id: string; label: string };
  image: SceneRef | null;
  imageRole: keyof typeof KT_IMAGE_ROLES;
  /** KT 로 갈 글 — 이미지 모드에서는 @image1 이 【Image 1】 로 바뀌어 있다. 저장된 Text 는 그대로다 */
  prompt: string;
  ratio: string;
  /** 영상만 */
  duration: number;
  resolution: string;
  /** 이미지만 */
  format: string;
  background: string;
  /** 연결한 Model 이 정한 값 — 카드에서 바꾸지 못한다 */
  locked: { model: boolean; ratio: boolean; duration: boolean; resolution: boolean; format: boolean; background: boolean };
  /** 빠졌거나 쓸 수 없는 것. 하나라도 있으면 보내지 못한다 */
  issues: string[];
  /** Model 에 있지만 KT 로 넘기지 않는 값의 이름 */
  ignored: string[];
}

const VIDEO_PARAMS = ["aspect_ratio", "duration", "resolution", "mode"];
const IMAGE_PARAMS = ["aspect_ratio", "resolution", "image_size", "output_format", "background", "thinking_level", "enable_web_search", "enable_image_search"];
// 배열 [5] 같은 값이 "5" 로 읽히지 않게 — 글자·숫자가 아니면 빈 글자(= 쓸 수 없는 값)
const plainText = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value) : "";

/** 이미지 모드의 글 — Text 에 이은 그림이 KT 에 이은 그림(source)과 같은 카드일 때만 번호를 KT 표기로 바꾼다. 이름·모양으로 같다고 보지 않는다. */
function imagePrompt(texts: readonly SceneCard[], source: SceneCard | undefined, cardsById: ReadonlyMap<string, SceneCard>, edges: readonly SceneEdge[], issues: Set<string>): string {
  const cards = new Map(cardsById), links = [...edges];
  return texts.map(text => {
    const from = links.filter(edge => edge.to === text.id).map(edge => cards.get(edge.from));
    if (from.some(item => item?.kind !== "reference")) issues.add("다른 노드가 이어진 Text는 못 씀");
    else if (from.some(item => item !== source)) issues.add("Text와 KT의 이미지가 다름");
    const raw = text.text ?? "";
    if (/【\s*image/i.test(raw)) issues.add("【Image】는 직접 못 씀");
    const known = new Set(textNodeRefs(text.id, cards, links, {}).filter(item => item.card === source && item.kind === "image").map(item => item.label));
    const out = raw.replace(new RegExp(TEXT_TOKEN_SRC, "gi"), (...found) => {
      const { label, kind, key } = textTokenInfo(found as unknown as RegExpExecArray);
      if (kind !== "image") issues.add(`${label}은 못 씀`);
      else if (!known.has(key)) issues.add(`${label}에 맞는 이미지 없음`);
      else return `【Image ${key.slice("@image".length)}】`;
      return "";
    });
    if (/@(image|video|audio)_?\d|<<</i.test(out)) issues.add("@이미지 표기는 못 씀");
    return out;
  }).filter(text => text.trim()).join("\n");
}

export function resolveKtInputs(card: SceneCard, cardsById: ReadonlyMap<string, SceneCard>, edges: readonly SceneEdge[], catalog?: KtCatalog | null): KtInputs {
  const cfg = card.ktCfg ?? {};
  const issues: string[] = [];
  const incoming = edges.filter(edge => edge.to === card.id);
  const sources = incoming.map(edge => cardsById.get(edge.from)).filter((item): item is SceneCard => !!item)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const target = ktTarget(cfg.targetId, catalog);
  if (!target) issues.push("대상 샷 필요");
  // 연결 규칙(canConnect)이 막지만 손으로 고친 씬 파일로는 들어올 수 있다. 조용히 빼지 않는다.
  if (sources.length !== incoming.length || sources.some(item => !["model", "reference", "text"].includes(item.kind)))
    issues.push("쓸 수 없는 연결이 있음");

  const models = sources.filter(item => item.kind === "model");
  const linked = models.length === 1 ? models[0].modelCfg : undefined;
  const mapped = ktModelOf(linked?.model);
  const image = mapped?.kind === "image";
  if (models.length > 1) issues.push("Model은 하나만");
  else if (models.length && !linked?.model) issues.push("Model 설정 필요");
  else if (models.length && !mapped) issues.push("KT에 없는 모델", linked?.modelName || linked!.model!);
  const listed = target?.real && mapped ? catalog?.models.find(item => item.id === mapped.id) : undefined;
  if (target?.real && mapped && catalog && !listed) issues.push("KT에 없는 모델", mapped.label);
  else if (listed?.blocked) issues.push("KT가 지금 막은 모델");
  else if (target?.real && image && catalog === null) issues.push("KT 모델 목록을 못 읽음");
  const params = mapped ? linked?.params ?? {} : {};
  if (params.mode !== undefined && params.mode !== "t2v" && params.mode !== "omni_reference") issues.push("영상 수정 모드는 못 씀");
  // draft: true 는 MV 가 480p 에 붙이는 표시라 일반 480p 로 넘긴다. 완성 작업은 옛 Draft 를 가리켜 KT 로 옮길 수 없다.
  if (params.draft_job_id) issues.push("Draft 완성은 못 씀");
  const pick = (name: string) => params[name] === undefined || params[name] === "" ? undefined : plainText(params[name]);
  const own = (value: unknown, first: string) => plainText(value === undefined ? first : value);
  const linkedRatio = pick("aspect_ratio"), linkedDuration = pick("duration"), linkedResolution = pick("resolution") ?? (image ? pick("image_size") : undefined);
  const linkedFormat = pick("output_format"), linkedBackground = pick("background");
  const format = linkedFormat === "jpg" ? "jpeg" : linkedFormat ?? own(cfg.format, "png"), background = linkedBackground ?? own(cfg.background, "auto");
  const ratio = image ? linkedRatio ?? own(cfg.imageRatio, "16:9") : linkedRatio === "auto" ? "adaptive" : linkedRatio ?? own(cfg.ratio, "adaptive");
  const seconds = linkedDuration ?? own(cfg.duration, "5");
  const duration = /^\d+$/.test(seconds) ? Number(seconds) : NaN;
  const resolution = image ? linkedResolution?.toUpperCase() ?? own(cfg.imageSize, "1K") : linkedResolution ?? own(cfg.resolution, "720p");
  // '자동'은 KT 화면의 선택지에는 있고 모델 목록의 비율에는 없다
  const ratios = !image ? KT_RATIOS : listed ? ["auto", ...listed.ratios] : KT_IMAGE_RATIOS;
  const resolutions = !image ? KT_RESOLUTIONS : listed ? listed.resolutions : KT_IMAGE_SIZES;
  if (!ratios.includes(ratio)) issues.push("KT에 없는 비율");
  if (!image && (!Number.isInteger(duration) || duration < KT_DURATION.min || duration > KT_DURATION.max))
    issues.push(`길이는 ${KT_DURATION.min}~${KT_DURATION.max}초`);
  if (!resolutions.includes(resolution)) issues.push("KT에 없는 해상도");
  if (image) {
    const size = pick("image_size");
    if (size !== undefined && size.toUpperCase() !== resolution) issues.push("Model의 해상도 값이 서로 다름");
    if (!Object.prototype.hasOwnProperty.call(KT_FORMATS, format)) issues.push("KT에 없는 출력 형식");
    if (!Object.prototype.hasOwnProperty.call(KT_BACKGROUNDS, background)) issues.push("KT에 없는 배경");
    else if (background === "transparent" && format === "jpeg") issues.push("투명 배경은 png만");
    // KT 에서는 접힌 '고급 설정' 안에 있어 열지 않는다. KT 기본값(보통)과 같을 때만 보낸다.
    if ((pick("thinking_level") ?? "medium") !== "medium") issues.push("생각 수준은 보통만");
    if (["enable_web_search", "enable_image_search"].some(name => !["undefined", "false"].includes(String(params[name])))) issues.push("검색 참고는 못 씀");
  }

  const references = sources.filter(item => item.kind === "reference");
  const refs = references.flatMap(item => item.refs ?? []);
  const imageRole = !image && cfg.imageRole === "first_frame" ? "first_frame" : "reference_image";
  if (refs.length > 1 || references.length > 1) issues.push("이미지는 한 장만");
  else if (references.length && !refs[0]?.file_path?.trim()) issues.push("Reference가 비었음");
  else if (refs.length && refs[0].type !== "image") issues.push("이미지만 넣을 수 있음");
  else if (image && !refs.length) issues.push("Reference 필요");
  else if (!image && refs.length && cfg.imageRole !== undefined && cfg.imageRole !== imageRole) issues.push("이미지 역할 고르기");
  else if (refs.length && imageRole === "first_frame" && ratio !== "adaptive") issues.push("첫 프레임은 비율 자동만");

  const texts = sources.filter(item => item.kind === "text");
  const textIssues = new Set<string>();
  const prompt = (image ? imagePrompt(texts, references[0], cardsById, edges, textIssues)
    : texts.map(item => item.text ?? "").filter(text => text.trim()).join("\n")).replace(/\r\n?/g, "\n"); // KT 에 들어가는 줄바꿈 — 같은 글이 다른 지문이 되지 않게
  issues.push(...textIssues);
  // 앞 노드 결과로 채워지는 Text 는 아직 안 나온 값일 수 있다. 추측하지 않고 막는다.
  if (!image && texts.some(text => edges.some(edge => edge.to === text.id))) issues.push("다른 노드가 이어진 Text는 못 씀");
  else if (texts.some(text => !text.text?.trim())) issues.push("연결한 Text가 비었음");
  if (!image && /@(image|video|audio)_?\d|<<</i.test(prompt)) issues.push("@이미지 표기는 못 씀");
  if (image ? !texts.length : !texts.length && !references.length) issues.push(image ? "프롬프트 필요" : "프롬프트나 이미지 필요");

  return {
    target, kind: image ? "image" : "video",
    model: mapped ?? (models.length ? { id: "", label: linked?.modelName || linked?.model || "없음" } : SEEDANCE),
    image: refs.length === 1 ? refs[0] : null, imageRole, prompt, ratio, duration, resolution, format, background,
    locked: { model: models.length > 0, ratio: linkedRatio !== undefined, duration: linkedDuration !== undefined, resolution: linkedResolution !== undefined,
      format: linkedFormat !== undefined, background: linkedBackground !== undefined },
    issues, ignored: Object.keys(params).filter(name => !(image ? IMAGE_PARAMS : VIDEO_PARAMS).includes(name)),
  };
}

/** 보낼 값의 지문 — 이 값이 달라지면 앞 실행의 상태는 지금 입력의 것이 아니다. */
export const ktFingerprint = ({ target, kind, model, image, imageRole, prompt, ratio, duration, resolution, format, background }: KtInputs): string =>
  JSON.stringify([target?.id, model.id, image && [image.file_path, image.content_sha, imageRole], prompt, ratio, resolution, ...(kind === "image" ? [format, background] : [duration])]);

// ── 실행 상태(메모리만) ──
export type KtRunState = "filling" | "filled" | "queued" | "done" | "unknown" | "failed";
/** note = 실패한 까닭 한 줄. real = 진짜 KT 창에 넣은 것. attempt = KT 큐에 등록한 기록 번호(허브). kept = 다른 일을 하는 동안 지켜 둔 등록 상태 */
export interface KtRun { state: KtRunState; note?: string; real?: boolean; attempt?: string; kept?: KtRun }
/** 허브가 알려 주는 등록 상태. existing = 이번에 누르지 않은 앞 기록 */
export interface KtAttempt { state: "accepted" | "done" | "failed" | "unknown"; id?: string; note?: string; existing?: boolean }
// 카드마다 보낸 값(지문)별로 기억한다 — 다른 값을 보낸 뒤 되돌아와도 "접수 모름"인 값을 다시 보내지 않게.
const runs = new Map<string, Map<string, KtRun>>();
const listeners = new Set<() => void>();
const runKey = (sceneId: string, cardId: string) => JSON.stringify([sceneId, cardId]);
export const subscribeKtRuns = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const ktRunOf = (sceneId: string, cardId: string, fingerprint: string) => runs.get(runKey(sceneId, cardId))?.get(fingerprint);

// ── 모의 결과(메모리만) ── 등록된 요청마다 하나. 만든 영상이 아니라 넣은 그림·글을 결과 자리에 보인다. 새로 고치면 사라진다.
export interface KtMockResult { no: number; fingerprint: string; inputs: KtInputs; done: boolean }
export interface KtMockResults { items: readonly KtMockResult[]; shown: number } // shown = 카드에 보이는 결과 번호
const NO_RESULTS: KtMockResults = { items: [], shown: 0 };
export const KT_MOCK_WAIT_MS = 2000;
const results = new Map<string, KtMockResults>();
export const ktResultsOf = (sceneId: string, cardId: string) => results.get(runKey(sceneId, cardId)) ?? NO_RESULTS;
export function showKtResult(sceneId: string, cardId: string, no: number) {
  results.set(runKey(sceneId, cardId), { ...ktResultsOf(sceneId, cardId), shown: no });
  listeners.forEach(listener => listener());
}
function finishKtMock(sceneId: string, cardId: string, no: number) {
  const key = runKey(sceneId, cardId);
  const items = ktResultsOf(sceneId, cardId).items.map(item => item.no === no ? { ...item, done: true } : item);
  const { fingerprint } = items[no - 1];
  // 같은 값의 요청이 더 남아 있으면 '등록됨'을 그대로 둔다
  if (!items.some(item => !item.done && item.fingerprint === fingerprint))
    runs.set(key, new Map([...runs.get(key) ?? []].filter(([value]) => value !== fingerprint)));
  results.set(key, { items, shown: no });
  listeners.forEach(listener => listener());
}

/** 모의 입력·모의 생성 요청. 접수를 모르는 같은 입력은 다시 보내지 않는다. */
export function runKtMock(sceneId: string, cardId: string, action: "fill" | "submit", inputs: KtInputs): boolean {
  const key = runKey(sceneId, cardId), fingerprint = ktFingerprint(inputs), before = runs.get(key);
  if (inputs.issues.length || before?.get(fingerprint)?.state === "unknown") return false;
  const outcome = KT_MOCK_TARGETS.find(item => item.id === inputs.target?.id)?.outcome;
  if (!outcome) return false;
  // KT 화면에는 마지막에 넣은 값만 있다 — 앞서 입력만 한 기록은 지우고, 생성 요청한 기록은 남긴다.
  const kept = [...before ?? []].filter(([, run]) => run.state !== "filled");
  runs.set(key, new Map([...kept, [fingerprint, { state: action === "fill" ? "filled" : outcome }]]));
  if (action === "submit" && outcome === "queued") {
    const { items, shown } = ktResultsOf(sceneId, cardId), no = items.length + 1;
    results.set(key, { items: [...items, { no, fingerprint, inputs, done: false }], shown });
    setTimeout(() => finishKtMock(sceneId, cardId, no), KT_MOCK_WAIT_MS);
  }
  listeners.forEach(listener => listener());
  return true;
}

/** 'KT에 입력 끝'은 방금 일을 알리고 사라진다 — KT 창은 하나라 다른 카드·창이 바로 바꿀 수 있어 상태로 남기지 않는다(Jay 2026-12-23). */
export const KT_FILLED_MS = 4000;
function putKtRun(key: string, fingerprint: string, run: KtRun) {
  runs.set(key, new Map([...runs.get(key) ?? [], [fingerprint, run]]));
  listeners.forEach(listener => listener());
}
/** 진짜 KT 창을 쓰는 일 하나를 시작한다 — 결과는 누른 카드·누른 값에만 적는다. 못 시작하면 null */
function startKtRun(sceneId: string, cardId: string, inputs: KtInputs): ((run: KtRun) => void) | null {
  const key = runKey(sceneId, cardId), fingerprint = ktFingerprint(inputs), before = runs.get(key)?.get(fingerprint);
  if (inputs.issues.length || !inputs.target?.real || before?.state === "filling" || before?.state === "unknown") return null;
  // 이미 큐에 등록한 값이면 새 일이 실패해도 그 상태로 돌아가 계속 따라간다(까닭만 덧붙인다)
  const kept = before?.kept ?? (before?.attempt ? before : undefined);
  const put = (run: KtRun) => putKtRun(key, fingerprint, run.state === "failed" && !run.attempt && kept ? { ...kept, note: run.note }
    : { real: true, ...(kept && !run.attempt ? { kept, attempt: kept.attempt } : {}), ...run });
  // KT 창은 하나다 — 한 번에 하나만 보낸다
  if ([...runs.values()].some(map => [...map.values()].some(run => run.state === "filling"))) {
    put({ state: "failed", note: "다른 KT 입력이 진행 중" });
    return null;
  }
  put({ state: "filling" });
  return put;
}
const noteOf = (error: unknown) => error instanceof Error ? error.message : "KT 입력 안 됨";
/** KT 입력 — 진짜 KT 창을 채운다. 생성은 누르지 않으므로 실패하면 다시 눌러도 된다. send 는 lib/ktApi 의 fillKt. */
export async function runKtFill(sceneId: string, cardId: string, inputs: KtInputs, send: (inputs: KtInputs) => Promise<void>): Promise<void> {
  const key = runKey(sceneId, cardId), fingerprint = ktFingerprint(inputs);
  const put = startKtRun(sceneId, cardId, inputs);
  if (!put) return;
  try {
    await send(inputs);
    put({ state: "filled" });
    const done = runs.get(key)?.get(fingerprint);
    setTimeout(() => {
      const map = runs.get(key);
      if (map?.get(fingerprint) !== done) return; // 그사이 다시 눌렀다
      // 앞서 큐에 등록한 값이면 그 상태로 돌아간다
      runs.set(key, new Map([...map!].flatMap(([value, run]) => run !== done ? [[value, run] as const] : run.kept ? [[value, run.kept] as const] : [])));
      listeners.forEach(listener => listener());
    }, KT_FILLED_MS);
  } catch (error) {
    put({ state: "failed", note: noteOf(error) });
  }
}

const runOfAttempt = ({ state, id, note }: KtAttempt): KtRun => ({ state: state === "accepted" ? "queued" : state, real: true, ...(id ? { attempt: id } : {}), note: note ?? (state === "failed" && id ? "KT에서 만들지 못함" : undefined) });
/** KT 생성 요청 — 사람이 확인 창에서 누른 한 번. 이미 등록한 값이면 허브가 새로 누르지 않고 그 기록을 준다. send 는 lib/ktApi 의 submitKt. */
export async function runKtSubmit(sceneId: string, cardId: string, inputs: KtInputs, send: (inputs: KtInputs, again?: string) => Promise<KtAttempt>): Promise<void> {
  const again = ktRunOf(sceneId, cardId, ktFingerprint(inputs))?.attempt;
  const put = startKtRun(sceneId, cardId, inputs);
  if (!put) return;
  try {
    put(runOfAttempt(await send(inputs, again)));
  } catch (error) {
    put({ state: "failed", note: noteOf(error) });
  }
}
/** 등록된 요청을 그 번호로만 따라간다. 못 읽으면 그대로 둔다. ask 는 lib/ktApi 의 checkKt. */
export async function followKtRun(sceneId: string, cardId: string, fingerprint: string, ask: (attempt: string) => Promise<KtAttempt | null>): Promise<void> {
  const run = ktRunOf(sceneId, cardId, fingerprint);
  if (!run?.attempt || run.state !== "queued") return;
  const got = await ask(run.attempt);
  if (got && got.state !== "accepted" && ktRunOf(sceneId, cardId, fingerprint) === run)
    putKtRun(runKey(sceneId, cardId), fingerprint, runOfAttempt(got));
}
