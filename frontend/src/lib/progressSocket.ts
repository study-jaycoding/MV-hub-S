import { APP_EVENTS, dispatchAppEvent } from "./appEvents";
import { clearResolveUsage, refreshResolveUsage, refreshTeamUsage } from "./resolveUsage";
import { getAccountNamespace, getConnectionKey, subscribeAccountContext } from "./accountScope";
import {
  dropAuthIfCurrent, getApiPause, getAuthToken, HttpError, jsonFetch, subscribeApiPause, subscribeAuthToken,
} from "./http";
import { signalSceneWriter, sceneWriterSuspended } from "./sceneWriter";

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15000;
const RECONNECT_JITTER_RATIO = 0.2;
// 유지보수 거부(1013)는 서버가 accept 한 뒤 바로 닫으므로 매번 onopen 이 뜬다 — '열렸다'는
// 사실만으로 백오프를 되돌리면 유지보수 내내 1초 간격 재접속이 된다. 그래서 백오프 리셋은
// '연결이 실제로 얼마간 유지된 뒤 끊겼을 때'로 제한한다. 기준 5초 = 거부(수 ms)와는 확실히
// 구분되고, 앱 하트비트 주기(25초)보다는 짧아 짧게 쓰인 정상 연결도 종전처럼 즉시 복구한다.
const STABLE_CONNECTION_MS = 5000;

export function isStableConnection(connectedForMs: number | null): boolean {
  return connectedForMs !== null && connectedForMs >= STABLE_CONNECTION_MS;
}

export function progressReconnectDelayMs(
  baseMs: number,
  random: () => number = Math.random,
): number {
  // 여러 작업자 PC가 서버 재시작 뒤 같은 순간에 몰리지 않게 ±20%로 분산한다.
  const unit = Math.max(0, Math.min(1, random()));
  const factor = 1 - RECONNECT_JITTER_RATIO + unit * RECONNECT_JITTER_RATIO * 2;
  return Math.min(RECONNECT_MAX_MS, Math.max(1, Math.round(baseMs * factor)));
}

type ProgressMessage = import("../types").ProgressMessage;
type Subscription = {
  onMessage: (message: ProgressMessage) => void;
  onReconnect?: () => void;
  board?: typeof import("./mvboard").boardSocket;
  onTeamReady?: (ready: boolean) => void;
};

// 같은 함수를 넘겨도 구독과 해제는 각각 독립적이다. 연결만 이 창에서 공유한다.
const subscribers = new Set<Subscription>();
let generation = 0;
let ws: WebSocket | null = null;
let openedAt: number | null = null;
let ping: ReturnType<typeof setInterval> | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let shutdown: ReturnType<typeof setTimeout> | undefined;
let backoff = RECONNECT_BASE_MS;
let needsCatchUp = false;
type Board = NonNullable<Subscription["board"]>;
const attached = new Set<Board>();

function attachBoard(current: WebSocket, board?: Board) {
  if (!board || attached.has(board)) return;
  board.open(current);
  attached.add(board);
}

function detachBoards(current: WebSocket) {
  for (const board of attached) board.close(current);
  attached.clear();
}

let watchingTeam = false;
let teamReady: boolean | undefined;

function watchTeam(current: WebSocket) {
  if (watchingTeam || ![...subscribers].some(sub => sub.onTeamReady)) return;
  current.send(JSON.stringify({ type: "team_watch", version: 1 }));
  watchingTeam = true;
}

function clearTeam() {
  watchingTeam = false;
  teamReady = undefined;
}

function deliver(snapshot: Subscription[], notify: (sub: Subscription) => void, source?: WebSocket) {
  for (const sub of snapshot) {
    // 앞 소비자나 전역 이벤트 처리기가 로그아웃·보류를 시작할 수 있다.
    if (source && (source !== ws || !canUseConnection())) break;
    if (!subscribers.has(sub)) continue;
    try { notify(sub); } catch { /* 한 소비자의 오류로 나머지 전달을 막지 않는다. */ }
  }
}

function receive(current: WebSocket, message: ProgressMessage) {
  const snapshot = [...subscribers];
  if (message.type === "team_watch_status" || message.type === "team_changed" || message.type === "team_comments_changed") {
    if (!watchingTeam) return;
    if (message.type === "team_watch_status") {
      // 서버에는 unwatch가 없다. 팀 구독자가 잠시 없어도 최신 응답을 기억한다.
      const ready = message.version === 1 && message.ready === true;
      if (ready && !teamReady) void refreshTeamUsage(teamReady === false);
      teamReady = ready;
      deliver(snapshot, sub => sub.onTeamReady?.(ready), current);
    } else {
      if (message.type === "team_changed") void refreshTeamUsage(true);
      deliver(snapshot, sub => { if (sub.onTeamReady) sub.onMessage(message); }, current);
    }
    return;
  }
  if (message.type === "mvboard_running_changed") {
    for (const board of attached) board.change(current, message);
    return;
  }
  if (message.type === "mcp_screen_action") {
    if (typeof message.receiver_id === "string" && typeof message.action_id === "string") {
      dispatchAppEvent(APP_EVENTS.mcpScreenAction, { receiver_id: message.receiver_id, action_id: message.action_id });
    }
    return;
  }
  if (message.type === "open_generation" && message.generation_id && message.comment_id && message.open_id) {
    dispatchAppEvent(APP_EVENTS.openGeneration, message);
  }
  if (message.type === "credits_changed" || message.status === "done") {
    dispatchAppEvent(APP_EVENTS.creditsChanged);
  }
  // 서버가 계정 범위로 보낸 운영 안내도 기존 전역 토스트 채널을 재사용한다.
  // 데이터 갱신 소비자에도 그대로 넘겨 기존 progress/synced 계약은 바꾸지 않는다.
  if (
    message.type === "flash" &&
    typeof message.message === "string" &&
    message.message.trim()
  ) {
    dispatchAppEvent(APP_EVENTS.flash, message.message);
  }
  if (message.type === "resolve_usage") {
    void refreshResolveUsage();
    return;
  }
  if (message.type === "resolve_selection" &&
    (Array.isArray(message.generation_ids) || message.generation_id)) {
    dispatchAppEvent(APP_EVENTS.resolveSelection, {
      generationId: message.generation_id,
      generationIds: message.generation_ids,
      selectedCount: message.selected_count,
      truncated: message.truncated,
      selectionId: message.selection_id,
    });
  }
  deliver(snapshot, sub => sub.onMessage(message), current);
}

// 토큰은 이 탭의 메모리 값만 쓴다. AUTH off에서도 서버와 계정은 바뀔 수 있다.
type Context = { token: string | null; namespace: string; connection: string };
let context: Context | undefined;
let permission: "unknown" | "allowed" | "waiting" | "denied" = "unknown";
let paused = false;
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribe: (() => void) | undefined;
let configRequest: AbortController | undefined;
let configTimeout: ReturnType<typeof setTimeout> | undefined;

function matchesContext() {
  return context && context.token === getAuthToken() &&
    context.namespace === getAccountNamespace() && context.connection === getConnectionKey();
}

// forgetAuthToken → setApiPause, 보류 해제 → 로그아웃처럼 연속된 변경은 마지막 값으로 판정한다.
function scheduleReconcile() {
  if (reconcileTimer !== undefined) return;
  const timer = reconcileTimer = setTimeout(() => {
    if (reconcileTimer !== timer) return;
    reconcileTimer = undefined;
    if (!subscribers.size) return;
    const id = generation;
    reconcile();
    // 계정 신호로 비웠는데 연결은 그대로면 다시 열릴 일이 없다 — 떠 있는 카드의 표시를 여기서 되살린다.
    if (!paused && id === generation) {
      void refreshResolveUsage(false);
      void refreshTeamUsage();
    }
  }, 0);
}

// 사용 기록은 미루지 않고 바로 비운다 — 다시 맞추기 전에 떠나는 목록 조회가 앞 계정의 기록을 싣지 않게.
function accountChanged() {
  clearResolveUsage();
  scheduleReconcile();
}

function listen() {
  const offToken = subscribeAuthToken(accountChanged);
  const offPause = subscribeApiPause(scheduleReconcile);
  const offContext = subscribeAccountContext(accountChanged);
  const target = globalThis.window;
  target?.addEventListener(APP_EVENTS.accountUpdated, scheduleReconcile);
  unsubscribe = () => {
    offToken();
    offPause();
    offContext();
    target?.removeEventListener(APP_EVENTS.accountUpdated, scheduleReconcile);
  };
}

function canUseConnection() {
  if (!subscribers.size) return false;
  if (getApiPause() || !matchesContext()) {
    scheduleReconcile();
    return false;
  }
  return !paused;
}

function reconcile() {
  const changed = !matchesContext();
  const pause = !!getApiPause();
  if (changed || pause !== paused) {
    const recovering = context !== undefined && unsubscribe !== undefined;
    invalidateConnection();
    paused = pause;
    if (changed) {
      context = { token: getAuthToken(), namespace: getAccountNamespace(), connection: getConnectionKey() };
      permission = context.token ? "allowed" : "unknown";
    }
    if (recovering) {
      needsCatchUp = true;
      deliver([...subscribers], sub => sub.onTeamReady?.(false));
    }
  }
  if (!paused && !ws && retry === undefined && !configRequest && canUseConnection()) {
    if (permission === "unknown") void checkConfig();
    else if (permission === "allowed") connect();
  }
}

function localOnly() {
  permission = "denied";
  dispatchAppEvent(APP_EVENTS.flash, "AUTH off 모드는 로컬에서만 접근할 수 있어 실시간 연결을 사용할 수 없습니다.");
}

async function checkConfig() {
  const request = configRequest = new AbortController();
  configTimeout = setTimeout(() => request.abort(), 15000);
  let result: boolean | "local-only" | undefined;
  try {
    const config = await jsonFetch<{ auth_enabled: boolean }>("/api/auth/config", { signal: request.signal });
    if (typeof config.auth_enabled === "boolean") result = config.auth_enabled;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403 && error.detail === "AUTH off 모드는 로컬에서만 접근할 수 있습니다") {
      result = "local-only";
    }
  }
  if (request !== configRequest) return;
  configRequest = undefined;
  clearTimeout(configTimeout);
  configTimeout = undefined;
  if (!canUseConnection()) return;
  if (result === "local-only") return localOnly();
  if (typeof result !== "boolean") return scheduleRetry();
  permission = result ? "waiting" : "allowed";
  if (!result) connect();
}

function scheduleRetry() {
  if (retry !== undefined || !canUseConnection()) return;
  needsCatchUp = true;
  const id = generation;
  const delay = progressReconnectDelayMs(backoff);
  backoff = Math.min(backoff * 1.6, RECONNECT_MAX_MS);
  retry = setTimeout(() => {
    if (generation !== id) return;
    retry = undefined;
    if (canUseConnection()) reconcile();
  }, delay);
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const token = getAuthToken();
  const id = ++generation;
  openedAt = null;
  let current: WebSocket;
  try {
    current = ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    scheduleRetry();
    return;
  }
  const active = () => id === generation && ws === current && canUseConnection();
  current.onopen = () => {
    if (id !== generation || ws !== current || openedAt !== null) return;
    openedAt = performance.now();
    // 닫기 유예 중에 열렸으면 재가입 때 감시만 붙인다. 구독자가 없을 때 신호는 내지 않는다.
    if (!canUseConnection()) {
      if (!subscribers.size) needsCatchUp = false;
      return;
    }
    const snapshot = [...subscribers];
    deliver(snapshot, sub => attachBoard(current, sub.board), current);
    if (!active()) return;
    watchTeam(current);
    void refreshResolveUsage(); // 첫 읽기와 열림 사이의 변경은 알림을 받지 못했다
    void refreshTeamUsage(needsCatchUp);
    // 열림은 임대 확인을 요청하는 신호다. 실제 갱신은 기존 편집권 클라이언트가 맡는다.
    signalSceneWriter();
    // 최초 성공은 초기 조회로 충분하다. 실패 뒤 성공은 단절 중 가입한 소비자까지 보정한다.
    if (needsCatchUp) {
      needsCatchUp = false;
      deliver(snapshot, sub => sub.onReconnect?.(), current);
    }
  };
  current.onmessage = ev => {
    if (!active()) return;
    try { receive(current, JSON.parse(ev.data)); } catch { /* 잘못된 메시지 */ }
  };
  current.onclose = ev => {
    if (id !== generation || ws !== current) return;
    ws = null;
    clearTeam();
    clearInterval(ping);
    ping = undefined;
    detachBoards(current);
    if (!canUseConnection()) return;
    needsCatchUp = true;
    // 의도적으로 닫았거나 이미 교체된 연결은 여기까지 오지 않는다.
    sceneWriterSuspended();
    if (ev.code === 1008) {
      permission = "denied";
      if (ev.reason === "auth-off-local-only") localOnly();
      else if (dropAuthIfCurrent(token)) {
        dispatchAppEvent(APP_EVENTS.flash, "로그인 인증이 만료되어 실시간 연결이 중지되었습니다. 다시 로그인해 주세요.");
        dispatchAppEvent(APP_EVENTS.authRequired);
      }
    } else {
      if (isStableConnection(openedAt === null ? null : performance.now() - openedAt)) backoff = RECONNECT_BASE_MS;
      scheduleRetry();
    }
    deliver([...subscribers], sub => sub.onTeamReady?.(false));
  };
  let lastCheck = Date.now();
  ping = setInterval(() => {
    if (active() && current.readyState === WebSocket.OPEN) {
      current.send("ping");
      // 전역 열람 권한 회수처럼 팀 신호가 없는 변경도 기존 연결에서 다시 확인한다.
      if (!teamReady || Date.now() - lastCheck >= 60_000) {
        lastCheck = Date.now();
        void refreshTeamUsage();
      }
    }
  }, 25000);
}

function invalidateConnection() {
  generation++;
  clearTeam();
  clearTimeout(retry);
  clearInterval(ping);
  clearTimeout(configTimeout);
  configRequest?.abort();
  configRequest = undefined;
  configTimeout = retry = ping = undefined;
  if (ws) detachBoards(ws);
  ws?.close();
  ws = null;
  openedAt = null;
  backoff = RECONNECT_BASE_MS;
}

function dispose() {
  invalidateConnection();
  clearResolveUsage(); // 이제 계정이 바뀌는 신호를 듣지 않는다
  clearTimeout(shutdown);
  clearTimeout(reconcileTimer);
  shutdown = reconcileTimer = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
  needsCatchUp = false;
}

export function resetProgressSocketForTests() {
  dispose();
  subscribers.clear();
  context = undefined;
  permission = "unknown";
  paused = false;
}

export function connectProgress(
  onMessage: Subscription["onMessage"],
  onReconnect?: Subscription["onReconnect"],
  board?: Subscription["board"],
  onTeamReady?: Subscription["onTeamReady"],
): () => void {
  const sub = { onMessage, onReconnect, board, onTeamReady };
  subscribers.add(sub);
  clearTimeout(shutdown);
  shutdown = undefined;
  if (!unsubscribe) {
    reconcile();
    listen();
  } else if (!matchesContext() || paused !== !!getApiPause()) {
    scheduleReconcile();
  } else if (!paused) {
    if (ws && openedAt !== null && ws.readyState === WebSocket.OPEN) {
      attachBoard(ws, board);
      watchTeam(ws);
      const ready = teamReady;
      if (ready !== undefined && canUseConnection()) deliver([sub], item => item.onTeamReady?.(ready));
    }
    if (!ws && reconcileTimer === undefined) reconcile();
  }

  return () => {
    if (!subscribers.delete(sub)) return;
    if (ws && board && ![...subscribers].some(item => item.board === board) && attached.delete(board)) {
      board.close(ws);
    }
    if (!subscribers.size) {
      // StrictMode의 같은 작업 내 재구독은 연결과 이미 잡힌 재시도를 이어 쓴다.
      const id = generation;
      shutdown = setTimeout(() => {
        if (generation === id && !subscribers.size) dispose();
      }, 0);
    }
    onTeamReady?.(false);
  };
}
