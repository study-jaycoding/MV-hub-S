import { useEffect, useState, useSyncExternalStore } from "react";
import { jsonBody, jsonFetch, withRequestTimeout } from "./http";
import { getAccountNamespace, getConnectionKey } from "./accountScope";
import { APP_EVENTS } from "./appEvents";
import type { HubDropIdentity } from "./mvhubDrop";

export interface MvboardStatus {
  hub_id?: string;
  account_id?: string;
  state: "installed" | "unpublished" | "unavailable" | "damaged" | "not_installed" | "up_to_date" | "update_available" | "installing" | "restart_required" | "rollback_available";
  server: { version: string; manifest_sha256: string } | null;
  local: { version: string; manifest_sha256?: string; previous_version: string | null; damaged?: boolean } | null;
  running: boolean | null;
  window_visible?: boolean | null;
  progress?: { stage: "copying" | "checking"; percent: number };
}

const identityScope = () => JSON.stringify([getAccountNamespace(), getConnectionKey()]);
let dropIdentity: { scope: string; identity: HubDropIdentity } | null = null;
let identityRequest: { scope: string; promise: Promise<MvboardStatus> } | null = null;
export function readMvboardDropIdentity(): HubDropIdentity | null {
  return dropIdentity?.scope === identityScope() ? dropIdentity.identity : null;
}
function rememberIdentity(result: MvboardStatus, scope: string) {
  if (scope === identityScope()) dropIdentity = result.hub_id && typeof result.account_id === "string"
    ? { scope, identity: { hub_id: result.hub_id, account_id: result.account_id } } : null;
  return result;
}

const isLocalWindows = () => typeof window !== "undefined" && /Windows/.test(navigator.userAgent)
  && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

/** Register drop handlers immediately; identity preparation never runs in dragover. */
export function useMvboardDropIdentity(): typeof readMvboardDropIdentity {
  useEffect(() => {
    let active = true;
    let retry: number | undefined;
    let retryScope = "";
    const prepare = () => {
      if (!isLocalWindows()) return;
      const scope = identityScope();
      if (retry !== undefined && retryScope === scope && !readMvboardDropIdentity()) return;
      window.clearTimeout(retry);
      retry = undefined;
      if (readMvboardDropIdentity()) return;
      if (identityRequest?.scope !== scope) {
        const promise = (localRequest?.scope === scope ? localRequest.promise : mvboardApi.status("local", undefined, true))
          .finally(() => {
            if (identityRequest?.promise === promise) identityRequest = null;
          });
        identityRequest = { scope, promise };
      }
      void identityRequest.promise.catch(() => {}).then(() => {
        if (active && identityScope() === scope && !readMvboardDropIdentity()) {
          window.clearTimeout(retry);
          retryScope = scope;
          retry = window.setTimeout(() => { retry = undefined; prepare(); }, 5000);
        }
      });
    };
    prepare();
    window.addEventListener(APP_EVENTS.accountUpdated, prepare);
    window.addEventListener("storage", prepare);
    window.addEventListener("focus", prepare);
    return () => {
      active = false;
      window.clearTimeout(retry);
      window.removeEventListener(APP_EVENTS.accountUpdated, prepare);
      window.removeEventListener("storage", prepare);
      window.removeEventListener("focus", prepare);
    };
  }, []);
  return readMvboardDropIdentity;
}

export const mvboardApi = {
  status: (scope: "local" | "source" | "full" = "full", signal?: AbortSignal, indicator = false) => {
    const identityAtStart = identityScope();
    return (scope === "full"
    ? jsonFetch<MvboardStatus>("/api/mvboard/status?scope=full", { signal })
    // local 도 끊는다 — 한 번이 멈추면 다음 조회가 영영 안 나가 Board 탭 색이 굳는다(Jay 12-11)
    : withRequestTimeout(timeout => jsonFetch<MvboardStatus>(`/api/mvboard/status?scope=${scope}${indicator ? "&indicator=true" : ""}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }), scope === "source" ? 5000 : 4000, scope === "source" ? "서버 판 확인 불가" : "MV Board 상태 확인 불가"))
      .then(result => rememberIdentity(result, identityAtStart));
  },
  install: (status: MvboardStatus) => jsonFetch("/api/mvboard/install", {
    method: "POST", body: jsonBody({ manifest_sha256: status.server?.manifest_sha256, expect_current: status.local?.version ?? null }),
  }),
  rollback: (status: MvboardStatus) => jsonFetch("/api/mvboard/rollback", {
    method: "POST", body: jsonBody({ expect_current: status.local?.version ?? null }),
  }),
  launch: () => jsonFetch("/api/mvboard/launch", { method: "POST", body: "{}" }),
};

/** Board 탭: 꺼져 있고 팀 공개판이 지금 판과 다르면 그 판으로 바꾼 뒤 연다(Jay 12-11). 켜져 있으면 그 창이 앞으로 온다.
 *  설정에서 그 판으로부터 되돌렸으면(previous) 다시 올리지 않는다. 공개판을 못 보거나 설치가 실패하면 지금 판으로 연다. */
export async function launchLatest(current: MvboardStatus, onUpdating: (version: string | null) => void): Promise<"updated" | "kept" | "same"> {
  let result: "updated" | "kept" | "same" = "same";
  const checked = await mvboardApi.status("local").catch(() => null);
  const local = checked?.local;
  if (local && !local.damaged && checked?.running === false) {
    const server = await mvboardApi.status("source").then(found => found.server, () => null);
    if (server && server.manifest_sha256 !== local.manifest_sha256 && server.version !== local.previous_version) {
      onUpdating(server.version);
      try {
        await mvboardApi.install({ ...current, ...checked, server });
        result = "updated";
        window.dispatchEvent(new Event("mvboard-changed"));
      } catch { result = "kept"; } finally { onUpdating(null); }
    }
  }
  await mvboardApi.launch();
  window.dispatchEvent(new Event("mvboard-changed"));
  return result;
}

export const mvboardStateText: Record<MvboardStatus["state"], string> = {
  installed: "설치됨",
  unpublished: "아직 팀에 공개된 판이 없습니다", unavailable: "팀 공개판 확인 불가", damaged: "설치 정보 손상",
  not_installed: "설치 안 됨", up_to_date: "최신", update_available: "새 판 있음", installing: "설치 중",
  restart_required: "MV Board를 닫고 다시 열어 주세요", rollback_available: "최신 · 이전 판으로 되돌리기 가능",
};

type Snapshot = { status: MvboardStatus | null; error: string; seen: number };
const empty: Snapshot = { status: null, error: "", seen: 0 };
let snapshot = empty;
const listeners = new Set<() => void>();
let scopeKey = "";
let version = 0;
let visible: boolean | null = null;
let timer: number | undefined;
let last = -Infinity;
let localRequest: { scope: string; controller: AbortController; promise: Promise<MvboardStatus> } | null = null;
let socket: WebSocket | null = null;
let subscribed = false;
// 같은 연결에서 감시만 껐다 켰을 때 늦은 순번을 다시 받아들이지 않는다.
const lastSequence = new WeakMap<WebSocket, number>();

function publish(status: MvboardStatus | null, error = "") {
  snapshot = { status, error, seen: snapshot.seen + (status?.window_visible ? 1 : 0) };
  listeners.forEach(notify => notify());
}

function active() {
  return listeners.size > 0 && document.visibilityState !== "hidden";
}

function watch(enabled: boolean) {
  if (!socket || subscribed === enabled) return;
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "mvboard_watch", enabled }));
  subscribed = enabled;
}

function schedule() {
  window.clearTimeout(timer);
  if (active()) timer = window.setTimeout(refreshLocal, socket ? 30_000 : 2000);
}

function cancelLocal() {
  window.clearTimeout(timer);
  localRequest?.controller.abort();
  localRequest = null;
}

function refreshLocal(replace = false) {
  const scope = identityScope();
  if (scope !== scopeKey) {
    cancelLocal();
    scopeKey = scope;
    last = -Infinity;
    visible = null;
    version++;
    publish(null);
  }
  if (!active()) return;
  if (!replace && (localRequest || Date.now() - last < 250)) return;
  cancelLocal();
  last = Date.now();
  const start = version;
  const controller = new AbortController();
  // 드롭 수신기가 먼저 마운트되어 보낸 같은 조회도 공유한다.
  const promise = !replace && identityRequest?.scope === scope
    ? identityRequest.promise : mvboardApi.status("local", controller.signal, true);
  localRequest = { scope, controller, promise };
  void promise.then(result => {
    if (controller.signal.aborted || scope !== identityScope()) return;
    // WS가 앞섰으면 설치 정보만 채우고 창 상태는 최신 알림을 유지한다.
    if (start === version && typeof result.window_visible === "boolean") visible = result.window_visible;
    publish({ ...result, window_visible: visible });
  }, () => {
    if (!controller.signal.aborted && scope === identityScope()) publish(snapshot.status, "MV Board 상태를 확인하지 못했습니다");
  }).finally(() => {
    if (localRequest?.promise !== promise) return;
    localRequest = null;
    schedule();
  });
}

function resume() {
  watch(active());
  if (!active()) {
    cancelLocal();
    last = -Infinity;
  } else refreshLocal();
}
function changed() { refreshLocal(true); }
function accountChanged() { if (scopeKey !== identityScope()) changed(); }

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("mvboard-changed", changed);
    window.addEventListener(APP_EVENTS.accountUpdated, accountChanged);
    window.addEventListener("storage", accountChanged);
    resume();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    resume();
    window.removeEventListener("focus", resume);
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("mvboard-changed", changed);
    window.removeEventListener(APP_EVENTS.accountUpdated, accountChanged);
    window.removeEventListener("storage", accountChanged);
    snapshot = empty;
    visible = null;
    scopeKey = "";
  };
}

// 주 진행률 연결만 이 어댑터를 받는다. 연결이 바뀌면 이전 소켓의 알림은 폐기한다.
export const boardSocket = {
  open(next: WebSocket) {
    if (socket && socket !== next) watch(false);
    socket = next;
    subscribed = false;
    if (listeners.size) {
      resume();
      schedule();
    }
  },
  close(previous: WebSocket) {
    if (socket !== previous) return;
    watch(false);
    socket = null;
    subscribed = false;
    schedule();
  },
  change(from: WebSocket, message: { seq?: number; running?: boolean }) {
    if (from !== socket || !subscribed || typeof message.running !== "boolean" ||
        typeof message.seq !== "number" || !Number.isSafeInteger(message.seq) || message.seq <= (lastSequence.get(from) ?? -1)) return;
    accountChanged();
    lastSequence.set(from, message.seq);
    version++;
    visible = message.running;
    if (snapshot.status) publish({ ...snapshot.status, window_visible: visible });
  },
};

const idle = () => () => {};
const getSnapshot = () => snapshot;
export function useMvboardStatus(scope: "local" | "source" | "full" | null = "full", busy = false) {
  const key = identityScope();
  const available = isLocalWindows();
  const local = scope === "local" && available;
  const shared = useSyncExternalStore(local ? subscribe : idle, getSnapshot);
  useEffect(() => { if (local) accountChanged(); }, [local, key]);
  const [result, setResult] = useState(empty);
  useEffect(() => { setResult(scope === "full" && scopeKey === key ? snapshot : empty); }, [scope, key]);
  useEffect(() => {
    if (!available || !scope || scope === "local") return;
    let timer: number | undefined;
    let request: AbortController | undefined;
    let initialController: AbortController | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      request?.abort();
      if (document.visibilityState === "hidden" && !busy) return;
      const controller = request = new AbortController();
      const signal = controller.signal;
      let fast = busy;
      void mvboardApi.status(scope, signal).then(status => {
        if (signal.aborted || key !== identityScope()) return;
        fast ||= status.state === "installing";
        setResult({ status, error: "", seen: 0 });
      }, () => {
        if (!signal.aborted && key === identityScope()) setResult(prev => ({ ...prev, error: "MV Board 상태를 확인하지 못했습니다" }));
      }).finally(() => {
        if (!signal.aborted && scope === "full") timer = window.setTimeout(refresh, fast ? 1000 : 30_000);
      });
    };
    // 처음 펼친 설정도 NAS를 기다리는 동안 로컬 요약부터 표시한다.
    if (scope === "full" && !snapshot.status && !localRequest && !busy && document.visibilityState !== "hidden") {
      const initial = new AbortController();
      void mvboardApi.status("local", initial.signal, true).then(status => {
        if (!initial.signal.aborted && key === identityScope()) setResult(prev => prev.status || prev.error ? prev : { ...prev, status });
      }, () => {});
      initialController = initial;
    }
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("mvboard-changed", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      request?.abort();
      initialController?.abort();
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("mvboard-changed", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [available, scope, busy, key]);
  if (!available && scope) return { ...empty, error: "Windows 로컬 허브에서 확인할 수 있습니다" };
  if (scope === "local") return local && scopeKey === key ? shared : empty;
  return result;
}
