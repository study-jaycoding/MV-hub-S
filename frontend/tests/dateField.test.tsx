// @vitest-environment jsdom
// 날짜 칸(DateField) — 직접 입력은 브라우저 칸 그대로, 펼치는 달력만 앱의 것이다(Jay 2026-12-23 달력 통일).
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DateField } from "../src/components/manage/DateField";

let host: HTMLDivElement, root: Root;
const onValue = vi.fn(), outerClick = vi.fn();
function Field(props: Partial<Parameters<typeof DateField>[0]>) {
  const [value, setValue] = useState(props.value ?? "2026-12-31");
  return <div onClick={outerClick}><DateField {...props} aria-label="날짜" value={value} onValue={(next) => { onValue(next); setValue(next); }} /></div>;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 23, 12) });
  onValue.mockReset(); outerClick.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const render = (props: Partial<Parameters<typeof DateField>[0]> = {}) => act(() => root.render(<Field {...props} />));
const input = () => host.querySelector<HTMLInputElement>("input")!;
const pop = () => document.querySelector<HTMLElement>(".date-pop");
const day = (label: string) => pop()!.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
const footer = (text: string) => [...pop()!.querySelectorAll<HTMLButtonElement>("footer button")].find((button) => button.textContent === text);
const open = () => act(() => { input().focus(); input().click(); });
const key = (name: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  act(() => { input().dispatchEvent(event); });
  return event;
};

it("누르면 고른 달의 달력이 뜨고, 날을 고르면 값을 넘기고 닫힌다 — 뒤 화면은 누른 것으로 보지 않는다", () => {
  render(); open();
  expect(pop()!.querySelector("strong")!.textContent).toBe("2026년 12월");
  expect(day("2026-12-31").className).toContain("range-start");
  expect(day("2026-12-23").className).toContain("today");
  outerClick.mockReset();
  act(() => day("2026-12-7").click());
  expect(onValue.mock.calls).toEqual([["2026-12-07"]]);
  expect(pop()).toBeNull();
  expect(outerClick).not.toHaveBeenCalled();
});

it("지우기는 비울 수 있는 칸에만 있고, 오늘은 오늘 날짜를 넣는다", () => {
  render(); open();
  expect(footer("지우기")).toBeUndefined();
  act(() => footer("오늘")!.click());
  expect(onValue).toHaveBeenLastCalledWith("2026-12-23");
  render({ clearable: true }); open();
  act(() => footer("지우기")!.click());
  expect(onValue).toHaveBeenLastCalledWith("");
  open();
  expect(footer("지우기")!.disabled).toBe(true);
});

it("고를 수 없는 날은 막는다 — 오늘 단추와 화살표도 범위를 넘지 않는다", () => {
  render({ min: "2026-12-30", max: "2027-01-02" }); open();
  expect([day("2026-12-29").disabled, day("2026-12-30").disabled, day("2027-1-2").disabled, day("2027-1-3").disabled]).toEqual([true, false, false, true]);
  expect(footer("오늘")!.disabled).toBe(true);
  key("ArrowUp"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2026-12-30"]]);
});

it("키보드로 열고 옮기고 고른다 — 없는 날(31일)은 그 달 말일로, Esc 는 달력만 닫는다", () => {
  render();
  act(() => input().focus());
  expect(key("ArrowDown", { altKey: true }).defaultPrevented).toBe(true); // 브라우저 달력 대신
  key("PageDown"); key("PageDown");
  expect(pop()!.querySelector("strong")!.textContent).toBe("2027년 2월");
  key("ArrowLeft"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2027-02-27"]]);
  expect(pop()).toBeNull();
  key(" "); expect(pop()).not.toBeNull();
  key("Escape");
  expect(pop()).toBeNull();
  expect(onValue).toHaveBeenCalledTimes(1);
});

it("직접 치는 것은 그대로 받고, 칸을 떠나거나 잠기면 달력을 닫는다", () => {
  render(); open();
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "2027-03-05"); input().dispatchEvent(new Event("input", { bubbles: true })); });
  expect(onValue).toHaveBeenLastCalledWith("2027-03-05");
  act(() => input().blur());
  expect(pop()).toBeNull();
  open(); render({ disabled: true });
  expect(pop()).toBeNull();
  render(); expect(pop()).toBeNull(); // 풀려도 저절로 다시 펼치지 않는다
  render({ readOnly: true }); open();
  expect(pop()).toBeNull();
});

it("숫자를 치기 시작하면 달력을 닫아 화살표를 칸에 돌려준다 — 연도를 치고 → 로 월로 넘어간다", () => {
  render(); open();
  expect(key("2").defaultPrevented).toBe(false);
  expect(pop()).toBeNull();
  expect(key("ArrowRight").defaultPrevented).toBe(false);
  expect(onValue).not.toHaveBeenCalled();
});

it("열린 동안 값이 밖에서 바뀌면 새 값에서 센다 — 저장 응답 전에 다시 연 달력이 옛 달의 날을 넘기지 않는다", () => {
  const show = (value: string) => act(() => root.render(<DateField aria-label="날짜" value={value} onValue={onValue} />));
  show("2026-12-23"); open();
  key("ArrowRight"); // 화살표로 옮기던 자리도 버린다
  show("2027-01-15");
  expect(pop()!.querySelector("strong")!.textContent).toBe("2027년 1월");
  key("ArrowRight"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2027-01-16"]]);
});

it("열린 동안 값이 비워지면 처음부터 빈 칸을 연 것처럼 오늘에서 센다", () => {
  const show = (value: string) => act(() => root.render(<DateField aria-label="날짜" value={value} onValue={onValue} />));
  show("2027-01-15"); open();
  show(""); // 지우기의 저장 응답이 다시 연 뒤에 왔다
  expect(pop()!.querySelector("strong")!.textContent).toBe("2026년 12월");
  key("ArrowRight"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2026-12-24"]]);
});

it("붙여넣기처럼 숫자 키 없이 값이 들어와도 달력을 닫는다 — Enter 가 화살표 자리를 다시 넣지 않는다", () => {
  render(); open(); key("ArrowLeft");
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "2027-03-15"); input().dispatchEvent(new Event("input", { bubbles: true })); });
  expect(pop()).toBeNull();
  key("Enter");
  expect(onValue.mock.calls).toEqual([["2027-03-15"]]);
});

it("‹ › 로 달을 옮긴 뒤의 화살표는 보이는 달에서 센다 — 그 달에 없는 날은 말일로", () => {
  render(); open(); // 12월 31일
  act(() => pop()!.querySelector<HTMLButtonElement>('[aria-label="다음 달"]')!.click());
  act(() => pop()!.querySelector<HTMLButtonElement>('[aria-label="다음 달"]')!.click()); // 2027년 2월
  key("ArrowLeft"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2027-02-27"]]);
});

it.each(["0002-01-10", "0999-10-01"])("연도를 치는 중간값(%s)에서는 오늘을 기준으로 열고 범위를 지킨다", (value) => {
  render({ value, min: "2026-12-01" }); open();
  expect(pop()!.querySelector("strong")!.textContent).toBe("2026년 12월");
  key("ArrowRight"); key("Enter");
  expect(onValue.mock.calls).toEqual([["2026-12-24"]]);
});

it("칸을 담은 표가 스크롤되면 닫는다 — 다른 표의 스크롤은 상관없다", () => {
  render(); open();
  const other = document.createElement("div"); document.body.append(other);
  act(() => { other.dispatchEvent(new Event("scroll")); });
  expect(pop()).not.toBeNull();
  act(() => { host.dispatchEvent(new Event("scroll")); });
  expect(pop()).toBeNull();
  other.remove();
});

it("보이는 날짜를 다시 고르면 보통은 알리지 않고, repickable 칸만 알린다", () => {
  render({ value: "2026-12-23" }); open();
  act(() => footer("오늘")!.click());
  expect(onValue).not.toHaveBeenCalled();
  render({ repickable: true }); open();
  act(() => footer("오늘")!.click());
  expect(onValue.mock.calls).toEqual([["2026-12-23"]]);
});

it.each([["1000-01-01", "ArrowLeft", "999-12-31"], ["9999-12-31", "ArrowRight", "10000-1-1"]])("연도의 끝(%s)에서는 더 넘어가지 않는다", (value, arrow, beyond) => {
  render({ value }); open();
  expect(day(beyond).disabled).toBe(true);
  key(arrow); key("Enter");
  expect(onValue).not.toHaveBeenCalled();
});

it("최소 날짜의 연도가 다섯 자리여도 그 앞의 날은 고를 수 없다", () => {
  render({ value: "2026-12-23", min: "10000-01-01" }); open();
  expect(day("2026-12-24").disabled).toBe(true);
  expect(footer("오늘")!.disabled).toBe(true);
  key("ArrowRight"); key("Enter");
  expect(onValue).not.toHaveBeenCalled();
});
