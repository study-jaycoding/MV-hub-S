import { useSyncExternalStore } from "react";
import { getAccountNamespace, subscribeAccountContext } from "./accountScope";
import { authFormHeaders } from "./http";
import { EXPECT_ACCOUNT_HEADER, hubHasFeature, KT_RESULT_FEATURE } from "./hubFeatures";

export const ktResultPrefix = "/api/app-windows/kt-results/";
export function isKtResult(path?: string | null): boolean {
  return !!path && path.startsWith(ktResultPrefix) && /^[a-f0-9]{64}$/.test(path.slice(ktResultPrefix.length));
}

const saving = new Map<string, Promise<string>>();
const saved = new Map<string, string>();
const remoteSaving = new Set<string>();
const errors = new Map<string, string>();
const listeners = new Set<() => void>();
function changed() {
  for (const notify of listeners) notify();
}

export function resetKtResults() {
  remoteSaving.clear();
  saving.clear();
  saved.clear();
  errors.clear();
  changed();
}

export function clearRemoteKtSaving() {
  remoteSaving.clear();
  changed();
}

export function ktSaveProgress(message: { key?: string; running?: boolean; error?: string; result_url?: string | null }) {
  const path = ktResultPrefix + message.key;
  if (!isKtResult(path)) return;
  if (message.running) remoteSaving.add(path);
  else remoteSaving.delete(path);
  if (message.result_url?.startsWith("/media/")) saved.set(path, message.result_url);
  if (message.error) errors.set(path, message.error);
  changed();
}

export function useKtResult(path?: string | null) {
  const key = path || "";
  const state = useSyncExternalStore(
    notify => {
      if (!isKtResult(path)) return () => {};
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    () => saved.get(key) || (saving.has(key) || remoteSaving.has(key) ? "saving" : errors.get(key) || ""),
    () => "",
  );
  return {
    path: state.startsWith("/media/") ? state : path,
    saving: state === "saving",
    error: state === "saving" || state.startsWith("/media/") ? "" : state,
  };
}

export async function saveKtResult(path: string): Promise<string> {
  if (!isKtResult(path)) return path;
  const done = saved.get(path);
  if (done) return done;
  const existing = saving.get(path);
  if (existing) return existing;
  const task: Promise<string> = saveRequest(path).then(result => {
    if (saving.get(path) !== task || !result.file_path.startsWith("/media/")) throw new Error("KT 결과를 다시 확인해 주세요");
    saved.set(path, result.file_path);
    return result.file_path;
  }).catch((error: unknown) => {
    if (saving.get(path) === task) errors.set(path, error instanceof Error ? error.message : "KT 결과 저장 실패");
    throw error;
  }).finally(() => {
    if (saving.get(path) === task) saving.delete(path);
    changed();
  });
  saving.set(path, task);
  changed();
  return task;
}


// KT 입력 전 대기만 제한한다. 서버 기본 상한 1 GiB(media_cache._MAX_BYTES)를 2 MiB/s로
// 받으면 약 512초(가정). 검증·디스크 쓰기까지 10분을 둔다. 원 요청은 saving에 남겨 재시도도 합친다.
export async function prepareKtResult(path: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      saveKtResult(path),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("KT 결과 저장 대기 시간 초과 · 저장 상태를 확인해 주세요")), 600_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

subscribeAccountContext(resetKtResults);

async function saveRequest(path: string): Promise<{ file_path: string }> {
  if (!hubHasFeature(KT_RESULT_FEATURE)) throw new Error("KT 결과를 저장하려면 허브를 업데이트해 주세요");
  const account = getAccountNamespace();
  const response = await fetch(path + "/save", {
    method: "POST", headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account },
  });
  if (account !== getAccountNamespace()) throw new Error("계정이 바뀌어 멈춤");
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.detail || "KT 결과 저장 실패");
  return response.json();
}

// img·video의 오류 이벤트에는 상태 코드가 없어 허브가 확인한 이유를 따로 읽는다.
export function ktPreviewLoaded(path?: string) {
  if (path && errors.delete(path)) changed();
}

export async function checkKtPreview(path: string) {
  if (!isKtResult(path) || saved.has(path)) return;
  const account = getAccountNamespace();
  const response = await fetch(path + "?check=1").catch(() => null);
  if (account !== getAccountNamespace()) return;
  if (response?.ok) return ktPreviewLoaded(path);
  const detail = (await response?.json().catch(() => null))?.detail;
  if (account !== getAccountNamespace() || saved.has(path)) return;
  errors.set(path, typeof detail === "string" ? detail : "KT에 연결 안 됨");
  changed();
}

// 이미 고정한 요청의 미디어 값만 바꾼다. 사용자가 쓴 글은 다시 쓰지 않는다.
export async function savedKtBody(body: string) {
  if (!body.includes(ktResultPrefix)) return body;
  async function normalize(value: unknown, field = ""): Promise<unknown> {
    if (typeof value === "string" && isKtResult(value) && !["prompt", "display_prompt", "text", "comment", "tags", "shot_name", "caption", "name"].includes(field))
      return saveKtResult(value);
    if (Array.isArray(value)) return Promise.all(value.map(item => normalize(item, field)));
    if (value && typeof value === "object") {
      return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([name, item]) => [name, await normalize(item, name)])));
    }
    return value;
  }
  return JSON.stringify(await normalize(JSON.parse(body)));
}
