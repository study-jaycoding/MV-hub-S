// @vitest-environment jsdom
// 사용량 그래프 골라 크게 보기·숫자(Jay 2026-12-23 시안)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type TrendTop, UsageTrendChart } from "../src/components/manage/UsageTrendChart";
import { balanceRises, placeLabels } from "../src/lib/chartLabels";
import { addDays } from "../src/lib/creditPlan";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const today = "2026-12-23";
const days = Array.from({ length: 20 }, (_, index) => addDays(today, index - 19));
const rows = days.map((bucket, index) => ({ bucket, count: index === 5 ? 3 : 0, credits: index === 5 ? 245 : index === 9 ? 55 : 0 }));
const balance: TrendTop = {
  kind: "balance", topups: [], projection: null,
  history: days.map((day, index) => ({ day, credits: index < 10 ? 10000 - index * 500 : 30000 - index * 100 })),
};
const show = (props: Partial<Parameters<typeof UsageTrendChart>[0]> = {}) => act(async () => root.render(
  <UsageTrendChart rows={rows} unit="recent" metric="credits" top={balance} title="워크스페이스 잔액" chargeDays={[]} today={today} message="" {...props} />));
const button = (name: string) => [...host.querySelectorAll("button")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
const click = (name: string) => act(async () => button(name).click());
const values = () => [...host.querySelectorAll(".uv-value")].map((item) => item.textContent);
const summary = () => [...host.querySelectorAll(".uv-trend-sum span")].map((item) => item.textContent);

it("함께 → 잔액만 → 날마다 쓴 크레딧만 → 함께", async () => {
  await show();
  expect(host.querySelectorAll(".credit-chart .line")).toHaveLength(1);
  expect(host.querySelectorAll(".uv-bar")).toHaveLength(2);
  expect(values()).toEqual(expect.arrayContaining(["5,500", "+23,500", "29,000", "245", "55"]));
  expect(summary()).toEqual(["지금 잔액28,100", "가장 많을 때12/14 · 29,000", "가장 적을 때12/13 · 5,500", "들어온 크레딧1번 · +23,500"]);

  await click("워크스페이스 잔액 크게 보기");
  expect(button("잔액").getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelectorAll(".uv-bar")).toHaveLength(0);
  expect(host.querySelectorAll(".credit-chart .line")).toHaveLength(1);
  expect(values()).toContain("10,000"); // 크게 보면 중간 금액도

  await click("날마다 쓴 크레딧");
  expect(host.querySelectorAll(".credit-chart .line")).toHaveLength(0);
  expect(host.querySelectorAll(".uv-bar")).toHaveLength(2);
  expect(summary()).toEqual(["합계300", "가장 많이 쓴 날12/9 · 245", "쓴 날2일", "쓴 날 평균150"]);

  await click("함께 보기");
  expect(host.querySelectorAll(".credit-chart .line")).toHaveLength(1);
  expect(host.querySelectorAll(".uv-bar")).toHaveLength(2);
});

it("그래프를 누르면 누른 쪽이 커진다", async () => {
  await show();
  const press = (clientY: number) => act(async () => { host.querySelector(".hit")!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientY })); });
  await press(20);
  expect(button("잔액").getAttribute("aria-pressed")).toBe("true");
  await press(20); // 큰 화면에서는 그대로
  expect(button("잔액").getAttribute("aria-pressed")).toBe("true");
  await click("함께 보기");
  await press(260);
  expect(button("날마다 쓴 크레딧").getAttribute("aria-pressed")).toBe("true");
});

it("위 그래프가 없는 화면은 막대만 — 고르는 단추가 없고, 크게 보던 중 없어져도 막대가 보인다", async () => {
  await show();
  await click("워크스페이스 잔액 크게 보기");
  await show({ top: null });
  expect(host.querySelectorAll("button")).toHaveLength(0);
  expect(host.querySelectorAll(".uv-bar")).toHaveLength(2);
});

it("누적 사용도 고를 수 있고, 기록이 없으면 요약을 비운다", async () => {
  const sums = new Map(days.map((day, index) => [day, index * 10]));
  await show({ title: "그룹 누적 사용", top: { kind: "sum", sums, starts: new Set(), limit: 500, limitLabel: "이번 기간 한도", limitFrom: days[0], remaining: 310 } });
  await click("누적 사용");
  expect(host.querySelector(".uv-plot-head span")!.textContent).toBe("그룹 누적 사용");
  expect(summary()).toEqual(["지금 누적190", "가장 많을 때12/23 · 190"]);
  await show({ rows: rows.map((row) => ({ ...row, credits: 0 })), message: "선택 기간에 사용 기록이 없습니다.", top: { ...balance, history: [] } });
  expect(summary()).toEqual([]);
  expect(host.querySelector(".credit-chart")!.textContent).toContain("이 기간에는 잔액 확인이 없습니다");
});

it("시각 단위는 칸이 분일 수 있어 '쓴 시간'을 세지 않는다", async () => {
  await show({ top: null, rows: [{ bucket: "2026-12-23T12:01", count: 1, credits: 3 }, { bucket: "2026-12-23T12:02", count: 1, credits: 5 }] });
  expect(summary().map((item) => item!.replace(/때.*/, "때"))).toEqual(["합계8", "가장 많이 쓴 때"]);
});

it("작은 잔액은 소수를 버리지 않는다", async () => {
  await show({ top: { ...balance, history: [0.12, 0.36, 0.24].map((credits, index) => ({ day: days[8 + index * 4], credits })) } });
  expect(values()).toEqual(expect.arrayContaining(["0.12", "0.36", "+0.24"]));
});

it("한도선이 숫자를 가로지르지 않는다", async () => {
  const week = days.slice(-7);
  const sums = new Map(week.map((day, index) => [day, 480 + index]));
  await show({ rows: rows.slice(-7), unit: "week", title: "그룹 누적 사용", top: { kind: "sum", sums, starts: new Set(), limit: 500, limitLabel: "한도", limitFrom: week[0], remaining: 14 } });
  await click("누적 사용");
  const y = Number(host.querySelector(".uv-limit")!.getAttribute("y1"));
  const labels = [...host.querySelectorAll(".uv-value")].map((item) => Number(item.getAttribute("y")));
  expect(labels.length).toBeGreaterThan(0);
  expect(labels.filter((at) => at - 13 * 0.8 < y && y < at + 2)).toEqual([]);
});

it("추가 크레딧 세로선이 숫자를 가로지르지 않는다", async () => {
  await show({ top: { ...balance, topups: [{ id: "t", day: days[10], credits: 50, note: null }],
    history: [50, 100, 90].map((credits, index) => ({ day: days[[4, 10, 19][index]], credits })) } });
  const at = Number(host.querySelector(".topup-mark line")!.getAttribute("x1"));
  const label = [...host.querySelectorAll(".uv-value")].find((item) => item.textContent === "100")!;
  expect(label.getAttribute("text-anchor")).not.toBe("middle");
  expect(Math.abs(Number(label.getAttribute("x")) - at)).toBeGreaterThanOrEqual(3);
});

it("충전일 세로선이 막대 숫자를 가로지르면 옆 자리로 옮긴다", async () => {
  await show({ top: null, chargeDays: [days[5]], rows: rows.map((row, index) => index === 5 ? { ...row, credits: 123456 } : row) });
  const at = Number(host.querySelector(".month-line")!.getAttribute("x1"));
  const label = [...host.querySelectorAll(".uv-value")].find((item) => item.textContent === "123,456")!;
  expect(Number(label.getAttribute("x")) - at).toBeGreaterThan(7 * 12 * 0.6 / 2);
});

it("충전일 세로선이 잔액 숫자를 가로지르지 않는다", async () => {
  await show({ chargeDays: [days[9], days[10]] });
  await click("잔액");
  const lines = [...host.querySelectorAll(".month-line")].map((item) => Number(item.getAttribute("x1")));
  expect(lines).toHaveLength(2);
  for (const item of host.querySelectorAll(".uv-value")) {
    const at = Number(item.getAttribute("x")), size = item.textContent!.length * 13 * 0.6, anchor = item.getAttribute("text-anchor");
    const from = anchor === "start" ? at : anchor === "end" ? at - size : at - size / 2;
    expect(lines.filter((x) => x > from && x < from + size), item.textContent!).toEqual([]);
  }
});

it("가장 큰 막대의 숫자가 '크게 보기' 단추와 겹치지 않는다", async () => {
  await show({ rows: days.map((bucket, index) => ({ bucket, count: 1, credits: index === 19 ? 100 : 1 })) });
  const label = [...host.querySelectorAll(".uv-value")].find((item) => item.textContent === "100")!;
  const top = parseFloat(host.querySelector<HTMLElement>(".uv-big-at")!.style.top);
  expect(top + 28).toBeLessThanOrEqual(Number(label.getAttribute("y")) - 12 * 0.8);
});

it("잔액 증가는 이어진 날을 묶고 작은 증가는 뺀다", () => {
  const points = [100, 50, 70, 120, 90, 91, 40].map((value) => ({ value }));
  expect(balanceRises(points, 10).map((rise) => rise.amount)).toEqual([70]);
  expect(balanceRises([], 10)).toEqual([]);
  expect(balanceRises([{ value: 5 }], 0)).toEqual([]);
});

it("숫자는 겹치면 다음 자리로, 자리가 없으면 적지 않는다", () => {
  const spot = (x: number) => ({ x, y: 50, anchor: "middle" as const });
  const options = { bounds: { x1: 0, y1: 0, x2: 200, y2: 100 }, boxes: [], size: 10 };
  const label = (key: string, ...xs: number[]) => ({ key, text: "1,000", spots: xs.map(spot) });
  expect(placeLabels([label("a", 50), label("b", 55, 120), label("c", 52)], options).map(({ key, spot: at }) => [key, at.x])).toEqual([["a", 50], ["b", 120]]);
  expect(placeLabels([label("a", 50)], { ...options, line: [{ x: 50, y: 47 }] })).toEqual([]);
  expect(placeLabels([label("a", 5)], options)).toEqual([]);
});
