import { newGenerationRequestKey } from "../features/generation/api";
import type { GenerationCreateBody, OperationContext, RegenerateBody } from "../shared/contracts/generation";
import type { WorkspaceContext } from "../types";
import { sha256Js } from "./editShare";
import { HttpError } from "./http";
import { STORAGE_KEYS } from "./storageKeys";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 다른 탭에서 먼저 답을 받고 저장소를 비워도 이 탭의 미확인 키는 유지한다.
const pendingKeys = new Map<string, string>();
// 응답을 받은 순간 저장소가 막히면 지우지 못한 옛 키를 이 탭에서 다시 쓰지 않는다.
const uncleared = new Map<string, string>();

export function libraryRequestKey(
  { accountNamespace, serverOrigin, authority }: OperationContext, workspace: WorkspaceContext,
  kind: "regenerate" | "partial_edit", sourceId: string, body: GenerationCreateBody | RegenerateBody,
): string {
  const identity = [accountNamespace, serverOrigin, authority, workspace.scope, workspace.id, kind, sourceId, body];
  return sha256Js(new TextEncoder().encode(JSON.stringify(identity)));
}

// 첫 409는 예약 충돌일 수도 있다. 같은 키로 확인해도 표식 없는 409일 때만 키를 놓는다.
export function isReusedKeyConflict(reused: boolean, error: unknown): boolean {
  return reused && error instanceof HttpError && error.status === 409 && !error.notStarted;
}

function savedKeys(storageKey: string): Record<string, string> | null {
  let raw;
  try {
    raw = localStorage.getItem(storageKey);
  } catch {
    return storageKey === STORAGE_KEYS.upscalePending ? {} : null;
  }
  try {
    return JSON.parse(raw ?? "{}") ?? {};
  } catch { return {}; }
}
function saveKeys(storageKey: string, next: Record<string, string>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
    return true;
  } catch { return false; }
}

export function pendingRequestKey(key: string, storageKey: string = STORAGE_KEYS.generationPending) {
  const saved = savedKeys(storageKey);
  const stored = saved?.[key];
  const known = typeof stored === "string" && UUID_RE.test(stored) && stored !== uncleared.get(key) ? stored : undefined;
  const previous = pendingKeys.get(key) ?? known;
  const id = previous ?? newGenerationRequestKey();
  pendingKeys.set(key, id);
  if (saved && !known && saveKeys(storageKey, { ...saved, [key]: id })) uncleared.delete(key);
  return { id, reused: !!previous };
}

export function forgetRequestKey(key: string, id: string, storageKey: string = STORAGE_KEYS.generationPending) {
  if (storageKey === STORAGE_KEYS.upscalePending || pendingKeys.get(key) === id) pendingKeys.delete(key);
  const saved = savedKeys(storageKey);
  if (saved && saved[key] !== id) return;
  if (saved) {
    delete saved[key];
    if (saveKeys(storageKey, saved)) return;
  }
  if (storageKey === STORAGE_KEYS.generationPending) uncleared.set(key, id);
}
