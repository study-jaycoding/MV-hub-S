// @vitest-environment jsdom
// 대시보드 정보 창(Jay 2026-12-16 안 C) — 실제 HoverMetric·HoverDetail 로 개/장 단위·공유 값·멤버 창을 본다.
// (dashboardViewPanels 시험은 HoverMetric 을 가짜로 바꿔 표 모양만 본다.)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HoverDetail, HoverMetric } from "../src/components/manage/WorkspaceUsageDashboard";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const rows = [
  { model: "seedance_2_5", count: 10, credits: 30, final_count: 1, shared_count: 2, shared_credits: 6, final_credits: 3, output_type: "video" },
  { model: "nano_banana_3", count: 4, credits: 8, final_count: 0, shared_count: 2, shared_credits: 4, final_credits: 0, output_type: "image" },
  { model: "old_model", count: 1, credits: 1, final_count: 0 }, // 옛 서버 — 종류·공유 값 없음
];

const hover = async (element: Element) => { await act(async () => { (element as HTMLElement).focus(); }); };
const tooltipLines = () => [...document.querySelectorAll('[role="tooltip"] > span')].map((line) => line.textContent);

it("생성 개수 창은 영상 '개'·그림 '장'으로 센다(종류 모르면 '개')", async () => {
  await act(async () => { root.render(<HoverMetric value={15} rows={rows} metric="count" title="모델별 생성" />); });
  expect(host.textContent).toBe("15");
  await hover(host.querySelector(".usage-hover-metric")!);
  expect(document.querySelector('[role="tooltip"] .usage-tooltip-title')!.textContent).toBe("모델별 생성");
  expect(tooltipLines()).toHaveLength(3);
  expect(tooltipLines().join("|")).toMatch(/10개\|.*4장\|.*1개$/);
});

it("공유 수·공유 YIELD·공유/최종 크레딧 창", async () => {
  await act(async () => { root.render(<>
    <HoverMetric value={4} rows={rows} metric="shared" />
    <HoverMetric value={(4 / 15) * 100} rows={rows} metric="share_yield" />
    <HoverMetric value={10} rows={rows} metric="shared_credits" />
    <HoverMetric value={3} rows={rows} metric="final_credits" />
  </>); });
  const metrics = [...host.querySelectorAll(".usage-hover-metric")];
  expect(metrics.map((metric) => metric.textContent)).toEqual(["4", "26.7%", "10", "3"]);
  await hover(metrics[0]);
  expect(tooltipLines().join("|")).toMatch(/2개.*\|.*2장.*\|.*0개/);
  await hover(metrics[1]);
  expect(tooltipLines().join("|")).toMatch(/2 \/ 10 · 20\.0%.*\|.*2 \/ 4 · 50\.0%/);
  await hover(metrics[2]);
  expect(tooltipLines().join("|")).toMatch(/6 크레딧.*\|.*4 크레딧.*\|.*0 크레딧/);
});

it("HoverDetail — 올리면 받은 내용을 정보 창으로 띄우고, 내리면 닫는다", async () => {
  await act(async () => { root.render(<HoverDetail className="pills" detail={<b>멤버별 생성 · 3명</b>}><span>제이</span></HoverDetail>); });
  const trigger = host.querySelector(".pills")!;
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  await hover(trigger);
  expect(document.querySelector('[role="tooltip"]')!.textContent).toBe("멤버별 생성 · 3명");
  expect(trigger.getAttribute("aria-describedby")).toBe(document.querySelector('[role="tooltip"]')!.id);
  await act(async () => { (trigger as HTMLElement).blur(); });
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});


it("길이 창은 모델·개수·길이를 나란히 표시하고 모르는 길이는 흐리게 둔다", async () => {
  const models = [
    { ...rows[0], duration_seconds: 65, shared_duration_seconds: 4 },
    { ...rows[1], duration_seconds: null, shared_duration_seconds: null },
    { ...rows[2], duration_seconds: 5, shared_count: 0, shared_duration_seconds: null },
  ];
  await act(async () => { root.render(<>
    <HoverMetric value={70} rows={models} metric="duration" />
    <HoverMetric value={4} rows={models} metric="shared_duration" />
    <HoverMetric value={0} rows={models} metric="shared_duration" />
  </>); });
  const metrics = [...host.querySelectorAll(".usage-hover-metric")];
  expect(metrics.map((metric) => metric.textContent)).toEqual(["1m10s", "4s", "0s"]);
  const cells = (selector: string) => [...document.querySelectorAll(".usage-duration-table " + selector)].map((cell) => cell.textContent);
  await hover(metrics[0]);
  expect(cells("thead th")).toEqual(["모델", "개수", "길이"]);
  expect(cells("tbody td")).toEqual(["10개", "1m5s", "4장", "—", "1개", "5s"]);
  expect(cells("td.dim")).toEqual(["—"]);
  await hover(metrics[1]);
  expect(cells("thead th")).toEqual(["모델", "공유 개수", "공유 길이"]);
  expect(cells("tbody td")).toEqual(["2개", "4s", "2장", "—", "0개", "0s"]);
});
