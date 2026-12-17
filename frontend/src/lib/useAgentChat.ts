// MV Agent 옆 칸의 상태(docs/status/AskAgent_옆칸_설계_2026-11-09.md 3-5·10절 · 첫 연결 AskAgent_첫연결_설계_2026-11-09.md 5·9·13절).
//  · 칸 닫기 ≠ 취소 — 닫으면(언마운트) 긴 기다림만 끊고 차례는 허브에서 계속 돈다. 다시 열면 마지막 대화를 읽고 마지막 사건 순번 뒤부터 다시 붙는다.
//  · 계정이 바뀌면 그 전에 시작한 요청의 늦은 답을 버린다(요청을 시작할 때의 계정 범위와 비교 + 대화를 바꿀 때마다 올리는 차례 번호).
//  · 엔진을 바꾸면 새 대화(CLI 세션은 엔진마다 따로다).
import { useCallback, useEffect, useRef, useState } from "react";
import { getAccountNamespace } from "./accountScope";
import {
  AccountChangedError,
  ACCOUNT_CHANGED_MESSAGE,
  agentChatApi,
  CLAUDE_CHAT_OK,
  ClaudeLoginError,
  ClaudeAppError,
  type AgentAppRequest,
  type AgentAttachment,
  type AgentSendAttachments,
  type AgentContext,
  type AgentConversationPatch,
  type AgentConversationSummary,
  type AgentRestoreReference,
  type AgentSessionFileResult,
  type AgentEngine,
  type AgentEngineId,
  type AgentLinkResult,
  type AgentEvent,
  type AgentPlan,
  type AgentPlanItemState,
  type AgentPlanSnapshot,
  type AgentScreenStatus,
  type AgentSession,
  type AgentTurnStatus,
  type AgentWeeklyUsage,
  type ClaudeStatus,
  type ClaudeInstall,
  type CodexLogin,
} from "./agentChatApi";
import { panelOperation, runPanelScreenAction, runScreenAction, undoScreenAction, type PanelConfirmation, type ScreenHost, type ScreenUndo } from "./agentScreenActions";
import { AGENT_CHAT_CONNECT_FEATURE, hubHasFeature } from "./hubFeatures";
import { errorDetail, isHttpStatus, getAuthToken } from "./http";
import { loadJSON, loadString, saveJSON, saveString } from "./storage";
import { STORAGE_KEYS } from "./storageKeys";

// ── 서랍 메뉴(docs/status/MVAgent_서랍메뉴_2026-11-12.md 2-1·2-3·2-6) ──
interface OpenRequest { account: string; identity: string; id: string; nonce: string; at: number }
const OPEN_REQUEST_TTL = 30_000; // 새 창이 뜰 때는 만든 지 30초 안의 요청만(닫았다 다시 연 창이 지난 요청을 열지 않게)
function readOpenRequest(): OpenRequest | null {
  const r = loadJSON<Partial<OpenRequest>>(STORAGE_KEYS.agentPanelOpenRequest);
  return r && typeof r.account === "string" && typeof r.identity === "string" && typeof r.id === "string"
    && typeof r.nonce === "string" && typeof r.at === "number" ? (r as OpenRequest) : null;
}
const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

// Share requests across StrictMode mounts. Failures remain retryable, never successful cache entries.
const externalPending = new Map<string, Promise<AgentLinkResult>>();
function linkExternal(key: string, engine: AgentEngineId, identity: string) {
  let pending = externalPending.get(key);
  if (!pending) {
    pending = agentChatApi.agentLink(engine, identity).finally(() => { externalPending.delete(key); });
    externalPending.set(key, pending);
  }
  return pending;
}

export type AgentMessage =
  | { kind: "user"; id: string; text: string; attachments?: AgentAttachment[]; imported?: boolean } // attachments = 그 말과 함께 붙인 자료
  | { kind: "import"; id: string; at?: string }
  | { kind: "assistant"; id: string; text: string; open: boolean } // open = 아직 조각을 받는 덩어리
  | { kind: "tool"; id: string; name: string; status: "started" | "done" | "failed" | "unknown" }
  | { kind: "plan"; id: string; plan: AgentPlan; exec?: { state: "running" | "done" | "failed"; message?: string };
      estimate?: { credits: number | null }; // 없으면 견적 확인 중 · credits null = 확인하지 못함
      progress?: AgentPlanProgress }
  | { kind: "error"; id: string; message: string }
  | { kind: "notice"; id: string; text: string }
  // 화면 동작의 '한 일' 카드(docs/status/MVAgent_화면동작_2026-11-12.md 3-3) — 이 칸이 실행했으면 그 영수증(undo 있음), 아니면 허브 사건
  | { kind: "action"; id: string; actionId: string; ok: boolean; summary: string; status: AgentScreenStatus;
      undo?: ScreenUndo; account?: string; undone?: boolean; note?: string };

export interface AgentChoice {
  engine: AgentEngineId;
  model: string;
  effort: string;
  fast?: boolean; // 빠른 모드 — Opus 만 · 기억하지 않는다(대화마다 기본 꺼짐) · Claude 추가 사용 크레딧
}

export const TERMINAL_TURN = new Set<AgentTurnStatus>(["cancelled", "done", "failed", "interrupted"]);

/** 계획 카드의 진행(허브가 새로 읽은 스냅샷을 합친 것). observed = 마지막으로 넣은 스냅샷 번호(null = 기준 없음 — 다음 스냅샷을 받는다). */
export interface AgentPlanProgress {
  observed: string | null;
  planStatus?: string | null;
  items: Record<number, AgentPlanItemState>;
}
type PlanMessage = Extract<AgentMessage, { kind: "plan" }>;

function newer(next: string, current: string | null | undefined): boolean {
  if (current == null) return true;
  try {
    return BigInt(next) > BigInt(current);
  } catch {
    return false; // 번호 모양이 아니면 넣지 않는다
  }
}

/** 스냅샷을 계획 카드에 넣는다(설계 A2-3). 진행 사건·사람 [실행] 은 번호가 지금보다 클 때만, 대화 복원(force)은 조건 없이.
 *  생성 상태가 빠진 항목(허브가 잠깐 못 읽음)은 앞 값을 둔다. 상태 순위를 쓰지 않아 허브의 복구 전이(uncertain→submitted 등)도 그대로 보인다. */
export function applyPlanSnapshot(m: PlanMessage, snap: AgentPlanSnapshot, force = false): PlanMessage {
  if (!force && !newer(snap.observed_at, m.progress?.observed)) return m;
  const items = { ...(m.progress?.items ?? {}) };
  for (const it of snap.items) {
    const prev = items[it.index];
    items[it.index] = {
      index: it.index, state: it.state ?? null, generation_id: it.generation_id ?? null,
      generation_status: it.generation_status !== undefined ? it.generation_status : prev?.generation_status,
    };
  }
  return { ...m, progress: { observed: snap.observed_at, planStatus: snap.plan_status, items } };
}

/** 대화 복원 — 허브가 사건 다음에 읽은 스냅샷을 조건 없이 넣고 그 번호를 기준으로 삼는다. 스냅샷이 빠진 계획(예산 밖·실패)은
 *  기준만 비운다(재시작 전 큰 번호가 새 진행을 거르지 않게 — 사건으로 복원한 상태는 둔다). */
export function restorePlans(messages: AgentMessage[], plans: AgentPlanSnapshot[]): AgentMessage[] {
  const byId = new Map(plans.map((p) => [p.plan_id, p]));
  return messages.map((m) => {
    if (m.kind !== "plan") return m;
    const snap = byId.get(m.plan.plan_id);
    if (snap) return applyPlanSnapshot(m, snap, true);
    return m.progress ? { ...m, progress: { ...m.progress, observed: null } } : m;
  });
}

/** 스냅샷 없이 온 실행 응답(옛 허브·스냅샷 실패) — 그 카드에 아직 진행이 없을 때만 채운다(늦은 응답이 새 상태를 못 되돌림). */
export function fillPlanProgress(m: PlanMessage, plan: AgentPlan): PlanMessage {
  if (m.progress) return m;
  const items: Record<number, AgentPlanItemState> = {};
  (plan.items ?? []).forEach((it, index) => {
    items[index] = { index, state: it.state ?? null, generation_id: it.generation_id ?? null };
  });
  return { ...m, progress: { observed: null, planStatus: plan.status, items } };
}

/** 사건 하나를 대화에 반영한다(순수). text_delta 는 열린 글 덩어리에 붙이고, text 는 그 덩어리를 최종본으로 바꾸고 닫는다(다음 조각은 새 덩어리). */
export function applyAgentEvent(messages: AgentMessage[], event: AgentEvent, turnId: string): AgentMessage[] {
  const id = `${turnId}:${event.seq}`;
  const last = messages[messages.length - 1];
  const open = last?.kind === "assistant" && last.open ? last : null;
  const head = open ? messages.slice(0, -1) : messages;
  switch (event.kind) {
    case "text_delta":
      return [...head, open ? { ...open, text: open.text + event.text } : { kind: "assistant", id, text: event.text, open: true }];
    case "text":
      return [...head, open ? { ...open, text: event.text, open: false } : { kind: "assistant", id, text: event.text, open: false }];
    case "tool": {
      if (event.status !== "started") {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m.kind === "tool" && m.name === event.name && m.status === "started") {
            return messages.map((item, at) => (at === i ? { ...m, status: event.status } : item));
          }
        }
      }
      return [...messages, { kind: "tool", id, name: event.name, status: event.status }];
    }
    case "plan": {
      const at = messages.findIndex((m) => m.kind === "plan" && m.plan.plan_id === event.plan.plan_id);
      if (at >= 0) return messages.map((m, i) => (i === at && m.kind === "plan" ? { ...m, plan: event.plan } : m));
      return [...messages, { kind: "plan", id, plan: event.plan }];
    }
    case "plan_progress":
      return messages.map((m) => (m.kind === "plan" && m.plan.plan_id === event.plan_id ? applyPlanSnapshot(m, event) : m));
    case "state":
      return event.reason ? [...messages, { kind: "error", id, message: event.reason }] : messages;
    case "error":
      return [...messages, { kind: "error", id, message: event.message }];
    case "notice":
      return [...messages, { kind: "notice", id, text: event.text }];
    case "ui_action_result":
      // 확정된 허브 결과를 반영하되 이 칸의 되돌리기 자료와 갱신 안내는 남긴다.
      if (messages.some((m) => m.kind === "action" && m.actionId === event.action_id)) {
        return messages.map(m => m.kind === "action" && m.actionId === event.action_id
          && (event.status === "done" || event.status === "failed")
          ? { ...m, ok: event.ok, summary: event.summary, status: event.status, note: m.status === "unknown" ? undefined : m.note } : m);
      }
      return [...messages, { kind: "action", id, actionId: event.action_id, ok: event.ok, summary: event.summary, status: event.status }];
    default:
      return messages; // 모르는 사건은 넘긴다(ui_action 은 follow 가 실행 여부를 정한다)
  }
}

// ── 칸 설정·사용량(docs/status/MVAgent_모델설정사용량_2026-11-12.md) ──
/** 새 대화 모델·생각 깊이(없으면 마지막에 쓴 것), 먼저 쓸 생성 모델(앱 모델 코드) — 이 브라우저에 남긴다 */
export interface AgentDefaults { model?: { engine: AgentEngineId; model: string }; effort?: string; gen_model?: string }
const GEN_MODEL_RE = /^[A-Za-z0-9_.:-]{1,100}$/; // 허브 TurnIn.gen_model 과 같은 글자
export function readDefaults(): AgentDefaults {
  const d = loadJSON<AgentDefaults>(STORAGE_KEYS.agentDefaults);
  if (!d || typeof d !== "object") return {};
  return {
    ...(d.model && typeof d.model.engine === "string" && typeof d.model.model === "string" ? { model: d.model } : {}),
    ...(typeof d.effort === "string" ? { effort: d.effort } : {}),
    ...(typeof d.gen_model === "string" && GEN_MODEL_RE.test(d.gen_model) ? { gen_model: d.gen_model } : {}),
  };
}
/** 새 대화의 모델 — 설정이 있으면 그것을 지금 쓸 수 있는 것으로 맞춘다(못 쓰면 pickChoice 가 쓸 수 있는 것으로) */
function withDefaults(engines: AgentEngine[], c: AgentChoice | null, d: AgentDefaults): AgentChoice | null {
  if (!d.model && !d.effort) return c;
  const base = d.model ? { engine: d.model.engine, model: d.model.model, effort: d.effort ?? c?.effort ?? "medium" }
    : c && { ...c, effort: d.effort ?? c.effort };
  return base ? pickChoice(engines, base) : c;
}
/** 사용량 원 — 지금 대화가 찬 정도(그 대화의 마지막 답)와 Claude 주간 한도(계정별 마지막 값) */
export interface AgentUsage { context?: { used: number; window: number }; weekly?: AgentWeeklyUsage & { at: number; account: string } }
function savedWeekly(): AgentUsage["weekly"] {
  const s = loadJSON<{ account?: string; weekly?: AgentWeeklyUsage; at?: number }>(STORAGE_KEYS.agentUsage);
  return s?.account === getAccountNamespace() && s.weekly && typeof s.weekly.utilization === "number" && typeof s.at === "number"
    ? { ...s.weekly, at: s.at, account: s.account } : undefined;
}

function pickChoice(engines: AgentEngine[], saved: AgentChoice | null): AgentChoice | null {
  const usable = (e?: AgentEngine) => !!e?.available && e.models.length > 0;
  const preferred = engines.find((e) => e.id === saved?.engine);
  const engine = usable(preferred) ? preferred! : engines.find(usable);
  if (!engine) return null;
  // 사라진 Codex 모델을 다른 모델로 자동 변경해 보내지 않는다.
  const model = engine.id === "codex" && saved?.engine === "codex" && saved.model ? saved.model
    : engine.models.find((m) => m.id === saved?.model)?.id ?? engine.models[0].id;
  const effort = saved && engine.efforts.includes(saved.effort) ? saved.effort
    : engine.efforts.includes("medium") ? "medium" : engine.efforts[0] ?? "medium";
  return { engine: engine.id, model, effort, fast: false };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const remembered = (): string | null => {
  const saved = loadJSON<{ account?: string; id?: string }>(STORAGE_KEYS.agentPanelConversation);
  return saved?.account === getAccountNamespace() && saved.id ? saved.id : null;
};
const remember = (id: string | null) => saveJSON(STORAGE_KEYS.agentPanelConversation, id ? { account: getAccountNamespace(), id } : null);

// 받아들였는지 모르는 채 실패한 마지막 보내기. 계정·대화·모델·글·화면 정보가 모두 같은 요청을 다시 보내면 같은 열쇠 —
//  허브가 이미 받은 차례면 그 차례를, 못 받았으면 새로 시작한다(어느 쪽이든 두 번 돌지 않는다). 칸을 닫았다 열어도 남는다(모듈 변수).
//  복원 참고 초안은 편집 재시도에도 같은 열쇠를 쓰고, 실제 저장된 대화를 열어 어느 글이 접수됐는지 확인한다.
//  shortcut: 페이지를 새로 고치면 사라진다 — 새로 고침 뒤 복구가 필요해지면 sessionStorage 로 옮긴다
let pendingSend: { account: string; sig: string; key: string; sourceId?: string; identity?: string; mixed?: boolean } | null = null;

function mergeSummary(before: AgentConversationSummary | null | undefined, next: AgentConversationSummary): AgentConversationSummary {
  if (!before || before.id !== next.id) return next;
  const base = (next.unread_rev ?? -1) < (before.unread_rev ?? -1)
    ? { ...next, unread: before.unread, unread_rev: before.unread_rev } : next;
  const app = next.app_revision === undefined && before.app_revision === undefined ? base
    : (next.app_revision ?? -1) < (before.app_revision ?? -1)
    || (next.app_revision === before.app_revision && next.app_handoff?.state === "opening" && before.app_handoff?.state !== "opening") ? before : next;
  return { ...before, ...base, app_handoff: app.app_handoff, app_revision: app.app_revision, app_opened_at: app.app_opened_at,
    can_open_app: app.can_open_app, open_app_block: app.open_app_block, can_fork: app.can_fork, fork_block: app.fork_block };
}

export function useAgentChat(context: AgentContext | Record<string, never>, // 빈 값 = '지금 화면' 칩을 뺐다
  // popout = 새 창(?embed=agent) — '새 창에서 열기' 요청을 받는 쪽 · screen = 이 창의 캔버스 손잡이(옆 칸만, 화면 동작 실행)
  options: { popout?: boolean; screen?: ScreenHost } = {}) {
  const [session, setSession] = useState<AgentSession | null>(null);
  const [externalResults, setExternalResults] = useState<AgentLinkResult[]>([]);
  const [externalBusy, setExternalBusy] = useState(false);
  const [externalRetry, setExternalRetry] = useState(0);
  const externalAttempts = useRef(new Map<string, AgentLinkResult>());
  const linkNamespace = getAccountNamespace(), linkToken = getAuthToken();
  const linkIdentity = session?.identity_key;
  const linkSession = session?.secret;
  const linkEngines = session?.engines.filter((engine) => engine.available).map((engine) => engine.id).sort().join(",") ?? "";
  useEffect(() => {
    let active = true;
    // A fresh panel session also invalidates old results after logout with a cookie/worker login.
    const scope = JSON.stringify([linkNamespace, linkToken, linkIdentity, linkSession]);
    const current = () => active && getAccountNamespace() === linkNamespace && getAuthToken() === linkToken;
    if (!current()) return;
    if (!linkIdentity || !linkEngines) { setExternalResults([]); setExternalBusy(false); return; }
    setExternalBusy(true);
    const engines = linkEngines.split(",") as AgentEngineId[];
    void Promise.all(engines.map(async (engine) => {
      const key = JSON.stringify([scope, engine]);
      const attempted = externalAttempts.current.get(key);
      if (attempted) return attempted;
      let result: AgentLinkResult;
      try { result = await linkExternal(key, engine, linkIdentity); }
      catch { result = { client: engine, status: "error" }; }
      if (current()) externalAttempts.current.set(key, result);
      return result;
    })).then((results) => { if (current()) { setExternalResults(results); setExternalBusy(false); } });
    return () => { active = false; };
  }, [linkNamespace, linkToken, linkIdentity, linkSession, linkEngines, externalRetry]);
  const recheckExternal = () => {
    for (const [key, result] of externalAttempts.current) {
      if (result.status !== "off") externalAttempts.current.delete(key);
    }
    setExternalRetry((value) => value + 1);
  };
  const [choice, setChoice] = useState<AgentChoice | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [current, setCurrent] = useState<AgentConversationSummary | null>(null); // 보고 있는 대화의 요약(머리글 메뉴 — 열 때·허브 응답마다)
  const [restoreReference, setRestoreReference] = useState<AgentRestoreReference | null>(null);
  const [restoreSource, setRestoreSource] = useState<(AgentRestoreReference & { title: string; account: string }) | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [turn, setTurn] = useState<{ id: string; status: AgentTurnStatus } | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<AgentConversationSummary[] | null>(null);
  const [truncated, setTruncated] = useState(false); // 허브가 최근 500개만 실었다
  const [notice, setNotice] = useState<string | null>(null); // 오류가 아닌 안내(다른 창에서 지워짐 등)
  const [appBusy, setAppBusy] = useState<{ id: string; action: "open" | "bring-back" } | null>(null);
  const appInFlight = useRef<string | null>(null);
  const appRequests = useRef(new Map<string, AgentAppRequest>());
  const appUnverified = useRef(new Set<string>());
  const [appError, setAppError] = useState<{ id: string; message: string; canUnlock: boolean; needsRead?: boolean } | null>(null);
  const snapshotSeq = useRef(0);
  const [reportedModel, setReportedModel] = useState<{ requested: string; actual: string } | null>(null);
  const actualModel = choice?.engine === "claude" && reportedModel?.requested === choice.model ? reportedModel.actual : null;
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [usage, setUsage] = useState<AgentUsage>(() => ({ weekly: savedWeekly() }));
  // 사건 속 사용량 — 대화 찬 정도는 마지막 값, 주간은 지금 받은 사건(live)만(복원한 옛 차례 값이 새 값을 덮지 않게)
  const noteUsage = (events: AgentEvent[], live: boolean) => {
    if (!live) {
      setCheckingVersion(false);
    }
    let context: AgentUsage["context"];
    let weekly: AgentWeeklyUsage | undefined;
    for (const ev of events) {
      if (ev.kind === "probe") setCheckingVersion(ev.checking);
      if (ev.kind === "state" && TERMINAL_TURN.has(ev.status)) setCheckingVersion(false);
      if (ev.kind !== "usage") continue;
      if (ev.context) context = ev.context;
      if (ev.weekly && live) weekly = ev.weekly;
    }
    if (!context && !weekly) return;
    const account = getAccountNamespace();
    const at = Date.now();
    if (weekly) saveJSON(STORAGE_KEYS.agentUsage, { account, weekly, at });
    setUsage((u) => ({ context: context ?? u.context, weekly: weekly ? { ...weekly, at, account } : u.weekly }));
  };
  const currentId = useRef<string | null>(null); // 저장소 알림·끝남 처리에서 지금 대화를 읽는다(닫힌 값이 아니라)
  currentId.current = conversationId;
  const loadingId = useRef<string | null>(null); // 불러오는 중인 대화 — 그 사이 지워지면 늦은 복원 응답을 버린다
  const pendingRead = useRef<{ id: string; rev: number } | null>(null); // 숨은 창에서 받은 끝남 — 다시 보일 때 읽음
  const pendingOpen = useRef<OpenRequest | null>(null); // 바쁠 때 온 새 창 열기 요청(최신 하나)
  // 이 창에서 바꾼 줄 — 순번·지움 여부·마지막으로 받은 요약. 목록 조회를 보낸 뒤 바뀐 줄은 늦게 온 조회 응답이 덮지 않는다
  //  (독립 리뷰 재확인 P2 두 번: 목록에 아직 없을 때 받은 요약도 남겨 조회 응답과 합친다 — 지움과 구분)
  const changeSeq = useRef(0);
  const changedAt = useRef(new Map<string, { seq: number; deleted: boolean; summary?: AgentConversationSummary }>());
  const touch = (id: string, change: { deleted?: boolean; summary?: AgentConversationSummary }) => {
    changeSeq.current += 1;
    const before = changedAt.current.get(id)?.summary;
    changedAt.current.set(id, { seq: changeSeq.current, deleted: !!change.deleted,
      summary: change.deleted ? undefined : change.summary ? mergeSummary(before, change.summary) : before });
  };

  const contextRef = useRef(context);
  contextRef.current = context;
  const epoch = useRef(0); // 새 대화·대화 바꿈·닫힘마다 올린다 — 그 전에 시작한 요청의 답은 버린다
  const poll = useRef<AbortController | null>(null);
  const busy = useRef(false); // 보내는 중·차례 진행 중 — 두 번 보내기 막음(상태보다 먼저 바뀐다)
  const executing = useRef(new Set<string>());
  const estimating = useRef(new Set<string>());
  // 화면 동작(docs/status/MVAgent_화면동작_2026-11-12.md 3-2) — 이 마운트의 실행 창 번호(옆 칸만, 마운트마다 새로), 이 마운트가 직접 보낸
  //  차례(대화를 열거나 다시 열면 비운다 — 복원은 실행하지 않음), 이미 처리한 동작
  const screenRef = useRef(options.screen);
  screenRef.current = options.screen;
  const screenTab = useRef<string | null>(null);
  if (screenTab.current === null && !options.popout && options.screen) screenTab.current = crypto.randomUUID();
  const sentTurns = useRef(new Set<string>());
  type ActionState = { result?: Extract<AgentEvent, { kind: "ui_action_result" }>; confirm?: PanelConfirmation };
  const handledActions = useRef(new Map<string, ActionState>());
  const endedTurns = useRef(new Set<string>());
  const messagesRef = useRef<AgentMessage[]>([]);
  messagesRef.current = messages; // 되돌리기가 지금 카드 순서를 읽는다(상태 갱신 함수 안에서 화면을 바꾸지 않게)

  /** 허브가 발급한 화면 동작 — 이 마운트가 직접 보낸 차례면 claim → 명령 직전 다시 확인 → 실행 → 영수증 카드 → 결과 보고. */
  const runAction = useCallback(async (turnId: string, ev: Extract<AgentEvent, { kind: "ui_action" }>) => {
    const host = screenRef.current, tab = screenTab.current;
    if (!host || !tab || !sentTurns.current.has(turnId) || handledActions.current.has(ev.action_id)) return;
    const action: ActionState = {};
    handledActions.current.set(ev.action_id, action); // 이미 처리한 동작은 다시 청하지 않는다
    const account = getAccountNamespace();
    const library = ev.name.startsWith("library.") && ev.name !== "library.set_hidden";
    const operation = library ? panelOperation(host) : undefined;
    const started = Date.now();
    let claim;
    try {
      claim = await agentChatApi.claimAction(turnId, ev.action_id, tab);
    } catch {
      return; // 다른 마운트·기한 지남·차례 끝 — 실행하지 않는다
    }
    const { token } = claim;
    const active = () => mounted.current && sentTurns.current.has(turnId) && getAccountNamespace() === account;
    if (!active()) { // claim 뒤 자격 재확인
      void agentChatApi.reportAction(turnId, ev.action_id, { token, ok: false, summary: "화면이 바뀌어 실행하지 않았어요", data: {} }).catch(() => {});
      return;
    }
    const live = () => active() && !(ev.name === "library.download" && endedTurns.current.has(turnId))
      && screenRef.current?.library?.workspace.scope === claim.workspace?.scope
      && screenRef.current?.library?.workspace.id === claim.workspace?.id;
    const receipt: Awaited<ReturnType<typeof runPanelScreenAction>> = library
      ? await runPanelScreenAction(ev.name, ev.args, host, claim, started, operation, live,
          () => agentChatApi.applyAction(turnId, ev.action_id, token), ev.action_id, confirm => {
            if (action.result) confirm(action.result.done_indexes);
            else action.confirm = confirm;
          }, note => {
            setMessages(messages => messages.map(m => m.kind === "action" && m.actionId === ev.action_id
              ? { ...m, note } : m));
          })
      : runScreenAction(ev.name, ev.args, host);
    if (!receipt.unknown) action.confirm = undefined;
    if (library && !active()) return;
    const card: AgentMessage = { kind: "action", id: `${turnId}:action:${ev.action_id}`, actionId: ev.action_id, ok: receipt.ok,
      summary: receipt.summary, status: receipt.unknown ? "unknown" : receipt.ok ? "done" : "failed",
      undo: receipt.undo, note: receipt.note, account };
    // 같은 동작에는 카드 한 장. apply 응답을 잃어도 이미 받은 서버 결과를 덮지 않는다.
    const confirmed = action.result;
    setMessages((m) => (m.some((x) => x.kind === "action" && x.actionId === ev.action_id)
      ? m.map((x) => {
        if (x.kind !== "action" || x.actionId !== ev.action_id || receipt.unknown) return x;
        return confirmed ? { ...x, undo: receipt.undo, note: receipt.note, account } : card;
      }) : [...m, card]));
    if (receipt.settled) return;
    let accepted = false;
    try {
      accepted = (await agentChatApi.reportAction(turnId, ev.action_id, {
        token, ok: receipt.ok, summary: receipt.summary, data: receipt.data,
      })).accepted;
    } catch {
      // 이미 실행한 화면 동작은 로컬 영수증으로 남긴다.
    }
    if (library && !accepted && active() && receipt.ok && !action.result) {
      setMessages(m => m.map(x => x.kind === "action" && x.actionId === ev.action_id
        ? { ...x, ok: false, status: "unknown", note: "허브가 결과를 받았는지 확인하지 못했어요" } : x));
    }
    // mounted 는 아래에서 선언한 참조 — 부를 때 읽는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** '한 일' 카드의 되돌리기 — 그 동작이 바꾼 것만, 뒤에 손댄 것이 없을 때만. 계정이 바뀌었으면 거절. 한 번 되돌리면 단추가 사라진다. */
  const undoAction = useCallback((actionId: string) => {
    const list = messagesRef.current;
    const at = list.findIndex((m) => m.kind === "action" && m.actionId === actionId);
    const card = list[at];
    if (!card || card.kind !== "action" || !card.undo || card.undone) return;
    const mark = (patch: { undone?: boolean; note: string; undo?: ScreenUndo }) =>
      setMessages((m) => m.map((x) => (x.kind === "action" && x.actionId === actionId ? { ...x, ...patch } : x)));
    const host = screenRef.current;
    if (!host || card.account !== getAccountNamespace()) return mark({ note: "계정이나 화면이 바뀌어 되돌릴 수 없어요" });
    const later = list.slice(at + 1).flatMap((m) => (m.kind === "action" && !m.undone && m.undo?.kind === "canvas" ? [m.undo.fingerprint] : []));
    const result = undoScreenAction(card.undo, host, later);
    // 내 저장 실패면 실행기가 기준을 새로 잡아 준다 — 그 자료로 바꿔 다시 누를 수 있게
    mark(result.ok ? { undone: true, note: result.message } : { note: result.message, ...(result.undo ? { undo: result.undo } : {}) });
  }, []);

  // 지금 시작하는 요청의 표 — 답이 왔을 때 대화가 바뀌었거나 계정이 바뀌었으면 stale() 이 참
  const ticket = () => {
    const at = epoch.current, account = getAccountNamespace();
    return () => at !== epoch.current || account !== getAccountNamespace();
  };

  const drop = useCallback(() => {
    epoch.current += 1;
    poll.current?.abort();
    poll.current = null;
    busy.current = false;
    executing.current.clear();
    estimating.current.clear();
    endedTurns.current.clear();
    handledActions.current.clear();
    sentTurns.current.clear(); // 대화를 바꾸거나 다시 열면 그 전 차례의 화면 동작은 실행하지 않는다
    setConversationId(null);
    setTitle(null);
    setCurrent(null);
    setAppError(null);
    setRestoreReference(null);
    setRestoreSource(null);
    setMessages([]);
    setReportedModel(null);
    setCheckingVersion(false);
    setTurn(null);
    setSending(false);
    setUsage((u) => ({ weekly: u.weekly })); // 대화 찬 정도는 그 대화의 것
  }, []);

  const fail = useCallback((e: unknown) => {
    if (e instanceof AccountChangedError) {
      drop();
      remember(null);
      setError(ACCOUNT_CHANGED_MESSAGE);
      return;
    }
    setError(errorDetail(e));
  }, [drop]);

  /** 지워진 대화를 이 창에서 비운다 — 지금 보거나 불러오는 중이면 drop(늦은 복원 응답도 버린다), '마지막 대화'는 같은 id 일 때만 비움. */
  const forget = useCallback((id: string) => {
    if (currentId.current === id || loadingId.current === id) {
      drop();
      loadingId.current = null;
    }
    if (remembered() === id) remember(null);
    if (pendingRead.current?.id === id) pendingRead.current = null;
    setRestoreSource((s) => s?.source_conversation_id === id ? null : s);
    touch(id, { deleted: true });
    setConversations((list) => (list ? list.filter((c) => c.id !== id) : list));
  }, [drop]);

  // 허브가 돌려준 요약으로 목록 한 줄 — 읽지 않음 번호가 더 작은(늦게 온 옛) 응답은 버린다(독립 리뷰 P2: 늦은 자동 읽음이 수동 표시를 덮지 않게)
  const putSummary = (summary: AgentConversationSummary) => {
    if (changedAt.current.get(summary.id)?.deleted) return; // 지운 대화(id 는 다시 안 쓰임)에 늦게 온 응답 — 지움 표시를 풀지 않는다(독립 리뷰 재확인 3)
    touch(summary.id, { summary });
    if (summary.id === currentId.current) setCurrent((c) => mergeSummary(c, summary));
    setConversations((list) => (list ? list.map((c) => {
      if (c.id !== summary.id) return c;
      return mergeSummary(c, summary);
    }) : list));
  };

  /** 자동 읽음 — 본 번호(seen_rev)가 지금과 같을 때만 허브가 끈다. 창이 숨어 있으면 들고 있다가 다시 보일 때 보낸다.
   *  답은 보낼 때의 계정·차례 번호가 그대로일 때만 목록에 넣는다. */
  const markRead = useCallback((id: string, rev: number) => {
    if (!visible()) {
      pendingRead.current = { id, rev };
      return;
    }
    pendingRead.current = null;
    const stale = ticket();
    agentChatApi.patchConversation(id, { unread: false, seen_rev: rev }).then((r) => { if (!stale()) putSummary(r.conversation); }, () => {});
    // ticket 은 매번 새로 만드는 표라 넣지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 차례의 사건을 끝날 때까지 받는다. 답이 없으면(망·허브 재시작) 2초 뒤 다시, 세 번 연달아 안 되면 멈추고 알린다.
  const follow = useCallback(async (turnId: string, after: number, requested?: string) => {
    poll.current?.abort();
    const controller = new AbortController();
    poll.current = controller;
    busy.current = true;
    const stale = ticket();
    let seq = after;
    let failures = 0;
    while (!controller.signal.aborted) {
      try {
        const r = await agentChatApi.events(turnId, seq, controller.signal);
        if (controller.signal.aborted || stale()) return;
        failures = 0;
        if (TERMINAL_TURN.has(r.status)) endedTurns.current.add(turnId);
        if (r.events.length) setMessages((m) => r.events.reduce((acc, ev) => applyAgentEvent(acc, ev, turnId), m));
        for (const ev of r.events) {
          if (ev.kind === "actual_model" && requested) setReportedModel({ requested, actual: ev.model });
          if (ev.kind === "ui_action") void runAction(turnId, ev);
          if (ev.kind !== "ui_action_result" || (ev.status !== "done" && ev.status !== "failed")) continue;
          const action = handledActions.current.get(ev.action_id);
          if (!action || action.result || !sentTurns.current.has(turnId)) continue;
          action.result = ev;
          action.confirm?.(ev.done_indexes);
          action.confirm = undefined;
        }
        noteUsage(r.events, true);
        seq = Math.max(seq, r.last_seq);
        setTurn({ id: turnId, status: r.status });
        // 보고 있는 대화의 끝남 — 그 사건의 읽지 않음 번호로 조건부 읽음(서랍 메뉴 2-3)
        const ended = [...r.events].reverse().find((ev) => ev.kind === "state" && TERMINAL_TURN.has(ev.status));
        if (ended?.kind === "state" && typeof ended.unread_rev === "number" && currentId.current) markRead(currentId.current, ended.unread_rev);
        if (TERMINAL_TURN.has(r.status) && !r.more) break; // 끝났어도 남은 사건(계획 카드 등)은 마저 받는다
      } catch (e) {
        if (controller.signal.aborted || stale()) return;
        failures += 1;
        const clientError = e instanceof AccountChangedError || isHttpStatus(e, 400, 401, 403, 404, 409);
        if (clientError || failures >= 3) {
          if (isHttpStatus(e, 404) && currentId.current) { // 그 사이 지워진 대화
            forget(currentId.current);
            setNotice("이 대화는 지워졌어요");
            break;
          }
          fail(e);
          break;
        }
        await sleep(2000);
      }
    }
    if (poll.current === controller) poll.current = null;
    busy.current = false;
  }, [fail, forget, markRead, runAction]);

  const openConversation = useCallback(async (id: string, refresh = false) => {
    if (busy.current) return; // 보내는 중·진행 중엔 대화를 바꾸지 않는다 — 허브에서 시작한 차례를 놓치지 않게
    // 앱을 여는 같은 대화의 재조회는 지금 보이는 잠금을 비우지 않는다.
    if (currentId.current === id && appInFlight.current === id) refresh = true;
    if (refresh && currentId.current !== id) return;
    if (!refresh) { drop(); setError(null); setNotice(null); }
    // 불러오는 동안 보내기·전환을 막는다 — 늦게 온 지난 대화가 그사이 보낸 새 차례를 덮지 않게(리뷰 2차)
    if (!refresh) { busy.current = true; setSending(true); loadingId.current = id; }
    const old = ticket(), seq = ++snapshotSeq.current;
    const stale = () => old() || seq !== snapshotSeq.current;
    try {
      const r = await agentChatApi.conversation(id);
      if (stale()) return;
      if ((r.conversation.app_revision ?? -1) < (changedAt.current.get(id)?.summary?.app_revision ?? -1)) {
        if (refresh || !r.conversation.restored_from || appInFlight.current === id) return false;
        // 복원 뒤 명시적으로 다시 연 대화는 서버를 기준으로 기억을 바꾼다.
        changedAt.current.delete(id);
        setConversations((list) => list?.map((c) => c.id === id ? r.conversation : c) ?? list);
      }
      loadingId.current = null;
      let rebuilt: AgentMessage[] = [];
      let importedGroup: string | undefined;
      for (const t of r.turns) {
        const attached = t.attachments?.items?.length ? { attachments: t.attachments.items } : {};
        const informational = t.unlock_only || t.supplement;
        if (t.origin === "claude_app" && !informational && (!importedGroup || importedGroup !== t.handoff_id)) {
          rebuilt.push({ kind: "import", id: `${t.id}:import`, at: t.imported_at });
        }
        importedGroup = t.origin === "claude_app" && !informational ? t.handoff_id : undefined;
        rebuilt.push(informational ? { kind: "notice", id: `${t.id}:notice`, text: t.text }
          : { kind: "user", id: `${t.id}:user`, text: t.text, imported: t.origin === "claude_app", ...attached });
        rebuilt = t.events.reduce((acc, ev) => applyAgentEvent(acc, ev, t.id), rebuilt);
        const omitted = Object.entries(t.omitted ?? {}).filter(([, count]) => count && count > 0)
          .map(([key, count]) => `${({ characters: "글자", images: "그림", documents: "문서", thinking: "생각 과정" } as Record<string, string>)[key] ?? "내용"} ${count}`);
        if (omitted.length) rebuilt.push({ kind: "notice", id: `${t.id}:omitted`, text: `생략된 내용: ${omitted.join(" · ")}` });
      }
      if (r.conversation.restored_from) {
        const references = new Map((r.references ?? []).map((p) => [p.plan_id, p]));
        rebuilt = rebuilt.map((m) => m.kind === "plan" ? {
          ...m, plan: { ...m.plan, restored_reference: references.get(m.plan.plan_id)
            ?? { plan_id: m.plan.plan_id, status: "unchecked", generations: [] } },
        } : m);
      }
      setMessages(r.conversation.restored_from ? rebuilt : r.plans ? restorePlans(rebuilt, r.plans) : rebuilt);
      setRestoreReference(r.conversation.restored_from ? r.restore_reference ?? null : null);
      noteUsage(r.turns.flatMap((t) => t.events), false);
      const latest = [...r.turns].reverse().find(t => !t.unlock_only && !t.supplement);
      const requested = r.conversation.engine === "claude" && latest?.origin !== "claude_app" ? r.conversation.model : undefined;
      const report = latest && [...latest.events].reverse().find(ev => ev.kind === "actual_model");
      setReportedModel(requested && report?.kind === "actual_model" ? { requested, actual: report.model } : null);
      setConversationId(id);
      currentId.current = id;
      setTitle(r.conversation.title);
      setCurrent(mergeSummary(changedAt.current.get(id)?.summary, r.conversation));
      putSummary(r.conversation);
      if (appUnverified.current.delete(id)) setError(null);
      setAppError((e) => e?.id === id && e.needsRead ? null : e);
      if (!refresh) setChoice({ engine: r.conversation.engine, model: r.conversation.model, effort: r.conversation.effort });
      remember(id);
      // 열었다 = 봤다 — 그때의 번호로 조건부(늦게 닿아도 그 뒤의 차례 끝·수동 표시는 못 지운다), 이미 읽음이면 안 보냄
      if (r.conversation.unread) markRead(id, r.conversation.unread_rev ?? 0);
      const last = r.turns[r.turns.length - 1];
      if (!r.conversation.restored_from && last && !TERMINAL_TURN.has(last.status)) {
        busy.current = true;
        setTurn({ id: last.id, status: last.status });
        void follow(last.id, last.events.length ? last.events[last.events.length - 1].seq : 0, last === latest ? requested : undefined);
      }
      return true;
    } catch (e) {
      if (stale()) return;
      if (loadingId.current === id) loadingId.current = null;
      if (isHttpStatus(e, 403, 404) && remembered() === id) remember(null); // 지워졌거나 다른 신원의 대화 — 새 대화로 둔다
      fail(e);
      if (!(e instanceof AccountChangedError)) return false;
    } finally {
      if (!stale() && !refresh) {
        setSending(false);
        if (!poll.current) busy.current = false; // 진행 중 차례를 이어 받았으면 follow 가 끝날 때 푼다
      }
    }
  }, [drop, fail, follow, markRead]);

  /** 새 창의 열기 요청 — 같은 계정·신원이고 아직 처리 안 한 번호만. 뜰 때(atMount)는 30초 안의 것만. 바쁘면 최신 하나 보류.
   *  처리 번호는 공유 '처리됨' 키에 적고 요청 키는 지우지 않는다(sessionStorage 는 window.open 이 복사해 줘 다시 연 창이 잊는다). */
  const takeOpenRequest = useCallback((req: OpenRequest | null, identity: string | undefined, atMount: boolean): boolean => {
    if (!options.popout || !req || !identity || req.account !== getAccountNamespace() || req.identity !== identity) return false;
    if (loadString(STORAGE_KEYS.agentPanelOpenDone) === req.nonce) return false;
    if (atMount && Date.now() - req.at > OPEN_REQUEST_TTL) return false;
    saveString(STORAGE_KEYS.agentPanelOpenDone, req.nonce);
    if (busy.current) pendingOpen.current = req;
    else void openConversation(req.id);
    return true;
  }, [openConversation, options.popout]);

  // 칸을 열 때: 새 표·엔진 목록 → 지난 모델 고르기 → 마지막 대화가 있으면 이어 붙기. 닫을 때: 긴 기다림만 끊는다(취소하지 않는다).
  // ── Claude 연결(첫 연결 설계 5·9절) — 허브 상태를 보고, 로그인 창이 열린 동안 2초마다 다시 본다(10분까지) ──
  const connectSupported = hubHasFeature(AGENT_CHAT_CONNECT_FEATURE);
  const [claude, setClaude] = useState<ClaudeStatus | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const connectInFlight = useRef(false);
  const [loginNote, setLoginNote] = useState<"terminal" | "expired" | "unfinished" | null>(null);
  const [connected, setConnected] = useState<{ subscription: string | null } | null>(null); // 막 연결됐다는 띠(한 번)
  const claudeTimer = useRef<number | null>(null);
  const lastClaudeState = useRef<string | null>(null);
  const claudeSeq = useRef(0); // 가장 나중에 보낸 확인만 반영 — 늦게 온 옛 답이 '연결됨'을 덮지 않게
  const claudeInFlight = useRef(false); // 2초 확인은 앞 확인이 끝나야 다음을 보낸다
  const mounted = useRef(true); // 닫힌 칸엔 답·타이머가 쓰지 않는다
  const codexInFlight = useRef(false);
  const codexAction = useRef(0);
  const installAction = useRef({ claude: 0, codex: 0 });
  const codexOpening = useRef(false);
  const installRequests = useRef<Partial<Record<AgentEngineId, { id: string; account: string }>>>({});
  const [installs, setInstalls] = useState<Partial<Record<AgentEngineId, ClaudeInstall>>>({});
  const [codexLogin, setCodexLogin] = useState<CodexLogin | null>(null);
  const codexLoginRequest = useRef<{ id: string; account: string } | null>(null);
  const [codexBusy, setCodexBusy] = useState(false);
  const [codexError, setCodexError] = useState<string | null>(null);

  const setCodexEnabled = useCallback(async (enabled: boolean, chainId?: string) => {
    if (enabled && codexInFlight.current) return;
    const action = ++codexAction.current;
    if (!enabled) {
      installAction.current.codex += 1;
      delete installRequests.current.codex;
      codexLoginRequest.current = null;
      setCodexLogin(null);
      setInstalls((old) => { const next = { ...old }; delete next.codex; return next; });
    }
    const account = getAccountNamespace();
    const current = () => mounted.current && action === codexAction.current && account === getAccountNamespace();
    codexInFlight.current = true;
    setCodexBusy(true);
    setCodexError(null);
    try {
      const result = await agentChatApi.setCodexEnabled(enabled, chainId);
      if (!current()) return;
      setSession((s) => s ? { ...s, engines: result.engines } : s);
      setChoice((c) => c ?? pickChoice(result.engines, null));
    } catch (e) {
      if (current()) {
        setCodexError(errorDetail(e));
        if (e instanceof AccountChangedError) fail(e);
      }
    } finally {
      if (action === codexAction.current) {
        codexInFlight.current = false;
        if (mounted.current) setCodexBusy(false);
      }
    }
  }, [fail]);

  const stopWaiting = useCallback(() => {
    installAction.current.claude += 1;
    if (installRequests.current.claude) {
      delete installRequests.current.claude;
      setInstalls(old => { const next = { ...old }; delete next.claude; return next; });
    }
    if (claudeTimer.current !== null) window.clearInterval(claudeTimer.current);
    claudeTimer.current = null;
    setWaiting(false);
  }, []);

  /** 캐시 없이 Claude 상태를 다시 본다 — 엔진 목록·모델 선택도 같이 바꾼다(입력칸이 잠긴 채 남지 않게). */
  const recheck = useCallback(async (): Promise<ClaudeStatus | null> => {
    const account = getAccountNamespace();
    const action = codexAction.current;
    const changingCodex = codexInFlight.current;
    const seq = ++claudeSeq.current;
    const current = () => mounted.current && seq === claudeSeq.current && account === getAccountNamespace();
    claudeInFlight.current = true;
    try {
      const status = await agentChatApi.claudeStatus();
      if (!current()) return null;
      const before = lastClaudeState.current;
      lastClaudeState.current = status.state;
      if (before && !CLAUDE_CHAT_OK.has(before) && CLAUDE_CHAT_OK.has(status.state)) setConnected({ subscription: status.subscription });
      const engines = changingCodex || action !== codexAction.current
        ? status.engines.filter(e => e.id === "claude") : status.engines;
      setClaude(status);
      setSession(s => s ? { ...s, engines: s.engines.map(e => engines.find(next => next.id === e.id) ?? e) } : s);
      setChoice((c) => c ?? pickChoice(engines, loadJSON<AgentChoice>(STORAGE_KEYS.agentPanelModel)));
      return status;
    } catch (e) {
      if (current()) setError(errorDetail(e));
      return null;
    } finally {
      if (seq === claudeSeq.current) claudeInFlight.current = false;
    }
  }, []);

  const startWaiting = useCallback(() => {
    if (!mounted.current) return;
    stopWaiting();
    setWaiting(true);
    const startedAt = Date.now();
    claudeTimer.current = window.setInterval(() => {
      if (Date.now() - startedAt > 10 * 60_000) {
        stopWaiting();
        setLoginNote("expired"); // 창은 그대로 — 마치면 [다시 확인]
        return;
      }
      if (claudeInFlight.current) return;
      void recheck().then((status) => {
        if (!mounted.current || !status) return;
        if (CLAUDE_CHAT_OK.has(status.state)) stopWaiting();
        else if (!status.login_window) {
          stopWaiting();
          setLoginNote("unfinished"); // 창이 닫혔는데 연결이 안 됨
        }
      });
    }, 2000);
  }, [recheck, stopWaiting]);

  // 실행기가 Claude Code 를 설치하는 중이면 3초마다 다시 본다 — 끝나면(running 아님) 멈추고 화면이 그 단계로 넘어간다.
  //  로그인 창 기다림(2초·10분)과 따로다. 칸을 닫으면 정리로 멈춘다(설치 설계 2-v3-1b).
  const installing = claude?.install?.state === "running" || !!session?.engines.some((engine) => engine.install?.state === "running");
  useEffect(() => {
    if (!installing) return;
    const timer = window.setInterval(() => { if (!claudeInFlight.current) void recheck(); }, 3000);
    return () => window.clearInterval(timer);
  }, [installing, recheck]);

  /** [Claude 연결] — 허브가 보이는 로그인 창을 연다(스위치가 꺼졌거나 열 수 없으면 터미널 안내로). */
  const connect = useCallback(async () => {
    if (!mounted.current || connectInFlight.current || claudeTimer.current !== null) return;
    const account = getAccountNamespace();
    const current = () => mounted.current && account === getAccountNamespace();
    connectInFlight.current = true;
    setConnecting(true);
    setLoginNote(null);
    setConnectError(null);
    try {
      await agentChatApi.openClaudeLogin();
      if (!current()) return; // 그새 칸이 닫혔으면 타이머를 새로 걸지 않는다
      startWaiting();
      void recheck();
    } catch (e) {
      if (!current()) return;
      if (e instanceof ClaudeLoginError && ["login_window_disabled", "login_window_unsupported", "breakaway_denied", "spawn_failed"].includes(e.code)) {
        setLoginNote("terminal");
        if (e.code === "login_window_unsupported") setConnectError(e.message);
      } else if (e instanceof ClaudeLoginError && e.code === "not_needed") {
        const status = await recheck();
        if (!status && current()) setConnectError("Claude 상태를 다시 확인하지 못했어요");
      } else if (e instanceof ClaudeLoginError && e.code === "login_window_open") {
        startWaiting();
        void recheck();
      } else {
        setConnectError(errorDetail(e));
      }
    } finally {
      connectInFlight.current = false;
      if (current()) setConnecting(false);
    }
  }, [recheck, startWaiting]);

  const loginCodex = useCallback(async (chainId?: string, reconnect = false) => {
    if (codexOpening.current || codexLoginRequest.current) return;
    codexOpening.current = true;
    const action = codexAction.current;
    const account = getAccountNamespace();
    const current = () => mounted.current && account === getAccountNamespace() && action === codexAction.current;
    setCodexError(null);
    try {
      const result = await agentChatApi.openCodexLogin(chainId, reconnect);
      if (!current()) return;
      setCodexLogin(result);
      if (result.state === "ok") void setCodexEnabled(true, result.id);
      else if (result.state === "running") codexLoginRequest.current = { id: result.id, account };
    } catch (e) { if (current()) setCodexError(errorDetail(e)); }
    finally { codexOpening.current = false; }
  }, [setCodexEnabled]);

  const installEngine = useCallback(async (engine: AgentEngineId) => {
    if (installRequests.current[engine]) return;
    const action = ++installAction.current[engine];
    const account = getAccountNamespace();
    installRequests.current[engine] = { id: "", account };
    setInstalls((old) => ({ ...old, [engine]: { state: "running", at: Date.now() / 1000, reason: null } }));
    try {
      const result = await agentChatApi.install(engine);
      if (!mounted.current || account !== getAccountNamespace() || action !== installAction.current[engine] || !installRequests.current[engine]) return;
      setInstalls((old) => ({ ...old, [engine]: result }));
      if (result.id && result.state === "running") installRequests.current[engine] = { id: result.id, account };
      else delete installRequests.current[engine];
    } catch (e) {
      if (action === installAction.current[engine]) delete installRequests.current[engine];
      if (mounted.current && account === getAccountNamespace() && action === installAction.current[engine]) {
        setInstalls((old) => ({ ...old, [engine]: { state: "failed", at: Date.now() / 1000, reason: "marker_failed" } }));
        if (e instanceof AccountChangedError) fail(e);
      }
    }
  }, [fail]);

  // 계정별로 다시 마운트되기 전에도 이전 계정의 설치·로그인 체인을 이어 가지 않는다.
  useEffect(() => {
    for (const engine of ["claude", "codex"] as const) {
      const request = installRequests.current[engine];
      if (request && request.account !== linkNamespace) {
        installAction.current[engine]++;
        delete installRequests.current[engine];
        setInstalls(old => { const next = { ...old }; delete next[engine]; return next; });
      }
    }
    if (codexLoginRequest.current && codexLoginRequest.current.account !== linkNamespace) {
      codexAction.current++;
      codexLoginRequest.current = null;
      setCodexLogin(null);
    }
  }, [linkNamespace]);

  const installPolling = useRef(false);
  const checkConnections = useCallback(async () => {
    if (installPolling.current) return;
    installPolling.current = true;
    try {
      for (const engine of ["claude", "codex"] as const) {
        const request = installRequests.current[engine];
        if (!request?.id || request.account !== getAccountNamespace()) continue;
        const action = installAction.current[engine];
        const { install } = await agentChatApi.installStatus(engine);
        if (!mounted.current || request !== installRequests.current[engine] || request.account !== getAccountNamespace()) continue;
        if (!install || install.id !== request.id) continue;
        setInstalls((old) => ({ ...old, [engine]: install }));
        if (install.state !== "running") {
          delete installRequests.current[engine]; // 이 화면에서 누른 id 에 한 번만 이어 간다.
          await recheck();
          if (install.state === "ok" && mounted.current && action === installAction.current[engine] && request.account === getAccountNamespace()) {
            if (engine === "claude") void connect();
            else void loginCodex(request.id);
          }
        }
      }
      const request = codexLoginRequest.current;
      if (request && request.account === getAccountNamespace()) {
        const result = await agentChatApi.codexLoginStatus(request.id);
        if (mounted.current && codexLoginRequest.current === request && request.account === getAccountNamespace() && result.id === request.id) {
          setCodexLogin(result);
          if (result.state !== "running") {
            codexLoginRequest.current = null;
            if (result.state === "ok") await setCodexEnabled(true, request.id);
          }
        }
      }
    } catch (e) { if (mounted.current && e instanceof AccountChangedError) fail(e); }
    finally { installPolling.current = false; }
  }, [connect, fail, loginCodex, recheck, setCodexEnabled]);
  useEffect(() => {
    let timer: number | undefined;
    const pending = () => [installRequests.current.claude, installRequests.current.codex, codexLoginRequest.current]
      .some(request => request?.id && request.account === getAccountNamespace());
    const sync = (event?: Event) => {
      window.clearInterval(timer);
      if (document.visibilityState === "hidden" || !pending()) return;
      if (event) void checkConnections();
      timer = window.setInterval(() => {
        if (pending() && document.visibilityState !== "hidden") void checkConnections();
        else window.clearInterval(timer);
      }, 2000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [checkConnections, installs, codexLogin, linkNamespace]);

  useEffect(() => {
    mounted.current = true; // 개발 모드의 두 번 올리기에서도 다시 켠다
    const stale = ticket();
    agentChatApi.session().then((s) => {
      if (stale()) return;
      setSession(s);
      // 처음 = 새 대화(마지막 대화를 열면 그 대화의 모델로 바뀐다) — 칸 설정의 새 대화 모델·깊이를 얹는다
      setChoice(withDefaults(s.engines, pickChoice(s.engines, loadJSON<AgentChoice>(STORAGE_KEYS.agentPanelModel)), readDefaults()));
      const claudeEngine = s.engines.find((e) => e.id === "claude");
      lastClaudeState.current = claudeEngine?.state ?? null;
      // Claude 를 못 쓰면 연결 안내에 필요한 지금 상태(스위치 포함)를 받는다 — 로그인 창이 열려 있으면 기다림부터
      if (connectSupported && claudeEngine && !claudeEngine.available) {
        void recheck().then((status) => { if (mounted.current && status?.state === "login_window") startWaiting(); });
      }
      // 새 창은 '새 창에서 열기' 요청이 마지막 대화 복원보다 먼저(서랍 메뉴 2-1)
      if (takeOpenRequest(readOpenRequest(), s.identity_key, true)) return;
      const last = remembered();
      if (last) void openConversation(last);
    }).catch((e) => { if (!stale()) fail(e); });
    return () => {
      mounted.current = false;
      epoch.current += 1;
      poll.current?.abort();
      if (claudeTimer.current !== null) window.clearInterval(claudeTimer.current);
      claudeTimer.current = null;
    };
    // 칸을 열 때 한 번 — 계정이 바뀌면 App 이 칸을 새로 올린다(key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const newConversation = useCallback(() => {
    if (busy.current) return; // 보내는 중·진행 중엔 막는다(단추도 잠긴다)
    drop();
    remember(null);
    setError(null);
    setNotice(null);
    if (session) setChoice((c) => withDefaults(session.engines, c, readDefaults())); // 칸 설정의 새 대화 모델·깊이
  }, [drop, session]);

  const removeRestoreSource = useCallback(() => setRestoreSource(null), []);
  const newFromRestored = useCallback(() => {
    if (busy.current || !current?.restored_from || !restoreReference) return false;
    const source = { ...restoreReference, title: title ?? "", account: getAccountNamespace() };
    newConversation();
    pendingSend = null; // 명시적으로 만든 새 초안은 앞 초안의 접수 회수가 아니다.
    setRestoreSource(source);
    return true;
  }, [current, restoreReference, title, newConversation]);

  /** 모델·생각 깊이를 고른다. 엔진이 바뀌면 새 대화로 시작한다(보내는 중·진행 중엔 엔진을 바꾸지 않는다). */
  const choose = useCallback((next: AgentChoice) => {
    if (choice && next.engine !== choice.engine && busy.current) return;
    if (choice && next.engine !== choice.engine && (conversationId || messages.length)) newConversation();
    const fixed = { ...next, fast: next.engine === "claude" && next.model === "opus" ? !!next.fast : false };
    setChoice(fixed);
    // 빠른 모드는 기억하지 않는다(돈이 드니 칸을 열 때마다 꺼짐)
    saveJSON(STORAGE_KEYS.agentPanelModel, { engine: fixed.engine, model: fixed.model, effort: fixed.effort });
  }, [choice, conversationId, messages.length, newConversation]);

  /** 보낸다. 받아들였으면 true(입력칸을 비운다). 보내는 중·진행 중이면 아무것도 하지 않는다.
   *  attach = 이 말과 함께 붙인 자료(보내는 순간의 묶음 — 성공하면 부르는 쪽이 그 묶음만 비운다, 설계 2-1).
   *  attach.images = 그림 칩의 썸네일 — 같은 요청 판정(sig)에는 넣지 않는다(칩 식별자에서 나오므로 같은 칩이면 같은 요청). */
  const send = useCallback(async (text: string, attach: AgentSendAttachments | null = null): Promise<boolean> => {
    const body = text.trim();
    if (!body || !choice || busy.current || current?.restored_from || current?.resumable === false || current?.app_handoff
      || (conversationId && (appInFlight.current === conversationId || appUnverified.current.has(conversationId)
        || changedAt.current.get(conversationId)?.summary?.app_handoff))) return false;
    if (choice.engine === "codex" && !session?.engines.find(e => e.id === "codex")?.models.some(m => m.id === choice.model)) {
      setError("모델을 다시 고르세요.");
      return false;
    }
    if (restoreSource && restoreSource.account !== getAccountNamespace()) {
      removeRestoreSource();
      setError(ACCOUNT_CHANGED_MESSAGE);
      return false;
    }
    busy.current = true;
    setSending(true);
    setError(null);
    snapshotSeq.current += 1; // 보내기 전 시작한 창 복귀 조회가 새 차례를 덮지 않는다.
    const stale = ticket();
    const account = getAccountNamespace();
    const fast = !!choice.fast && choice.engine === "claude" && choice.model === "opus";
    const attached = attach?.items.length ? attach : null;
    const genModel = readDefaults().gen_model; // 칸 설정 '먼저 쓸 생성 모델'
    // 캔버스 씬은 이 창에 그 보드가 실제로 붙어 있을 때만 싣는다 — 보내기 직전에 본다(손잡이가 바뀌어도 다시 그려지지 않으므로, 화면 동작 3-3b)
    const screen = contextRef.current;
    const host = screenRef.current;
    let ctx: AgentContext | Record<string, never> = screen;
    const full = screen as Partial<AgentContext>; // 빈 값('지금 화면' 칩을 뺌)이면 tab 이 없다
    if (host && typeof full.tab === "string" && full.scene && host.scene()?.sceneId !== full.scene.id) {
      const away: AgentContext = { ...(full as AgentContext), scene: undefined, scene_unavailable: "away" }; // undefined 는 보낼 때 빠진다
      ctx = away;
    }
    // 같은 요청인가 = 계정·대화·모델·깊이·빠른 모드·글·화면 정보·붙인 자료(와 그 공간)·먼저 쓸 생성 모델이 모두 같은가(허브는 같은 열쇠면 내용 비교 없이 그 차례를 돌려준다)
    const sourceId = !conversationId ? restoreSource?.source_conversation_id : undefined;
    const sig = JSON.stringify([conversationId, sourceId, choice.engine, choice.model, choice.effort, fast, body, ctx,
      attached && { workspace: { scope: attached.workspace.scope, id: attached.workspace.id ?? null }, items: attached.items }, genModel ?? null]);
    const retry = sourceId && pendingSend?.account === account && pendingSend.sourceId === sourceId ? pendingSend : null;
    if (retry && (!session?.identity_key || retry.identity !== session.identity_key)) {
      busy.current = false;
      setSending(false);
      removeRestoreSource();
      pendingSend = null;
      setError(ACCOUNT_CHANGED_MESSAGE);
      return false;
    }
    const adopt = !!retry && (retry.mixed || retry.sig !== sig);
    const key = retry?.key ?? (pendingSend?.account === account && pendingSend.sig === sig ? pendingSend.key : crypto.randomUUID());
    // 편집본과 늦게 도착한 원문도 같은 key로 선점한다. 어느 글이 접수됐는지는 저장된 대화로 확인한다.
    pendingSend = retry && adopt ? { ...retry, mixed: true } : { account, sig, key, sourceId, identity: session?.identity_key };
    const rememberedAtSend = remembered();
    try {
      const r = await agentChatApi.startTurn({
        idempotency_key: key,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(sourceId ? { source_conversation_id: sourceId } : {}),
        engine: choice.engine, model: choice.model, effort: choice.effort, fast,
        text: body, context: ctx,
        ...(attached ? { attachments: attached.items, attach_workspace: attached.workspace } : {}),
        ...(attached?.images?.length ? { images: attached.images } : {}),
        ...(genModel ? { gen_model: genModel } : {}),
        // 화면 정보를 뺀 차례('지금 화면' 칩을 끔)는 실행 창 번호도 싣지 않는다 — 화면 동작 불가(설계 3-1, 독립 리뷰 P2)
        ...(screenTab.current && typeof full.tab === "string" ? { screen_tab: screenTab.current } : {}),
      });
      if (stale()) {
        // 칸을 닫는 등 화면이 바뀐 뒤 온 접수 답 — 허브는 받아들였다. 같은 계정이고 그사이 사람이 다른 대화를 고르지 않았으면
        // 다음에 열 때 그 대화로 붙게 남긴다(더 최근 선택을 덮지 않게). 열쇠 기록은 남겨 둔다(같은 요청 재전송 = 같은 차례)
        if (getAccountNamespace() === account && remembered() === rememberedAtSend) remember(r.conversation_id);
        return false;
      }
      if (adopt) {
        busy.current = false;
        const adopted = await openConversation(r.conversation_id);
        if (adopted) {
          if (pendingSend?.key === key) pendingSend = null;
          setNotice("접수된 대화를 불러왔습니다. 작성 내용은 남겨 두었습니다.");
        } else if (adopted === false) {
          setRestoreSource(restoreSource); // 조회 실패 때도 같은 참고·key로만 접수를 회수한다.
        }
        return false;
      }
      if (pendingSend?.key === key) pendingSend = null; // 받아들인 답을 화면에 붙였다
      setRestoreSource(null);
      setMessages((m) => [...m, { kind: "user", id: `${r.turn_id}:user`, text: body, ...(attached ? { attachments: attached.items } : {}) }]);
      setReportedModel(null);
      setCheckingVersion(false);
      setConversationId(r.conversation_id);
      currentId.current = r.conversation_id; // 다시 그리기 전에 끝남이 와도 읽음이 이 대화로 가게
      remember(r.conversation_id);
      setTurn({ id: r.turn_id, status: r.status });
      sentTurns.current.add(r.turn_id); // 이 마운트가 직접 보낸 차례 — 그 화면 동작만 실행한다
      void follow(r.turn_id, 0, choice.engine === "claude" ? choice.model : undefined);
      return true;
    } catch (e) {
      if (stale()) return false;
      busy.current = false;
      if (choice.engine === "codex" && isHttpStatus(e, 422)) void recheck();
      if (isHttpStatus(e, 404) && sourceId) {
        setRestoreSource(null);
        setNotice("참고 기록을 찾을 수 없어요 — 작성한 말은 남겨 두었어요");
        return false;
      }
      if (isHttpStatus(e, 404) && conversationId) { // 다른 창에서 지워진 대화 — 비우고 새 대화로 보내게 안내
        forget(conversationId);
        setNotice("이 대화는 지워졌어요 — 새 대화로 다시 보내 주세요");
        return false;
      }
      if (isHttpStatus(e, 409) && conversationId && current?.fork_state) { // 시작 전 포크가 거절됨 — 안내·잠금을 새 상태로
        const id = conversationId;
        agentChatApi.conversation(id).then((r) => { if (!stale() && currentId.current === id) setCurrent(r.conversation); }, () => {});
      }
      fail(e);
      return false;
    } finally {
      if (!stale()) setSending(false);
    }
  }, [choice, conversationId, current, restoreSource, removeRestoreSource, session, openConversation, fail, follow, forget, recheck]);

  const cancel = useCallback(async () => {
    if (!turn || TERMINAL_TURN.has(turn.status)) return;
    const stale = ticket();
    try {
      sentTurns.current.delete(turn.id);
      const r = await agentChatApi.cancel(turn.id);
      if (!stale()) setTurn((cur) => (cur?.id === turn.id && !TERMINAL_TURN.has(cur.status) ? { id: turn.id, status: r.status } : cur));
    } catch (e) {
      if (!stale()) fail(e);
    }
  }, [turn, fail]);

  // 실행 응답은 계획(제목·프롬프트)을 바꾸지 않는다 — 진행은 스냅샷 규칙으로만(늦은 응답이 새 상태를 못 되돌림, 설계 A2-3)
  const setExec = (planId: string, exec: PlanMessage["exec"], response?: AgentPlan & { snapshot?: AgentPlanSnapshot }) =>
    setMessages((list) => list.map((m) => {
      if (m.kind !== "plan" || m.plan.plan_id !== planId) return m;
      const next = { ...m, exec };
      if (!response) return next;
      return response.snapshot ? applyPlanSnapshot(next, response.snapshot) : fillPlanProgress(next, response);
    }));

  // 계획 카드가 새로 보이면 견적을 한 번 묻는다(무료 조회). 실패해도 카드·실행은 그대로 — '확인하지 못했어요'로 보인다.
  useEffect(() => {
    for (const m of messages) {
      // 포크 전 계획(plan.forked)은 묻지 않는다 — 이 대화에서 실행·견적할 수 없다(포크 설계 2-4)
      if (m.kind !== "plan" || m.plan.forked || m.plan.restored_reference || m.estimate || estimating.current.has(m.plan.plan_id)) continue;
      const planId = m.plan.plan_id;
      const conversation = currentId.current;
      if (!conversation) continue; // 대화 id 를 받은 뒤에 묻는다(허브가 계획을 만든 대화와 대조)
      estimating.current.add(planId);
      const stale = ticket();
      const put = (credits: number | null) => {
        if (stale()) return;
        setMessages((list) => list.map((x) => (x.kind === "plan" && x.plan.plan_id === planId ? { ...x, estimate: { credits } } : x)));
      };
      agentChatApi.estimatePlan(planId, conversation).then((r) => put(typeof r.total_credits === "number" ? r.total_credits : null), () => put(null));
    }
    // ticket 은 매번 새로 만드는 표라 넣지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, conversationId]);

  /** [실행] — 사람만 누른다. 허브의 앱 입구가 계획을 다시 읽어 확인한 뒤 낸다(두 번 눌러도 한 번만 나간다 — 허브의 선점).
   *  지금 대화 id 는 누르는 순간의 참조로(닫힌 콜백의 옛 id 가 아니라 — 포크 설계 Codex 2차 P2). */
  const executePlan = useCallback(async (planId: string) => {
    const conversation = currentId.current;
    if (executing.current.has(planId) || !conversation) return;
    if (messagesRef.current.some((m) => m.kind === "plan" && m.plan.plan_id === planId && m.plan.restored_reference)) return;
    executing.current.add(planId);
    setExec(planId, { state: "running" });
    const stale = ticket();
    try {
      const plan = await agentChatApi.executePlan(planId, conversation);
      if (stale()) return;
      // 200 이어도 접수됐다는 뜻은 아니다 — submitted 만 '보냈어요', attention(거절·접수 불명확)은 따로 알린다
      if (plan.status === "submitted") setExec(planId, { state: "done" }, plan);
      else setExec(planId, { state: "failed", message: plan.status === "attention"
        ? "일부 항목을 접수하지 못했거나 접수 여부를 확인하지 못했어요 — 다시 누르지 말고 라이브러리에서 확인하세요"
        : `실행 상태를 확인하지 못했어요(${plan.status ?? "알 수 없음"}) — 라이브러리에서 확인하세요` }, plan);
    } catch (e) {
      if (stale()) return;
      executing.current.delete(planId);
      if (e instanceof AccountChangedError) fail(e);
      else setExec(planId, { state: "failed", message: errorDetail(e) });
    }
  }, [fail]);

  const loadConversations = useCallback(async () => {
    const stale = ticket();
    const sentAt = changeSeq.current;
    try {
      const r = await agentChatApi.conversations();
      if (!stale()) {
        // 지운 뒤에 보낸 조회에 그 대화가 있으면 허브에 있다는 뜻 — 지움 표시를 푼다(다시 나온 줄의 응답을 putSummary 가 버리지 않게)
        for (const c of r.conversations) {
          const change = changedAt.current.get(c.id);
          if (change?.deleted && change.seq <= sentAt) changedAt.current.set(c.id, { seq: change.seq, deleted: false });
          if (c.id === currentId.current) {
            const summary = change && change.seq > sentAt ? mergeSummary(c, change.summary ?? c) : mergeSummary(change?.summary, c);
            changedAt.current.set(c.id, { seq: change?.seq ?? sentAt, deleted: false, summary });
            setCurrent((before) => mergeSummary(before, summary));
          }
        }
        // 보낸 뒤 이 창에서 바꾼 줄 — 지운 줄은 빼고, 고친 줄은 지금 화면 값(목록에 없었으면 받은 요약)을 지킨다(늦게 온 옛 조회가 덮지 않게)
        setConversations((prev) => {
          const kept = new Map((prev ?? []).map((c) => [c.id, c]));
          const listed = new Set(r.conversations.map((c) => c.id));
          // 보낸 뒤 이 창에서 받은 요약 중 지우지 않았고 응답에 없는 줄(방금 만든 포크 등)은 맨 앞에 붙인다(포크 설계 2-4)
          const fresh = [...changedAt.current].flatMap(([id, change]) => (
            change.seq > sentAt && !change.deleted && change.summary && !listed.has(id) ? [kept.get(id) ?? change.summary] : []));
          return [...fresh, ...r.conversations.flatMap((c) => {
            const change = changedAt.current.get(c.id);
            if (!change || change.seq <= sentAt) return [mergeSummary(kept.get(c.id) ?? change?.summary, c)];
            if (change.deleted) return [];
            return [mergeSummary(c, kept.get(c.id) ?? change.summary ?? c)];
          })];
        });
        setTruncated(!!r.truncated);
      }
    } catch (e) {
      if (!stale()) fail(e);
    }
  }, [fail]);

  // ── 서랍 메뉴 동작(설계 2-1) — 허브가 돌려준 요약으로 목록 한 줄만 바꾼다 ──
  const patchConversation = useCallback(async (id: string, body: AgentConversationPatch): Promise<boolean> => {
    try {
      const r = await agentChatApi.patchConversation(id, body);
      putSummary(r.conversation);
      if (id === currentId.current && body.title !== undefined) setTitle(r.conversation.title);
      return true;
    } catch (e) {
      if (isHttpStatus(e, 404)) forget(id);
      else fail(e);
      return false;
    }
  }, [fail, forget]);

  /** 지우기 — 허브의 세션 파일 정리 결과를 돌려준다(실패면 null). 다른 창에도 알린다. */
  const removeConversation = useCallback(async (id: string): Promise<AgentSessionFileResult | null> => {
    if (appInFlight.current === id || appUnverified.current.has(id) || changedAt.current.get(id)?.summary?.app_handoff) return null;
    try {
      const r = await agentChatApi.deleteConversation(id);
      forget(id);
      saveJSON(STORAGE_KEYS.agentPanelDeleted, { account: getAccountNamespace(), id, at: Date.now() });
      return r.session_file;
    } catch (e) {
      if (isHttpStatus(e, 404)) {
        forget(id);
        return "none";
      }
      fail(e);
      return null;
    }
  }, [fail, forget]);

  /** 포크(docs/status/MVAgent_포크_2026-11-12.md 2-4) — 원래 대화마다 요청 번호 하나(응답을 잃고 다시 눌러도 같은 포크), 누르는 중엔
   *  다시 못 누름. 받은 요약을 목록 맨 위에 넣고 '이 창에서 바꾼 줄'로 남긴다. 계정이 바뀌면 버리고, 그사이 화면이 바뀌었으면
   *  (다른 대화·새 대화) 목록에만 넣는다. 돌려주는 것 = 연 포크 id(못 열었으면 null). */
  const forkRequests = useRef(new Map<string, string>());
  const forkingNow = useRef(false); // 같은 렌더에서 두 번 불려도 하나만 — 상태(forking)는 다음 렌더에야 바뀐다(포크 독립 리뷰 P2)
  const [forking, setForking] = useState(false);
  const forkConversation = useCallback(async (sourceId: string): Promise<string | null> => {
    if (forkingNow.current || busy.current || appInFlight.current === sourceId || appUnverified.current.has(sourceId)
      || changedAt.current.get(sourceId)?.summary?.app_handoff) return null;
    forkingNow.current = true;
    const requestId = forkRequests.current.get(sourceId) ?? crypto.randomUUID();
    forkRequests.current.set(sourceId, requestId);
    setForking(true);
    const account = getAccountNamespace();
    const stale = ticket();
    try {
      const r = await agentChatApi.forkConversation(sourceId, requestId);
      forkRequests.current.delete(sourceId);
      if (getAccountNamespace() !== account) return null;
      touch(r.conversation.id, { summary: r.conversation });
      setConversations((list) => (list ? [r.conversation, ...list.filter((c) => c.id !== r.conversation.id)] : [r.conversation]));
      if (stale()) return null; // 그사이 다른 대화를 열었거나 새 대화를 시작했다 — 자동으로 열지 않는다
      await openConversation(r.conversation.id);
      return r.conversation.id;
    } catch (e) {
      if (isHttpStatus(e, 400, 404, 409, 413, 422)) forkRequests.current.delete(sourceId); // 허브가 거절 — 다음엔 새 번호
      if (getAccountNamespace() === account) setError(errorDetail(e));
      return null;
    } finally {
      forkingNow.current = false;
      setForking(false);
    }
    // ticket·touch 는 매번 새로 만드는 표·함수라 넣지 않는다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openConversation]);

  const claudeApp = useCallback(async (target: AgentConversationSummary, action: "open" | "bring-back", unlockOnly = false) => {
    if (busy.current || forkingNow.current || appInFlight.current || target.app_revision === undefined) return;
    const known = mergeSummary(target, changedAt.current.get(target.id)?.summary ?? target);
    if (action === "bring-back" && !known.app_handoff) return;
    const stale = ticket();
    const key = JSON.stringify([getAccountNamespace(), session?.identity_key, target.id, action, unlockOnly]);
    const pending = appRequests.current.get(key);
    const request = pending && pending.expected_revision === known.app_revision && pending.handoff_id === known.app_handoff?.id
      ? pending : { request_id: crypto.randomUUID(), expected_revision: known.app_revision!,
      ...(known.app_handoff ? { handoff_id: known.app_handoff.id } : {}), ...(action === "bring-back" ? { unlock_only: unlockOnly } : {}) };
    appRequests.current.set(key, request);
    appInFlight.current = target.id;
    snapshotSeq.current += 1; // 작업 전에 시작한 복귀 조회가 새 잠금을 덮지 않는다.
    setAppBusy({ id: target.id, action });
    setAppError(null);
    setNotice(null);
    try {
      const result = await agentChatApi.claudeApp(target.id, action, request);
      appRequests.current.delete(key);
      if (stale()) return;
      putSummary({ ...known, ...result, ...(result.app_handoff ? { can_open_app: false, open_app_block: "in_claude_app", can_fork: false } : {}) });
      if (currentId.current === target.id) {
        const loaded = await openConversation(target.id, true);
        if (stale()) return;
        if (!loaded) {
          appUnverified.current.add(target.id);
          setAppError({ id: target.id, canUnlock: false, needsRead: true, message: "작업 결과를 화면에 다시 읽지 못했어요. 상태를 다시 확인해 주세요" });
          return;
        }
      }
      if (result.open_failed) {
        const message = ({ job: "Windows 실행 격리를 확인하지 못해 앱을 열지 않았어요",
          launch: "Claude 앱 열기 작업을 시작하지 못했어요", identify: "열기 작업을 확인하지 못해 앱을 열지 않았어요" })[result.open_failed];
        if (currentId.current === target.id) setAppError({ id: target.id, canUnlock: false, message });
        else setNotice(message);
      }
      else if (action === "bring-back") setNotice(unlockOnly
        ? "앱에서 쓴 내용은 화면에 반영되지 않았어요. 이어질 문맥은 Claude 세션 상태에 따릅니다"
        : result.imported ? `Claude 앱에서 쓴 말 ${result.imported}개를 가져왔어요` : "새로 쓴 말이 없어요");
    } catch (e) {
      if (e instanceof ClaudeAppError && e.status < 500) appRequests.current.delete(key);
      if (stale()) return;
      if (e instanceof AccountChangedError) return fail(e);
      const loaded = currentId.current === target.id ? await openConversation(target.id, true) : true;
      if (stale()) return;
      if (!loaded) appUnverified.current.add(target.id);
      const launcherUncertain = e instanceof ClaudeAppError && e.code === "launcher_uncertain";
      const message = e instanceof ClaudeAppError ? e.message : "Claude 앱 작업 결과를 확인하지 못했어요. 상태를 확인한 뒤 다시 시도해 주세요";
      if (currentId.current === target.id) setAppError({ id: target.id, canUnlock: action === "bring-back" && !launcherUncertain, needsRead: !loaded || launcherUncertain, message });
      else setNotice(message);
    } finally {
      appInFlight.current = null;
      if (mounted.current) setAppBusy(null);
    }
    // ticket·putSummary 는 요청 때의 계정·대화와 최신 표를 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.identity_key, openConversation, fail]);

  /** 옆 칸의 '새 창에서 열기' — 새 창이 받을 요청을 적는다(창을 여는 것은 부르는 쪽의 onPopOut). */
  const requestOpenInWindow = useCallback((id: string) => {
    if (!session?.identity_key) return false;
    saveJSON(STORAGE_KEYS.agentPanelOpenRequest,
      { account: getAccountNamespace(), identity: session.identity_key, id, nonce: crypto.randomUUID(), at: Date.now() });
    return true;
  }, [session]);

  // 다른 창 알림 — 지운 대화는 비우고, 새 창은 열기 요청을 받는다
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.agentPanelDeleted) {
        const gone = loadJSON<{ account?: string; id?: string }>(STORAGE_KEYS.agentPanelDeleted);
        if (!gone || gone.account !== getAccountNamespace() || typeof gone.id !== "string") return;
        const watching = currentId.current === gone.id || loadingId.current === gone.id;
        forget(gone.id);
        if (watching) setNotice("이 대화는 다른 창에서 지워졌어요");
      } else if (event.key === STORAGE_KEYS.agentPanelOpenRequest) {
        takeOpenRequest(readOpenRequest(), session?.identity_key, false);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [forget, takeOpenRequest, session]);

  // 숨은 창에서 받은 끝남 — 다시 보이면 그 번호로 읽음(지금 보는 대화일 때만)
  useEffect(() => {
    const onVisible = () => {
      const pending = pendingRead.current;
      if (pending && visible() && pending.id === currentId.current) markRead(pending.id, pending.rev);
      if (visible() && currentId.current && !appInFlight.current) void openConversation(currentId.current, true);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", onVisible); };
  }, [markRead, openConversation]);

  // 바쁠 때 온 새 창 열기 요청 — 풀리면 연다
  useEffect(() => {
    if (sending || (turn && !TERMINAL_TURN.has(turn.status)) || busy.current || !pendingOpen.current) return;
    const req = pendingOpen.current;
    pendingOpen.current = null;
    void openConversation(req.id);
  }, [sending, turn, openConversation]);

  const running = !!turn && !TERMINAL_TURN.has(turn.status);
  const claudeEngine = session?.engines.find((e) => e.id === "claude");
  const claudeState = claude?.state ?? claudeEngine?.state ?? null;
  return {
    session, choice, choose, conversationId, title, current, messages, turn, running, sending, error, usage, actualModel, checkingVersion,
    external: { results: externalResults, busy: externalBusy, recheck: recheckExternal },
    claudeApp, appBusy, appError,
    codex: { busy: codexBusy, error: codexError, setEnabled: setCodexEnabled, login: codexLogin, connect: loginCodex,
      recheck: () => {
        if (codexLogin?.state === "manual") codexLoginRequest.current = { id: codexLogin.id, account: getAccountNamespace() };
        return checkConnections();
      }, stopWaiting: () => { codexLoginRequest.current = null; setCodexLogin(null); } },
    restoreReference, restoreSource, newFromRestored, removeRestoreSource,
    conversations, loadConversations, openConversation, newConversation, send, cancel, executePlan, forkConversation, forking, undoAction,
    truncated, notice, dismissNotice: () => setNotice(null), patchConversation, removeConversation, requestOpenInWindow,
    // Claude 연결 — 허브가 연결 경로를 알 때만 안내(옛 허브는 엔진 사유만)
    connect: {
      supported: connectSupported && !!claudeEngine,
      state: claudeState,
      version: claude?.version ?? claudeEngine?.version ?? null,
      allowed: !!claudeEngine?.available,
      loginWindowEnabled: !!claude?.login_window_enabled,
      install: claude?.install ?? null,
      installs, installEngine,
      waiting, connecting, connectError, note: loginNote, connected,
      recheck, connect, stopWaiting, dismissConnected: () => setConnected(null),
    },
  };
}
