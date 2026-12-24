// @vitest-environment jsdom
// 사용량 그래프 골라 크게 보기·숫자(Jay 2026-12-23 시안)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type TrendTop, UsageTrendChart } from "../src/components/manage/UsageTrendChart";
import { balanceRises, placeLabels } from "../src/lib/chartLabels";
import { modelParts, OTHER_MODEL_COLOR } from "../src/lib/modelColors";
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

it("함께 → 잔액만 → 크레딧 사용량만 → 함께", async () => {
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

  await click("크레딧 사용량");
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
  expect(button("크레딧 사용량").getAttribute("aria-pressed")).toBe("true");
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

const models = [{ model: "seedance_2_5", count: 1, credits: 200 }, { model: "nano_banana_2", count: 2, credits: 45 }];
const pointAt = (index: number) => act(async () => {
  const hit = host.querySelector(".hit")!;
  hit.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 10, right: 200, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
  hit.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: index * 10 + 5 }));
});
const parts = () => [...host.querySelectorAll<SVGRectElement>(".uv-part-bar")];
const names = () => [...host.querySelectorAll(".uv-tip-models p")].map((item) => item.textContent);

it("막대에 올리면 그 칸만 모델별 색으로 나뉘고 카드에 같은 색으로 적는다", async () => {
  await show({ rows: rows.map((row, index) => index === 5 ? { ...row, models } : row) });
  expect(parts()).toHaveLength(0);
  await pointAt(5);
  const heights = parts().map((item) => Number(item.getAttribute("height")));
  expect(heights[0] / heights[1]).toBeCloseTo(200 / 45);
  expect(host.querySelector(".uv-tip-value")!.textContent).toBe("245");
  expect(names()).toHaveLength(2);
  expect(names()[0]).toMatch(/200$/);
  expect([...host.querySelectorAll<HTMLElement>(".uv-tip-models i")].map((item) => item.style.background)).toEqual(parts().map((item) => {
    const probe = document.createElement("i");
    probe.style.background = item.style.fill; // jsdom 은 fill 을 #… 그대로, background 는 rgb 로 돌려준다
    return probe.style.background;
  }));
  await show({ metric: "count", rows: rows.map((row, index) => index === 5 ? { ...row, models } : row) });
  expect(names()[0]).toMatch(/2개$/); // 생성 수로 보면 많이 만든 모델부터
});

it("구서버(모델 몫 없음)는 합계만, 환불로 음수인 몫이 있으면 막대를 나누지 않고 카드에만 적는다", async () => {
  await show();
  await pointAt(5);
  expect([parts().length, names().length, host.querySelector(".uv-tip-value")!.textContent]).toEqual([0, 0, "245"]);
  await show({ rows: rows.map((row, index) => index === 5 ? { ...row, models: [{ ...models[0], credits: 250 }, { ...models[1], credits: -5 }] } : row) });
  expect([parts().length, names().length]).toEqual([0, 2]);
});

it("잔액만 크게 보면 카드의 큰 숫자가 잔액이다", async () => {
  await show();
  await click("잔액");
  await pointAt(5);
  expect(host.querySelector(".uv-tip-value")!.textContent).toBe("7,500");
  expect(host.querySelector(".credit-chart-tip")!.textContent).toContain("쓴 크레딧245");
});

it("일곱을 넘는 모델은 회색 한 줄로 묶고 환불은 따로 둔다. 순서가 바뀌어도 색은 그대로다", () => {
  const many = Array.from({ length: 9 }, (_, index) => ({ model: `m${index}`, value: 9 - index }));
  const first = modelParts([...many, { model: "refund", value: -5 }]);
  expect(first).toHaveLength(8);
  expect(first[6]).toEqual({ model: "", value: 6, color: OTHER_MODEL_COLOR, more: 3 });
  expect(first[7]).toMatchObject({ model: "refund", value: -5 });
  expect(modelParts([{ model: "m1", value: 5 }, { model: "m0", value: 1 }]).map((part) => part.color)).toEqual([first[1].color, first[0].color]);
});

it("올린 채 기간이 줄어도 그래프가 남는다", async () => {
  await show();
  await pointAt(rows.length - 1);
  await show({ rows: rows.slice(0, 5) });
  expect(host.querySelector(".credit-chart")).not.toBeNull();
  expect(host.querySelector(".credit-chart-tip")).toBeNull();
});

it("평소에는 지금 칸만 라임이다 — 날짜면 오늘, 시각이면 지금 시", async () => {
  const today = rows[5].bucket;
  await show({ rows: rows.map((row) => ({ ...row, credits: 10 })), today });
  const lit = () => [...host.querySelectorAll(".uv-bar.now")].map((bar) => bar.closest("g")!.getAttribute("data-bucket"));
  expect(lit()).toEqual([today]);
  vi.useFakeTimers({ now: new Date(2026, 11, 23, 6, 20), toFake: ["Date"] });
  try {
    await show({ unit: "day", today, rows: Array.from({ length: 24 }, (_, hour) => ({ bucket: `${today}T${String(hour).padStart(2, "0")}:00`, count: 1, credits: 5 })) });
    expect(lit()).toEqual([`${today}T06:00`]);
  } finally { vi.useRealTimers(); }
});
