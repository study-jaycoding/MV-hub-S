// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SceneObjectToolbar } from "../src/components/scene/SceneObjectToolbar";
import type { SceneCamera } from "../src/lib/sceneViewport";

let host: HTMLDivElement, root: Root, board: HTMLDivElement, canvas: HTMLDivElement;
let camera: SceneCamera, listener: ((ms: number) => void) | undefined;
let frames: FrameRequestCallback[], time: number;
const off = vi.fn(), disconnected = vi.fn(), rendered = vi.fn();
const source = { getSnapshot: () => camera, subscribe: (next: (ms: number) => void) => { listener = next; return off; } };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() { disconnected(); } });
  frames = []; time = 1000; listener = undefined; off.mockClear(); disconnected.mockClear(); rendered.mockClear();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  vi.spyOn(performance, "now").mockImplementation(() => time);
  camera = { x: 0, y: 0, z: 1 };
  host = document.createElement("div"); board = document.createElement("div"); canvas = document.createElement("div");
  document.body.append(host, board); board.append(canvas); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); board.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const draw = (box = { x: 100, y: 200, w: 300, h: 200 }) => {
  function Child() { rendered(); return <button>그룹 동작</button>; }
  act(() => root.render(<SceneObjectToolbar target="group" headerHeight={0} headerScreenHeight={28} box={box} boardRef={{ current: board }} canvasRef={{ current: canvas }} cameraSource={source}><Child /></SceneObjectToolbar>));
};
const toolbar = () => host.querySelector<HTMLElement>(".scene-group-toolbar")!;

it("5%·100%·250%의 중심·알약 위 간격·위 8px를 따르고 팬·줌 알림에 자식 렌더가 늘지 않는다", () => {
  draw();
  expect(toolbar().style.transform).toBe("translate(250px, 126px) translateX(-50%)");
  for (const z of [0.05, 1, 2.5]) {
    camera = { x: 20, y: 30, z }; act(() => listener!(0));
    expect(toolbar().style.transform).toBe(`translate(${20 + 250 * z}px, ${Math.max(8, 30 + 200 * z - 74)}px) translateX(-50%)`);
    expect(toolbar().style.width).toBe(""); expect(toolbar().style.height).toBe("");
  }
  expect(rendered).toHaveBeenCalledTimes(1);
  camera = { x: 0, y: -1000, z: 1 }; act(() => listener!(0)); expect(toolbar().style.transform).toContain(", 8px)");
});

it("화면 맞춤 보간 동안 실제 transform을 따라가고 해제하면 구독·프레임·크기 관측을 닫는다", () => {
  draw(); camera = { x: 900, y: 700, z: 2.5 };
  canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 10, 20)";
  act(() => listener!(250)); expect(toolbar().style.transform).toBe("translate(135px, 46px) translateX(-50%)");
  canvas.style.transform = "matrix(1, 0, 0, 1, 50, 60)";
  time += 100; act(() => frames.splice(0).forEach(callback => callback(time)));
  expect(toolbar().style.transform).toBe("translate(300px, 186px) translateX(-50%)");
  time += 200; act(() => frames.splice(0).forEach(callback => callback(time)));
  expect(toolbar().style.transform).toBe("translate(1525px, 1126px) translateX(-50%)");
  act(() => root.render(null)); expect(off).toHaveBeenCalledTimes(1); expect(disconnected).toHaveBeenCalledTimes(1);
});

it("D·F: 같은 막대가 Comfy 위 줄 높이만 배율로 빼고 제목은 카드 위 화면 24px 더 띄워 뜬다(Jay 12-01)", () => {
  for (const target of ["comfy", "head"] as const) {
    const headerHeight = target === "comfy" ? 38 : 0;
    camera = { x: 20, y: 30, z: 2.5 };
    act(() => root.render(<SceneObjectToolbar target={target} headerHeight={headerHeight} box={{ x: 100, y: 200, w: 300, h: 100 }} boardRef={{ current: board }} canvasRef={{ current: canvas }} cameraSource={source}><button>동작</button></SceneObjectToolbar>));
    expect(host.querySelector<HTMLElement>(`.scene-${target}-toolbar`)!.style.transform).toBe(`translate(645px, ${30 + (200 - headerHeight) * 2.5 - (target === "head" ? 70 : 46)}px) translateX(-50%)`);
  }
});

it("막대 누름은 전파·초점 이동을 막고 색 입력의 기본 동작은 보존한다", () => {
  act(() => root.render(<SceneObjectToolbar target="group" headerHeight={0} headerScreenHeight={28} box={{ x: 0, y: 0, w: 100, h: 100 }} boardRef={{ current: board }} canvasRef={{ current: canvas }} cameraSource={source}><button>동작</button><input type="color" /></SceneObjectToolbar>));
  const bubbled = vi.fn(); document.body.addEventListener("mousedown", bubbled);
  const buttonEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => toolbar().querySelector("button")!.dispatchEvent(buttonEvent)); expect(buttonEvent.defaultPrevented).toBe(true);
  const inputEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => toolbar().querySelector("input")!.dispatchEvent(inputEvent)); expect(inputEvent.defaultPrevented).toBe(false);
  expect(bubbled).not.toHaveBeenCalled(); document.body.removeEventListener("mousedown", bubbled);
});

it("디자인 토큰·입력층 순서의 CSS 계약을 유지한다", () => {
  const css = readFileSync("src/styles/scene.css", "utf8");
  const rule = (selector: string) => css.slice(css.indexOf(`\n${selector} {`) + 1).split("}")[0];
  expect(rule(".scene-board")).toContain("background: #131416");
  expect(rule(".scene-grid")).toContain("rgba(255, 255, 255, 0.09)"); expect(rule(".scene-grid")).toContain("22px 22px");
  const bar = rule(".scene-minimap-zoom, .scene-object-toolbar");
  for (const token of ["height: 40px", "gap: 2px", "padding: 4px", "background: #1c1e21", "border-radius: 12px", "0 4px 8px rgba(0, 0, 0, 0.2)"]) expect(bar).toContain(token);
  // 줌 막대만 34px(Jay 12-11 시안 A) — 공용 규칙(그룹 도구 막대)은 위 40px 그대로
  for (const token of ["height: 34px", "padding: 2px 4px"]) expect(rule(".scene-minimap-zoom")).toContain(token);
  expect(rule(".scene-minimap-zoom button")).toContain("height: 28px");
  expect(rule(".scene-minimap.has-zoom")).toContain("top: 46px"); // 원래 크기 90%(Jay 12-02) — 10 + (34 + 6) × 0.9
  const picker = rule(".scene-nodepick");
  for (const token of ["width: 200px", "padding: 8px", "blur(16px)", "border-radius: 16px", "overflow-y: auto"]) expect(picker).toContain(token);
  expect(rule(".scene-nodepick-item")).toContain("height: 36px");
  expect(rule(".scene-group-lock-shield")).toContain("z-index: 10"); expect(rule(".scene-group-hd")).toContain("z-index: 11");
  for (const token of ["height: 24px", "font-size: 13px", "font-weight: 600", "line-height: 1", "padding: 0 8px 2px", "border-radius: 8px 6px 6px 6px", "transform-origin: 0 0"]) expect(rule(".scene-group-hd")).toContain(token); // 왼쪽 위 8px = 틀 모서리(12-11 안쪽)
  expect(rule(".scene-group-name-input")).toContain("font-size: 13px");
  expect(css).not.toMatch(/\.scene-group-count\s*\{/);
  expect(rule(".scene-group")).toContain("z-index: 0; pointer-events: none");
  expect(rule(".scene-group-edge")).toContain("z-index: 1; pointer-events: auto");
  expect(rule(".scene-group-resize")).toContain("z-index: 2");
  // 모서리 삼각형(Jay 12-14 시안 v11) — 안 고름 회색(색 정한 그룹도) · 올림 그룹 색 60% · 고름 그룹 색
  expect(rule(".scene-group-resize::after")).toContain("var(--border2) 45%");
  expect(rule(".scene-group-resize::after")).not.toContain("--gc");
  expect(rule(".scene-group-resize:hover::after")).toContain("color-mix(in srgb, var(--gc, var(--accent)) 60%, transparent) 45%");
  expect(rule(".scene-group.selected .scene-group-resize::after")).toContain("var(--gc, var(--accent)) 45%");
  for (const side of ["top", "right", "bottom", "left"]) {
    const edge = rule(`.scene-group-edge.edge-${side}`), dimension = side === "top" || side === "bottom" ? "height" : "width";
    expect(edge).toContain(`${side}: calc(0px - var(--scene-group-edge-half, 12px))`);
    expect(edge).toContain(`${dimension}: calc(2 * var(--scene-group-edge-half, 12px))`);
  }
});
