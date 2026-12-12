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

it("미니맵 상자 = 막대 폭(205) × 130 고정 · 내용은 안쪽 여백 4 안에 가로·세로 가운데 — 막대를 안 주면 막대·지도 단추 없이 늘 보인다", () => {
  // 세로로 긴 씬: 폭 = 60+300+60 = 420 · 높이 = 60+3000+60 = 3120 → 안쪽(195×120) 높이에 맞춰 축소 → 폭 ≈ 16, 가로 가운데
  const boxes = [{ id: "a", x: 0, y: 0, w: 300, h: 300, kind: "generation" }];
  const scale = 120 / 3120;
  const off = 4 + (195 - 420 * scale) / 2; // 테두리 1px 안쪽 + 여백 4 + 가운데
  draw({ maxX: 300, maxY: 3000, zoom: spies(), boxes });
  expect([bar()!.style.width, map().style.width, map().style.height, map().classList.contains("has-zoom")]).toEqual(["205px", "205px", "130px", true]); // Jay 12-01 "지도 넓이 = 막대 넓이" · 12-03 높이도 고정
  const card0 = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  expect([parseFloat(card0.style.left), parseFloat(card0.style.top)]).toEqual([expect.closeTo(60 * scale + off), expect.closeTo(60 * scale + 4)]);
  const viewX = parseFloat(host.querySelector<HTMLElement>(".scene-minimap-view")!.style.transform.replace("translate(", ""));
  expect(viewX).toBeGreaterThanOrEqual(off); // 보는 영역도 같은 만큼 밀렸다(미니맵 안쪽)
  expect(viewX).toBeLessThanOrEqual(203);
  // 그려진 카드의 왼쪽 위 모서리를 누르면 그 카드의 월드 자리(0,0)로 간다 — 상자 자리(100,50)·테두리 1px·가운데 밀기를 다 뺀다(Codex 01a22f70 중간)
  const onNavigate = vi.fn();
  draw({ maxX: 300, maxY: 3000, zoom: spies(), boxes, onNavigate });
  vi.spyOn(map(), "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, right: 305, bottom: 180, width: 205, height: 130, x: 100, y: 50, toJSON: () => ({}) });
  Object.defineProperty(map(), "clientLeft", { configurable: true, get: () => 1 });
  Object.defineProperty(map(), "clientTop", { configurable: true, get: () => 1 });
  const card = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  act(() => { map().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 100 + 1 + parseFloat(card.style.left), clientY: 50 + 1 + parseFloat(card.style.top) })); });
  expect(onNavigate.mock.calls[0].slice(0, 2).map((v: number) => Math.round(v * 1000) / 1000 + 0)).toEqual([0, 0]); // +0: -0 을 0 으로
  act(() => { window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 0, clientY: 0 })); });
  // 가로로 긴 씬(Jay 12-03 이미지 1 — 전엔 높이가 줄어 납작했다): 폭 꽉(195), 세로 가운데 · 상자 크기는 그대로
  draw({ maxX: 2400, maxY: 1000, zoom: spies(), boxes });
  const wide = 195 / 2520;
  const card1 = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  expect([map().style.width, map().style.height, parseFloat(card1.style.left), parseFloat(card1.style.top)])
    .toEqual(["205px", "130px", expect.closeTo(60 * wide + 4), expect.closeTo(60 * wide + 4 + (120 - 1120 * wide) / 2)]);
  localStorage.setItem(STORAGE_KEYS.sceneMinimapOpen, "0"); // 꺼 둔 기억이 있어도 막대가 없으면 끌 단추가 없다
  act(() => root.unmount()); root = createRoot(host);
  draw({ maxX: 300, maxY: 3000, boxes });
  expect([bar(), map().style.width, map().classList.contains("has-zoom"), map().style.display]).toEqual([null, "40px", false, "block"]); // 막대 없으면 전처럼 내용 크기(최소 40)
});

it("원래 크기 90% — 미니맵을 닫으면 막대는 0.75배(MV board 비율)·늘 또렷, 마우스·열림이면 0.9배(Jay 12-11)", () => {
  draw({ maxX: 3000, maxY: 1000, zoom: spies() });
  expect(bar()!.classList.contains("open")).toBe(true);
  act(() => bar()!.querySelector<HTMLButtonElement>(".scene-minimap-toggle")!.click());
  expect(bar()!.classList.contains("open")).toBe(false);
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  const zoomRule = css.match(/\n\.scene-minimap-zoom \{[^}]*\}/)![0];
  expect(zoomRule).toContain("transform: scale(0.75); transform-origin: right top; transition: transform 0.14s ease;");
  expect(zoomRule).not.toContain("opacity"); // 흐림 없음
  expect(css).toContain(".scene-minimap-zoom:hover, .scene-minimap-zoom:focus-within, .scene-minimap-zoom.open { transform: scale(0.9); }");
  expect(css).toContain(".scene-minimap.has-zoom { top: 46px; transform: scale(0.9); transform-origin: right top; }"); // 10 + (34 + 6) × 0.9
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

it("칸의 짧은 쪽이 12px 이상이면 칸 안에 아이콘, 작으면 테두리만, 5px 미만은 채움(tiny) — Jay 2026-11-02 · 12-03 ⑫ C", () => {
  // 폭 = 60+2400+60 = 2520 → 배율 = 195/2520 : 160 → 12.4px · 150 → 11.6px · 60 → 4.6px
  const boxes = [
    { id: "text", x: 0, y: 0, w: 280, h: 160, kind: "text" },
    { id: "new", x: 400, y: 0, w: 280, h: 160, kind: "generation" },
    { id: "comfy", x: 800, y: 0, w: 280, h: 160, kind: "comfy" },
    { id: "small", x: 1200, y: 0, w: 280, h: 150, kind: "text" },
    { id: "tiny", x: 1600, y: 0, w: 280, h: 60, kind: "model" },
  ];
  draw({ maxX: 2400, maxY: 1000, zoom: spies(), boxes });
  const cells = [...host.querySelectorAll<HTMLElement>(".scene-minimap-card")];
  expect(cells.map((cell) => cell.childElementCount)).toEqual([1, 1, 1, 0, 0]);
  expect(cells.map((cell) => parseFloat(cell.style.height))).toEqual([12.38, 12.38, 12.38, 11.61, 4.64].map((px) => expect.closeTo(px, 1)));
  expect(cells.map((cell) => cell.classList.contains("tiny"))).toEqual([false, false, false, false, true]);
  expect(cells[0].querySelector("svg")!.getAttribute("width")).toBe("12"); // 칸 12.4px 에는 짝수 12px
  expect(cells[1].querySelector<HTMLElement>(".scene-node-logo")!.style.width).toBe("12px"); // New = 로고
});

it("그리기는 칸 대신 실제 선(카드 색, 고르면 라임) · 카드끼리 이은 선은 곡선 하나 — Jay 12-03 ⑫ C(전엔 그리기 네모 전체를 칠했다)", () => {
  const boxes = [
    { id: "a", x: 0, y: 0, w: 280, h: 160, kind: "reference" },
    { id: "b", x: 1000, y: 400, w: 280, h: 160, kind: "generation" },
    { id: "s", x: 200, y: 600, w: 2000, h: 400, kind: "stroke", stroke: { path: "M 0 0 L 2000 400", color: "#22c55e" } },
  ];
  const at = (id: string) => host.querySelector<SVGPathElement>(`.scene-minimap-lines path[d="M 0 0 L 2000 400"]${id}`);
  act(() => root.render(
    <SceneMinimap boxes={boxes} edges={[{ from: "a", to: "b" }, { from: "a", to: "gone" }]} bounds={{ minX: 0, minY: 0, maxX: 2400, maxY: 1000 }}
      selected={new Set()} scrollRef={ref(board())} panRef={ref({ x: 0, y: 0 })} zoomRef={ref(1)} updateRef={ref<(() => void) | null>(null)}
      onNavigate={() => {}} zoom={spies()} />,
  ));
  expect([...host.querySelectorAll(".scene-minimap-card")].map((cell) => cell.className)).toEqual(["scene-minimap-card k-reference", "scene-minimap-card k-generation"]); // 그리기 칸 없음
  const scale = 195 / 2520, offY = 4 + (120 - 1120 * scale) / 2, r = (v: number) => Math.round(v * 10) / 10;
  expect(at("")!.getAttribute("transform")).toBe(`translate(${r(260 * scale + 4)} ${r(660 * scale + offY)}) scale(${scale})`);
  expect([at("")!.style.stroke, at("")!.classList.contains("sel")]).toEqual(["#22c55e", false]);
  const links = host.querySelectorAll(".scene-minimap-lines path.link");
  expect(links).toHaveLength(1); // 없는 카드로 가는 선은 뺀다
  expect(links[0].getAttribute("d")!.startsWith(`M${r(340 * scale + 4)} ${r(140 * scale + offY)}C`)).toBe(true); // a 오른쪽 가운데에서
  act(() => root.render(
    <SceneMinimap boxes={boxes} bounds={{ minX: 0, minY: 0, maxX: 2400, maxY: 1000 }} selected={new Set(["s"])} scrollRef={ref(board())}
      panRef={ref({ x: 0, y: 0 })} zoomRef={ref(1)} updateRef={ref<(() => void) | null>(null)} onNavigate={() => {}} zoom={spies()} />,
  ));
  expect([at(".sel")!.style.stroke, host.querySelectorAll(".scene-minimap-lines path.link").length]).toEqual(["", 0]); // 고르면 라임(CSS) · 선이 없으면 선 그림도 없음
});

it("거꾸로(오른쪽→왼쪽) 이은 선이 카드 밖으로 굽어도 미니맵 칸 안에 다 든다(넘치면 잘림) — 묶음 리뷰 6 B2", () => {
  const boxes = [{ id: "left", x: 0, y: 0, w: 240, h: 160, kind: "reference" }, { id: "right", x: 2000, y: 0, w: 240, h: 160, kind: "generation" }];
  act(() => root.render(
    <SceneMinimap boxes={boxes} edges={[{ from: "right", to: "left" }]} bounds={{ minX: 0, minY: 0, maxX: 2240, maxY: 160 }}
      selected={new Set()} scrollRef={ref(board())} panRef={ref({ x: 0, y: 0 })} zoomRef={ref(1)} updateRef={ref<(() => void) | null>(null)}
      onNavigate={() => {}} zoom={spies()} />,
  ));
  const svg = host.querySelector<SVGSVGElement>(".scene-minimap-lines")!;
  const width = Number(svg.getAttribute("width"));
  const [x1, , c1, , c2, , x2] = host.querySelector(".scene-minimap-lines path.link")!.getAttribute("d")!.match(/-?\d+(\.\d+)?/g)!.map(Number);
  const xs = Array.from({ length: 1001 }, (_, i) => { const t = i / 1000; return (1 - t) ** 3 * x1 + 3 * (1 - t) ** 2 * t * c1 + 3 * (1 - t) * t * t * c2 + t ** 3 * x2; });
  const right = host.querySelectorAll<HTMLElement>(".scene-minimap-card")[1];
  expect(Math.max(...xs)).toBeGreaterThan(parseFloat(right.style.left) + parseFloat(right.style.width)); // 정말 카드 밖으로 굽는다
  expect([Math.min(...xs) >= 0, Math.max(...xs) <= width]).toEqual([true, true]);
});

it("그룹 상자 — 판의 자리를 칸과 같은 환산으로, 그룹 색(--gc)·접힘 = 막대, 칸·선 밑 · 카드 밖으로 넓은 상자는 범위를 넓혀 잘리지 않는다(Jay 12-04 ⑰ A)", () => {
  const boxes = [{ id: "a", x: 0, y: 0, w: 280, h: 160, kind: "reference" }, { id: "b", x: 1000, y: 400, w: 280, h: 160, kind: "generation" }];
  const groups = [{ id: "g", x: -40, y: -80, w: 360, h: 280, color: "#ef4444" }, { id: "c", x: 900, y: 1000, w: 220, h: 32, collapsed: true }];
  act(() => root.render(
    <SceneMinimap boxes={boxes} edges={[{ from: "a", to: "b" }]} groups={groups} bounds={{ minX: 0, minY: 0, maxX: 1280, maxY: 560 }}
      selected={new Set()} scrollRef={ref(board())} panRef={ref({ x: 0, y: 0 })} zoomRef={ref(1)} updateRef={ref<(() => void) | null>(null)}
      onNavigate={() => {}} zoom={spies()} />,
  ));
  // 범위 = 카드 + 그룹: x -40..1280, y -80..1032 → 월드 1440 × 1232 → 안쪽(195×120)에 맞춘 배율
  const scale = Math.min(195 / 1440, 120 / 1232), offX = 4 + (195 - 1440 * scale) / 2, offY = 4 + (120 - 1232 * scale) / 2;
  const cells = [...host.querySelectorAll<HTMLElement>(".scene-minimap-group")];
  expect(cells.map(cell => [cell.className, cell.style.getPropertyValue("--gc")])).toEqual([["scene-minimap-group", "#ef4444"], ["scene-minimap-group bar", ""]]); // 색 없으면 CSS 라임
  // 왼쪽 위 = 그룹 자리 - (범위 시작 - 여백 60): (-40 - -100, -80 - -140) = (60, 60)
  expect([parseFloat(cells[0].style.left), parseFloat(cells[0].style.top), parseFloat(cells[0].style.width)])
    .toEqual([expect.closeTo(60 * scale + offX), expect.closeTo(60 * scale + offY), expect.closeTo(360 * scale)]);
  const card = host.querySelector<HTMLElement>(".scene-minimap-card")!;
  expect(parseFloat(card.style.left) - parseFloat(cells[0].style.left)).toBeCloseTo(40 * scale); // 칸과 같은 환산
  const bottom = parseFloat(cells[1].style.top) + parseFloat(cells[1].style.height);
  expect(bottom).toBeLessThanOrEqual(128); // 카드 밑 접힌 막대도 상자 안(전엔 범위가 카드만이라 잘렸을 것)
  const order = [...map().children].map(el => el.classList[0]);
  expect(order.indexOf("scene-minimap-group")).toBeLessThan(order.indexOf("scene-minimap-lines"));
  expect(order.lastIndexOf("scene-minimap-group")).toBeLessThan(order.indexOf("scene-minimap-card"));
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain("background: color-mix(in srgb, var(--gc, var(--accent)) 16%, transparent);");
  expect(css).toContain(".scene-minimap-group.bar { background: color-mix(in srgb, var(--gc, var(--accent)) 55%, transparent);");
});

it("판 미니맵 칸·보는 영역 CSS — 회색 상자 + 종류 색 테두리, 바깥 어둡게(Jay 12-03 ⑫ C · C-3)", () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain(".scene-minimap .scene-minimap-card:not(.sel) {"); // canvas-pages.css 의 k-page 채움보다 강하게
  expect(css).toContain(".scene-minimap .k-table, .scene-minimap .k-memo { --mk: #8b95a8; }");
  expect(css).toContain("border: 1px solid rgba(255, 255, 255, 0.28); border-radius: 1px; box-shadow: 0 0 0 240px rgba(8, 9, 10, 0.5);");
  expect(css).not.toContain("border: 1.5px solid var(--accent); background: rgba(var(--accent-rgb), 0.12)"); // 라임 상자는 없앴다
});

it("U14 stable map props avoid visiting every box; new callbacks and selection stay live", () => {
  const read = vi.fn(() => 240), nav = vi.fn();
  const boxes = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), kind: "text" as const, x: i * 300, y: 0, get w() { return read(); }, h: 100 }));
  const props = { boxes, edges: [], groups: [], bounds: { minX: 0, minY: 0, maxX: 600000, maxY: 100 }, selected: new Set<string>(),
    scrollRef: ref(board()), panRef: ref({ x: 0, y: 0 }), zoomRef: ref(1), updateRef: ref<(() => void) | null>(null),
    onNavigate: nav, zoom: spies() };
  act(() => root.render(<SceneMinimap {...props} />)); read.mockClear();
  act(() => root.render(<SceneMinimap {...props} />)); expect(read).not.toHaveBeenCalled();
  const nextFit = vi.fn();
  act(() => root.render(<SceneMinimap {...props} selected={new Set(["1"])} zoom={{ ...props.zoom, onFit: nextFit }} />));
  expect(host.querySelectorAll(".scene-minimap-card.sel")).toHaveLength(1);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="화면 맞춤"]')!.click());
  expect(nextFit).toHaveBeenCalledTimes(1); expect(props.zoom.onFit).not.toHaveBeenCalled();
});
