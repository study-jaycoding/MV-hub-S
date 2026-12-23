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
import { useCreditPlan } from "../src/components/manage/useCreditPlan";
import { HttpError } from "../src/lib/http";
import { setLang } from "../src/lib/i18n";

const mocks = vi.hoisted(() => ({ workspaces: vi.fn(), teamOverview: vi.fn(), teamTimeseries: vi.fn(), creditPlan: vi.fn(), usageExport: vi.fn(), usageDetailExport: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks }));
vi.mock("../src/lib/modelCatalog", async (original) => ({
  ...(await original<typeof import("../src/lib/modelCatalog")>()),
  useModelDisplayName: () => (code?: string | null) => code?.startsWith("raw-") ? "같은 이름" : code ?? "",
}));

const OVERVIEW = {
  totals: { count: 1, credits: 10, workers: 1, projects: 1, models: 1 },
  by_worker: [], by_project: [], by_output_type: [], output_models: [], worker_models: [], project_models: [], folder_efficiency: [], matrix: [],
  by_model: [{ model: "m1", count: 1, credits: 10, final_count: 0 }],
};

const CreditCard = ({ scope }: { scope: "all" | "mine" }) => <CreditPoolSection scope={scope} {...useCreditPlan(scope, "a", 0)} />;

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLang("ko");
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 1 }] });
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  mocks.teamTimeseries.mockResolvedValue({ buckets: [] });
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: false }); // 크레딧 카드 — 이 시험의 관심 밖
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { vi.useRealTimers(); act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const render = async (props: { workspaceId?: string; reloadSignal?: number; consoleOpen?: boolean }) => {
  await act(async () => {
    root.render(<WorkspaceUsageDashboard workspaceId={props.workspaceId ?? "a"} reloadSignal={props.reloadSignal ?? 0} consoleOpen={props.consoleOpen}
      onToggleConsole={() => {}} tableSlot={<div data-slot />} />);
  });
  await settle();
};

it("구서버의 생성 분석은 MV 기록으로 표시한다", async () => {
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

it.each([-1.25, 0])("생성이 없는 순사용 %s도 표시하고 비중과 평균은 비운다", async credits => {
  const row = { count: 0, credits, outside_credits: credits };
  mocks.teamOverview.mockResolvedValue({
    ...OVERVIEW, credit_basis: "api", usage_scope: "mine", totals: { ...OVERVIEW.totals, ...row },
    by_model: [{ ...row, model: "raw" }], by_output_type: [{ ...row, output_type: "video" }],
  });
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" scope="mine" />));
  await settle();
  expect(host.textContent).toContain("힉스필드 순사용 기준");
  expect(host.textContent).not.toContain("아직 보고된 내 기록");
  expect(host.querySelector(".usage-ring-center strong")!.textContent).toBe(String(credits));
  expect(host.querySelector(".usage-model-row small")!.textContent).toBe("—");
  expect(host.textContent).toContain("생성당 평균 크레딧—");
  expect(host.querySelector(".usage-ring-segment")).toBeNull();
});

it("고리 숫자는 소수점 아래만 작게 나누고, 유형에 올려도 같다", async () => {
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW, totals: { ...OVERVIEW.totals, credits: 11073.97 },
    by_output_type: [{ output_type: "video", count: 1, credits: 6983 }, { output_type: "image", count: 1, credits: 4090.97 }] });
  await render({});
  const number = host.querySelector(".usage-ring-center strong")!;
  expect([number.textContent, number.querySelector("small")?.textContent]).toEqual(["11,073.97", ".97"]);
  const [video, image] = host.querySelectorAll<SVGCircleElement>(".usage-ring-segment");
  await act(async () => video.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect([number.textContent, number.querySelector("small")]).toEqual(["6,983", null]);
  await act(async () => image.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect([number.textContent, number.querySelector("small")?.textContent]).toEqual(["4,090.97", ".97"]);
});

it("생성당 평균은 연결되지 않은 금액을 빼고 그래프에도 같은 기준을 쓴다", async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ["Date"] });
  const row = { credits: -2, outside_credits: -6, count: 2 };
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW, credit_basis: "mixed", totals: { ...OVERVIEW.totals, ...row } });
  mocks.teamTimeseries.mockResolvedValue({ credit_basis: "api", buckets: [{ bucket: "2026-12-22", ...row }] });
  await render({});
  expect(host.textContent).toContain("생성당 평균 크레딧2");
  expect(host.textContent).toContain("MV 생성과 연결되지 않은 -6 크레딧 제외");
  await act(async () => host.querySelector<SVGRectElement>(".credit-chart rect.hit")!.focus());
  expect(host.querySelector(".credit-chart-tip")!.textContent).toContain("생성당 크레딧2");
  const [, zero, end] = host.querySelector(".uv-bar")!.getAttribute("d")!.match(/^M[^,]+,([\d.]+) V([\d.]+)/)!.map(Number);
  expect(end - zero).toBeGreaterThan(3); // 음수는 0 선 아래로
});

it.each(["api", "facts", "mixed", undefined] as const)("풀 머리글과 미확인 안내가 %s 출처를 따른다", async basis => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-11", configured: true, groups: [], topups: [], history: [], pool: {
    monthly_topup: 100, used_month: 1.25, unknown_month: 1, balance: 10, balance_seen_at: null,
    month_start_balance: null, month_start_day: null, month_usage: basis ? { basis, fallback_count: 1 } : undefined,
  } });
  await act(async () => root.render(<CreditCard scope="all" />));
  await settle();
  const header = host.querySelector(".credit-card .mtable-section-head")!.textContent!;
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
  await act(async () => root.render(<CreditCard scope="mine" />));
  await settle();
  expect(host.textContent).toContain(modern ? "사용량 출처는 위 기간별 표시를 따릅니다" : "팀 기록 장부 기준");
  if (!modern) expect(host.textContent).not.toContain("사용량 출처는 위 기간별 표시를 따릅니다");
});

it("크레딧 순위는 미연결 묶음을 사람으로 세지 않는다", async () => {
  const row = { count: 0, credits: 100, elapsed_seconds: 0, final_count: 0, shared_count: 0 };
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW, credit_basis: "api", by_worker: [
    { ...row, creator_uid: null, creator_name: "미연결" }, { ...row, creator_uid: "a", creator_name: "가", credits: 50 },
    { ...row, creator_uid: "b", creator_name: "나", credits: 10 },
  ] });
  await render({});
  await act(async () => [...host.querySelectorAll<HTMLElement>(".uv-members .uv-pick")].find(x => x.textContent === "가")!.click());
  await settle();
  expect(host.textContent).toContain("크레딧 순위1위 / 2명");
});

it("표시명이 같은 모델은 원시 ID로 구분하고 그 ID로 다시 읽는다", async () => {
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW, by_model: ["raw-1", "raw-2"].map(model => ({ ...OVERVIEW.by_model[0], model })) });
  await render({});
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="그래프 모델 필터"]')!;
  expect([...select.options].slice(1).map(option => option.text)).toEqual(["같은 이름 · raw-1", "같은 이름 · raw-2"]);
  await act(async () => { select.value = "raw-2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(mocks.teamTimeseries.mock.calls.at(-1)![1].model).toBe("raw-2");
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
const press = async (label: string) => {
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".usage-dashboard button")].find((button) => button.textContent === label)!.click());
};
const applied = () => [...host.querySelectorAll(".uv-apply button")].map((button) => button.getAttribute("aria-pressed"));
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
  await press("화면 전체에");
  await click(axis === "프로젝트" ? ".uv-projects tbody tr" : ".uv-members tbody tr");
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
  await press("화면 전체에");
  let finish!: (value: typeof OVERVIEW) => void;
  mocks.teamOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await chooseModel();
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.querySelector(".uv-members, .uv-projects")).toBeNull();
  expect(host.querySelector(".credit-card")).toBe(pool);
  expect(host.querySelector('select[aria-label="그래프 모델 필터"]')).toBe(select);
  expect(select.value).toBe("m1");
  expect(applied()).toEqual(["false", "true"]);
  await act(async () => finish(OVERVIEW));
  expect(host.querySelector(".usage-overview")).not.toBeNull();
  mocks.teamOverview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click(".usage-period-trigger");
  await press("월");
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.querySelector(".usage-period-popover")).not.toBeNull();
  expect(host.querySelector(".credit-card")).toBe(pool);
  await press("그래프에만");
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
  await press("화면 전체에");
  mocks.teamOverview.mockRejectedValue(new Error("offline"));
  await chooseModel();
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.textContent).toContain("offline");
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  await press("기간을 그래프에만 적용");
  expect(host.querySelector(".usage-overview")).not.toBeNull();
});

it("상세와 추이가 실패하면 전체 고리·합계를 대신 표시하지 않고 선택 해제를 허용한다", async () => {
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockRejectedValue(new Error("detail"));
  await render({});
  mocks.teamTimeseries.mockRejectedValue(new Error("trend"));
  await click(".uv-members tbody tr");
  expect(host.querySelector(".usage-overview")).toBeNull();
  expect(host.textContent).toContain("선택한 사용량을 불러오지 못했습니다");
  expect(host.textContent).toContain("추이");
  await act(async () => { setLang("en"); });
  expect(host.querySelector(".usage-error")!.textContent).toContain("Could not load usage trends.");
  for (const selector of [".usage-error", ".uv-work .uv-part:first-child .error", ".uv-work .uv-part:last-child .error"]) {
    const message = host.querySelector(selector)!.textContent;
    expect(message).toContain("Could not load the selected usage data.");
    expect(message).not.toMatch(/[가-힣]/);
  }
  await act(async () => { setLang("ko"); });
  await click('[aria-label="멤버 풀기"]');
  expect(host.querySelector(".usage-overview")).not.toBeNull();
});

it("같은 상세 재조회 실패는 선택 합계와 오류를 유지하고 범위가 다르면 지운다", async () => {
  const detail = { ...OVERVIEW, totals: { ...OVERVIEW.totals, count: 7, credits: 70 } };
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockResolvedValueOnce(detail);
  await render({});
  await click(".uv-members tbody tr");
  const total = () => host.querySelector(".usage-overview .usage-stat-grid strong")?.textContent;
  expect(total()).toBe("7");
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockRejectedValueOnce(new Error("offline"));
  await render({ reloadSignal: 1 });
  expect(total()).toBe("7");
  expect(host.textContent).toContain("선택한 사용량을 불러오지 못했습니다");
  mocks.teamOverview.mockResolvedValueOnce(withRows).mockResolvedValueOnce({ ...detail, usage_scope: "mine" });
  await render({ reloadSignal: 2 });
  expect(total()).toBeUndefined();
  expect(host.querySelector('[aria-label="멤버 풀기"]')).not.toBeNull();
});

it("머리 선택기로 공간을 바꾸면 첫 조회부터 이전 프로젝트와 모델을 빼고 기간을 유지한다", async () => {
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A" }, { id: "b", name: "B" }] });
  mocks.teamOverview.mockResolvedValue(withRows);
  function Parent() {
    const [id, setId] = useState<string | undefined>("a");
    return <WorkspaceUsageDashboard workspaceId={id} onWorkspaceIdChange={setId} />;
  }
  await act(async () => root.render(<Parent />));
  await chooseModel(); await press("화면 전체에");
  await click(".uv-projects tbody tr");
  await click(".ws-picker-button");
  await click(".ws-picker-item:last-child");
  const requests = mocks.teamOverview.mock.calls.map(([f]) => f).filter(f => f.workspaceId === "b");
  expect(requests).toHaveLength(1);
  expect(requests[0].dateFrom).toBeTruthy();
  expect(requests[0].projectId).toBeUndefined();
  expect(requests[0].model).toBeUndefined();
});

// ── 그룹·사람 누르기(Jay 2026-12-22) ──
const share = (uid: string, group_id: string | null) => ({ creator_uid: uid, group_id, limit_period: "month", quota: 100, quota_source: "auto", used_period: 10, unknown_period: 0, remaining: 90 });
const groupRow = (id: string) => ({ id, name: id, monthly_limit: 100, limit_period: "month", member_count: 1, used_month: 10, used_period: 10, unknown_month: 0, quota_total: 100, remaining: 90, estimated: false });
const PLAN = {
  month: "2026-12", today: "2026-12-22", cycle_start: "2026-12-01", cycle_end: "2026-12-31", configured: true, topups: [], history: [],
  pool: { monthly_topup: 100, used_month: 20, balance: 50, balance_seen_at: null, topup_day: 1 },
  groups: [groupRow("Artist"), groupRow("Lead")], members: [share("u", "Artist"), share("v", "Lead")],
  unassigned: { group_id: "__none__", member_count: 0, used_month: 0, unknown_month: 0 },
};
const pickRow = async (table: string, name: string) => {
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(`${table} .uv-pick`)].find((button) => button.textContent === name)!.click());
  await settle();
};
const lastFilters = () => [mocks.teamOverview.mock.calls.at(-1)![0], mocks.teamTimeseries.mock.calls.at(-1)![1]]
  .map(({ groupId, creatorUid }) => [groupId, creatorUid]);
const TWO = { ...withRows, by_worker: [{ creator_uid: "v", creator_name: "Other", count: 3, credits: 30 }, withRows.by_worker[0]] };

it("그룹을 누르면 모든 조회가 그 그룹이 되고, 다시 누르면 풀린다 · 멤버 표는 전체 기간이 기본이고 이번 충전 기간으로 바꾼다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  await render({});
  expect(mocks.teamOverview.mock.calls.map(([f]) => f.dateFrom)).toEqual([undefined]);
  await press("이번 기간 12.01 ~ 12.31"); await settle();
  expect(mocks.teamOverview.mock.calls.at(-1)![0]).toMatchObject({ dateFrom: "2026-12-01", dateTo: "2026-12-31" });
  mocks.teamOverview.mockClear();
  await pickRow(".uv-groups", "Artist");
  expect(mocks.teamOverview.mock.calls.every(([f]) => f.groupId === "Artist")).toBe(true);
  expect(mocks.teamTimeseries.mock.calls.at(-1)![1].groupId).toBe("Artist");
  expect(mocks.teamTimeseries.mock.calls.at(-1)![1].creditPeriod).toBe("month");
  expect(host.querySelector(".credit-card")!.textContent).toContain("할당 합계");
  expect(mocks.creditPlan).toHaveBeenCalledTimes(1);
  await pickRow(".uv-groups", "Artist");
  expect(lastFilters()).toEqual([[undefined, undefined], [undefined, undefined]]);
  expect(host.querySelector(".uv-crumbs")).toBeNull();
});

it("크레딧 풀 아래 칸 — 거래 원장이 그룹·사람·프로젝트를 고르면 같은 자리에서 그 사용 현황으로 바뀐다", async () => {
  const base = { ...TWO, ledger: { spend: 100, refund: 5, net: 95 },
    by_worker: [{ creator_uid: null, creator_name: "미연결", count: 0, credits: 99 }, ...TWO.by_worker],
    by_project: [{ project_id: null, project_name: null, count: 9, credits: 90 }, ...withRows.by_project] };
  const drill = { ...base, ledger: null, totals: { ...OVERVIEW.totals, credits: 40, outside_credits: 10, final_count: 4 } };
  mocks.creditPlan.mockResolvedValue(PLAN);
  const own = { ...drill, totals: { ...drill.totals, credits: 12, outside_credits: 0, final_count: 3 },
    by_model: [{ model: "m2", count: 1, credits: 6, final_count: 0 }], by_project: [{ project_id: "q", project_name: "OwnProject", count: 1, credits: 3 }] };
  mocks.teamOverview.mockImplementation(async (f) => f.creatorUid ? own : f.groupId || f.projectId ? drill : base);
  await render({});
  const strip = () => host.querySelector(".credit-card")!.nextElementSibling!; // 늘 크레딧 풀 바로 아래
  const cells = () => [...strip().querySelectorAll(".uv-strip > div")].map((cell) => [...cell.children].map((part) => part.textContent));
  const titles = () => cells().map(([title]) => title);
  expect(titles()).toEqual(["크레딧 사용", "크레딧 환불", "크레딧 순사용"]);
  await pickRow(".uv-groups", "Artist");
  expect(strip().querySelector("b")!.textContent).toBe("그룹 사용 현황");
  expect(cells()).toEqual([ // 이름 없는 묶음은 가장 커도 뽑지 않고, 최종 1개당은 연결 안 된 크레딧을 뺀다
    ["가장 많이 쓴 멤버", "Other", "30 크레딧 · 그룹의 75.0%"], ["가장 많이 쓴 모델", "m1", "10 크레딧 · 그룹의 25.0%"],
    ["가장 많이 쓴 프로젝트", "OldProject", "10 크레딧 · 그룹의 25.0%"], ["최종 1개당 크레딧", "7.5", "최종 선택 4개"],
  ]);
  await pickRow(".uv-members", "OldWorker");
  expect(strip().querySelector("b")!.textContent).toBe("OldWorker 사용 현황");
  expect(cells()).toEqual([ // 앞 세 칸은 그 사람의 응답, 배수는 평균과 같은 그룹 응답(10 ÷ 20)
    ["가장 많이 쓴 모델", "m2", "6 크레딧 · OldWorker의 50.0%"], ["가장 많이 쓴 프로젝트", "OwnProject", "3 크레딧 · OldWorker의 25.0%"],
    ["최종 1개당 크레딧", "4", "최종 선택 3개"], ["1인 평균과 비교", "0.5배", "Artist 1인 평균 20"],
  ]);
  await press("전체 보기로 돌아가기"); await settle();
  mocks.teamOverview.mockImplementation((f) => f.projectId ? new Promise(() => {}) : Promise.resolve(base));
  await click(".uv-projects .uv-row:last-child"); await settle(); // 읽는 동안에도 자리는 그대로, 값은 비운다
  expect(cells().map((cell) => cell[1])).toEqual(["—", "—", "—"]);
});

it.each(["그룹", "멤버"])("%s의 첫 조회가 실패해도 요약 자리를 남기고, 안내는 고른 언어로 나온다", async (axis) => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  await render({});
  mocks.teamOverview.mockRejectedValue(new Error("offline"));
  await (axis === "그룹" ? pickRow(".uv-groups", "Artist") : pickRow(".uv-members", "OldWorker"));
  expect(host.querySelector(".usage-view > .uv-wait.error")!.textContent).toBe("사용량을 불러오지 못했습니다.");
  await act(async () => { setLang("en"); });
  expect(host.querySelector(".usage-view > .uv-wait.error")!.textContent).not.toMatch(/[가-힣]/);
});

it("일반 멤버가 프로젝트를 골라도 크레딧 카드 아래 칸이 남는다 — 멤버 칸은 없다", async () => {
  mocks.creditPlan.mockResolvedValue({ month: "2026-12", configured: true, my_group: { ...groupRow("Artist"), my_quota: 100, my_remaining: 90, my_quota_source: "auto" } });
  mocks.teamOverview.mockResolvedValue({ ...withRows, usage_scope: "mine", ledger: { spend: 1, refund: 0, net: 1 } });
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" scope="mine" />)); await settle();
  await click(".uv-projects .uv-row"); await settle();
  expect([...host.querySelectorAll(".uv-strip > div > span")].map((cell) => cell.textContent)).toEqual(["가장 많이 쓴 모델", "최종 1개당 크레딧"]);
});

it("그룹을 바꾸면 요약·멤버·모델·프로젝트·추이가 새 그룹 값이 되고, 늦게 온 앞 그룹 응답은 섞이지 않는다", async () => {
  const late: (() => void)[] = [];
  const reply = <T,>(groupId: string | undefined, value: T) => (groupId === "Artist"
    ? new Promise<T>((resolve) => { late.push(() => resolve(value)); }) : Promise.resolve(value));
  const usage = (tag: string, count: number) => ({ ...TWO, totals: { ...TWO.totals, count, credits: count },
    by_worker: [{ creator_uid: `w${tag}`, creator_name: `Person${tag}`, count, credits: count }],
    by_model: [{ model: `model${tag}`, count, credits: count, final_count: 0 }],
    by_project: [{ project_id: `p${tag}`, project_name: `Project${tag}`, count, credits: count, elapsed_seconds: 0, final_count: 0 }] });
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ["Date"] }); // 그래프 범위에 자료의 날짜가 늘 들게 한다
  const counts: Record<string, number> = { Artist: 777, Lead: 55 };
  mocks.creditPlan.mockResolvedValue(PLAN);
  mocks.teamOverview.mockImplementation((f) => reply(f.groupId, usage(f.groupId ?? "All", counts[f.groupId] ?? 9)));
  mocks.teamTimeseries.mockImplementation((_bucket, f) => reply(f.groupId, { buckets: [{ bucket: "2026-12-22", count: 1, credits: counts[f.groupId] ?? 9 }] }));
  await render({});
  expect(host.textContent).toContain("PersonAll");
  await pickRow(".uv-groups", "Artist"); await pickRow(".uv-groups", "Lead");
  expect(late.length).toBeGreaterThan(1);
  const seen = () => { const text = host.textContent!;
    return [["Person", "Project", "model"].map((kind) => ["All", "Artist", "Lead"].filter((tag) => text.includes(kind + tag))), host.querySelector(".usage-stat-grid strong")!.textContent, text.includes("777"), host.querySelector('[data-bucket="2026-12-22"] .uv-bar') !== null, host.querySelector(".uv-chart .pill.now text")!.textContent]; };
  const lead = [[["Lead"], ["Lead"], ["Lead"]], "55", false, true, "오늘 누적 55"];
  expect(seen()).toEqual(lead);
  await act(async () => { late.forEach((send) => send()); }); await settle();
  expect(seen()).toEqual(lead);
});

it("한 사람의 계정이 둘인 그룹은 생성한 멤버의 분모를 사람 수처럼 적지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [{ ...groupRow("Artist"), member_count: 2 }, groupRow("Lead")] }); // Artist 는 계정 둘·사람 하나(u)
  await render({});
  const cell = () => [...host.querySelectorAll(".usage-overview .usage-stat-grid > div")].find((item) => item.textContent!.startsWith("생성한 멤버"))!.textContent;
  await pickRow(".uv-groups", "Artist");
  expect(cell()).toContain("생성한 멤버1 / 계정 2개");
  await pickRow(".uv-groups", "Lead");
  expect(cell()).toContain("생성한 멤버1 / 1명");
});

it("사람을 누르면 그 사람 한도·순위가 나오고, 다른 그룹으로 옮기면 그 사람은 풀린다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [{ ...share("u", "Artist"), used_period: 12, remaining: 88 }, { ...share("v", "Lead"), used_period: 34, remaining: 66 }] });
  mocks.teamOverview.mockResolvedValue({ ...TWO, by_project: withRows.by_project });
  await render({});
  const picked = (table: string) => [...host.querySelectorAll(`${table} .uv-pick`)].map((button) => [button.textContent, button.getAttribute("aria-pressed")]);
  await pickRow(".uv-members", "OldWorker");
  expect(host.querySelector(".credit-card")!.textContent).toMatch(/OldWorker.*이번 달 한도100.*이번 달 사용12한도의 12%.*남음88/);
  expect(picked(".uv-members")).toEqual([["Other", "false"], ["OldWorker", "true"]]); // 고른 사람만 켜지고 목록은 그대로다
  // 사람과 프로젝트는 하나만 걸린다
  const drill = () => { const last = mocks.teamTimeseries.mock.calls.at(-1)![1]; return [last.creatorUid, last.projectId]; };
  expect(drill()).toEqual(["u", undefined]);
  await click(".uv-projects tbody tr"); await settle();
  expect(drill()).toEqual([undefined, "p"]);
  expect(picked(".uv-members").every(([, on]) => on === "false")).toBe(true);
  await pickRow(".uv-members", "OldWorker");
  expect(drill()).toEqual(["u", undefined]);
  expect(host.querySelector(".usage-overview")!.textContent).toContain("크레딧 순위2위 / 2명");
  await pickRow(".uv-groups", "Artist"); // 그 사람이 속한 그룹 — 함께 걸린다
  expect(lastFilters()[1]).toEqual(["Artist", "u"]);
  await pickRow(".uv-groups", "Lead");
  expect(lastFilters()[1]).toEqual(["Lead", undefined]);
  await press("전체 보기로 돌아가기"); await settle();
  expect(lastFilters()[1]).toEqual([undefined, undefined]);
});

it("재조회에서 고른 그룹이 지워지거나 사람이 다른 그룹으로 옮겨지면 그 선택을 푼다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  await render({});
  await pickRow(".uv-groups", "Artist"); await pickRow(".uv-members", "OldWorker");
  expect(lastFilters()[1]).toEqual(["Artist", "u"]);
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("u", "Lead"), share("v", "Lead")] });
  await render({ reloadSignal: 1 }); await settle();
  expect(lastFilters()[1]).toEqual(["Artist", undefined]);
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [groupRow("Lead")] });
  mocks.teamOverview.mockRejectedValue(new Error("offline")); // 사용량 조회가 실패해도 옛 그룹 값이 남지 않는다
  await render({ reloadSignal: 2 }); await settle();
  expect(host.querySelector(".uv-crumbs")).toBeNull();
  expect(lastFilters()[1]).toEqual([undefined, undefined]);
});

it("고른 그룹·사람은 사용량과 추이의 실제 요청 주소에 실린다", async () => {
  const { manageApi } = await vi.importActual<typeof import("../src/lib/manageApi")>("../src/lib/manageApi");
  const fetchMock = vi.fn(async (_url: string) => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const filters = { workspaceId: "ws", groupId: "Artist", creatorUid: "u" };
    await manageApi.teamOverview(filters);
    await manageApi.teamTimeseries("day", { ...filters, creditPeriod: "week" });
    const sent = fetchMock.mock.calls.map(([url]) => new URL(String(url), "http://localhost"));
    expect(sent.map((url) => url.pathname)).toEqual(["/api/manage/team-overview", "/api/manage/team-timeseries"]);
    expect(sent[1].searchParams.get("credit_period")).toBe("week");
    for (const url of sent) expect([url.searchParams.get("workspace_id"), url.searchParams.get("group_id"), url.searchParams.get("creator_uid")]).toEqual(["ws", "Artist", "u"]);
  } finally { vi.unstubAllGlobals(); }
});

it("소속을 잠시 알 수 없다가 다른 그룹으로 옮겨진 사람도 푼다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  await render({});
  await pickRow(".uv-groups", "Artist"); await pickRow(".uv-members", "OldWorker");
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("v", "Lead")] }); // 계정이 두 그룹으로 갈려 한도 줄이 빠졌다
  await render({ reloadSignal: 1 }); await settle();
  expect(lastFilters()[1]).toEqual(["Artist", "u"]);
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("u", "Lead"), share("v", "Lead")] });
  await render({ reloadSignal: 2 }); await settle();
  expect(lastFilters()[1]).toEqual(["Artist", undefined]);
});

it("처음부터 소속을 알 수 없던 사람도 다른 그룹으로 정해지면 푼다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("v", "Lead")] }); mocks.teamOverview.mockResolvedValue(TWO);
  await render({}); await pickRow(".uv-groups", "Artist"); await pickRow(".uv-members", "OldWorker");
  expect(lastFilters()).toEqual([["Artist", "u"], ["Artist", "u"]]);
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("u", "Lead"), share("v", "Lead")] });
  await render({ reloadSignal: 1 }); await settle();
  expect(lastFilters()[1]).toEqual(["Artist", undefined]);
  expect(host.querySelector('[aria-label="멤버 풀기"]')).toBeNull();
  expect(host.querySelector(".uv-strip")!.parentElement!.textContent).toContain("그룹 사용 현황");
});

it("크레딧 정보를 볼 수 없게 되면 고른 그룹을 푼다 — '그룹 없음'으로 보이지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  await render({}); await pickRow(".uv-groups", "Artist");
  mocks.creditPlan.mockRejectedValue(new HttpError(403, "forbidden"));
  await render({ reloadSignal: 1 }); await settle();
  expect(host.querySelector(".uv-crumbs")).toBeNull();
  expect(host.textContent).not.toContain("그룹 없음");
  expect(lastFilters()[1]).toEqual([undefined, undefined]);
});

it("멤버 목록이 옛것이라 다른 그룹 사람을 골라도 그 그룹의 한도를 보이지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [share("u", "Lead")] }); mocks.teamOverview.mockResolvedValue(TWO);
  await render({}); await pickRow(".uv-groups", "Artist"); await pickRow(".uv-members", "OldWorker");
  expect(host.querySelector(".credit-card")!.textContent).toContain("지금 이 그룹에 있지 않아 한도를 표시하지 않습니다");
  expect(host.querySelector(".uv-limit")).toBeNull();
});

it("그룹 표의 남음 합계는 매월 한도 그룹만 더한다고 적고, 그런 그룹이 없으면 0 이 아니라 '—' 다", async () => {
  const weekly = { ...groupRow("Weekly"), limit_period: "week" };
  const total = () => host.querySelector(".uv-sum")!.lastElementChild!.textContent;
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [weekly] });
  await render({});
  expect(total()).toBe("남음(매월 한도 그룹) —");
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [weekly, groupRow("Artist")] });
  await render({ reloadSignal: 1 }); await settle();
  expect(total()).toBe("남음(매월 한도 그룹) 90");
});

it("'그룹 없음'은 미상 기록만 있어도 줄이 남는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, unassigned: { ...PLAN.unassigned, unknown_month: 2 } });
  await render({});
  expect(host.querySelector(".uv-groups")!.textContent).toContain("그룹 없음");
});

it("화면 전체에 적용한 모델도 보는 범위에 적고, 전체 보기로 함께 푼다", async () => {
  await render({});
  await press("화면 전체에"); await chooseModel(); await settle();
  expect(host.querySelector('[aria-label="모델 풀기"]')!.textContent).toContain("m1");
  await press("전체 보기로 돌아가기"); await settle();
  expect(host.querySelector(".uv-crumbs")).toBeNull();
  expect(mocks.teamTimeseries.mock.calls.at(-1)![1].model).toBeUndefined();
});

it("화면 전체에 적용한 기간과 모델은 하나씩 풀린다 — 기간만 풀면 모델은 모든 칸에 남는다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN);
  await render({}); await press("이번 기간 12.01 ~ 12.31");
  await press("화면 전체에"); await chooseModel(); await settle();
  mocks.teamOverview.mockClear();
  await click('[aria-label="기간 풀기"]'); await settle();
  expect(host.querySelector('[aria-label="기간 풀기"]')).toBeNull();
  expect(host.querySelector('[aria-label="모델 풀기"]')!.textContent).toContain("m1");
  // 요약(전체 기간)과 멤버 표(이번 기간)를 다시 읽고, 둘 다 모델이 걸린다
  expect(mocks.teamOverview.mock.calls.map(([f]) => [f.dateFrom, f.model]).sort()).toEqual([[undefined, "m1"], ["2026-12-01", "m1"]]);
  await click('[aria-label="모델 풀기"]'); await settle();
  expect(host.querySelector(".uv-crumbs")).toBeNull();
  mocks.teamOverview.mockClear();
  await chooseModel(); await settle(); // 다 푼 뒤 고른 모델은 다시 그래프에만 걸린다
  expect(host.querySelector(".uv-crumbs")).toBeNull();
  expect(mocks.teamOverview).not.toHaveBeenCalled();
});

it("누적이 한도 장부와 다르면 남음을 적지 않고 기준이 다르다고 알린다 · 추이 실패 때 0 을 쓴 값처럼 보이지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue(TWO);
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ["Date"] });
  try {
    mocks.teamTimeseries.mockResolvedValue({ buckets: [{ bucket: "2026-12-22", count: 1, credits: 10 }] });
    await render({}); await pickRow(".uv-groups", "Artist");
    expect(host.querySelector(".uv-left-text")!.textContent).toBe("남음 90");
    mocks.teamTimeseries.mockResolvedValue({ buckets: [{ bucket: "2026-12-22", count: 1, credits: 9.99 }] });
    await render({ reloadSignal: 1 }); await settle();
    expect(host.querySelector(".uv-left-text")).toBeNull();
    expect(host.textContent).toContain("이 그래프는 MV 생성 기록 기준이라");
    mocks.teamTimeseries.mockRejectedValue(new Error("trend"));
    await pickRow(".uv-groups", "Lead");
    await act(async () => host.querySelector<SVGRectElement>(".credit-chart rect.hit")!.focus());
    expect(host.querySelector(".credit-chart-tip")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("그룹 전체 방식 그룹의 사람을 고르면 누적 그래프의 한도와 남음이 그룹 값이라고 적는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [{ ...groupRow("Artist"), limit_mode: "group", used_period: 24, remaining: 76 }, groupRow("Lead")],
    members: [{ ...share("u", "Artist"), limit_mode: "group", remaining: 76 }] });
  mocks.teamOverview.mockResolvedValue(TWO);
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ["Date"] });
  try {
    mocks.teamTimeseries.mockResolvedValue({ buckets: [{ bucket: "2026-12-22", count: 1, credits: 10 }] });
    await render({}); await pickRow(".uv-members", "OldWorker");
    expect(host.querySelector(".uv-limit-text")!.textContent).toBe("그룹 전체 이번 달 한도 100");
    expect(host.querySelector(".uv-left-text")!.textContent).toBe("그룹 전체 남음 76");
    expect(host.querySelector(".credit-card")!.textContent).toMatch(/이번 달 사용10.*그룹 전체 남음76/);
    // 1인당 방식(옛 서버도 같다)의 사람에게는 붙이지 않는다
    mocks.creditPlan.mockResolvedValue(PLAN); await render({ reloadSignal: 1 }); await settle();
    expect(host.querySelector(".uv-limit-text")!.textContent).toBe("이번 달 한도 100");
    expect(host.querySelector(".uv-left-text")!.textContent).toBe("남음 90");
  } finally { vi.useRealTimers(); }
});
it.each(["모델", "프로젝트"])("%s로 좁힌 누적 그래프에는 한도와 남음을 그리지 않는다", async (axis) => {
  mocks.creditPlan.mockResolvedValue(PLAN); mocks.teamOverview.mockResolvedValue({ ...TWO, by_project: withRows.by_project });
  mocks.teamTimeseries.mockResolvedValue({ buckets: [{ bucket: "2026-12-22", count: 1, credits: 10 }] });
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ["Date"] });
  try {
    await render({}); await pickRow(".uv-groups", "Artist");
    expect(host.querySelector(".uv-limit")).not.toBeNull();
    expect(host.querySelector(".uv-left-text")).not.toBeNull();
    await (axis === "모델" ? chooseModel() : click(".uv-projects tbody tr")); await settle();
    expect(mocks.teamTimeseries.mock.calls.at(-1)![1]).toMatchObject(axis === "모델" ? { model: "m1" } : { projectId: "p" });
    expect(host.querySelector(".credit-chart")).not.toBeNull();
    expect(host.querySelector(".uv-limit")).toBeNull();
    expect(host.querySelector(".uv-left-text")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("한도를 하나로 정할 수 없는 사람(계정이 여러 그룹이거나 이어진 계정이 없음)은 숫자 없이 안내만 한다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: [] }); mocks.teamOverview.mockResolvedValue(TWO);
  await render({}); await pickRow(".uv-members", "OldWorker");
  const card = host.querySelector(".credit-card")!;
  expect(card.textContent).toContain("이 사람의 한도를 하나로 정할 수 없어 표시하지 않습니다.");
  expect(card.querySelector(".credit-pool-grid")).toBeNull();
});

it("그룹 한도 없이 개인 한도만 정한 그룹을 할당 없음이라 적지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [{ ...groupRow("Artist"), monthly_limit: null, quota_total: null, quota_fixed: 400, remaining: null }] });
  await render({}); await pickRow(".uv-groups", "Artist");
  expect(host.querySelector(".credit-card")!.textContent).toContain("직접 400 포함");
  expect(host.querySelector(".credit-card")!.textContent).toContain("그룹 한도 없음");
  expect(host.querySelector(".credit-card")!.textContent).not.toContain("할당 없음");
});

it("옛 서버 — 그룹 할당을 주지 않으면 할당 없음이라 적지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [{ ...groupRow("Artist"), quota_total: undefined, remaining: undefined }] });
  await render({}); await pickRow(".uv-groups", "Artist");
  expect(host.querySelector(".credit-card")!.textContent).toContain("서버 업데이트 뒤 표시됩니다");
  expect(host.querySelector(".credit-card")!.textContent).not.toContain("할당 없음");
});

it("옛 서버 — 그룹 한도가 그룹 전체 값이던 서버의 숫자를 인당 크레딧으로 적지 않는다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, groups: [{ ...groupRow("Artist"), monthly_limit: 1000, member_count: 4, quota_total: undefined }] });
  await render({}); await pickRow(".uv-groups", "Artist");
  expect(host.querySelector(".uv-groups")!.textContent).not.toContain("1,000");
  const card = host.querySelector(".credit-card")!.textContent!;
  expect(card).not.toContain("1,000");
  expect(card).toContain("인당 크레딧—서버 업데이트 뒤 표시됩니다");
});

it("옛 서버 — 사람 한도와 '그룹 없음' 거르기가 없으면 안내만 하고 누를 수 없다", async () => {
  mocks.creditPlan.mockResolvedValue({ ...PLAN, members: undefined, unassigned: { member_count: 1, used_month: 5, unknown_month: 0 } });
  mocks.teamOverview.mockResolvedValue(TWO);
  await render({});
  expect(host.querySelector(".uv-groups")!.textContent).toContain("그룹 없음");
  expect([...host.querySelectorAll(".uv-groups .uv-pick")].map((button) => button.textContent)).toEqual(["Artist", "Lead"]);
  await pickRow(".uv-members", "OldWorker");
  expect(host.querySelector(".credit-card")!.textContent).toContain("사람별 한도는 서버 업데이트 뒤 표시됩니다");
});
