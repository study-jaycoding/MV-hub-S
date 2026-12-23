import { useCallback, useSyncExternalStore } from "react";
import { HttpError, jsonFetch, withRequestTimeout } from "./http";
import { t } from "./i18n";
import type { Generation } from "../types";

type Pair = [string, string];
type UsageRead = { ready: boolean; dirty: boolean; flight?: Promise<void> };
const listeners = new Map<string, Set<() => void>>();
const emptyKeys: ReadonlySet<string> = new Set();
let used: ReadonlySet<string> = new Set();
let accountKeys = new WeakSet([used]);
let localRead: UsageRead = { ready: false, dirty: false };
let teamRead: UsageRead = { ready: false, dirty: false };
let localNeedsRefresh = false;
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

export function resolveUsageKey(gen: Pick<Generation, "is_final" | "is_held" | "project_id" | "job_id" | "id">): string | null {
  return gen.is_final || gen.is_held || !gen.project_id ? null : JSON.stringify([gen.project_id, gen.job_id || gen.id]);
}

export const getResolveUsageKeys = () => used;
export const isCurrentResolveUsage = (keys: ReadonlySet<string>) => accountKeys.has(keys);

export function sameResolveUsage(left: ReadonlySet<string> | undefined, right: ReadonlySet<string>): boolean {
  return left === right || (!!left && left.size === right.size && [...left].every(key => right.has(key)));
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
  const previous = used;
  const changed = !sameResolveUsage(previous, next);
  if (!changed && accountKeys.has(previous)) return;
  // 계정이 바뀌면 빈 집합도 새로 만들어 이전 커서의 기록과 구분한다.
  used = next;
  accountKeys.add(next);
  if (!changed) return;
  listeners.get("")?.forEach(notify => notify());
  for (const key of previous) {
    if (!next.has(key)) listeners.get(key)?.forEach(notify => notify());
  }
  for (const key of next) {
    if (!previous.has(key)) listeners.get(key)?.forEach(notify => notify());
  }
}

export function clearResolveUsage() {
  localRead = { ready: false, dirty: false };
  teamRead = { ready: false, dirty: false };
  localNeedsRefresh = false;
  accountKeys = new WeakSet();
  teamFreshUntil = 0;
  capability = undefined;
  team = [];
  mine = new Set();
  [...hidden.keys()].forEach(unhide);
  setResolveUsage([]);
}

function readUsage(state: UsageRead, changed: boolean, read: () => Promise<void>) {
  if (state.flight) {
    state.dirty ||= changed;
    return state.flight;
  }
  state.flight = (async () => {
    do {
      state.dirty = false;
      state.ready = false; // 마크는 유지하되 필터는 이번 읽기가 성공해야 쓸 수 있다.
      await read();
    } while (state.dirty && (state === localRead || state === teamRead));
    state.flight = undefined;
  })();
  return state.flight;
}

function loadTeamUsage(changed = false) {
  const state = teamRead;
  if (!state.flight && !changed && Date.now() < teamFreshUntil) return;
  return readUsage(state, changed, () => readTeamUsage(state));
}

export function refreshTeamUsage(changed = false) {
  if (listeners.size) return loadTeamUsage(changed);
  if (changed) {
    teamFreshUntil = 0;
    teamRead.dirty = true; // 받는 중이던 응답은 이 변경 전의 것일 수 있다
    teamRead.ready = false; // 이미 받아 둔 것도 다음에 읽는 쪽이 새로 받는다
  }
}

function usagePairs(keys: Pair[]): Pair[] {
  if (!Array.isArray(keys) || keys.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
    pair.some(key => typeof key !== "string" || !key))) throw new Error("Invalid Resolve usage keys");
  return keys;
}

async function readTeamUsage(state: UsageRead) {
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
    if (await capability.supported && state === teamRead) {
      const result = await read<{ keys: Pair[]; mine?: Pair[] }>("resolve-usage");
      pairs = usagePairs(result.keys);
      own = usagePairs(result.mine ?? []);
    }
  } catch (error) {
    if (state !== teamRead) return;
    capability = undefined;
    teamFreshUntil = 0;
    if (!(error instanceof HttpError && [404, 405].includes(error.status))) {
      if (error instanceof HttpError && [401, 403].includes(error.status)) {
        team = [];
        publish();
      }
      return;
    }
  }
  if (state === teamRead) {
    state.ready = !state.dirty; // 받는 사이 바뀌었으면 뒤따르는 읽기가 성공해야 다 읽은 것이다
    teamFreshUntil = Date.now() + 1000;
    team = pairs;
    mine = new Set(own.map(pair => JSON.stringify(pair)));
    for (const key of hidden.keys()) if (!mine.has(key)) reveal(key);
    publish();
  }
}

// 공유 서버를 브라우저로 직접 연 화면에는 이 PC 기록이 없다 — 팀 기록만 쓴다. 계정이 다른 403 과는 글로 가른다(resolve_integration.py).
const NO_LOCAL_RECORD = [
  "이 PC의 로컬 허브에서만 사용할 수 있습니다",
  "DaVinci Resolve 연동은 이 PC의 로컬 MV Hub에서만 사용할 수 있습니다",
];

function loadLocalUsage(changed = false) {
  const state = localRead;
  if (!state.flight && state.ready && !changed && !localNeedsRefresh) return;
  localNeedsRefresh = false;
  return readUsage(state, changed, async () => {
    try {
      const result = await withRequestTimeout(
        signal => jsonFetch<{ keys: Pair[]; removed?: Pair[] }>("/api/resolve/usage", { signal }),
        10_000,
        t("다빈치 사용 기록을 읽지 못했습니다"),
      );
      if (state === localRead) {
        const pairs = usagePairs(result.keys);
        const removed = usagePairs(result.removed ?? []);
        state.ready = !state.dirty;
        setResolveUsage(pairs, removed);
      }
    } catch (error) {
      // 일시적인 조회 실패는 마지막으로 확인한 표시를 지우지 않는다.
      if (state === localRead && error instanceof HttpError && error.status === 403 && NO_LOCAL_RECORD.includes(error.detail)) {
        state.ready = !state.dirty;
        setResolveUsage([]);
      }
    }
  });
}

export function refreshResolveUsage(changed = true) {
  if (listeners.size) return loadLocalUsage(changed);
  if (changed) {
    localRead.ready = false;
    localRead.dirty = true;
  }
}

export async function readResolveUsage(waitTeam: boolean): Promise<ReadonlySet<string>> {
  const localState = localRead;
  const teamState = teamRead;
  const teamPending = teamState.flight ?? (!teamState.ready ? loadTeamUsage() : undefined);
  await Promise.all([loadLocalUsage(), waitTeam ? teamPending : undefined]);
  if (localState !== localRead || teamState !== teamRead) throw new Error(t("다빈치 사용 기록을 읽는 동안 계정이 바뀌었습니다"));
  if (!localState.ready || (waitTeam && !teamState.ready)) throw new Error(t("다빈치 사용 기록을 읽지 못했습니다"));
  return used;
}

function subscribeKey(key: string, notify: () => void) {
  const first = !listeners.size;
  const subs = listeners.get(key) ?? new Set();
  subs.add(notify);
  listeners.set(key, subs);
  if (first) {
    void refreshResolveUsage(false);
    void refreshTeamUsage();
  }
  return () => {
    subs.delete(notify);
    if (!subs.size) listeners.delete(key);
    if (!listeners.size && !localRead.flight) localNeedsRefresh = true;
  };
}

const subscribeAll = (notify: () => void) => subscribeKey("", notify);
const subscribeNone = () => () => {};
const getEmptyKeys = () => emptyKeys;

export function useResolveUsageKeys(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(enabled ? subscribeAll : subscribeNone, enabled ? getResolveUsageKeys : getEmptyKeys);
}

export function useResolveUsage(key: string | null) {
  const subscribe = useCallback((notify: () => void) => {
    if (!key) return () => {};
    return subscribeKey(key, notify);
  }, [key]);
  return useSyncExternalStore(subscribe, () => key !== null && used.has(key), () => false);
}
