// KT 입력 요청 — 카드에 보이는 파일을 화면이 읽어 값과 함께 허브에 넘긴다. 허브는 이 PC 의 KT 창에 채우기만 하고 생성은 누르지 않는다.
//  생성 큐 등록(submitKt)은 다른 경로다. 답을 못 받으면 접수를 모르는 것으로 본다(다시 보내지 않는다).
import type { WorkspaceContext } from "../types";
import { prepareKtResult, isKtResult } from "./ktResult";
import { getAccountNamespace, subscribeAccountContext } from "./accountScope";
import { fetchBlob } from "./download";
import { authFormHeaders, HttpError, throwHttpError, withRequestTimeout } from "./http";
import { EXPECT_ACCOUNT_HEADER, subscribeHubFeatures, hubHasFeature, KT_FRAMES_FEATURE, KT_LIBRARY_FEATURE, KT_MEDIA_FEATURE, KT_REFERENCES_FEATURE, KT_RESULT_FEATURE, KT_SET_FEATURE, KT_OPTIONS_FEATURE, KT_SUBMIT_FEATURE } from "./hubFeatures";
import { activeKtRuns } from "./sceneKt";
import { KT_FRAMES_UNAVAILABLE, KT_MEDIA_UNAVAILABLE, KT_SET_UNAVAILABLE, ktChosen, ktLibraryCount, ktLibraryVideo, type KtAttempt, type KtCatalog, type KtInputs } from "./sceneKt";
import { seedPending, observeStatus } from "./sceneRecentDoneStore";
import { mediaFileName, refMediaSrc } from "./sceneMedia";

const FILL_URL = "/api/app-windows/kt-fill";
const SUBMIT_URL = "/api/app-windows/kt-submit";
const ATTEMPT_URL = "/api/app-windows/kt-attempts/";
const LOST = "답을 받지 못함 · KT 화면 확인 필요";
const UNREAD = "이미지를 읽지 못함";

// ── KT 의 샷·모델 목록(메모리만) — 계정이 바뀌면 앞 계정이 읽은 것은 쓰지 않는다 ──
const CATALOG_URL = "/api/app-windows/kt-catalog";
const CATALOG_FRESH_MS = 30_000;
let catalog: { account: string; at: number; value: KtCatalog | null } | undefined;
let loading = false, refreshPending = false;
let watchers = 0;
let catalogTimer: ReturnType<typeof setInterval>;
let lastReturn = -Infinity;
const listeners = new Set<() => void>();
export const subscribeKtCatalog = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const ktCatalogNow = (): KtCatalog | null | undefined => hubHasFeature(KT_OPTIONS_FEATURE) && catalog?.account === getAccountNamespace() ? catalog.value : undefined;

async function loadKtCatalog() {
  if (loading || document.hidden || !hubHasFeature(KT_OPTIONS_FEATURE)) return;
  const start = context;
  const account = getAccountNamespace();
  loading = true;
  const value = await withRequestTimeout(async signal => {
    const res = await fetch(CATALOG_URL, { signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
    if (!res.ok) await throwHttpError(res, CATALOG_URL);
    return await res.json() as KtCatalog;
  }, 20_000, LOST).catch(() => null);
  if (start !== context) return;
  loading = false;
  if (refreshPending) {
    refreshPending = false;
    void loadKtCatalog();
  }
  if (account !== getAccountNamespace() || (!value && catalog)) return;
  if (catalog && JSON.stringify(catalog.value) === JSON.stringify(value)) {
    catalog.at = Date.now();
    return;
  }
  catalog = { account, at: Date.now(), value };
  listeners.forEach(listener => listener());
}

function onCatalogReturn() {
  // 복귀 때 보임과 포커스가 연달아 와도 한 번만 읽는다.
  if (document.hidden || Date.now() - lastReturn < 200) return;
  lastReturn = Date.now();
  if (loading) refreshPending = true;
  else void loadKtCatalog();
}

export function watchKtCatalog() {
  if (++watchers === 1) {
    window.addEventListener("focus", onCatalogReturn);
    document.addEventListener("visibilitychange", onCatalogReturn);
    catalogTimer = setInterval(loadKtCatalog, CATALOG_FRESH_MS);
  }
  if (!catalog?.value || Date.now() - catalog.at >= CATALOG_FRESH_MS) void loadKtCatalog();
  return () => {
    if (--watchers) return;
    clearInterval(catalogTimer);
    window.removeEventListener("focus", onCatalogReturn);
    document.removeEventListener("visibilitychange", onCatalogReturn);
    refreshPending = false;
    lastReturn = -Infinity;
  };
}

export async function readKtMedia(ref: KtInputs["media"][number]): Promise<Blob> {
  const src = refMediaSrc(ref), video = ref.type === "video";
  const blob = src ? await withRequestTimeout(signal => fetchBlob(src, ref.type, undefined, { signal }), video ? 120_000 : 30_000, UNREAD).catch(() => null) : null;
  if (!blob) throw new Error(video ? "영상을 읽지 못함" : UNREAD);
  return blob;
}

async function sameFile(left: Blob, right: Blob) {
  if (left.size !== right.size) return false;
  const step = 1024 * 1024;
  for (let i = 0; i < left.size; i += step) {
    const part = (blob: Blob) => new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(new Error("확인한 파일을 읽지 못함"));
      reader.readAsArrayBuffer(blob.slice(i, i + step));
    });
    const a = await part(left), b = await part(right);
    if (!a.every((byte, j) => byte === b[j])) return false;
  }
  return true;
}

async function ktForm(inputs: KtInputs, shown?: Blob[]) {
  const { kind, target, model, ratio, duration, resolution, format, background, prompt, media, imageRole } = inputs;
  if (!hubHasFeature(KT_OPTIONS_FEATURE)) throw new Error("MV Hub를 새로 고치거나 업데이트해야 함");
  const batch = media.length > 1 || media[0]?.type === "video";
  if (batch && !hubHasFeature(KT_MEDIA_FEATURE)) throw new Error(KT_MEDIA_UNAVAILABLE);
  const images = ktLibraryCount(inputs);
  if (images && !hubHasFeature(KT_LIBRARY_FEATURE)) throw new Error("Seedance는 이미지 한 장만");
  const ends = kind === "video" && imageRole === "first_frame" && media.length > 1;
  if (ends && !hubHasFeature(KT_FRAMES_FEATURE)) throw new Error(KT_FRAMES_UNAVAILABLE);
  if (shown && (shown.length !== media.length || media.some((_, i) => !shown[i]))) throw new Error("확인한 파일이 바뀜");
  const account = getAccountNamespace();
  const form = new FormData();
  const common = { url: target?.id, model: model.id, ratio, resolution, prompt, extras: Object.fromEntries(ktChosen(inputs)),
    ...(batch && { media: media.map(ref => ref.type) }) };
  form.append("spec", JSON.stringify(kind === "image" ? { kind, ...common, format, background } : { ...common, duration, image_role: imageRole }));
  const references = [];
  let image = 0, video = 0;
  for (const [i, ref] of media.entries()) {
    if (account !== getAccountNamespace()) throw new Error("계정이 바뀌어 멈춤");
    let blob = shown?.[i], path = ref.file_path;
    if (isKtResult(path)) {
      path = await prepareKtResult(path);
      const original = await readKtMedia({ ...ref, file_path: path });
      if (blob && !await sameFile(blob, original)) throw new Error("확인한 파일이 바뀜");
      blob = original;
    }
    blob ??= await readKtMedia(ref);
    if (images && ref.type === "image" && blob.size > 30 * 1024 * 1024) throw new Error("이미지 " + (i + 1) + " · KT 보관함 이미지는 장당 최대 30MiB");
    const type = ref.type === "video" ? "video" : "image";
    const role = kind === "video" && imageRole === "first_frame" ? (i ? "@End" : "@Start")
      : type === "video" ? `@Video${++video}` : `@Image${++image}`;
    references.push({ type, role, file_path: path, name: ref.name, thumbnail: path === ref.file_path ? ref.thumb : null });
    const ext = blob.type === "video/quicktime" ? "mov" : /^(image\/(png|jpeg|webp|gif|bmp|tiff)|video\/mp4)$/.test(blob.type) ? blob.type.split("/")[1] : "";
    const name = ext ? type + i + "." + ext : mediaFileName(path, type, i);
    form.append(batch ? "media" : "image", blob, batch ? name : "image");
  }
  if (account !== getAccountNamespace()) throw new Error("계정이 바뀌어 멈춤");
  if (images && !hubHasFeature(KT_LIBRARY_FEATURE)) throw new Error("Seedance는 이미지 한 장만");
  if (ends && !hubHasFeature(KT_FRAMES_FEATURE)) throw new Error(KT_FRAMES_UNAVAILABLE);
  return { account, form, references, timeout: images || ktLibraryVideo(inputs) ? 660_000 : batch ? 360_000 : 90_000 };
}

/** 실패하면 사람에게 보일 한 줄을 담은 Error 를 던진다 */
export async function fillKt(inputs: KtInputs): Promise<void> {
  const { account, form, timeout } = await ktForm(inputs);
  try {
    await withRequestTimeout(async signal => {
      const res = await fetch(FILL_URL, { method: "POST", body: form, signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
      if (!res.ok) await throwHttpError(res, FILL_URL);
    }, timeout, LOST);
  } catch (error) {
    throw new Error(error instanceof HttpError ? error.detail : LOST);
  }
}

/** 큐에 한 번 등록한다. Error = 누르지 않았다. picture = 확인 창에서 본 파일 그대로, again = 사람이 한 번 더 승인한 앞 요청 번호 */
export async function submitKt(inputs: KtInputs, picture: Blob[] | undefined, again?: string, context?: KtLink, until = Infinity): Promise<KtAttempt> {
  if (!hubHasFeature(KT_SUBMIT_FEATURE)) throw new Error("이 허브에서는 KT 생성 요청이 꺼져 있음");
  if (inputs.setIssue) throw new Error(inputs.setIssue);
  if (inputs.media.length && !picture) throw new Error("확인한 파일이 바뀜");
  const { account, form, timeout, references } = await ktForm(inputs, picture);
  if (Date.now() > until) throw new Error("다른 KT 입력이 진행 중"); // 파일을 준비하는 사이 다시 물을 시한이 지났다
  if (again) form.append("again", again);
  const link = context && hubHasFeature(KT_RESULT_FEATURE) ? context : undefined;
  const assignment = inputs.assignment;
  if ((inputs.setLinked || assignment) && (!link || !hubHasFeature(KT_SET_FEATURE))) throw new Error(KT_SET_UNAVAILABLE);
  if (link) {
    const metadata = {
      ...link, shot_name: inputs.target?.names[2] ?? "",
      ...(assignment && { destination: { project_id: assignment.projectId, folder_path: assignment.folderPath, tags: assignment.tags } }),
    };
    const full = JSON.stringify({ ...metadata, references });
    // 옛 허브는 context가 2만 자를 넘으면 접수 자체를 거절한다.
    const limit = hubHasFeature(KT_REFERENCES_FEATURE) ? 200_000 : 20_000;
    form.append("context", full.length <= limit ? full : JSON.stringify(metadata));
  }
  try {
    return await withRequestTimeout(async signal => {
      const res = await fetch(SUBMIT_URL, { method: "POST", body: form, signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
      if (!res.ok) await throwHttpError(res, SUBMIT_URL);
      const attempt = await res.json() as KtAttempt;
      if (account === getAccountNamespace() && link && attempt.id) {
        if (!attempt.existing) fresh.add(attempt.id);
        rememberKtAttempt(link, attempt);
        if (attempt.state === "done" && !attempt.gen_ids) {
          const result = await refreshKtAttempt(link.scene_id, link.card_id, attempt.id);
          if (result) return { ...result, existing: attempt.existing };
        }
      }
      return attempt;
    }, timeout, LOST);
  } catch (error) {
    // 4xx 는 허브가 창을 만지기 전이나 누르기 직전에 거절한 것이다. 그 밖(시간 초과·끊김·5xx)은 눌렸을 수도 있다
    if (error instanceof HttpError && error.status < 500) throw new Error(error.detail);
    return { state: "unknown" };
  }
}

/** 등록한 요청의 지금 상태. 못 읽으면 null */
export async function checkKt(attempt: string): Promise<KtAttempt | null> {
  return withRequestTimeout(async signal => {
    const res = await fetch(ATTEMPT_URL + attempt, { signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: getAccountNamespace() } });
    return res.ok ? await res.json() as KtAttempt : null;
  }, 20_000, LOST).catch(() => null);
}


interface KtLink { scene_id: string; card_id: string; workspace: WorkspaceContext }
type AttemptLink = Pick<KtLink, "scene_id" | "card_id">;
const results = new Map<string, KtAttempt[]>();
const checks = new Map<string, Promise<KtAttempt | null>>();
const attached = new Set<string>();

// 카드가 화면 밖으로 나갔다 돌아와도 지운 결과를 다시 붙이지 않는다.
export function attachKtResults(scene: string, card: string, attempts: KtAttempt[], ids: string[],
  apply: (ids: string[], restored: boolean) => boolean | void) {
  for (const item of attempts) {
    if (!item.id || !item.gen_ids?.length) continue;
    const key = JSON.stringify([getAccountNamespace(), scene, card, item.id]);
    if (attached.has(key)) continue;
    const fresh = item.gen_ids.filter(id => !ids.includes(id));
    if (fresh.length && apply(fresh, !!item.restored) === false) continue;
    attached.add(key);
    if (fresh.length && !item.restored) {
      seedPending(fresh);
      for (const id of fresh) observeStatus(id, "done");
    }
  }
}

let attemptVersion = 0;
let completedVersion = 0;
export const ktCompletedVersion = () => completedVersion;
export const ktAttemptVersion = () => attemptVersion;
export function ktPendingCards() {
  const cards = new Map<string, string>();
  for (const { key, run } of activeKtRuns()) {
    cards.set(key, run.state === "waiting" ? "차례 기다리는 중" : run.state === "filling" ? "접수 중" : "생성 중");
  }
  // 카드가 닫힌 뒤에는 단건 조회가 실행 기록보다 먼저 끝난다.
  for (const items of results.values()) {
    for (const item of items) {
      if (!item.id) continue;
      if (item.state === "accepted" && !item.unasked) cards.set(item.id, "생성 중");
      else cards.delete(item.id);
    }
  }
  return Array.from(cards, ([id, label]) => ({ id, label }));
}
const resultListeners = new Set<() => void>();
export function subscribeKtAttempts(fn: () => void) {
  resultListeners.add(fn);
  return () => { resultListeners.delete(fn); };
}
export const ktAttempts = (scene: string, card: string) => results.get(JSON.stringify([scene, card]));
// 이 화면에서 새로 접수했거나 도는 것을 본 요청 — 이것만 끝나면 '방금 끝남'이다. 나머지(restored)는 앱이 닫힌 사이 끝난 것이다(완료를 알리지 않는다)
const fresh = new Set<string>();
const sawRunning = (item: KtAttempt) => { if (item.id && item.state === "accepted" && !item.unasked) fresh.add(item.id); };
function rememberKtAttempt(link: AttemptLink, attempt: KtAttempt) {
  const key = JSON.stringify([link.scene_id, link.card_id]);
  const before = results.get(key) ?? [];
  // 늦게 온 접수 응답은 이미 받은 완료를 되돌리지 않는다 — 새 접수였다는 판정만 다시 적는다
  const prior = before.find(item => item.id === attempt.id);
  if (attempt.state === "done" && prior?.state !== "done" && (prior || (attempt.id && fresh.has(attempt.id)))) {
    completedVersion += 1;
  }
  const newer = attempt.state === "accepted" && prior &&
    (prior.state !== "accepted" || (attempt.unasked && !prior.unasked)) ? prior : attempt;
  results.set(key, [...before.filter(item => item.id !== attempt.id), { ...newer, restored: !attempt.id || !fresh.has(attempt.id) }]);
  attemptVersion += 1;
  resultListeners.forEach(fn => fn());
}
let context = 0;
let assigning = false;
subscribeAccountContext(() => {
  context++;
  catalog = undefined;
  loading = refreshPending = false;
  lastReturn = -Infinity;
  listeners.forEach(listener => listener());
  if (watchers) void loadKtCatalog();
  assigning = false;
  results.clear();
  checks.clear();
  fresh.clear();
  attemptVersion += 1;
  resultListeners.forEach(fn => fn());
});
// 복원 목록을 먼저 전부 알리고 담기는 기존 단건 조회(서버의 계정·DB 재검사)로 한 건씩 잇는다.
const needsAssignment = (item: KtAttempt) => Object.values(item.assignments ?? {}).includes("pending");
async function followAssignments() {
  if (assigning) return;
  const start = context;
  assigning = true;
  try {
    for (const [key, items] of results) {
      const [scene, card] = JSON.parse(key) as [string, string];
      for (const item of items) {
        if (start !== context || document.hidden) return;
        if (item.id && needsAssignment(item)) await refreshKtAttempt(scene, card, item.id);
      }
    }
  } finally {
    if (start === context) assigning = false;
  }
}

export async function resumeKtAttempts() {
  if (!hubHasFeature(KT_RESULT_FEATURE)) return;
  const account = getAccountNamespace();
  const start = context;
  const answer = await withRequestTimeout(async (signal) => {
    const response = await fetch(ATTEMPT_URL.slice(0, -1) + "?defer=1", {
      signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account },
    });
    return response.ok ? { attempts: await response.json() as Array<AttemptLink & KtAttempt>, retry: response.headers?.get("X-KT-Retry") } : null;
  }, 20_000, LOST).catch(() => null);
  if (start !== context || account !== getAccountNamespace() || !Array.isArray(answer?.attempts)) return;
  for (const attempt of answer.attempts) {
    sawRunning(attempt);
    rememberKtAttempt(attempt, attempt);
  }
  void followAssignments();
  return !answer.retry;
}

export function watchKtAttempts() {
  // 묻는 중·다 받음은 그 계정 문맥의 것이다 — 문맥이 바뀌면 위에서 목록을 비우므로 앞 요청을 기다리지 않고 다음 확인 때 다시 받는다
  let running = -1, complete = -1;
  const check = () => {
    const start = context;
    if (running === start || complete === start || !hubHasFeature(KT_RESULT_FEATURE)) return;
    running = start;
    void resumeKtAttempts().then(ok => { if (ok) complete = start; }).finally(() => { if (running === start) running = -1; });
  };
  const visible = () => { if (!document.hidden) check(); };
  const unsubscribe = subscribeHubFeatures(check);
  document.addEventListener("visibilitychange", visible);
  check();
  // 카드가 닫힌 채(워크스페이스) 기다려도 끝나면 나오게 한다. 접수된 것이 없으면 아무것도 묻지 않는다
  const follow = setInterval(() => {
    if (document.hidden || !hubHasFeature(KT_RESULT_FEATURE)) return;
    check(); // 첫 조회가 아직 성공하지 못했을 때만 다시 묻는다
    void followAssignments();
    for (const [key, items] of results) {
      const [scene, card] = JSON.parse(key) as [string, string];
      for (const item of items) if (item.id && item.state === "accepted") void refreshKtAttempt(scene, card, item.id);
    }
  }, 10_000);
  return () => {
    clearInterval(follow);
    unsubscribe();
    document.removeEventListener("visibilitychange", visible);
  };
}

export async function refreshKtAttempt(scene_id: string, card_id: string, id: string) {
  const account = getAccountNamespace();
  const start = context;
  let pending = checks.get(id);
  if (!pending) {
    pending = checkKt(id).finally(() => { if (checks.get(id) === pending) checks.delete(id); });
    checks.set(id, pending);
  }
  const attempt = await pending;
  if (start !== context || account !== getAccountNamespace()) return null;
  if (attempt?.state === "accepted") {
    sawRunning(attempt);
    if (ktAttempts(scene_id, card_id)?.some(item => item.id === id && item.unasked && !attempt.unasked))
      rememberKtAttempt({ scene_id, card_id }, attempt);
  } else if (attempt) rememberKtAttempt({ scene_id, card_id }, attempt);
  return attempt;
}
