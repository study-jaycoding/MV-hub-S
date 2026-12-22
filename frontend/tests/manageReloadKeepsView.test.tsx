// @vitest-environment jsdom
// 관리 창 주기 재조회 깜빡임(2026-12-17) — 같은 조회 범위의 재조회(reloadSignal)는 이전 화면을 둔 채 성공 응답으로만 바꾸고,
// 공간·계정·연결이 바뀌면 비운다. 실패가 반복돼도 마지막 값과 오류 표시가 빠졌다 끼어들지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CreditPoolSection } from "../src/components/manage/CreditPoolSection";
import { useCreditPlan } from "../src/components/manage/useCreditPlan";
import { WorkspaceUsageDashboard } from "../src/components/manage/WorkspaceUsageDashboard";
import { BalanceLedger } from "../src/components/manage/console/BalanceLedger";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { formatCredits } from "../src/lib/formatCredits";
import { HttpError, setAuthToken } from "../src/lib/http";
import { setLang } from "../src/lib/i18n";
import type { ManageCaps } from "../src/lib/useManageCaps";
import type { BalanceLedgerResponse } from "../src/shared/contracts/hfBalance";

const mocks = vi.hoisted(() => ({
  manage: { workspaces: vi.fn(), teamOverview: vi.fn(), teamTimeseries: vi.fn(), creditPlan: vi.fn(), usageDetailExport: vi.fn() },
  ledger: vi.fn(),
  balances: vi.fn(),
}));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks.manage }));
vi.mock("../src/lib/hfBalance", () => ({ getBalanceLedger: mocks.ledger, getBalances: mocks.balances }));
vi.mock("../src/lib/useSyncStatus", async (original) => ({
  ...(await original<typeof import("../src/lib/useSyncStatus")>()),
  useSyncStatus: () => ({ balance_pending: 2 }),
}));
vi.mock("../src/lib/modelCatalog", async (original) => ({
  ...(await original<typeof import("../src/lib/modelCatalog")>()),
  useModelDisplayName: () => (code?: string | null) => code ?? "",
}));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLang("ko"); setAccountScope("a"); setConnectionKey("server-a");
  Object.values(mocks.manage).forEach((mock) => mock.mockReset());
  mocks.manage.creditPlan.mockReturnValue(new Promise(() => {}));
  mocks.ledger.mockReset().mockReturnValue(new Promise(() => {}));
  mocks.balances.mockReset().mockResolvedValue({ balances: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

// ── 크레딧 카드 ──
const plan = (balance: number) => ({ month: "2026-11", configured: true, groups: [], topups: [], history: [], pool: {
  monthly_topup: 100, used_month: 1, unknown_month: 0, balance, balance_seen_at: null, month_start_balance: null, month_start_day: null,
} });
const PoolCard = ({ workspaceId, reloadSignal }: { workspaceId: string; reloadSignal: number }) => <CreditPoolSection scope="all" {...useCreditPlan("all", workspaceId, reloadSignal)} />;
const renderPool = async ({ workspaceId = "a", reloadSignal = 0 }: { workspaceId?: string; reloadSignal?: number } = {}) => {
  await act(async () => root.render(<PoolCard workspaceId={workspaceId} reloadSignal={reloadSignal} />));
  await settle();
};
const poolBalance = () => host.querySelector(".credit-pool-grid .left strong")?.textContent;

it("크레딧 카드: 같은 공간 재조회는 응답 전에도 같은 카드를 두고, 성공 응답으로만 바꾼다", async () => {
  mocks.manage.creditPlan.mockResolvedValueOnce(plan(1111));
  await renderPool();
  const card = host.querySelector(".credit-card");
  expect(poolBalance()).toBe(formatCredits(1111));
  const next = deferred<unknown>();
  mocks.manage.creditPlan.mockReturnValueOnce(next.promise);
  await renderPool({ reloadSignal: 1 });
  expect(mocks.manage.creditPlan).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".credit-card")).toBe(card); // 빠졌다 돌아오지 않는다 — 같은 DOM
  expect(poolBalance()).toBe(formatCredits(1111));
  await act(async () => next.resolve(plan(2222)));
  expect(host.querySelector(".credit-card")).toBe(card);
  expect(poolBalance()).toBe(formatCredits(2222));
});

it.each(["workspace", "account", "connection"] as const)("크레딧 카드: %s 가 바뀌면 재조회 신호 없이도 다시 읽고 응답 전에 비운다", async (change) => {
  mocks.manage.creditPlan.mockResolvedValueOnce(plan(1111));
  await renderPool();
  expect(host.querySelector(".credit-card")).not.toBeNull();
  if (change === "workspace") await renderPool({ workspaceId: "b" });
  else { if (change === "account") setAccountScope("b"); else setConnectionKey("server-b"); await renderPool(); }
  expect(mocks.manage.creditPlan).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".credit-card")).toBeNull();
});

it.each([401, 403])("크레딧 카드: 반복 실패는 유지하고 접근을 잃으면(%i) 숨긴다", async code => {
  mocks.manage.creditPlan.mockResolvedValueOnce(plan(1111));
  await renderPool();
  mocks.manage.creditPlan.mockRejectedValueOnce(new Error("down"));
  await renderPool({ reloadSignal: 1 });
  const note = host.querySelector(".credit-card .usage-error");
  expect(note?.textContent).toContain("크레딧 풀을 불러오지 못했습니다");
  expect(poolBalance()).toBe(formatCredits(1111));
  await renderPool({ reloadSignal: 2 }); // 응답 없는 재조회 — 알림이 빠지지 않는다
  expect(host.querySelector(".credit-card .usage-error")).toBe(note);
  expect(poolBalance()).toBe(formatCredits(1111));
  mocks.manage.creditPlan.mockRejectedValueOnce(new HttpError(code, "forbidden"));
  await renderPool({ reloadSignal: 3 });
  expect(host.querySelector(".credit-card")).toBeNull();
});

it("크레딧 카드: 로그인이 만료돼 토큰이 먼저 지워진 401 에도 숨긴다", async () => {
  setAuthToken("mine");
  try {
    mocks.manage.creditPlan.mockResolvedValueOnce(plan(1111));
    await renderPool();
    expect(host.querySelector(".credit-card")).not.toBeNull();
    mocks.manage.creditPlan.mockImplementationOnce(async () => { setAuthToken(null); throw new HttpError(401, "expired"); });
    await renderPool({ reloadSignal: 1 });
    expect(host.querySelector(".credit-card")).toBeNull();
  } finally { setAuthToken(null); }
});

// ── 잔액 장부 ──
const start = Date.parse("2026-11-16T00:00:00+09:00");
const caps = { loaded: true, authOff: false, system: true, contextKey: "a/server", viewerUid: "a", readAll: true } as ManageCaps;
const spaces = [{ id: "ws", name: "MV" }];
const page = (closing: number, patch: Partial<BalanceLedgerResponse> = {}): BalanceLedgerResponse => ({
  balance_protocol: 1, workspace_id: "ws", timezone: "Asia/Seoul", requested_start_ms: start, requested_end_ms: start + 86400000,
  as_of_ms: start + 86400000, content_read_at_ms: start, manage_read_at_ms: start, basis_signature: "sig", api_state: "available", reason_codes: [], api_window_versions: [], plan_revision: 1,
  daily_api: [{ day: "2026-11-16", net_c: null, charged_c: null, refunded_c: null, complete: false, collected_at_ms: null, actual_start_ms: null, actual_end_ms: null, reason_codes: ["missing_day"], window_versions: [] }],
  daily_balances: [{ day: "2026-11-16", observation_count: 2, time_uncertain_count: 0, opening_c: 10000, closing_c: closing, delta_c: closing - 10000 }],
  chart_points: [{ observation_id: "1", observed_at_ms: start + 1000, credits_c: 10000, quality: "reported" }, { observation_id: "2", observed_at_ms: start + 2000, credits_c: closing, quality: "reported" }],
  chart_gaps: [], intervals: [{ from_observation_id: "1", to_observation_id: "2", start_ms: start + 1000, end_ms: start + 2000, opening_c: 10000, closing_c: closing, delta_c: closing - 10000, api_created_net_c: null, residual_c: null, tolerance_c: 0, state: "api_pending", candidate_classification: "unclassified", candidate_evidence: [], candidate_count: 0, reason_codes: ["missing_day"] }],
  returned_count: 1, has_more: false, next_cursor: null, ...patch,
});
const renderLedger = async (reloadSignal = 0) => {
  await act(async () => root.render(<BalanceLedger caps={caps} spaces={spaces} selectedId="ws" reloadSignal={reloadSignal} />));
  await settle();
};

it("잔액 장부: 같은 범위 재조회는 응답 전에도 표·펼친 행을 두고, 새 응답으로 바꾼 뒤에도 펼친 행을 유지한다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900));
  await renderLedger();
  await act(async () => host.querySelector<HTMLButtonElement>(".bl-day button")!.click());
  const table = host.querySelector(".bl-table-wrap");
  expect(host.querySelectorAll(".bl-interval")).toHaveLength(1);
  const next = deferred<BalanceLedgerResponse>();
  mocks.ledger.mockReturnValueOnce(next.promise);
  await renderLedger(1);
  expect(mocks.ledger).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".bl-table-wrap")).toBe(table);
  expect(host.textContent).not.toContain("불러오는 중");
  expect(host.querySelectorAll(".bl-interval")).toHaveLength(1);
  await act(async () => next.resolve(page(9800)));
  await settle();
  expect(host.querySelector(".bl-table-wrap")).toBe(table);
  expect(host.querySelectorAll(".bl-interval")).toHaveLength(1);
  expect(host.querySelector(".bl-day td:nth-child(3)")?.textContent).toBe(formatCredits(98)); // 끝 잔액이 새 응답 값
});

it("잔액 장부: 재조회는 첫 페이지와 '더 보기' 커서를 함께 바꾸고, 재조회 중에도 '더 보기' 단추를 그대로 둔다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900, { has_more: true, next_cursor: "c1" }));
  await renderLedger();
  const next = deferred<BalanceLedgerResponse>();
  mocks.ledger.mockReturnValueOnce(next.promise);
  await renderLedger(1);
  const more = host.querySelector<HTMLButtonElement>(".bl-more")!;
  expect(more.textContent).toBe("더 보기");
  expect(more.disabled).toBe(false);
  await act(async () => next.resolve(page(9800, { has_more: true, next_cursor: "c2" })));
  await settle();
  mocks.ledger.mockResolvedValueOnce(page(9800, { intervals: [] }));
  await act(async () => host.querySelector<HTMLButtonElement>(".bl-more")!.click());
  await settle();
  expect(mocks.ledger.mock.calls.map((args) => args[3])).toEqual([null, null, "c2"]);
});

it("잔액 장부: 재조회 중 '더 보기'를 눌러도 재조회를 끊지 않고, 새 첫 페이지가 오면 그 커서로 잇는다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900, { has_more: true, next_cursor: "c1" }));
  await renderLedger();
  const next = deferred<BalanceLedgerResponse>();
  mocks.ledger.mockReturnValueOnce(next.promise);
  await renderLedger(1);
  mocks.ledger.mockResolvedValueOnce(page(9800, { intervals: [] }));
  await act(async () => host.querySelector<HTMLButtonElement>(".bl-more")!.click());
  expect(host.querySelector(".bl-more")?.textContent).toBe("불러오는 중");
  await act(async () => next.resolve(page(9800, { has_more: true, next_cursor: "c2" })));
  await settle();
  expect(mocks.ledger.mock.calls.map((args) => args[3])).toEqual([null, null, "c2"]);
  expect(host.querySelector(".bl-day td:nth-child(3)")?.textContent).toBe(formatCredits(98));
});

it("잔액 장부: 예약한 '더 보기'는 같은 범위의 재조회가 겹쳐도 남아 최신 첫 페이지의 커서로 잇는다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900, { has_more: true, next_cursor: "c1" }));
  await renderLedger();
  mocks.ledger.mockReturnValueOnce(new Promise(() => {})); // 첫 재조회 — 두 번째 재조회가 끊는다
  await renderLedger(1);
  await act(async () => host.querySelector<HTMLButtonElement>(".bl-more")!.click());
  const latest = deferred<BalanceLedgerResponse>();
  mocks.ledger.mockReturnValueOnce(latest.promise);
  await renderLedger(2);
  expect(host.querySelector(".bl-more")?.textContent).toBe("불러오는 중");
  mocks.ledger.mockResolvedValueOnce(page(9700, { intervals: [] }));
  await act(async () => latest.resolve(page(9700, { has_more: true, next_cursor: "c3" })));
  await settle();
  expect(mocks.ledger.mock.calls.map((args) => args[3])).toEqual([null, null, null, "c3"]);
});

it("잔액 장부: '더 보기' 요청 중(멈춘 요청 포함)에 같은 범위 재조회가 오면 새 첫 페이지를 읽고 그 커서로 다시 잇는다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900, { has_more: true, next_cursor: "c1" }));
  await renderLedger();
  const stuck = deferred<BalanceLedgerResponse>();
  mocks.ledger.mockReturnValueOnce(stuck.promise); // 응답이 오지 않는 '더 보기'
  await act(async () => host.querySelector<HTMLButtonElement>(".bl-more")!.click());
  const extra = { ...page(9900).intervals[0], to_observation_id: "3", state: "residual_present" as const, residual_c: 500 };
  mocks.ledger.mockResolvedValueOnce(page(9800, { has_more: true, next_cursor: "c2" })).mockResolvedValueOnce(page(9800, { intervals: [extra] }));
  await renderLedger(1);
  await settle();
  expect(mocks.ledger.mock.calls.map((args) => args[3])).toEqual([null, "c1", null, "c2"]);
  expect(host.querySelectorAll(".bl-interval")).toHaveLength(1); // 새 커서로 더 불러온 구간이 붙었다(차이 있는 구간은 접혀도 보임)
  expect(host.querySelector(".bl-more")).toBeNull();
  await act(async () => stuck.resolve(page(1, { intervals: [] }))); // 끊긴 요청의 늦은 응답은 반영하지 않는다
  expect(host.querySelector(".bl-day td:nth-child(3)")?.textContent).toBe(formatCredits(98));
});

it("잔액 장부: 재조회에서 잔액 요청만 실패하면 마지막 잔액을 두고, 접근을 잃으면(403) 표를 숨긴다", async () => {
  mocks.balances.mockResolvedValueOnce({ balances: [{ workspace_id: "ws", credits_c: 9900, observed_at_ms: start + 2000 }] });
  mocks.ledger.mockResolvedValueOnce(page(9900));
  await renderLedger();
  const nowBalance = () => host.querySelector(".bl-summary strong")?.textContent;
  expect(nowBalance()).toBe(formatCredits(99));
  mocks.balances.mockRejectedValueOnce(new Error("down"));
  mocks.ledger.mockResolvedValueOnce(page(9800));
  await renderLedger(1);
  expect(nowBalance()).toBe(formatCredits(99));
  mocks.ledger.mockRejectedValueOnce(new HttpError(403, "admin_required"));
  await renderLedger(2);
  expect(host.querySelector(".bl-table-wrap")).toBeNull();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it("잔액 장부: 실패가 반복돼도 표를 두고, 오류 알림이 재조회 시작 때 빠지지 않는다", async () => {
  mocks.ledger.mockResolvedValueOnce(page(9900));
  await renderLedger();
  const table = host.querySelector(".bl-table-wrap");
  mocks.ledger.mockRejectedValueOnce(new Error("down"));
  await renderLedger(1);
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("연결 실패");
  expect(host.querySelector(".bl-table-wrap")).toBe(table);
  await renderLedger(2); // 응답 없는 재조회
  expect(host.querySelector('[role="alert"]')).toBe(alert);
  expect(host.querySelector(".bl-table-wrap")).toBe(table);
});

it.each(["account", "server"] as const)("잔액 장부: %s 가 바뀌면 응답 전에 표를 비운다", async (change) => {
  mocks.ledger.mockResolvedValueOnce(page(9900));
  await renderLedger();
  expect(host.querySelector(".bl-table-wrap")).not.toBeNull();
  if (change === "account") setAccountScope("b"); else setConnectionKey("server-b");
  await renderLedger();
  expect(mocks.ledger).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".bl-table-wrap")).toBeNull();
  expect(host.textContent).toContain("불러오는 중");
});

// ── 사용량 오류 배너 ──
const OVERVIEW = {
  totals: { count: 1, credits: 10, workers: 1, projects: 1, models: 1 },
  by_worker: [], by_project: [], by_output_type: [], output_models: [], worker_models: [], project_models: [], folder_efficiency: [], matrix: [],
  by_model: [{ model: "m1", count: 1, credits: 10, final_count: 0 }],
};

it("사용량: 재조회가 반복 실패해도 오류 배너가 재조회 시작 때 빠지지 않고, 성공 때 지운다", async () => {
  mocks.manage.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  mocks.manage.teamTimeseries.mockResolvedValue({ buckets: [] });
  mocks.manage.teamOverview.mockResolvedValue(OVERVIEW).mockRejectedValueOnce(new Error("down"));
  const renderDashboard = async (reloadSignal: number) => {
    await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" reloadSignal={reloadSignal} />));
    await settle();
  };
  await renderDashboard(0);
  const banner = host.querySelector(".usage-dashboard > .usage-error");
  expect(banner).not.toBeNull();
  const next = deferred<unknown>();
  mocks.manage.teamOverview.mockReturnValueOnce(next.promise);
  await renderDashboard(1);
  expect(host.querySelector(".usage-dashboard > .usage-error")).toBe(banner);
  await act(async () => next.resolve(OVERVIEW));
  await settle();
  expect(host.querySelector(".usage-dashboard > .usage-error")).toBeNull();
});

const exportDetail = async () => {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="보고서 내려받기"]')!.click());
  const detail = [...host.querySelectorAll<HTMLButtonElement>('.usage-export-menu [role="menuitem"]')]
    .find((item) => item.textContent?.includes("프로젝트 상세 보고서"))!;
  await act(async () => detail.click());
  await settle();
};
const banner = () => host.querySelector(".usage-dashboard > .usage-error")?.textContent ?? "";

it("사용량: 사용량 조회 성공·보고서 다시 받기 시작이 보고서 실패 안내를 지우지 않는다", async () => {
  mocks.manage.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  mocks.manage.teamTimeseries.mockResolvedValue({ buckets: [] });
  const next = deferred<unknown>();
  mocks.manage.teamOverview.mockReturnValueOnce(next.promise);
  mocks.manage.usageDetailExport.mockRejectedValueOnce(new Error("export down")).mockReturnValueOnce(new Promise(() => {}));
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" reloadSignal={0} />));
  await settle();
  await exportDetail();
  expect(banner()).toContain("프로젝트 상세 보고서를 만들지 못했습니다");
  await act(async () => next.resolve(OVERVIEW));
  await settle();
  expect(banner()).toContain("프로젝트 상세 보고서를 만들지 못했습니다");
  await exportDetail(); // 다시 받기 — 응답 전
  expect(mocks.manage.usageDetailExport).toHaveBeenCalledTimes(2);
  expect(banner()).toContain("프로젝트 상세 보고서를 만들지 못했습니다");
});

it("사용량: 사용량 오류가 보고서 실패 안내를 가리지 않는다", async () => {
  mocks.manage.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  mocks.manage.teamTimeseries.mockResolvedValue({ buckets: [] });
  mocks.manage.teamOverview.mockRejectedValueOnce(new Error("down"));
  mocks.manage.usageDetailExport.mockRejectedValueOnce(new Error("export down"));
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" reloadSignal={0} />));
  await settle();
  const usageError = banner();
  expect(usageError).not.toBe("");
  await exportDetail();
  expect(banner()).toContain(usageError);
  expect(banner()).toContain("프로젝트 상세 보고서를 만들지 못했습니다");
});

it.each(["scope", "context", "account", "server", "auth", "403", "mismatch", "transient"])("사용량 표시와 복구 · %s", async kind => {
  const api = mocks.manage;
  api.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  api.teamTimeseries.mockResolvedValue({ buckets: [] });
  api.teamOverview.mockResolvedValue(OVERVIEW);
  const show = async (n: number) => {
    await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" reloadSignal={n}
      contextKey={n && kind === "context" ? "changed" : "initial"} scope={n && kind === "scope" ? "mine" : "all"} />));
  };
  await show(0);
  expect(host.querySelector(".usage-overview")).not.toBeNull();
  if (kind === "mismatch") api.teamOverview.mockResolvedValue({ ...OVERVIEW, usage_scope: "mine" });
  else api.teamOverview.mockRejectedValue(kind === "403" ? new HttpError(403, "denied") : new Error("offline"));
  await act(async () => {
    if (kind === "account") setAccountScope("next@example.test");
    if (kind === "server") setConnectionKey("new-server");
    if (kind === "auth") setAuthToken("test-only");
  });
  for (const n of [1, 2]) {
    await show(n);
    expect(!!host.querySelector(".usage-overview")).toBe(kind === "transient");
    expect(banner()).not.toBe("");
  }
  api.teamOverview.mockResolvedValue(OVERVIEW);
  await show(3);
  expect(host.querySelector(".usage-overview")).not.toBeNull();
  expect(banner()).toBe("");
  if (kind === "auth") await act(async () => setAuthToken(null));
});
