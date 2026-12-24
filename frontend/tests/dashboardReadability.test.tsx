// @vitest-environment jsdom
// 대시보드 시인성·정보 갱신(Jay 2026-12-16 시안) — 공유 칸(옛 서버 '—'), 생성한 멤버 / 공간 멤버, 공간 미확인 넷째 칸,
// 시퀀스 머리·0% 회색, 머리 고르기, 기간 막대 정보 상자, 빈 그룹 한 줄·인당 크레딧, 잔액 그래프 정보 상자.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceUsageDashboard } from "../src/components/manage/WorkspaceUsageDashboard";
import { UsageTrendChart } from "../src/components/manage/UsageTrendChart";
import { GroupLimitTable } from "../src/components/manage/GroupLimitTable";
import { UsageBasis } from "../src/components/common/UsageBasis";
import { addDays, balanceTip, projectDepletion, todayLocal } from "../src/lib/creditPlan";
import { setLang } from "../src/lib/i18n";

const mocks = vi.hoisted(() => ({ workspaces: vi.fn(), teamOverview: vi.fn(), teamTimeseries: vi.fn(), creditPlan: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks }));
vi.mock("../src/lib/modelCatalog", async (original) => ({
  ...(await original<typeof import("../src/lib/modelCatalog")>()),
  useModelDisplayName: () => (code?: string | null) => code ?? "",
}));

const OVERVIEW = {
  totals: { count: 10, credits: 100, workers: 2, projects: 1, models: 1, final_count: 2, shared_count: 4, estimated_count: 0, elapsed_seconds: 0, features: 0 },
  by_worker: [
    { creator_uid: "u1", creator_name: "제이", count: 6, credits: 60, elapsed_seconds: 0, final_count: 0, shared_count: 3 },
    { creator_uid: "u2", creator_name: "리버", count: 4, credits: 40, elapsed_seconds: 0, final_count: 2 }, // 옛 서버 — 공유 없음
  ],
  by_project: [{ project_id: "p", project_name: "P", count: 10, credits: 100, elapsed_seconds: 0, final_count: 2, shared_count: 0 }],
  by_model: [{ model: "m1", count: 10, credits: 100, final_count: 2 }],
  by_output_type: [], output_models: [], worker_models: [], project_models: [], matrix: [],
  folder_efficiency: [{ project_id: "p", project_name: "P", folder_path: "e001/c0010", episode: "e001", scene: "c0010", count: 10,
    final_count: 0, shared_count: 4, credits: 100, yield_percent: 0, final_rate_tenths: 0, attempts_per_final: null }],
  ledger: { spend: 100, refund: 5, net: 95, unknown_workspace: { count: 3, spend: 12, refund: 1 } },
};

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLang("ko");
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 14 }] });
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  mocks.teamTimeseries.mockResolvedValue({ buckets: [{ bucket: todayLocal(), count: 2, credits: 30 }] });
  mocks.creditPlan.mockResolvedValue({ month: "2026-12", configured: false });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const text = (selector: string) => host.querySelector(selector)?.textContent ?? "";
const cells = (row: Element) => [...row.children].map((cell) => cell.textContent);

it("머리 '멤버 N명'·출처 줄, 공유·최종 비율, 생성한 멤버 / 공간 멤버, 공간 미확인 넷째 칸", async () => {
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" />));
  await settle();
  expect(text(".usage-title p")).toContain("멤버 14명");
  expect(text(".work-source-label")).toContain("MV 생성 기록 기준 · 팀 에이전트 자동 보고");
  const stats = [...host.querySelectorAll(".usage-overview .usage-stat-grid > div")].map((cell) => cell.textContent);
  expect(stats).toContain("공유4생성의 40.0%");
  expect(stats).toContain("최종 선택2생성의 20.0%");
  expect(stats).toContain("생성한 멤버2 / 14명1인 평균 5개");
  const ledger = host.querySelector(".usage-ledger-grid")!;
  expect(ledger.classList.contains("cols-4")).toBe(true);
  expect(ledger.querySelector(".warn")!.textContent).toBe("공간 미확인 거래123건 · 환불 1 · 위 합계에 안 듦");
});

it("멤버 표 생성·공유·최종·크레딧 — 옛 서버 공유는 '—', 0 도 '0 0.0%'로 적고 흐리게 · 프로젝트를 펼치면 에피소드 / 시퀀스와 공유·최종 %", async () => {
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" />));
  await settle();
  const memberTable = host.querySelector(".uv-members")!;
  expect(cells(memberTable.querySelector("thead tr")!)).toEqual(["멤버", "생성", "공유", "최종", "크레딧"]);
  const [jay, river] = [...memberTable.querySelectorAll("tbody tr")];
  expect(cells(jay)).toEqual(["제이", "6", "350.0%", "00.0%", "60"]);
  // 개수와 % 는 따로 오른쪽 끝을 맞춘다 — 두 조각
  expect([...jay.children[2].children].map((part) => part.textContent)).toEqual(["3", "50.0%"]);
  expect([...jay.children[3].children].every((part) => part.classList.contains("mtable-dim"))).toBe(true);
  expect(cells(river)[2]).toBe("—");
  const projects = host.querySelector(".uv-projects")!;
  expect(cells(projects.querySelector("thead tr")!)).toEqual(["프로젝트", "생성", "공유", "최종 (Yield)", "크레딧", "비중"]);
  const rows = () => [...projects.querySelectorAll("tbody tr")].map(cells);
  expect(rows()).toEqual([["P", "10", "00.0%", "220.0%", "100", "100.0%"], ["e001/c0010", "10", "440.0%", "00.0%", "100", "100.0%"]]);
  await act(async () => projects.querySelector<HTMLButtonElement>(".mtable-fold")!.click()); // 접기는 고르기가 아니다
  expect(rows()).toHaveLength(1);
  expect(host.querySelector(".uv-crumbs")).toBeNull();
});

it("프로젝트 표의 공유·최종 — 올리면 막대가 모델 색으로 나뉘고 모델별 개수 카드, 옛 서버면 카드 없음", async () => {
  const folder = OVERVIEW.folder_efficiency[0];
  const picked = (models: [string, number, number][]) => models.map(([model, shared_count, final_count]) => ({ model, shared_count, final_count }));
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW,
    by_project: [{ ...OVERVIEW.by_project[0], count: 20, shared_count: 6, final_count: 1 }],
    folder_efficiency: [{ ...folder, shared_count: 4, models: picked([["m1", 1, 0], ["m2", 3, 0]]) },
      { ...folder, folder_path: "e002", episode: "e002", scene: null, shared_count: 2, final_count: 1, yield_percent: 10, models: picked([["m1", 2, 1]]) }] });
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" />));
  await settle();
  const cell = (row: number, column: number) => host.querySelectorAll(".uv-projects tbody tr")[row].children[column];
  const card = async (row: number, column: number) => {
    await act(async () => cell(row, column).querySelector<HTMLElement>(".uv-models")!.focus());
    const tip = document.querySelector(".uv-tip")!;
    return [".uv-tip-value", ".uv-tip-date"].map((name) => tip.querySelector(name)!.textContent)
      .concat([...tip.querySelectorAll(".uv-tip-models p")].map((line) => line.textContent));
  };
  expect(cell(1, 2).querySelectorAll("u")).toHaveLength(0);
  expect(await card(1, 2)).toEqual(["4개", "e001 / c0010 공유 · 생성 10개의 40.0%", "M23개", "M11개"]);
  expect([...cell(1, 2).querySelectorAll("u")].map((item) => item.style.flexGrow)).toEqual(["3", "1"]);
  expect(await card(0, 2)).toEqual(["6개", "P 공유 · 생성 20개의 30.0%", "M13개", "M23개"]); // 프로젝트 = 폴더의 합
  expect(await card(2, 3)).toEqual(["1개", "e002 최종 · 생성 10개의 10.0%", "M11개"]);
  expect(cell(1, 3).querySelector(".uv-models")).toBeNull(); // 0 은 올려도 그대로
  const focused = cell(2, 3).querySelector<HTMLElement>(".uv-models")!;
  const hover = (type: string) => act(async () => { focused.dispatchEvent(new MouseEvent(type, { bubbles: true })); });
  await hover("mouseover"); await hover("mouseout");
  expect(document.querySelector(".uv-tip")).not.toBeNull(); // 키보드 초점이 있으면 마우스가 나가도 남는다
  focused.getBoundingClientRect = () => new DOMRect(300, 400, 100, 20);
  await act(async () => { host.querySelector(".uv-scroll")!.dispatchEvent(new Event("scroll")); });
  expect(document.querySelector<HTMLElement>(".uv-tip")!.style.top).toBe("392px"); // 굴리면 칸을 따라간다
  const matches = focused.matches.bind(focused); // jsdom 은 :hover 를 모른다
  focused.matches = (selector: string) => selector === ":hover" || matches(selector);
  await act(async () => focused.blur());
  expect(document.querySelector(".uv-tip")).not.toBeNull(); // 마우스가 올라 있으면 초점이 떠나도 남는다
  focused.matches = matches;
  await act(async () => focused.focus()); await act(async () => focused.blur());
  expect(document.querySelector(".uv-tip")).toBeNull();
  await hover("mouseover"); expect(document.querySelector(".uv-tip")).not.toBeNull();
  await hover("mouseout"); expect(document.querySelector(".uv-tip")).toBeNull();
  mocks.teamOverview.mockResolvedValue(OVERVIEW);
  await act(async () => root.render(<WorkspaceUsageDashboard key="old" workspaceId="a" />));
  await settle();
  expect(host.querySelector(".uv-projects .uv-models")).toBeNull();
});

it("프로젝트가 빈 글자인 줄과 없는(NULL) 줄은 폴더·모델 수를 섞지 않는다 · 색은 올린 순서가 아니라 많이 쓴 순", async () => {
  const project = OVERVIEW.by_project[0], folder = OVERVIEW.folder_efficiency[0];
  const line = (project_id: string | null, model: string) => ({ ...folder, project_id, shared_count: 1, models: [{ model, shared_count: 1, final_count: 0 }] });
  const used = Array.from({ length: 7 }, (_, i) => ({ model: `big${i}`, count: 1, credits: 70 - i, final_count: 0 }));
  mocks.teamOverview.mockResolvedValue({ ...OVERVIEW, by_model: [...used, { model: "small", count: 1, credits: 1, final_count: 0 }],
    by_project: [{ ...project, project_id: "", shared_count: 1 }, { ...project, project_id: null, shared_count: 1 }],
    folder_efficiency: [line("", "small"), line(null, "big6")] });
  vi.resetModules();
  const { WorkspaceUsageDashboard: Fresh } = await import("../src/components/manage/WorkspaceUsageDashboard"); // 색 배정을 처음부터
  await act(async () => root.render(<Fresh workspaceId="a" />));
  await settle();
  const rows = [...host.querySelectorAll(".uv-projects tbody tr:not(.uv-child)")];
  const card = async (row: Element) => {
    await act(async () => row.querySelector<HTMLElement>(".uv-models")!.focus());
    const lines = [...document.querySelectorAll<HTMLElement>(".uv-tip .uv-tip-models p")];
    return lines.map((item) => [item.textContent, item.querySelector("i")!.style.background]);
  };
  expect(await card(rows[0])).toEqual([["Small1개", "rgb(139, 144, 156)"]]); // 먼저 올려도 많이 쓴 모델의 색을 뺏지 않는다
  expect(await card(rows[1])).toEqual([["Big61개", "rgb(168, 112, 74)"]]);
  const { modelParts, OTHER_MODEL_COLOR } = await import("../src/lib/modelColors");
  const chart = modelParts([{ model: "newA", value: 2 }, { model: "newB", value: 1 }]).map((part) => part.color);
  expect(new Set([...chart, OTHER_MODEL_COLOR]).size).toBe(3); // 표가 일곱 자리를 다 써도 그래프 모델은 제 색을 받는다
});

it("머리 고르기 — 사용량을 누르면 열린 판을 닫고, 워크스페이스는 닫혀 있을 때만 연다 · 워크스페이스 판에선 출처 줄을 숨긴다", async () => {
  const toggle = vi.fn();
  const render = async (consoleOpen: boolean) => {
    await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" consoleOpen={consoleOpen} onToggleConsole={toggle} tableSlot={<div data-slot />} />));
    await settle();
  };
  const press = async (label: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>(".usage-view-switch button")].find((b) => b.textContent === label)!;
    await act(async () => button.click());
  };
  await render(false);
  expect([...host.querySelectorAll(".usage-view-switch button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")]))
    .toEqual([["사용량", "true"], ["워크스페이스", "false"]]);
  await press("사용량");
  expect(toggle).not.toHaveBeenCalled();
  await press("워크스페이스");
  expect(toggle).toHaveBeenCalledTimes(1);
  await render(true);
  expect(host.querySelector(".work-source-label")).toBeNull();
  await press("워크스페이스");
  expect(toggle).toHaveBeenCalledTimes(1);
  await press("사용량");
  expect(toggle).toHaveBeenCalledTimes(2);
});

it("기간 막대 — 오늘 칸 표시, 초점을 두면 쓴 크레딧·생성 수·생성당 카드, 화살표로 옆 날", async () => {
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" />));
  await settle();
  const today = host.querySelector(`[data-bucket="${todayLocal()}"]`)!;
  expect(today.querySelector(".uv-bar")).not.toBeNull();
  expect(today.querySelector(".uv-today")!.textContent).toBe("오늘");
  const hit = host.querySelector<SVGRectElement>(".credit-chart rect.hit")!;
  await act(async () => hit.focus());
  const lines = () => [...host.querySelectorAll('.credit-chart-tip > span')].map((line) => line.textContent);
  const value = () => host.querySelector(".uv-tip-value")!.textContent;
  expect([value(), ...lines()]).toEqual(["30", "생성 수2개", "생성당 크레딧15"]);
  expect(host.querySelector(".uv-tip-date")!.textContent).toMatch(/ · 오늘 쓴 크레딧$/);
  await act(async () => hit.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect([value(), ...lines()]).toEqual(["0", "생성 수0개"]);
});

const day = (offset: number) => addDays(todayLocal(), offset);
const HISTORY = [
  { day: day(-6), credits: 10000 }, { day: day(-5), credits: 9000 }, // -4 은 확인 없음
  { day: day(-3), credits: 7000 }, { day: day(-2), credits: 6000 }, { day: day(0), credits: 5000 },
];
const TOPUPS = [{ id: "t1", day: day(-3), credits: 1000, note: "급히" }];
const group = (id: string, members: number, used: number) => ({
  id, name: id, monthly_limit: 100, limit_period: "month" as const, member_count: members, used_month: used, used_period: used,
  unknown_month: 0, remaining: 100 - used, unknown_since_base: 0, estimated: false, quota_total: 100,
});

it("잔액 정보 — 확인한 날은 앞 확인 대비·그 사이 추가·쓴 양, 확인 없는 날은 이은 값", () => {
  expect(balanceTip(HISTORY, TOPUPS, day(-3))).toEqual({
    day: day(-3), balance: 7000, observed: true, prevDay: day(-5), change: -2000, topups: TOPUPS, spent: 3000,
  });
  expect(balanceTip(HISTORY, TOPUPS, day(-4))).toMatchObject({ balance: 8000, observed: false, change: null, spent: null });
  expect(balanceTip(HISTORY, TOPUPS, day(-7))).toBeNull();
  expect(balanceTip(HISTORY, TOPUPS, day(1))).toBeNull();
});

it.each([
  ["2020-12-31", "오늘", true], ["2021-01-01", "12/31", true],
  ["2021-01-09", "12/31", false], [undefined, "12/31", false],
] as const)("잔액 확인일과 소진 예상은 서버 날짜 기준 (%s)", async (today, label, expected) => {
  const history = [29, 30, 31].map(d => ({ day: "2020-12-" + d, credits: 4000 - d * 100 }));
  const rows = Array.from({ length: 14 }, (_, index) => ({ bucket: addDays("2020-12-29", index), count: 0, credits: 0 }));
  await act(async () => root.render(<UsageTrendChart rows={rows} unit="recent" metric="credits" chargeDays={[]} today={today ?? todayLocal()} message=""
    top={{ kind: "balance", history, topups: [], projection: projectDepletion(history, 7, today) }} />));
  expect(host.querySelector(".pill.now text")?.textContent).toBe(label + " 900");
  expect(!!host.querySelector(".credit-chart .projection")).toBe(expected);
});

it("추이 그래프 — 아직 오지 않은 날에는 사용 0 이 아니라 오지 않은 날이라고 적는다", async () => {
  const rows = ["2026-12-22", "2026-12-23"].map((bucket, index) => ({ bucket, count: index ? 0 : 2, credits: index ? 0 : 30 }));
  await act(async () => root.render(<UsageTrendChart rows={rows} unit="recent" metric="credits" chargeDays={[]} today="2026-12-22" message="" top={null} />));
  await act(async () => host.querySelector<SVGRectElement>(".hit")!.focus());
  expect(text(".credit-chart-tip")).toContain("생성 수2개");
  await act(async () => { host.querySelector(".hit")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(text(".credit-chart-tip")).toBe("12월 23일 (수)아직 오지 않은 날입니다");
});

it("누적 그래프 — 한도 기간이 바뀌는 날에만 선을 끊고, 하루짜리 기간도 점으로 남긴다", async () => {
  const draw = async (values: number[], starts: number[]) => {
    const days = values.map((_, index) => addDays("2026-12-20", index));
    await act(async () => root.render(<UsageTrendChart rows={days.map((bucket) => ({ bucket, count: 1, credits: 1 }))} unit="recent" metric="credits" chargeDays={[]} today={days.at(-1)!} message=""
      top={{ kind: "sum", sums: new Map(days.map((day, index) => [day, values[index]])), starts: new Set(starts.map((index) => days[index])), limit: null, limitLabel: "", limitFrom: days[0], remaining: null }} />));
    return [[...host.querySelectorAll("polyline.line")].map((line) => line.getAttribute("points")!.split(" ").length), host.querySelectorAll("circle.dot").length];
  };
  expect(await draw([30, 20, 10], [0, 1, 2])).toEqual([[1, 1, 1], 3]); // 일 한도 — 날마다 새 기간
  expect(await draw([5, 10, 30, 40], [2])).toEqual([[2, 2], 1]); // 새 기간의 첫날이 더 커도 잇지 않는다
});

it("추이 그래프 — 막대가 좁아도 작은 값은 반올림하지 않는다", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({ bucket: addDays("2026-12-01", index), count: 1, credits: index ? 1.49 : 1234.56 })); // 폭 1000 ÷ 20칸 = 46px
  await act(async () => root.render(<UsageTrendChart rows={rows} unit="month" metric="credits" chargeDays={[]} today="2026-12-22" message="" top={null} />));
  expect([...host.querySelectorAll(".uv-value")].slice(0, 2).map((item) => item.textContent)).toEqual(["1,235", "1.49"]);
});

it("크레딧 풀 — 빈 그룹은 한 줄·인당 크레딧 머리, 소진 알약, 잔액 그래프에 올리면 그날 정보 상자", async () => {
  mocks.creditPlan.mockResolvedValue({
    month: todayLocal().slice(0, 7), configured: true, topups: TOPUPS, history: HISTORY,
    groups: [group("RnD", 2, 10), group("빈1", 0, 0), group("빈2", 0, 0)],
    pool: { monthly_topup: 100, used_month: 10, unknown_month: 0, balance: 5000, balance_seen_at: null, month_start_balance: null,
      month_start_day: null, topups_month: { count: 1, credits: 1000 }, note: null },
  });
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId="a" />));
  await settle();
  const table = host.querySelector(".uv-groups")!;
  expect(cells(table.querySelector("thead tr")!)).toEqual(["그룹", "인원", "인당 크레딧", "사용 / 할당", "남음", "사용률"]);
  const rows = [...table.querySelectorAll("tbody tr")];
  expect(rows).toHaveLength(2);
  expect(rows[1].textContent).toContain("빈 그룹 2개 · 빈1, 빈2");
  expect([...host.querySelectorAll(".credit-warn-pill")].map((pill) => pill.textContent)).toEqual([
    expect.stringMatching(/^이 속도면 \d+\/\d+ 소진$/), expect.stringMatching(/^최근 7일 하루 평균 /),
  ]);
  const hit = host.querySelector<SVGRectElement>(".credit-chart rect.hit")!;
  hit.getBoundingClientRect = () => ({ left: 0, width: 600, top: 0, height: 10, right: 600, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
  const move = async (clientX: number) => { await act(async () => hit.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX }))); };
  await move(565); // 60일 중 57째 = day(-3)
  const tip = () => [...host.querySelectorAll(".credit-chart-tip > span")].map((line) => line.textContent);
  expect(tip()).toEqual(["잔액7,000", `${Number(day(-5).slice(5, 7))}/${Number(day(-5).slice(8, 10))} 확인보다−2,000`, "추가 크레딧 · 1회+1,000", "생성 수0개"]);
  expect(host.querySelector(".credit-chart-tip")!.textContent).toContain("메모 · 급히");
  await move(555); // day(-4) — 확인 없음
  expect(tip()[0]).toBe("잔액≈ 8,000");
  expect(host.querySelector(".credit-chart-tip")!.textContent).toContain("이날은 잔액 확인이 없어 앞뒤 확인을 이은 선입니다");
});

it("기준 글 짧은 꼴 — 기준 · M/D HH:MM 수집(기간은 카드 머리에)", async () => {
  const at = new Date(2026, 11, 16, 17, 5).getTime();
  await act(async () => root.render(<UsageBasis short value={{ basis: "api", collected_at_ms: at, period_start_ms: 0, period_end_ms: 86_400_000 }} />));
  expect(host.textContent).toBe("힉스필드 기준 · 12/16 17:05 수집");
});

it("그룹별 한도 — 머리글은 보이는 줄에서 가장 많은 기준, 다른 줄만 따로 적는다", async () => {
  type View = Parameters<typeof GroupLimitTable>[0]["view"];
  const draw = async (groups: [string, number, object?][], none?: object) => {
    const view = {
      groups: groups.map(([name, members, usage]) => ({ ...group(name, members, members), period_usage: usage })),
      unassigned: none && { member_count: 1, used_month: 1, unknown_month: 0, month_usage: none },
    } as unknown as View;
    await act(async () => root.render(<GroupLimitTable view={view} selected={null} onPick={() => {}} />));
    const marked = [...host.querySelectorAll("tbody tr")].filter((row) => row.querySelector(".credit-usage-basis"));
    return [text(".mtable-section-head span").replace("누르면 그 그룹만 봅니다", ""), marked.map((row) => row.querySelector(".mtable-chip")!.textContent)];
  };
  const api = { basis: "api" }, facts = { basis: "facts" };
  expect(await draw([["가", 1, facts], ["나", 1, api], ["다", 1, api]])).toEqual([" · 힉스필드 기준", ["가"]]);
  expect(await draw([["빈", 0, facts], ["나", 1, api]])).toEqual([" · 힉스필드 기준", []]); // 접힌 빈 그룹은 세지 않는다
  expect(await draw([["가", 1, facts], ["나", 1, api]], api)).toEqual([" · 힉스필드 기준", ["가"]]); // 그룹 없음도 한 줄
  expect(await draw([["가", 1, facts], ["나", 1, api]])).toEqual([" · MV 생성 기록 기준", ["나"]]); // 같으면 먼저 나온 것
  const day = (start: number) => ({ basis: "api", period_start_ms: start * 86_400_000, period_end_ms: (start + 1) * 86_400_000 });
  const [head, others] = await draw([["가", 1, day(1)], ["나", 1, day(2)], ["다", 1, day(2)]]); // 기간이 달라도 따로 적는다
  expect([head, others]).toEqual([expect.stringContaining("1970-01-03 ~"), ["가"]]);
  expect(host.querySelector<HTMLElement>("tbody .credit-usage-basis")!.title).toContain("1970-01-02 ~");
  const mixed = (count: number) => ({ basis: "mixed", fallback_count: count });
  expect(await draw([["가", 1, mixed(1)], ["나", 1, mixed(2)], ["다", 1, mixed(2)]])).toEqual([" · 일부 MV 기록 기준 · 2", ["가"]]);
  expect(await draw([["가", 1]])).toEqual(["", []]);
});
