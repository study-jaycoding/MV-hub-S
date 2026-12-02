// @vitest-environment jsdom
// 캔버스 줌 막대 [− 비율 + | 맞춤 지도] — 힉스필드식 둥근 막대 하나, 지도 단추로 미니맵 켜고 끔(Jay 2026-12-01 · "켜면 늘 보임").
//  기록: docs/status/캔버스_줌막대_미니맵켜끄기_2026-12-01.md (전: 캔버스_줌막대_보기단추_2026-10-30.md — 미니맵 위에 붙어 같이 숨음)
//  · 막대는 늘 보인다 · 맞춤 = ⛶ 단추 · −/+ = 한 단계 · 누름은 미니맵 이동·보드로 새지 않는다
//  · 지도 켬이면 화면 밖 카드가 없어도 미니맵이 보이고, 끄면 숨는다 · 이 PC 에 기억(처음엔 켬)
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneMinimap } from "../src/components/scene/SceneMinimap";
import { setSceneZoomPct } from "../src/lib/sceneZoomStore";
import { STORAGE_KEYS } from "../src/lib/storageKeys";

let host: HTMLDivElement;
let root: Root;
let observers: Array<() => void>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers = [];
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const ref = <T,>(current: T) => ({ current }) as MutableRefObject<T>;
const board = () => {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", { get: () => 800 });
  Object.defineProperty(el, "clientHeight", { get: () => 600 });
  return el;
};
const draw = (opts: { maxX: number; maxY: number; zoom?: { onFit: () => void; onStep: (dir: 1 | -1) => void }; onNavigate?: () => void; boxes?: { id: string; x: number; y: number; w: number; h: number; kind: string }[] }) => {
  act(() => root.render(
    <SceneMinimap boxes={opts.boxes ?? []} bounds={{ minX: 0, minY: 0, maxX: opts.maxX, maxY: opts.maxY }} selected={new Set()} scrollRef={ref(board())}
      panRef={ref({ x: 0, y: 0 })} zoomRef={ref(1)} updateRef={ref<(() => void) | null>(null)} onNavigate={opts.onNavigate ?? (() => {})} zoom={opts.zoom} />,
  ));
  act(() => observers.forEach((cb) => cb())); // 보드 크기를 알려 오면 보이기/숨기기를 정한다
};
const bar = () => host.querySelector<HTMLElement>(".scene-minimap-zoom");
const map = () => host.querySelector<HTMLElement>(".scene-minimap")!;
const spies = () => ({ onFit: vi.fn(), onStep: vi.fn() });

it("막대는 늘 보이고, 지도 켬(처음)이면 화면 밖 카드가 없어도 미니맵이 보인다", () => {
  draw({ maxX: 3000, maxY: 1000, zoom: spies() }); // 카드(3000)가 화면(800) 밖
  expect([map().style.display, bar()!.style.display]).toEqual(["block", ""]);
  draw({ maxX: 500, maxY: 400, zoom: spies() }); // 다 화면 안 — 전엔 둘 다 숨었다
  expect([map().style.display, bar()!.style.display]).toEqual(["block", ""]);
});

it("막대 = 축소·비율·확대·맞춤·지도 · 맞춤 = onFit · −/+ = 한 단계 · 누름은 미니맵 이동으로 새지 않는다", () => {
  const zoom = spies();
  const onNavigate = vi.fn();
  act(() => setSceneZoomPct(97));
  draw({ maxX: 3000, maxY: 1000, zoom, onNavigate });
  const buttons = [...bar()!.querySelectorAll("button")];
  expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["축소", "확대", "화면 맞춤", "미니맵 닫기"]);
  expect(bar()!.querySelector(".scene-minimap-pct")!.textContent).toBe("97%");
  act(() => setSceneZoomPct(120));
  expect(bar()!.querySelector(".scene-minimap-pct")!.textContent).toBe("120%");
  const [minus, plus, fit] = buttons;
  act(() => { fit.click(); minus.click(); plus.click(); });
  expect([zoom.onFit.mock.calls.length, zoom.onStep.mock.calls]).toEqual([1, [[-1], [1]]]);
  // 보드 쪽 누름 감시 — 막대에서 멈춰야 한다(Codex 리뷰 01a22f70 낮음). React 는 뿌리 칸(host)에 감시를 달아 같은 칸의 감시는
  //  못 막으니 그 위(body)에서 본다 — stopPropagation 이 빠지면 여기까지 온다.
  const boardDown = vi.fn();
  document.body.addEventListener("mousedown", boardDown);
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => { fit.dispatchEvent(press); });
  document.body.removeEventListener("mousedown", boardDown);
  expect([press.defaultPrevented, onNavigate.mock.calls.length, boardDown.mock.calls.length]).toEqual([true, 0, 0]); // 초점도 안 옮기고 캔버스도 안 움직인다
});

it("지도 단추 = 미니맵 켜고 끄기 · 이 PC 에 기억해 다시 그려도 그대로", () => {
  const zoom = spies();
  draw({ maxX: 3000, maxY: 1000, zoom });
  const toggle = () => bar()!.querySelector<HTMLButtonElement>(".scene-minimap-toggle")!;
  expect([toggle().getAttribute("aria-pressed"), toggle().title]).toEqual(["true", "미니맵 닫기"]);
  act(() => toggle().click());
  expect([map().style.display, toggle().getAttribute("aria-pressed"), toggle().title]).toEqual(["none", "false", "미니맵 열기"]);
  expect(localStorage.getItem(STORAGE_KEYS.sceneMinimapOpen)).toBe("0");
  act(() => root.unmount()); root = createRoot(host); // 씬을 다시 열어도
  draw({ maxX: 3000, maxY: 1000, zoom });
  expect([map().style.display, toggle().getAttribute("aria-pressed")]).toEqual(["none", "false"]);
  act(() => toggle().click());
  expect([map().style.display, localStorage.getItem(STORAGE_KEYS.sceneMinimapOpen)]).toEqual(["block", "1"]);
  expect(zoom.onFit).not.toHaveBeenCalled();
});

it("미니맵 상자 폭 = 막대 폭(205) · 좁은 씬은 카드·보는 영역을 테두리 안쪽 가운데로 민다 — 막대를 안 주면 막대·지도 단추 없이 늘 보인다", () => {
  // 세로로 긴 씬: 폭 = 60+300+60 = 420 · 높이 = 60+3000+60 = 3120 → 높이 130 에 맞춰 축소 → 폭 ≈ 17.5 → 최소 40
  const boxes = [{ id: "a", x: 0, y: 0, w: 300, h: 300, kind: "generation" }];
  const scale = 130 / 3120;
  const mmW = Math.max(40, 420 * scale);
  const off = (205 - 2 - mmW) / 2; // 테두리 1px×2 안쪽 가운데
  draw({ maxX: 300, maxY: 3000, zoom: spies(), boxes });
  expect([bar()!.style.width, map().style.width, map().classList.contains("has-zoom")]).toEqual(["205px", "205px", true]); // Jay 12-01 "지도 넓이 = 막대 넓이"
  expect(parseFloat(host.querySelector<HTMLElement>(".scene-minimap-card")!.style.left)).toBeCloseTo(60 * scale + off);
  const viewX = parseFloat(host.querySelector<HTMLElement>(".scene-minimap-view")!.style.transform.replace("translate(", ""));
  expect(viewX - off).toBeGreaterThanOrEqual(0); // 보는 영역도 같은 만큼 밀렸다(미니맵 안쪽)
  expect(viewX - off).toBeLessThanOrEqual(mmW);
  // 그려진 카드의 왼쪽 위 모서리를 누르면 그 카드의 월드 자리(0,0)로 간다 — 상자 자리(100,50)·테두리 1px·가운데 밀기를 다 뺀다(Codex 01a22f70 중간)
  const onNavigate = vi.fn();
  draw({ maxX: 300, maxY: 3000, zoom: spies(), boxes, onNavigate });
  vi.spyOn(map(), "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 305, bottom: 180, width: 205, height: 130, x: 100, y: 50, toJSON: () => ({}) });
  Object.defineProperty(map(), "clientLeft", { configurable: true, get: () => 1 });
  Object.defineProperty(map(), "clientTop", { configurable: true, get: () => 1 });
  const card = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  act(() => { map().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 + 1 + parseFloat(card.style.left), clientY: 50 + 1 + parseFloat(card.style.top) })); });
  expect(onNavigate.mock.calls[0].slice(0, 2).map((v: number) => Math.round(v * 1000) / 1000)).toEqual([0, 0]);
  act(() => { window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 0, clientY: 0 })); });
  draw({ maxX: 2400, maxY: 1000, zoom: spies(), boxes }); // 넓은 씬(폭 180 꽉) — 상자 205 = 안쪽 203, 가운데로 민다
  expect([map().style.width, parseFloat(host.querySelector<HTMLElement>(".scene-minimap-card")!.style.left)]).toEqual(["205px", expect.closeTo(60 * (180 / 2520) + (205 - 2 - 180) / 2)]);
  localStorage.setItem(STORAGE_KEYS.sceneMinimapOpen, "0"); // 꺼 둔 기억이 있어도 막대가 없으면 끌 단추가 없다
  act(() => root.unmount()); root = createRoot(host);
  draw({ maxX: 300, maxY: 3000, boxes });
  expect([bar(), map().style.width, map().classList.contains("has-zoom"), map().style.display]).toEqual([null, `${mmW}px`, false, "block"]);
});

it("원래 크기 90% — 미니맵이 열려 있으면 막대에 open(늘 또렷), 닫으면 빠진다(평소 작게·흐리게) · CSS 값(Jay 12-02 시안 v2)", () => {
  draw({ maxX: 3000, maxY: 1000, zoom: spies() });
  expect(bar()!.classList.contains("open")).toBe(true);
  act(() => bar()!.querySelector<HTMLButtonElement>(".scene-minimap-toggle")!.click());
  expect(bar()!.classList.contains("open")).toBe(false);
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain("transform: scale(0.72); transform-origin: right top; opacity: 0.45; transition: transform 0.14s ease, opacity 0.14s ease;");
  expect(css).toContain(".scene-minimap-zoom:hover, .scene-minimap-zoom:focus-within, .scene-minimap-zoom.open { transform: scale(0.9); opacity: 1; }");
  expect(css).toContain(".scene-minimap.has-zoom { top: 51.4px; transform: scale(0.9); transform-origin: right top; }"); // 10 + (40 + 6) × 0.9
  expect(css).toMatch(/\.scene-board\[data-switching\] \.scene-minimap-zoom \{ opacity: 0; transition: none;/); // 씬 전환 틈엔 바로 숨김
});

it("0.9배로 줄여 그린 미니맵에서도 카드 모서리를 누르면 그 카드 월드 자리로 간다 — 화면 폭 ÷ 레이아웃 폭으로 되돌린다", () => {
  const boxes = [{ id: "a", x: 0, y: 0, w: 300, h: 300, kind: "generation" }];
  const onNavigate = vi.fn();
  draw({ maxX: 300, maxY: 3000, zoom: spies(), boxes, onNavigate });
  const k = 0.9;
  vi.spyOn(map(), "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 100 + 205 * k, bottom: 50 + 130 * k, width: 205 * k, height: 130 * k, x: 100, y: 50, toJSON: () => ({}) });
  Object.defineProperty(map(), "offsetWidth", { configurable: true, get: () => 205 });
  Object.defineProperty(map(), "clientLeft", { configurable: true, get: () => 1 });
  Object.defineProperty(map(), "clientTop", { configurable: true, get: () => 1 });
  const card = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  const clientX = 100 + k * (1 + parseFloat(card.style.left));
  const clientY = 50 + k * (1 + parseFloat(card.style.top));
  act(() => { map().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX, clientY })); });
  expect(onNavigate.mock.calls[0].slice(0, 2).map((v: number) => Math.round(v * 1000) / 1000 + 0)).toEqual([0, 0]); // +0: -0 을 0 으로
  act(() => { window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX, clientY })); });
});

it("칸의 짧은 쪽이 10px 이상이면 칸 안에 아이콘, 작으면 색만 — 칸 크기 계산은 그대로(Jay 2026-11-02)", () => {
  // 폭 = 60+2400+60 = 2520 → 배율 = 180/2520 = 1/14 : 154 → 11px · 126 → 9px
  const boxes = [
    { id: "text", x: 0, y: 0, w: 280, h: 154, kind: "text" },
    { id: "new", x: 400, y: 0, w: 280, h: 154, kind: "generation" },
    { id: "comfy", x: 800, y: 0, w: 280, h: 154, kind: "comfy" },
    { id: "small", x: 1200, y: 0, w: 280, h: 126, kind: "text" },
  ];
  draw({ maxX: 2400, maxY: 1000, boxes });
  const cells = [...host.querySelectorAll<HTMLElement>(".scene-minimap-card")];
  expect(cells.map((cell) => cell.childElementCount)).toEqual([1, 1, 1, 0]);
  expect(cells.map((cell) => parseFloat(cell.style.height))).toEqual([11, 11, 11, 9].map((px) => expect.closeTo(px)));
  expect(cells[0].querySelector("svg")!.getAttribute("width")).toBe("10"); // 칸 11px 에는 짝수 10px
  expect(cells[1].querySelector<HTMLElement>(".scene-node-logo")!.style.width).toBe("10px"); // New = 로고
});
