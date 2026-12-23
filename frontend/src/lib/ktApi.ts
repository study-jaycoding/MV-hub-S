// KT 입력 요청 — 카드에 보이는 그림을 화면이 읽어 값과 함께 허브에 넘긴다. 허브는 이 PC 의 KT 창에 채우기만 하고 생성은 누르지 않는다.
//  생성 큐 등록(submitKt)은 다른 경로다. 답을 못 받으면 접수를 모르는 것으로 본다(다시 보내지 않는다).
import type { WorkspaceContext } from "../types";
import { saveKtResult, isKtResult } from "./ktResult";
import { getAccountNamespace, subscribeAccountContext } from "./accountScope";
import { fetchBlob } from "./download";
import { authFormHeaders, HttpError, throwHttpError, withRequestTimeout } from "./http";
import { EXPECT_ACCOUNT_HEADER, subscribeHubFeatures, hubHasFeature, KT_RESULT_FEATURE, KT_SET_FEATURE, KT_OPTIONS_FEATURE, KT_SUBMIT_FEATURE } from "./hubFeatures";
import { KT_SET_UNAVAILABLE, ktChosen, type KtAttempt, type KtCatalog, type KtInputs } from "./sceneKt";
import { seedPending, observeStatus } from "./sceneRecentDoneStore";
import { refMediaSrc } from "./sceneMedia";

const FILL_URL = "/api/app-windows/kt-fill";
const SUBMIT_URL = "/api/app-windows/kt-submit";
const ATTEMPT_URL = "/api/app-windows/kt-attempts/";
const LOST = "답을 받지 못함 · KT 화면 확인 필요";
const UNREAD = "이미지를 읽지 못함";

// ── KT 의 샷·모델 목록(메모리만) — 계정이 바뀌면 앞 계정이 읽은 것은 쓰지 않는다 ──
const CATALOG_URL = "/api/app-windows/kt-catalog";
const CATALOG_FRESH_MS = 30_000; // KT 에서 방금 만든 샷이 카드를 다시 고르면 보이게
let catalog: { account: string; at: number; value: KtCatalog | null } | undefined;
let loading: string | undefined;
const listeners = new Set<() => void>();
export const subscribeKtCatalog = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const ktCatalogNow = (): KtCatalog | null | undefined => hubHasFeature(KT_OPTIONS_FEATURE) && catalog?.account === getAccountNamespace() ? catalog.value : undefined;

/** 카드 설정을 열 때 부른다. 목록을 모르는 옛 허브면 아무것도 하지 않는다. */
export async function loadKtCatalog(): Promise<void> {
  const account = getAccountNamespace();
  if (!hubHasFeature(KT_OPTIONS_FEATURE) || loading === account || (catalog?.value && catalog.account === account && Date.now() - catalog.at < CATALOG_FRESH_MS)) return;
  loading = account;
  const value = await withRequestTimeout(async signal => {
    const res = await fetch(CATALOG_URL, { signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
    if (!res.ok) await throwHttpError(res, CATALOG_URL);
    return await res.json() as KtCatalog;
  }, 20_000, LOST).catch(() => null);
  if (loading === account) loading = undefined;
  if (account !== getAccountNamespace()) return;
  catalog = { account, at: Date.now(), value };
  listeners.forEach(listener => listener());
}

/** 카드에 이은 그림을 지금 읽는다. 못 읽으면 Error */
export async function readKtImage({ image }: KtInputs): Promise<Blob> {
  const src = image ? refMediaSrc(image) : undefined;
  const blob = src ? await withRequestTimeout(signal => fetchBlob(src, "image", undefined, { signal }), 30_000, UNREAD).catch(() => null) : null;
  if (!blob) throw new Error(UNREAD);
  return blob;
}

/** 보낼 값과 그림 — 못 만들면 사람에게 보일 한 줄을 담은 Error. 아직 아무것도 보내지 않았다 */
async function ktForm(inputs: KtInputs, picture?: Blob): Promise<{ account: string; form: FormData }> {
  const { kind, target, model, ratio, duration, resolution, format, background, prompt, image, imageRole } = inputs;
  if (!hubHasFeature(KT_OPTIONS_FEATURE)) throw new Error("MV Hub를 새로 고치거나 업데이트해야 함");
  const account = getAccountNamespace();
  const form = new FormData();
  const common = { url: target?.id, model: model.id, ratio, resolution, prompt, extras: Object.fromEntries(ktChosen(inputs)) };
  form.append("spec", JSON.stringify(kind === "image" ? { kind, ...common, format, background } : { ...common, duration, image_role: imageRole }));
  if (image && isKtResult(image.file_path)) {
    const file_path = await saveKtResult(image.file_path);
    const original = await readKtImage({ ...inputs, image: { ...image, file_path } });
    if (picture) {
      const shown = new Uint8Array(await picture.arrayBuffer()), saved = new Uint8Array(await original.arrayBuffer());
      if (shown.length !== saved.length || !shown.every((byte, i) => byte === saved[i])) throw new Error("확인한 그림이 바뀜");
    }
    picture = original;
  }
  if (image) form.append("image", picture ?? await readKtImage(inputs), "image");
  if (account !== getAccountNamespace()) throw new Error("계정이 바뀌어 멈춤");
  return { account, form };
}

/** 실패하면 사람에게 보일 한 줄을 담은 Error 를 던진다 */
export async function fillKt(inputs: KtInputs): Promise<void> {
  const { account, form } = await ktForm(inputs);
  try {
    // 허브의 전체 시한(75초)보다 길게 기다린다
    await withRequestTimeout(async signal => {
      const res = await fetch(FILL_URL, { method: "POST", body: form, signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
      if (!res.ok) await throwHttpError(res, FILL_URL);
    }, 90_000, LOST);
  } catch (error) {
    throw new Error(error instanceof HttpError ? error.detail : LOST);
  }
}

/** 큐에 한 번 등록한다. Error = 누르지 않았다. picture = 확인 창에서 사람이 본 그림 그대로(이은 그림이 없으면 없음), again = 사람이 한 번 더 승인한 앞 요청 번호 */
export async function submitKt(inputs: KtInputs, picture: Blob | undefined, again?: string, context?: KtLink): Promise<KtAttempt> {
  if (!hubHasFeature(KT_SUBMIT_FEATURE)) throw new Error("이 허브에서는 KT 생성 요청이 꺼져 있음");
  if (inputs.setIssue) throw new Error(inputs.setIssue);
  const { account, form } = await ktForm(inputs, picture);
  if (again) form.append("again", again);
  const link = context && hubHasFeature(KT_RESULT_FEATURE) ? context : undefined;
  const assignment = inputs.assignment;
  if ((inputs.setLinked || assignment) && (!link || !hubHasFeature(KT_SET_FEATURE))) throw new Error(KT_SET_UNAVAILABLE);
  if (link) form.append("context", JSON.stringify({ ...link, shot_name: inputs.target?.names[2] ?? "",
    ...(assignment && { destination: { project_id: assignment.projectId, folder_path: assignment.folderPath, tags: assignment.tags } }) }));
  try {
    return await withRequestTimeout(async signal => {
      const res = await fetch(SUBMIT_URL, { method: "POST", body: form, signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
      if (!res.ok) await throwHttpError(res, SUBMIT_URL);
      const attempt = await res.json() as KtAttempt;
      if (account === getAccountNamespace() && link && attempt.id) {
        rememberKtAttempt(link, attempt);
        if (attempt.state === "done" && !attempt.gen_ids) {
          const result = await refreshKtAttempt(link.scene_id, link.card_id, attempt.id);
          if (result) return { ...result, existing: attempt.existing };
        }
      }
      return attempt;
    }, 90_000, LOST);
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

const resultListeners = new Set<() => void>();
export function subscribeKtAttempts(fn: () => void) {
  resultListeners.add(fn);
  return () => { resultListeners.delete(fn); };
}
export const ktAttempts = (scene: string, card: string) => results.get(JSON.stringify([scene, card]));
function rememberKtAttempt(link: AttemptLink, attempt: KtAttempt) {
  const key = JSON.stringify([link.scene_id, link.card_id]);
  const before = results.get(key) ?? [];
  results.set(key, [...before.filter(item => item.id !== attempt.id), attempt]);
  resultListeners.forEach(fn => fn());
}
subscribeAccountContext(() => {
  results.clear();
  checks.clear();
  resultListeners.forEach(fn => fn());
});
export async function resumeKtAttempts() {
  if (!hubHasFeature(KT_RESULT_FEATURE)) return;
  const account = getAccountNamespace();
  const response = await fetch(ATTEMPT_URL.slice(0, -1), {
    headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account },
  }).catch(() => null);
  if (!response?.ok) return;
  const attempts: Array<AttemptLink & KtAttempt> = await response.json().catch(() => null);
  if (account !== getAccountNamespace() || !Array.isArray(attempts)) return;
  for (const attempt of attempts) rememberKtAttempt(attempt, { ...attempt, restored: true });
  return !response.headers?.get("X-KT-Retry");
}

export function watchKtAttempts() {
  let running = false, complete = false;
  const check = () => {
    if (running || complete || !hubHasFeature(KT_RESULT_FEATURE)) return;
    running = true;
    void resumeKtAttempts().then(ok => { complete = !!ok; }).finally(() => { running = false; });
  };
  const visible = () => { if (!document.hidden) check(); };
  const unsubscribe = subscribeHubFeatures(check);
  document.addEventListener("visibilitychange", visible);
  check();
  // 카드가 닫힌 채(워크스페이스) 기다려도 끝나면 나오게 한다. 접수된 것이 없으면 아무것도 묻지 않는다
  const follow = setInterval(() => {
    if (document.hidden || !hubHasFeature(KT_RESULT_FEATURE)) return;
    check(); // 첫 조회가 아직 성공하지 못했을 때만 다시 묻는다
    for (const [key, items] of results) {
      const [scene, card] = JSON.parse(key) as [string, string];
      for (const item of items) if (item.id && (item.state === "accepted" || Object.values(item.assignments ?? {}).includes("pending"))) void refreshKtAttempt(scene, card, item.id);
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
  let pending = checks.get(id);
  if (!pending) {
    pending = checkKt(id).finally(() => { if (checks.get(id) === pending) checks.delete(id); });
    checks.set(id, pending);
  }
  const attempt = await pending;
  if (attempt && attempt.state !== "accepted" && account === getAccountNamespace())
    rememberKtAttempt({ scene_id, card_id }, attempt);
  return attempt;
}
