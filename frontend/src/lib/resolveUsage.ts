import { useCallback, useSyncExternalStore } from "react";
import { jsonFetch } from "./http";

type Pair = [string, string];
const listeners = new Map<string, Set<() => void>>();
let used = new Set<string>();
let revision = 0;

export function setResolveUsage(pairs: Pair[]) {
  const next = new Set(pairs.map(pair => JSON.stringify(pair)));
  const previous = used;
  used = next;
  listeners.get("")?.forEach(notify => notify());
  for (const key of previous) {
    if (!next.has(key)) listeners.get(key)?.forEach(notify => notify());
  }
  for (const key of next) {
    if (!previous.has(key)) listeners.get(key)?.forEach(notify => notify());
  }
}

export function clearResolveUsage() {
  revision++;
  setResolveUsage([]);
}

export async function refreshResolveUsage() {
  if (!listeners.size) return;
  const request = ++revision;
  try {
    const result = await jsonFetch<{ keys: Pair[] }>("/api/resolve/usage");
    if (request === revision) setResolveUsage(result.keys);
  } catch {
    // 일시적인 조회 실패는 마지막으로 확인한 표시를 지우지 않는다.
  }
}

function subscribeKey(key: string, notify: () => void) {
  const first = !listeners.size;
  const subs = listeners.get(key) ?? new Set();
  subs.add(notify);
  listeners.set(key, subs);
  if (first) void refreshResolveUsage();
  return () => {
    subs.delete(notify);
    if (!subs.size) listeners.delete(key);
  };
}

const subscribeAll = (notify: () => void) => subscribeKey("", notify);

export function useResolveUsageKeys(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeAll, () => used);
}

export function useResolveUsage(project: string | null, generation: string) {
  const key = project ? JSON.stringify([project, generation]) : "";
  const subscribe = useCallback((notify: () => void) => {
    if (!key) return () => {};
    return subscribeKey(key, notify);
  }, [key]);
  return useSyncExternalStore(subscribe, () => used.has(key), () => false);
}
