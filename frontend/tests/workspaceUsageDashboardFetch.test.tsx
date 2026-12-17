// @vitest-environment jsdom
// 사용량 패널의 조회(2026-10-03 점검) —
// L3-3: 기간 '전체 적용'이 꺼져 있으면 차트 모델·기간을 바꿔도 상단 사용량(team-overview)을 다시 읽지 않는다(필터 내용이 같다).
// L3-4: 판(워크스페이스·관리 표·상세)에 가려진 동안 overview·드릴·timeseries 를 읽지 않는다. 머리글의 workspaces 는 계속 읽고,
//       판을 닫으면 그때 읽는다.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceUsageDashboard } from "../src/components/manage/WorkspaceUsageDashboard";
import { CreditPoolSection } from "../src/components/manage/CreditPoolSection";
import { setLang } from "../src/lib/i18n";

const mocks = vi.hoisted(() => ({ workspaces: vi.fn(), teamOverview: vi.fn(), teamTimeseries: vi.fn(), creditPlan: vi.fn(), usageExport: vi.fn(), usageDetailExport: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks }));
vi.mock("../src/lib/modelCatalog", async (original) => ({
  ...(await original<typeof import("../src/lib/modelCatalog")>()),
  useModelDisplayName: () => (code?: string | null) => code ?? "",
}));

const OVERVIEW = {
  totals: { count: 1, credits: 10, workers: 1, projects: 1, models: 1 },
  by_worker: [], by_project: [], by_output_type: [], output_models: [], worker_models: [], project_models: [], folder_efficiency: [], matrix: [],
  by_model: [{ model: "m1", count: 1, credits: 10, final_count: 0 }],
};

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLang("ko");
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  mocks.teamTimeseries.mockResolvedValue({ buckets: [] });
  mocks.creditPlan.mockReturnValue(new Promise(() => {})); // 크레딧 카드 — 이 시험의 관심 밖
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const render = async (props: { workspaceId?: string; reloadSignal?: number; consoleOpen?: boolean }) => {
  await act(async () => {
    root.render(<WorkspaceUsageDashboard workspaceId={props.workspaceId ?? "a"} reloadSignal={props.reloadSignal ?? 0} consoleOpen={props.consoleOpen}
      onToggleConsole={() => {}} tableSlot={<div data-slot />} />);
  });
  await settle();
};

it("출처는 크레딧 카드별로 표시하고 기존 생성 분석은 MV 기록으로 유지한다", async () => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: true, my_group: {
    id: "g", name: "Group", member_count: 2, monthly_limit: 100, quota_total: 200, used_period: 3, used_month: 3,
    my_used_period: 1, my_quota: 100, my_remaining: 99, my_quota_source: "auto",
    period_usage: { basis: "mixed", fallback_count: 1 }, my_period_usage: { basis: "api" },
  } });
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" scope="mine" />));
  await settle();
  expect(host.querySelector(".credit-card")?.textContent).toContain("힉스필드 기준");
  expect(host.querySelector(".credit-card")?.textContent).toContain("일부 MV 기록 기준");
  expect(host.querySelector(".work-source-label")?.textContent).toContain("MV 생성 기록 기준 · 내 기록만");
});

it.each(["api", "facts", "mixed", undefined] as const)("풀 머리글과 미확인 안내가 %s 출처를 따른다", async basis => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: true, groups: [], topups: [], history: [], pool: {
    monthly_topup: 100, used_month: 1.25, unknown_month: 1, balance: 10, balance_seen_at: null,
    month_start_balance: null, month_start_day: null, month_usage: basis ? { basis, fallback_count: 1 } : undefined,
  } });
  await act(async () => root.render(<CreditPoolSection workspaceId="a" scope="all" />));
  await settle();
  const header = host.querySelector(".credit-card .usage-card-head")!.textContent!;
  const text = host.querySelector(".credit-pool-grid")!.textContent!;
  if (basis) {
    expect(header).toContain(basis === "api" ? "힉스필드 기준" : basis === "facts" ? "MV 생성 기록 기준" : "일부 MV 기록 기준");
    expect(header).not.toContain("사용은 팀 기록 장부");
    expect(text).not.toContain("사용 (팀 기록 장부)");
  } else {
    expect(header).toContain("사용은 팀 기록 장부");
    expect(text).toContain("11월 사용 (팀 기록 장부)");
  }
  expect(text).toContain(basis === "api" ? "합계에 안 든 기록 1건" : "미상 1건 제외");
});

it.each([true, false])("멤버 카드의 출처 안내는 신서버=%s 계약을 따른다", async modern => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: true, my_group: {
    id: "g", name: "Group", member_count: 1, quota_total: 100, monthly_limit: 100, used_month: 3,
    my_quota: 100, my_remaining: 97, my_quota_source: "auto", estimated: false,
    my_period_usage: modern ? { basis: "api" } : undefined,
  } });
  await act(async () => root.render(<CreditPoolSection workspaceId="a" scope="mine" />));
  await settle();
  expect(host.textContent).toContain(modern ? "사용량 출처는 위 기간별 표시를 따릅니다" : "팀 기록 장부 기준");
  if (!modern) expect(host.textContent).not.toContain("사용량 출처는 위 기간별 표시를 따릅니다");
});

it("L3-3 '전체 적용'이 꺼져 있으면 차트 모델을 바꿔도 상단 사용량은 다시 읽지 않는다", async () => {
  await render({});
  expect(mocks.teamOverview).toHaveBeenCalledTimes(1);
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="그래프 모델 필터"]')!;
  await act(async () => { select.value = "m1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.teamTimeseries).toHaveBeenCalledTimes(2); // 차트는 새 모델로 다시 읽는다
  expect(mocks.teamOverview).toHaveBeenCalledTimes(1);
});

it("L3-4 판에 가려진 동안은 사용량을 읽지 않고(머리글 workspaces 는 읽음), 판을 닫으면 읽는다", async () => {
  await render({ consoleOpen: true });
  await render({ consoleOpen: true, reloadSignal: 1 });
  expect(host.querySelector("[data-slot]")).not.toBeNull();
  expect(mocks.workspaces).toHaveBeenCalledTimes(2);
  expect(mocks.teamOverview).not.toHaveBeenCalled();
  expect(mocks.teamTimeseries).not.toHaveBeenCalled();
  await render({ consoleOpen: false, reloadSignal: 1 });
  expect(mocks.teamOverview).toHaveBeenCalledTimes(1);
  expect(mocks.teamTimeseries).toHaveBeenCalledTimes(1);
});

it("판이 열려 사용량을 안 읽어도 보고서 내려받기 단추가 켜지고 상세 보고서를 받는다(2026-12-17)", async () => {
  mocks.usageDetailExport.mockResolvedValue({ rows: [] });
  const createObjectURL = vi.fn(() => "blob:report");
  vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL, revokeObjectURL: vi.fn() }));
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {}); // jsdom 은 이동을 못 한다
  await render({ consoleOpen: true });
  expect(mocks.teamOverview).not.toHaveBeenCalled(); // L3-4 그대로
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="보고서 내려받기"]')!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  const detail = [...host.querySelectorAll<HTMLButtonElement>('.usage-export-menu [role="menuitem"]')]
    .find((item) => item.textContent?.includes("프로젝트 상세 보고서"))!;
  await act(async () => detail.click());
  await settle();
  expect(mocks.usageDetailExport).toHaveBeenCalledTimes(1);
  expect(mocks.usageDetailExport.mock.calls[0][0]).toMatchObject({ workspaceId: "a" });
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(anchorClick).toHaveBeenCalledTimes(1);
  expect(mocks.teamOverview).not.toHaveBeenCalled();
  anchorClick.mockRestore();
});

const withRows = {
  ...OVERVIEW,
  by_project: [{ project_id: "p", project_name: "OldProject", count: 1, credits: 10 }],
  by_worker: [{ creator_uid: "u", creator_name: "OldWorker", count: 1, credits: 10 }],
};
const click = async (selector: string) => {
  await act(async () => host.querySelector<HTMLElement>(selector)!.click());
};
const chooseModel = async () => {
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="그래프 모델 필터"]')!;
  await act(async () => { select.value = "m1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
};

it.each(["프로젝트", "멤버"])("부모가 공간을 바꾸면 %s·모델을 두 보고서와 조회에서 빼고 기간만 유지한다", async axis => {
  mocks.teamOverview.mockResolvedValue(withRows);
  mocks.usageDetailExport.mockRejectedValue(new Error("offline"));
  mocks.usageExport.mockRejectedValue(new Error("offline"));
  await render({});
  await chooseModel();
  await click(".usage-period-all input");
  await click(axis === "프로젝트" ? ".usage-two-columns:nth-last-child(2) tbody tr" : ".usage-two-columns tbody tr");
  await render({ consoleOpen: true });
  await render({ workspaceId: "b", consoleOpen: true });
  for (const index of [1, 2]) {
    await click('[aria-label="보고서 내려받기"]');
    expect(host.querySelector(".usage-export-scope")?.textContent).not.toMatch(/Old|m1/);
    await click('[role="menuitem"]:nth-of-type(' + index + ')');
  }
  await render({ workspaceId: "b" });
  for (const mock of [mocks.usageExport, mocks.usageDetailExport, mocks.teamOverview]) {
    const filters = mock.mock.calls.at(-1)![0];
    expect(filters).toMatchObject({ workspaceId: "b", dateFrom: expect.any(String) });
    expect([filters.projectId, filters.creatorUid, filters.model]).toEqual([undefined, undefined, undefined]);
  }
});

it.each(["usageExport", "usageDetailExport"] as const)("공간 전환 중 도착한 %s는 내려받지 않는다", async method => {
  const createObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL, revokeObjectURL: vi.fn() }));
  let resolve!: (result: { rows: [] }) => void;
  mocks[method].mockReturnValue(new Promise(r => { resolve = r; }));
  await render({});
  await click('[aria-label="보고서 내려받기"]');
  await click(method === "usageExport" ? '[role="menuitem"]:first-of-type' : '[role="menuitem"]:last-of-type');
  await render({ workspaceId: "b" });
  await act(async () => resolve({ rows: [] }));
  expect(createObjectURL).not.toHaveBeenCalled();
});

it("전체 적용 모델 조회 중 필터와 같은 공간 크레딧 풀은 유지하고 수치만 숨긴다", async () => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: true, groups: [], topups: [], history: [],
    pool: { monthly_topup: 100, used_month: 1, balance: 10, balance_seen_at: null } });
  await render({});
  const pool = host.querySelector(".credit-card");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="그래프 모델 필터"]')!;
  expect(pool).not.toBeNull();
  await click(".usage-period-all input");
  let finish!: (value: typeof OVERVIEW) => void;
  mocks.teamOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await chooseModel();
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.querySelector(".usage-two-columns")).toBeNull();
  expect(host.querySelector(".credit-card")).toBe(pool);
  expect(host.querySelector('select[aria-label="그래프 모델 필터"]')).toBe(select);
  expect(select.value).toBe("m1");
  expect(host.querySelector<HTMLInputElement>(".usage-period-all input")?.checked).toBe(true);
  await act(async () => finish(OVERVIEW));
  expect(host.querySelector(".usage-overview")).not.toBeNull();
  mocks.teamOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(".usage-period-trigger");
  await click(".usage-period-units button:last-child");
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.querySelector(".usage-period-popover")).not.toBeNull();
  expect(host.querySelector(".credit-card")).toBe(pool);
  await click(".usage-period-all input");
  await act(async () => finish({ ...OVERVIEW, totals: { ...OVERVIEW.totals, count: 999 } }));
  expect(host.querySelector(".usage-stat-grid strong")?.textContent).toBe("1");
  expect(mocks.creditPlan).toHaveBeenCalledTimes(1);
});

it("기본 사용량 오류는 언어를 바꿔도 원인만 그대로 남긴다", async () => {
  mocks.teamOverview.mockRejectedValue(new Error("offline"));
  await render({});
  await act(async () => { setLang("en"); });
  expect(host.querySelector(".usage-error")!.textContent).toBe("Could not load usage data. Error: offline");
  await act(async () => { setLang("ko"); });
  expect(host.querySelector(".usage-error")!.textContent).toBe("사용량을 불러오지 못했습니다. Error: offline");
});

it("전체 적용·모델 변경 뒤 실패하면 이전 합계를 숨긴다", async () => {
  await render({});
  await click(".usage-period-all input");
  mocks.teamOverview.mockRejectedValue(new Error("offline"));
  await chooseModel();
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.textContent).toContain("offline");
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "전체 적용 해제")!.click());
  expect(host.querySelector(".usage-overview")).not.toBeNull();
});

it("상세와 추이가 실패하면 전체 고리·합계를 대신 표시하지 않고 선택 해제를 허용한다", async () => {
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockRejectedValue(new Error("detail"));
  await render({});
  mocks.teamTimeseries.mockRejectedValue(new Error("trend"));
  await click(".usage-two-columns tbody tr");
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.textContent).toContain("선택한 사용량을 불러오지 못했습니다");
  expect(host.textContent).toContain("추이");
  await act(async () => { setLang("en"); });
  expect(host.querySelector(".usage-error")!.textContent).toContain("Could not load usage trends.");
  for (const selector of [".usage-error", ".usage-model-list .error", ".usage-folder-table .error"]) {
    const message = host.querySelector(selector)!.textContent;
    expect(message).toContain("Could not load the selected usage data.");
    expect(message).not.toMatch(/[가-힣]/);
  }
  await act(async () => { setLang("ko"); });
  await click(".usage-drill-chip");
  expect(host.querySelector(".usage-overview")).not.toBeNull();
});

it("같은 상세 재조회 실패는 선택 합계와 오류를 유지하고 범위가 다르면 지운다", async () => {
  const detail = { ...OVERVIEW, totals: { ...OVERVIEW.totals, count: 7, credits: 70 } };
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockResolvedValueOnce(detail);
  await render({});
  await click(".usage-two-columns tbody tr");
  const total = () => host.querySelector(".usage-stat-grid strong")?.textContent;
  expect(total()).toBe("7");
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockRejectedValueOnce(new Error("offline"));
  await render({ reloadSignal: 1 });
  expect(total()).toBe("7");
  expect(host.textContent).toContain("선택한 사용량을 불러오지 못했습니다");
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockResolvedValueOnce({ ...detail, usage_scope: "mine" });
  await render({ reloadSignal: 2 });
  expect(total()).toBeUndefined();
  expect(host.querySelector(".usage-drill-chip")).not.toBeNull();
});

it("머리 선택기로 공간을 바꾸면 첫 조회부터 이전 프로젝트와 모델을 빼고 기간을 유지한다", async () => {
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A" }, { id: "b", name: "B" }] });
  mocks.teamOverview.mockResolvedValue(withRows);
  function Parent() {
    const [id, setId] = useState<string | undefined>("a");
    return <WorkspaceUsageDashboard workspaceId={id} onWorkspaceIdChange={setId} />;
  }
  await act(async () => root.render(<Parent />));
  await chooseModel(); await click(".usage-period-all input");
  await click(".usage-two-columns:nth-last-child(2) tbody tr");
  await click(".ws-picker-button");
  await click(".ws-picker-item:last-child");
  const requests = mocks.teamOverview.mock.calls.map(([f]) => f).filter(f => f.workspaceId === "b");
  expect(requests).toHaveLength(1);
  expect(requests[0].dateFrom).toBeTruthy();
  expect(requests[0].projectId).toBeUndefined();
  expect(requests[0].model).toBeUndefined();
});
