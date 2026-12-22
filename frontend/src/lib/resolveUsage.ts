import { useCallback, useSyncExternalStore } from "react";
import { HttpError, jsonFetch, withRequestTimeout } from "./http";

type Pair = [string, string];
const listeners = new Map<string, Set<() => void>>();
let used = new Set<string>();
let revision = 0;
let teamRevision = 0;
let teamFlight: Promise<void> | undefined;
let teamDirty = false;
let teamFreshUntil = 0;
let local: Pair[] = [];
let team: Pair[] = [];
let capability: { until: number; supported: Promise<boolean> } | undefined;

export function setResolveUsage(pairs: Pair[]) {
  local = pairs;
  publish();
}

function publish() {
  const next = new Set([...local, ...team].map(pair => JSON.stringify(pair)));
  if (next.size === used.size && [...next].every(key => used.has(key))) return;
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
  teamRevision++;
  teamFlight = undefined;
  teamDirty = false;
  teamFreshUntil = 0;
  capability = undefined;
  team = [];
  setResolveUsage([]);
}

export function refreshTeamUsage(changed = false) {
  if (!listeners.size) return;
  if (teamFlight) {
    if (changed) teamDirty = true;
    return teamFlight;
  }
  if (!changed && Date.now() < teamFreshUntil) return;
  const request = teamRevision;
  teamFlight = readTeamUsage(request).finally(() => {
    if (request !== teamRevision) return;
    teamFlight = undefined;
    if (teamDirty) {
      teamDirty = false;
      void refreshTeamUsage(true);
    }
  });
  return teamFlight;
}

async function readTeamUsage(request: number) {
  const read = <T>(path: string) => withRequestTimeout(
    signal => jsonFetch<T>("/api/share/" + path, { cache: "no-store", signal }), 10_000, "팀 사용 기록 확인 시간 초과",
  );
  let pairs: Pair[] = [];
  try {
    if (!capability || Date.now() >= capability.until) {
      capability = {
        until: Date.now() + 300_000,
        supported: read<{ resolve_usage_v1?: number }>("capabilities")
          .then(result => result.resolve_usage_v1 === 1)
          .catch(error => {
            if (error instanceof HttpError && [404, 405].includes(error.status)) return false;
            throw error;
          }),
      };
    }
    if (await capability.supported && request === teamRevision) {
      const result = await read<{ keys: Pair[] }>("resolve-usage");
      if (!Array.isArray(result.keys)) return;
      pairs = result.keys;
      if (request === teamRevision) teamFreshUntil = Date.now() + 1000;
    }
  } catch (error) {
    if (request !== teamRevision) return;
    capability = undefined;
    teamFreshUntil = 0;
    if (!(error instanceof HttpError && [401, 403].includes(error.status))) return;
  }
  if (request === teamRevision) {
    team = pairs;
    publish();
  }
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
  if (first) {
    void refreshResolveUsage();
    void refreshTeamUsage();
  }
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
