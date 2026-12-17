// MV Agent 옆 칸의 허브 입구(docs/status/AskAgent_옆칸_설계_2026-11-09.md 3-1·10절).
//  패널 비밀값은 이 모듈의 메모리에만 둔다(저장소·주소에 남기지 않는다). 모든 요청에 기대 계정(X-MVHub-Expect-Account)을 싣고,
//  /session 밖의 요청에는 비밀값(X-MVHub-Panel)도 싣는다.
//  401 + `X-MVHub-Panel-Error: session`(허브가 다시 켜져 표가 사라짐) → /session 을 다시 받아 **그 요청을 시작할 때의 계정과 같을 때만**
//  한 번 다시 보낸다. 다르면(그사이 계정이 바뀜) 보내지 않고 AccountChangedError. 허브가 `X-MVHub-Panel-Error: account`(403·409)로 거절해도 같다.
//  jsonFetch 는 401 을 받으면 응답 머리를 보기 전에 로그인 만료 처리(throwHttpError)를 해 버려 패널 표 401 을 가를 수 없다 — 같은 부품
//  (authFormHeaders·throwHttpError)으로 직접 보낸다. 패널 표 401 은 로그인 만료 처리에 닿지 않고, 그 밖의 오류는 앱 공통 처리 그대로다.
import { getAccountNamespace } from "./accountScope";
import { authFormHeaders, jsonBody, throwHttpError } from "./http";
import { EXPECT_ACCOUNT_HEADER } from "./hubFeatures";
import { mcpTabId } from "./mcpTab";

export interface AgentLinkResult {
  client: string;
  status: string;
  access?: string;
  id?: string;
}

export function mcpAccessMessage(result: AgentLinkResult): string {
  if (result.status === "off") return "해제됨";
  if (result.status === "reconnect") return "다시 연결 필요";
  if (result.access === "conflict") return "허용 확인 필요(충돌)";
  if (result.access === "failed" || result.status === "error") return "허용 설정 확인 실패";
  if (result.status === "manual" || result.status === "skipped" || result.access === "manual" || result.access === "missing") return "수동 등록 필요";
  if (result.status === "limited" || result.access === "limited") return "제한된 연결";
  return result.status === "configured" && ["allowed", "present"].includes(result.access ?? "") ? "등록·허용 설정 완료" : "허용 설정 확인 실패";
}

const BASE = "/api/agent-chat";
export const PANEL_HEADER = "X-MVHub-Panel";
export const PANEL_ERROR_HEADER = "X-MVHub-Panel-Error";
export const ACCOUNT_CHANGED_MESSAGE = "계정이 바뀌었어요";

export class AccountChangedError extends Error {
  name = "AccountChangedError";
}

export type AgentEngineId = "claude" | "codex";
/** 이 PC 의 Claude 상태(허브 판정 — 첫 연결 설계 3절). 대화 허용 = ready·subscription_unknown(허브·화면 공통). */
export type ClaudeState =
  | "not_installed" | "outdated" | "unknown" | "window_record" | "not_logged_in" | "not_subscription" | "no_plan"
  | "login_window" | "subscription_unknown" | "ready";
export const CLAUDE_CHAT_OK: ReadonlySet<string> = new Set(["ready", "subscription_unknown"]);
export interface AgentEngine {
  id: AgentEngineId;
  available: boolean;
  enabled?: boolean; // Codex: 이 PC의 판·격리 정책에 맞는 활성화 표식
  version?: string | null;
  reason?: string | null; // 못 쓰는 까닭(예: Codex '점검 필요')
  state?: ClaudeState; // Claude 만
  subscription?: string | null; // 알려진 유료 종류의 표시 이름(Max 등) — ready 일 때만
  models: { id: string; label: string }[];
  efforts: string[];
  installed?: boolean;
  install?: ClaudeInstall | null;
  install_blocked?: string | null;
}
/** MV Hub 실행기의 Claude Code 공식 설치(허브가 표식을 읽어 준다 — docs/status/MVAgent_ClaudeCode업데이트_2026-11-10.md 2-v3-1b).
 *  running = 설치 중(20분 안) · failed = 마지막 설치 실패 · skipped = 건너뜀(reason: elevated·not_interactive·service_account·token_unknown). */
export interface ClaudeInstall { id?: string; state: "running" | "failed" | "skipped" | "ok"; at: number; reason: string | null }
export interface CodexLogin { id: string; state: "running" | "failed" | "ok" | "manual" | "not_subscription"; reason: string | null; ports_busy?: boolean }
export interface ClaudeStatus {
  state: ClaudeState;
  version: string | null;
  subscription: string | null;
  login_window: boolean; // 이 PC 에 로그인 창이 열려 있나
  login_window_enabled: boolean; // 허브 스위치 — 꺼져 있으면 [Claude 연결] 대신 터미널 안내
  install?: ClaudeInstall | null; // 옛 허브는 없음
  engines: AgentEngine[];
}
/** 서랍 아래 줄 — method = 허브가 고른 실행 파일의 설치 방식(판과 같은 파일). 옛 허브는 method 없음. */
export interface ClaudeVersionInfo {
  current: string | null;
  latest: string | null;
  newer: boolean;
  method?: "official" | "npm" | "other" | "none";
}
/** [Claude 연결] 거절 코드(X-MVHub-Claude-Error) — disabled·unsupported·breakaway_denied 는 터미널 안내, 문구는 본문 detail 그대로. */
export class ClaudeLoginError extends Error {
  name = "ClaudeLoginError";
  constructor(public code: string, message: string) {
    super(message);
  }
}
export interface AgentSession {
  secret: string;
  account_email: string;
  identity_key: string; // 계정·허브·DB 를 묶은 표식 — 표를 다시 받을 때 이것이 같아야 같은 요청을 다시 보낸다
  engines: AgentEngine[];
}
export type AgentTurnStatus = "running" | "cancelling" | "cancelled" | "done" | "failed" | "interrupted";
export type AgentReferenceStatus = "available" | "missing" | "unchecked";
export interface AgentRestoredPlan {
  plan_id: string;
  status: AgentReferenceStatus;
  generations: { id: string; status: AgentReferenceStatus }[];
}
export interface AgentRestoreReference {
  source_conversation_id: string;
  turns: { you: string; answer: string }[];
  included_turns: number;
  earlier_turns: number;
  truncated: boolean;
  note: string;
}
export interface AgentPlan {
  plan_id: string;
  title?: string | null;
  status?: string | null;
  // 카드(plan 사건)는 model·prompt·보이기용 설정(비율·해상도·길이), 실행 응답은 state·generation_id 도 싣는다
  items?: { model?: string | null; prompt?: string | null; params?: Record<string, string | number> | null;
    state?: string | null; generation_id?: string | null }[];
  workspace?: unknown;
  forked?: boolean; // 포크로 복사한 카드 — 이 대화에서 실행·견적하지 않는다(docs/status/MVAgent_포크_2026-11-12.md 2-4)
  restored_reference?: AgentRestoredPlan;
}
/** 계획 항목 하나의 상태 — 허브가 새로 읽은 값. generation_status 가 없으면 '확인 못 함'(앞 값 보존), missing = 결과 없음. */
export interface AgentPlanItemState {
  index: number;
  state?: string | null;
  generation_id?: string | null;
  generation_status?: string | null;
}
/** 허브가 새로 읽은 계획 스냅샷(앱 동작 도구 설계 A2-3) — observed_at = 허브가 매긴 엄격히 늘어나는 번호(10진 글자, BigInt 로 비교). */
export interface AgentPlanSnapshot {
  plan_id: string;
  plan_status?: string | null;
  observed_at: string;
  items: AgentPlanItemState[];
}
export type AgentEvent = { seq: number } & (
  | { kind: "actual_model"; model: string }
  | { kind: "probe"; checking: boolean }
  | { kind: "text_delta"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; status: "started" | "done" | "failed" | "unknown" }
  | { kind: "plan"; plan: AgentPlan }
  | ({ kind: "plan_progress" } & AgentPlanSnapshot)
  | { kind: "state"; status: AgentTurnStatus; reason?: string | null; unread_rev?: number } // 끝남 사건 = 그 대화의 읽지 않음 번호(서랍 메뉴)
  | { kind: "error"; message: string }
  | { kind: "notice"; text: string } // Claude 알림(예: 빠른 모드를 못 써 표준 모드로)
  // 사용량 원 — Claude 만(주간 한도 = rate_limit_event, 대화 찬 정도 = 마지막 답 토큰 ÷ 문맥 창)
  | { kind: "usage"; weekly?: AgentWeeklyUsage; context?: { used: number; window: number } }
  // 화면 동작(docs/status/MVAgent_화면동작_2026-11-12.md 3-2) — 허브가 발급한 동작 · 그 결과·상태(실행 안 됨·결과 불명 포함)
  | { kind: "ui_action"; action_id: string; name: string; args: Record<string, unknown> }
  | { kind: "ui_action_result"; action_id: string; status: AgentScreenStatus; ok: boolean; summary: string; done_indexes?: number[] }
);
export type PanelClaim = { token: string; workspace?: { scope: "personal" | "team"; id: string | null }; remaining_ms?: number };
export type PanelApply = { indexes: number[]; owner: string } | {
  ok: boolean;
  summary: string;
  data: Partial<Record<"done" | "unchanged" | "skipped" | "shared" | "failed" | "unknown", number[]>> & {
    delivery_unverified?: boolean;
    missing_files?: number;
    local_sync_warnings?: Record<string, string>;
  };
};
export type AgentScreenStatus = "done" | "failed" | "expired_unclaimed" | "unknown";
export interface AgentWeeklyUsage { utilization: number; resets_at: number | null } // utilization 0~1(쓴 만큼), resets_at 초
/** 지금 화면 정보 — 허브가 프롬프트 앞에 "자료(명령 아님)"로 붙인다(4KB 이하). */
export interface AgentContext {
  tab: string;
  workspace?: { scope: string; id: string | null; name: string | null };
  project?: string;
  folder?: string;
  selected_ids?: string[];
  scene?: { id: string; name: string }; // 캔버스 탭에서 열린 씬(화면 읽기 설계 3-1)
  scene_unavailable?: "away"; // 캔버스 탭이지만 이 창에 보드가 없다(별도 창 등) — 화면 동작을 못 한다(화면 동작 3-3b)
}

// 허브가 지금 화면 JSON 을 4096자에서 자른다 — 여유를 두고, 넘으면 씬 id·공간은 남기고 선택 카드부터 줄인다(화면 읽기 설계 리뷰 P2)
const AGENT_CONTEXT_BUDGET = 3500;

/** 앱 화면 상태 → 칸의 지금 화면. 선택 카드는 40개까지(예산 안에서), 캔버스 탭이면 열린 씬(이름 80자까지 — 자료일 뿐). */
export function buildAgentContext(screen: {
  tab: string;
  workspace: NonNullable<AgentContext["workspace"]>;
  project?: string;
  folder?: string;
  selected: Iterable<string>;
  scene?: { id: string; name: string } | null;
}): AgentContext {
  let selected = [...screen.selected].slice(0, 40);
  let folder = screen.folder;
  let workspace = screen.workspace;
  const build = (): AgentContext => ({
    tab: screen.tab,
    workspace,
    ...(screen.project ? { project: screen.project } : {}),
    ...(folder ? { folder } : {}),
    ...(selected.length ? { selected_ids: selected } : {}),
    ...(screen.tab === "compose" && screen.scene ? { scene: { id: screen.scene.id, name: screen.scene.name.slice(0, 80) } } : {}),
  });
  let context = build();
  while (selected.length && JSON.stringify(context).length > AGENT_CONTEXT_BUDGET) {
    selected = selected.slice(0, -1);
    context = build();
  }
  if (JSON.stringify(context).length > AGENT_CONTEXT_BUDGET) {
    // 선택을 다 빼도 넘으면(아주 긴 폴더·공간 이름) 표시용 글을 줄인다 — 폴더는 끝 300자, 공간 이름은 80자(id 는 그대로)
    folder = folder?.slice(-300);
    workspace = { ...workspace, name: workspace.name?.slice(0, 80) ?? null };
    context = build();
  }
  return context;
}
export interface AgentAppHandoff { id: string; at: string; state: "opening" | "handed" | "uncertain" }
export interface AgentAppRequest { request_id: string; expected_revision: number; handoff_id?: string; unlock_only?: boolean }
export interface AgentAppResult {
  app_handoff: AgentAppHandoff | null;
  app_revision: number;
  app_opened_at: string | null;
  imported?: number;
  open_failed?: "job" | "launch" | "identify";
  resumable?: boolean;
}
export const CLAUDE_APP_REASON: Record<string, string> = {
  codex: "Codex 대화는 Claude 앱에서 열 수 없어요", custom_config_dir: "Claude 설정 폴더를 바꾼 PC 라 열 수 없어요",
  old_cli: "Claude Code를 업데이트해 주세요", outdated: "Claude Code를 업데이트해 주세요",
  platform: "이 PC에서는 Claude 앱 열기를 지원하지 않아요", unsupported: "이 PC에서는 Claude 앱 열기를 지원하지 않아요",
  no_session: "먼저 한 번 대화해 주세요", restored: "복원한 기록은 Claude 앱에서 열 수 없어요",
  forked_unstarted: "포크한 대화에 먼저 한 번 말해 주세요", not_resumable: "이어 갈 수 없는 대화예요",
  in_claude_app: "Claude 앱에서 쓰는 중이에요", turn_active: "답이 끝난 뒤 열 수 있어요", fork_running: "포크가 끝난 뒤 열 수 있어요",
  desktop_missing: "Claude 데스크톱 앱이 없어요", desktop_unknown: "Claude 데스크톱 설치를 확인하지 못했어요",
  not_installed: "Claude Code를 찾지 못했어요", not_subscription: "Claude 구독 로그인을 확인해 주세요",
  environment_changed: "원래 대화 환경을 확인하지 못했어요", read_failed: "기록을 확인하지 못해 가져오지 않았어요",
  anchor_changed: "원래 대화와 이어지는지 확인하지 못해 가져오지 않았어요", branched: "기록이 갈라져 가져오지 않았어요",
  file_changed: "기록이 바뀌고 있어요. 앱에서 대화를 마친 뒤 다시 가져오세요", file_missing: "대화 기록 파일을 찾지 못했어요",
  empty_file: "대화 기록이 비어 있어 가져오지 않았어요", too_large: "기록이 너무 커서 가져오지 않았어요",
  launcher_uncertain: "열기 작업이 끝났는지 확인하지 못했어요. 잠금을 유지합니다",
  title_write_failed: "앱 목록 제목을 쓰다 멈춰 기록이 상했을 수 있어요. 다시 열지 않고 잠금을 유지합니다",
  stale_handoff: "다른 창에서 상태가 바뀌었어요. 새 상태를 확인해 주세요", request_mismatch: "요청 상태가 달라졌어요. 다시 확인해 주세요",
};
export class ClaudeAppError extends Error {
  constructor(public code: string, public status: number) { super(CLAUDE_APP_REASON[code] ?? "Claude 앱 작업을 마치지 못했어요"); }
}

export interface AgentConversationSummary {
  id: string;
  title: string | null;
  engine: AgentEngineId;
  model: string;
  effort: string;
  updated_at: string;
  resumable: boolean;
  can_open_app?: boolean;
  open_app_block?: string | null;
  app_handoff?: AgentAppHandoff | null;
  app_revision?: number;
  app_opened_at?: string | null;
  restored_from?: string | null;
  project?: string | null; // 옮긴 프로젝트(없으면 대화를 시작한 화면의 프로젝트) — 서랍이 프로젝트별로 묶는다
  // 서랍 메뉴(docs/status/MVAgent_서랍메뉴_2026-11-12.md) — 옛 허브는 없음
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  unread_rev?: number; // 읽지 않음이 바뀔 때마다 오르는 번호 — 자동 읽음은 본 번호와 같을 때만 끈다
  // 포크(docs/status/MVAgent_포크_2026-11-12.md 2-4) — 옛 허브는 없음
  can_fork?: boolean;
  fork_block?: "codex" | "not_resumable" | "forked_unstarted" | "no_session" | "in_claude_app" | null;
  fork_state?: "ready" | "source_changed" | "source_gone" | null; // 아직 갈라지지 않은 포크만
}
export interface AgentConversationPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  seen_rev?: number; // unread:false 와 함께 — 있으면 조건부(자동 읽음), 없으면 사람이 고른 것
  project?: string | null; // null = 프로젝트 없음
}
// 삭제 결과 — 세션 파일을 지웠나(deleted) · 확인 못 해 남김(not_found) · 지우다 실패(failed) · Codex 기록은 남음 · 세션 없음
export type AgentSessionFileResult = "deleted" | "not_found" | "failed" | "codex_kept" | "none";
// 끌어다 넣기(docs/status/MVAgent_끌어다넣기_2026-11-12.md 2-2) — 정확한 식별자만. name 은 화면 표시용(허브도 정리만 함)
export type AgentAttachment =
  | { kind: "generation"; id: string; name?: string }
  | { kind: "asset"; project: string; path: string; name?: string }
  | { kind: "folder"; project_id: string; path: string; name?: string };
export interface AgentAttachWorkspace { scope: "personal" | "team"; id: string | null }
export interface AgentAttachments { workspace: AgentAttachWorkspace; items: AgentAttachment[] }
// 그림 넣기(docs/status/MVAgent_그림넣기_2026-11-16.md 3-2) — 그림 칩의 1024px 썸네일. index = 붙인 자료의 몇 번째(0부터). 허브는 저장하지 않는다
export interface AgentTurnImage { index: number; media_type: "image/jpeg" | "image/png" | "image/webp" | "image/gif"; data: string }
export interface AgentSendAttachments extends AgentAttachments { images?: AgentTurnImage[] }

export interface AgentTurnRecord {
  id: string;
  status: AgentTurnStatus;
  text: string;
  created_at: string;
  events: AgentEvent[];
  origin?: "claude_app";
  handoff_id?: string;
  imported_at?: string;
  unlock_only?: boolean;
  supplement?: boolean;
  omitted?: { characters?: number; images?: number; documents?: number; thinking?: number };
  attachments?: AgentAttachments | null; // 그 차례에 붙인 자료(없으면 null)
}
export interface AgentTurnRequest {
  idempotency_key: string;
  conversation_id?: string;
  source_conversation_id?: string;
  engine: AgentEngineId;
  model: string;
  effort: string;
  fast?: boolean; // 빠른 모드 — Opus 만(허브가 다시 검사), Claude 추가 사용 크레딧
  text: string;
  context: AgentContext | Record<string, never>; // 빈 값 = 입력칸의 '지금 화면' 칩을 뺐다(허브가 '어디인지 묻는다' 안내)
  attachments?: AgentAttachment[]; // 붙인 자료(최대 8) — 있으면 attach_workspace 도 함께
  attach_workspace?: AgentAttachWorkspace;
  images?: AgentTurnImage[]; // 붙인 그림 칩의 썸네일(보낼 때만 — 허브가 CLI 에 그림으로 넘기고 저장하지 않음)
  gen_model?: string; // 칸 설정 '먼저 쓸 생성 모델'(앱 모델 코드) — 허브가 프롬프트 한 줄로
  screen_tab?: string; // 옆 칸 마운트의 실행 창 번호 — 그 차례의 화면 동작을 이 마운트만 실행(허브 메모리에만, 화면 동작 3-1)
}

let session: AgentSession | null = null;
let issuing: Promise<AgentSession> | null = null;

// 같은 신원 = 계정·허브·DB 가 모두 같다(허브의 identity_key). 같은 계정이어도 DB 가 바뀌었으면 다시 보내지 않는다.
const sameIdentity = (a: AgentSession, b: AgentSession) => !!a.identity_key && a.identity_key === b.identity_key;
const isPanelSessionError = (res: Response) => res.status === 401 && res.headers.get(PANEL_ERROR_HEADER) === "session";

function send(path: string, init: RequestInit, expect: string, secret?: string): Promise<Response> {
  return fetch(BASE + path, {
    ...init,
    headers: { "Content-Type": "application/json", ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: expect, ...(secret ? { [PANEL_HEADER]: secret } : {}) },
  });
}

async function readJson<T>(res: Response, path: string): Promise<T> {
  if (res.status === 422 && /^\/(claude|codex)\/(install|login|enable)(\?|$)/.test(path)) {
    throw new Error("연결 요청을 확인하지 못했어요. 화면을 다시 열고 시도해 주세요");
  }
  if (!res.ok) await throwHttpError(res, BASE + path);
  return (await res.json()) as T;
}

/** 새 표를 받는다 — 칸을 열 때와 표가 사라졌을 때. 동시에 여럿이 받으려 하면 하나만 보낸다. */
export function openAgentSession(): Promise<AgentSession> {
  issuing ??= send("/session", { method: "POST" }, getAccountNamespace())
    .then((res) => readJson<AgentSession>(res, "/session"))
    .then((next) => (session = next))
    .finally(() => { issuing = null; });
  return issuing;
}

async function panelFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  return readJson<T>(await panelResponse(path, init), path);
}

async function panelResponse(path: string, init: RequestInit = {}): Promise<Response> {
  const expect = getAccountNamespace();
  const used = session ?? (await openAgentSession());
  let res = await send(path, init, expect, used.secret);
  if (isPanelSessionError(res)) {
    // 다른 요청이 그사이 새 표를 받았으면 그것으로, 아니면 새로 받는다. 신원은 이 요청을 시작할 때의 표와 비교한다.
    const fresh = session && session.secret !== used.secret ? session : await openAgentSession();
    if (!sameIdentity(fresh, used)) throw new AccountChangedError(ACCOUNT_CHANGED_MESSAGE);
    res = await send(path, init, expect, fresh.secret);
    // 한 번만 다시 보낸다. 또 표 401 이면 로그인 만료 처리(throwHttpError)에 넘기지 않는다
    if (isPanelSessionError(res)) throw new Error("Agent 연결을 다시 열지 못했어요 — 칸을 닫았다 다시 열어 주세요");
  }
  // 허브가 계정·허브·DB 가 다르다고 거절(403·409 + 표식) — 다시 보내지 않는다
  if (res.headers.get(PANEL_ERROR_HEADER) === "account") throw new AccountChangedError(ACCOUNT_CHANGED_MESSAGE);
  return res;
}

async function openClaudeLogin(): Promise<{ opened: boolean }> {
  const res = await panelResponse("/claude/login", { method: "POST" });
  const code = res.headers.get("X-MVHub-Claude-Error");
  if (!res.ok && code) {
    const body = (await res.json().catch(() => ({}))) as { detail?: unknown };
    throw new ClaudeLoginError(code, typeof body.detail === "string" ? body.detail : "로그인 창을 열지 못했어요");
  }
  return readJson<{ opened: boolean }>(res, "/claude/login");
}

const id = (value: string) => encodeURIComponent(value);

async function claudeApp(conversationId: string, action: "open" | "bring-back", body: AgentAppRequest): Promise<AgentAppResult> {
  const path = `/conversations/${id(conversationId)}/claude-app/${action}`;
  const res = await panelResponse(path, { method: "POST", body: jsonBody(body) });
  if (!res.ok && [409, 413, 503].includes(res.status)) {
    const data = await res.json().catch(() => ({})) as { detail?: unknown };
    throw new ClaudeAppError(typeof data.detail === "string" ? data.detail : "unknown", res.status);
  }
  return readJson<AgentAppResult>(res, path);
}

export const agentChatApi = {
  agentLink: async (engine: AgentEngineId, identity: string): Promise<AgentLinkResult> => {
    const path = "/api/mcp/v2/app/agent-link";
    const res = await fetch(path, { method: "POST", headers: {
      "Content-Type": "application/json", ...authFormHeaders(),
      [EXPECT_ACCOUNT_HEADER]: getAccountNamespace(), "X-MVHub-Tab": mcpTabId(),
    }, body: jsonBody({ engines: [engine], identity_key: identity }) });
    if (!res.ok) await throwHttpError(res, path);
    const result = await res.json() as { clients: AgentLinkResult[] };
    const found = result.clients.find((item) => item.client === engine);
    if (!found) throw new Error("바깥 연결을 확인하지 못했어요");
    return found;
  },
  claudeApp,
  session: openAgentSession,
  setCodexEnabled: (enabled: boolean, chainId?: string) => panelFetch<{ engines: AgentEngine[] }>(
    `/codex/${enabled ? "enable" : "disable"}${chainId ? `?chain_id=${encodeURIComponent(chainId)}` : ""}`, { method: "POST" }),
  install: (engine: AgentEngineId) => panelFetch<ClaudeInstall>(`/${engine}/install`, { method: "POST" }),
  installStatus: (engine: AgentEngineId) => panelFetch<{ install: ClaudeInstall | null; blocked: string | null }>(`/${engine}/install`),
  openCodexLogin: (chainId?: string, reconnect = false) => panelFetch<CodexLogin>(`/codex/login${chainId ? `?chain_id=${encodeURIComponent(chainId)}` : ""}`, { method: "POST", body: jsonBody({ reconnect }) }),
  codexLoginStatus: (chainId: string) => panelFetch<CodexLogin>(`/codex/login?chain_id=${encodeURIComponent(chainId)}`),
  // truncated = 최근 500개만 실었다(서랍이 "최근 500개만 보여요")
  conversations: () => panelFetch<{ conversations: AgentConversationSummary[]; truncated?: boolean }>("/conversations"),
  patchConversation: (conversationId: string, body: AgentConversationPatch) =>
    panelFetch<{ conversation: AgentConversationSummary }>(`/conversations/${id(conversationId)}`, { method: "PATCH", body: jsonBody(body) }),
  deleteConversation: (conversationId: string) =>
    panelFetch<{ deleted: boolean; session_file: AgentSessionFileResult }>(`/conversations/${id(conversationId)}`, { method: "DELETE" }),
  // 서랍 아래 줄 — 지금 Claude Code 판·npm 최신 판·새 판 여부(못 읽으면 null)
  claudeVersion: () => panelFetch<ClaudeVersionInfo>("/claude/version"),
  // plans = 이 대화에 묶인 계획의 지금 상태(사건 다음에 읽음 — 조건 없이 넣고 기준이 된다). 옛 허브는 없음
  conversation: (conversationId: string) =>
    panelFetch<{ conversation: AgentConversationSummary; turns: AgentTurnRecord[]; plans?: AgentPlanSnapshot[];
      restore_reference?: AgentRestoreReference; references?: AgentRestoredPlan[] }>(
      `/conversations/${id(conversationId)}`),
  startTurn: (body: AgentTurnRequest) =>
    panelFetch<{ turn_id: string; conversation_id: string; status: AgentTurnStatus }>("/turns", { method: "POST", body: jsonBody(body) }),
  // 새 사건이 없고 진행 중이면 허브가 최대 25초 붙잡고 있다가 답한다(긴 기다림). 칸을 닫으면 signal 로 끊는다.
  //  shortcut: 브라우저 쪽 제한 시간은 두지 않는다(허브가 25초 안에 답한다) — 매달리는 일이 보이면 그때 더한다.
  events: (turnId: string, after: number, signal?: AbortSignal) =>
    // more = 끝난 차례라도 사건이 더 남았다(한 번에 다 못 받음) — 이어서 읽는다
    panelFetch<{ events: AgentEvent[]; status: AgentTurnStatus; last_seq: number; more?: boolean }>(`/turns/${id(turnId)}/events?after=${after}`, { signal }),
  cancel: (turnId: string) => panelFetch<{ status: AgentTurnStatus }>(`/turns/${id(turnId)}/cancel`, { method: "POST" }),
  // snapshot = 진행 사건과 같은 규칙으로 넣는 스냅샷(허브가 못 읽으면 없음 — 제출 결과는 그대로)
  // 실행·견적은 지금 보는 대화 id 를 싣는다 — 허브가 계획을 만든 대화와 대조(포크 카드로 원래 계획을 실행하지 않게)
  executePlan: (planId: string, conversationId: string) =>
    panelFetch<AgentPlan & { snapshot?: AgentPlanSnapshot }>(`/plans/${id(planId)}/execute`,
      { method: "POST", body: jsonBody({ conversation_id: conversationId }) }),
  // 화면 동작 실행 표(그 차례를 시작한 마운트만, 처음 한 번) · 실행 결과(기한 안·차례가 살아 있을 때만 받음)
  claimAction: (turnId: string, actionId: string, screenTab: string) =>
    panelFetch<PanelClaim>(`/turns/${id(turnId)}/actions/${id(actionId)}/claim`,
      { method: "POST", body: jsonBody({ screen_tab: screenTab }) }),
  applyAction: (turnId: string, actionId: string, token: string) =>
    panelFetch<PanelApply>(`/turns/${id(turnId)}/actions/${id(actionId)}/apply`, { method: "POST", body: jsonBody({ token }) }),
  reportAction: (turnId: string, actionId: string, body: { token: string; ok: boolean; summary: string; data: Record<string, unknown> }) =>
    panelFetch<{ accepted: boolean }>(`/turns/${id(turnId)}/actions/${id(actionId)}/result`, { method: "POST", body: jsonBody(body) }),
  forkConversation: (conversationId: string, requestId: string) =>
    panelFetch<{ conversation: AgentConversationSummary }>(`/conversations/${id(conversationId)}/fork`,
      { method: "POST", body: jsonBody({ request_id: requestId }) }),
  // 캐시 없이 지금 Claude 상태 + 새 엔진 목록(연결 안내 화면이 2초마다)
  claudeStatus: () => panelFetch<ClaudeStatus>("/claude"),
  openClaudeLogin,
  // 견적(무료 조회) — total_credits 가 null 이면 확인하지 못한 것(0 이 아니다)
  estimatePlan: (planId: string, conversationId: string) => panelFetch<{ total_credits: number | null }>(`/plans/${id(planId)}/estimate`,
    { method: "POST", body: jsonBody({ conversation_id: conversationId }) }),
};
