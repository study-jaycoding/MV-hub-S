import { APP_EVENTS, dispatchAppEvent } from "./appEvents";
import { dropAuthIfCurrent, getApiPause, getAuthToken } from "./http";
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

// WebSocket 진행률 구독. 끊기면 자동 재연결(백오프)하고,
// 재연결될 때마다 onReconnect 로 알려 놓친 상태 전이를 reload 로 따라잡게 한다.
export function connectProgress(
  onMessage: (m: import("../types").ProgressMessage) => void,
  onReconnect?: () => void,
  board?: typeof import("./mvboard").boardSocket,
  onTeamReady?: (ready: boolean) => void,
): () => void {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let ws: WebSocket | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let backoff = RECONNECT_BASE_MS;
  let closed = false;
  let needsCatchUp = false;
  let openedAt: number | null = null;

  let connectedToken: string | null = null;
  const connect = () => {
    connectedToken = getAuthToken();
    const current = ws = new WebSocket(`${proto}://${location.host}/ws`);
    let watchingTeam = false;
    ws.onopen = () => {
      if (closed || ws !== current) return;
      board?.open(current);
      if (onTeamReady && connectedToken === getAuthToken()) {
        current.send(JSON.stringify({ type: "team_watch", version: 1 }));
        watchingTeam = true;
      }
      signalSceneWriter();
      openedAt = performance.now(); // 단조 시계 — 시스템 시각 점프가 1013 수 ms 거부를 "안정 연결"로 오판하지 않게
      // 최초 연결은 App의 초기 reload와 겹치므로 보정 조회가 필요 없다. 실제로 한 번 연결된 뒤
      // 끊겼거나 최초 연결 시도부터 실패했다가 복구된 경우에만 그 사이 놓친 상태를 따라잡는다.
      if (needsCatchUp) onReconnect?.();
      needsCatchUp = false;
    };
    ws.onmessage = (ev) => {
      try {
        const message = JSON.parse(ev.data) as import("../types").ProgressMessage;
        if (message.type === "team_watch_status" || message.type === "team_changed" || message.type === "team_comments_changed") {
          if (closed || ws !== current || !onTeamReady || !watchingTeam) return;
          if (connectedToken !== getAuthToken()) {
            watchingTeam = false;
            onTeamReady(false);
            return;
          }
          if (message.type === "team_watch_status") onTeamReady(message.version === 1 && message.ready === true);
          else onMessage(message);
          return;
        }
        if (message.type === "mvboard_running_changed") {
          if (!closed && connectedToken === getAuthToken()) board?.change(current, message);
          return;
        }
        if (message.type === "mcp_screen_action") {
          if (connectedToken === getAuthToken() && typeof message.receiver_id === "string" && typeof message.action_id === "string") {
            dispatchAppEvent(APP_EVENTS.mcpScreenAction, { receiver_id: message.receiver_id, action_id: message.action_id });
          }
          return;
        }
        if (message.type === "open_generation" && message.generation_id && message.comment_id && message.open_id) {
          dispatchAppEvent(APP_EVENTS.openGeneration, message);
        }
        if (connectedToken === getAuthToken() &&
          (message.type === "credits_changed" || message.status === "done")) {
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
        onMessage(message);
      } catch {
        /* ignore */
      }
    };
    ws.onclose = (ev) => {
      if (ws !== current) return;
      ws = null;
      onTeamReady?.(false);
      board?.close(current);
      if (ping) clearInterval(ping);
      if (closed) return;
      sceneWriterSuspended();
      if (ev.code === 1008) {
        if (ev.reason === "auth-off-local-only") {
          // AUTH off 서버에 원격 접속한 정책 거부(백엔드 _WS_REASON_AUTH_OFF_LOCAL_ONLY).
          // 인증 실패가 아니므로 토큰을 지우거나 로그인 화면으로 보내면 오히려 오도한다 —
          // HTTP 403과 같은 문구로 안내만 하고 재연결을 멈춘다(재시도해도 같은 거부).
          dispatchAppEvent(
            APP_EVENTS.flash,
            "AUTH off 모드는 로컬에서만 접근할 수 있어 실시간 연결을 사용할 수 없습니다.",
          );
          return;
        }
        // 다른 탭 로그아웃으로 멈춘 탭 — 인증은 띠가 정한다(Jay 결정 4B). 다시 붙지도 않는다.
        if (getApiPause()) return;
        // 세션 만료/무효는 재시도해도 거부된다. 조용히 멈추지 않고 기존 HTTP 401과 같은
        // 인증 이벤트를 보내 로그인 화면과 사용자 안내가 즉시 나타나게 한다. 단 연결할 때의 토큰이 지금 토큰일 때만 —
        // 그사이 다른 로그인으로 바뀌었으면 옛 자격의 거부다: 새 로그인을 지우지 않고 그 자격으로 다시 붙는다(Codex 4B 2차).
        if (connectedToken === getAuthToken()) {
          dropAuthIfCurrent(connectedToken);
          dispatchAppEvent(
            APP_EVENTS.flash,
            "로그인 인증이 만료되어 실시간 연결이 중지되었습니다. 다시 로그인해 주세요.",
          );
          dispatchAppEvent(APP_EVENTS.authRequired);
          return;
        }
      }
      needsCatchUp = true;
      // 안정적으로 붙어 있다가 끊긴 연결만 백오프를 처음으로 되돌린다. accept 직후 닫히는
      // 일시 거부(1013 유지보수)는 여기서 리셋되지 않아 재접속 간격이 정상적으로 늘어난다.
      const connectedForMs = openedAt === null ? null : performance.now() - openedAt;
      openedAt = null;
      if (isStableConnection(connectedForMs)) backoff = RECONNECT_BASE_MS;
      const retryDelay = progressReconnectDelayMs(backoff);
      backoff = Math.min(backoff * 1.6, RECONNECT_MAX_MS);
      retry = setTimeout(connect, retryDelay);
    };
    ping = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, 25000);
  };
  connect();

  return () => {
    closed = true;
    onTeamReady?.(false);
    if (ping) clearInterval(ping);
    if (retry) clearTimeout(retry);
    if (ws) board?.close(ws);
    ws?.close();
  };
}
