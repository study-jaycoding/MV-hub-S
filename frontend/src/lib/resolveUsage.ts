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
let mine = new Set<string>(); // 팀 기록 가운데 이 계정만 쓴다고 보고한 것
// 이 PC 에서 방금 뺀 것. 내 옛 팀 보고가 고쳐질 때까지만 가린다(보고가 늦어도 끝이 있게).
const HIDE_MS = 15_000;
// 끝난 가림은 undefined 로 남겨, 같은 빼기 신호가 다시 와도 또 가리지 않는다.
const hidden = new Map<string, ReturnType<typeof setTimeout> | undefined>();
let capability: { until: number; supported: Promise<boolean> } | undefined;

export function setResolveUsage(pairs: Pair[], removed: Pair[] = []) {
  local = pairs;
  for (const pair of pairs) unhide(JSON.stringify(pair));
  const gone = new Set(removed.map(pair => JSON.stringify(pair)));
  for (const [key, timer] of hidden) if (!timer && !gone.has(key)) hidden.delete(key);
  for (const key of gone) {
    if (!hidden.has(key)) hidden.set(key, setTimeout(() => { reveal(key); publish(); }, HIDE_MS));
  }
  publish();
}

function reveal(key: string) {
  clearTimeout(hidden.get(key));
  hidden.set(key, undefined);
}

function unhide(key: string) {
  clearTimeout(hidden.get(key));
  hidden.delete(key);
}

function publish() {
  const next = new Set(local.map(pair => JSON.stringify(pair)));
  for (const pair of team) {
    const key = JSON.stringify(pair);
    if (!hidden.get(key) || !mine.has(key)) next.add(key);
  }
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
  mine = new Set();
  [...hidden.keys()].forEach(unhide);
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
  let own: Pair[] = [];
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
      const result = await read<{ keys: Pair[]; mine?: Pair[] }>("resolve-usage");
      if (!Array.isArray(result.keys)) return;
      pairs = result.keys;
      own = result.mine ?? [];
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
    mine = new Set(own.map(pair => JSON.stringify(pair)));
    for (const key of hidden.keys()) if (!mine.has(key)) reveal(key);
    publish();
  }
}

export async function refreshResolveUsage() {
  if (!listeners.size) return;
  const request = ++revision;
  try {
    const result = await jsonFetch<{ keys: Pair[]; removed?: Pair[] }>("/api/resolve/usage");
    if (request === revision) setResolveUsage(result.keys, result.removed);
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
