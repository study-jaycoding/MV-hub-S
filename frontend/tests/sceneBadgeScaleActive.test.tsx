// @vitest-environment jsdom
// 결과 수 배지 배율 — GPU 판에서 DOM 배지가 없으면(active=false) 쓰지 않고, 다시 보이는 그리기에서 맞춘다(12-02 휠 비용)
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSceneBadgeScale } from "../src/lib/useSceneBadgeScale";
import type { SceneCamera } from "../src/lib/sceneViewport";

let root: Root, host: HTMLDivElement, canvas: HTMLDivElement, canvasRef: { current: HTMLDivElement };
let camera: SceneCamera, listener: (ms: number) => void, frames: FrameRequestCallback[], time: number;
const off = vi.fn();
const source = { getSnapshot: () => camera, subscribe: (next: typeof listener) => { listener = next; return off; } };
function Board({ active }: { active: boolean }) { useSceneBadgeScale(canvasRef, source, true, active); return null; }
const style = () => document.head.querySelector<HTMLStyleElement>("style[data-scene-badge-scale]");
// 결과 배지 배율 + 페이지 이름표 배율(확대는 1, 축소만 하한 — Jay 12-03 ⑮-3 B)
const rule = (badge: string, page: string) => { const s = `[data-badge-scope="${canvas.dataset.badgeScope}"]`; return `${s} .scene-multi-badge{--scene-badge-scale:${badge}}${s} .scene-page-badge{--scene-badge-scale:${page}}`; };
const runFrames = () => act(() => frames.splice(0).forEach(callback => callback(time)));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  camera = { x: 0, y: 0, z: 1 }; frames = []; time = 1000; off.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => time);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  host = document.createElement("div"); canvas = document.createElement("div"); host.append(canvas); document.body.append(host);
  canvasRef = { current: canvas }; // SceneBoard 처럼 같은 ref — 새 객체면 구독 효과가 매번 다시 돈다
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("꺼진 채 처음 그리면 쓰지 않고, 줌·화면 맞춤에도 쓰지도 실제 배율을 읽지도 않는다 — 켜지는 그리기에서 한 번 맞춘다", () => {
  const real = getComputedStyle, computed = vi.fn((element: Element) => real(element));
  vi.stubGlobal("getComputedStyle", computed);
  const subscribe = vi.spyOn(source, "subscribe");
  act(() => root.render(<Board active={false} />));
  const sheet = style()!;
  expect(sheet.textContent).toBe(""); expect(subscribe).toHaveBeenCalledTimes(1);
  const writes = vi.spyOn(sheet, "textContent", "set");
  camera = { x: 0, y: 0, z: 2 }; act(() => listener(0));
  camera = { x: 0, y: 0, z: 3 }; canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 0, 0)"; act(() => listener(250)); runFrames();
  expect(writes).not.toHaveBeenCalled(); expect(computed).not.toHaveBeenCalled(); expect(frames).toHaveLength(0);
  // 전환이 끝난 뒤 켜지면 목표 배율로 — 시트·구독은 그대로(다시 만들지 않는다)
  time += 300; act(() => root.render(<Board active />));
  expect(style()).toBe(sheet); expect(sheet.textContent).toBe(rule("0.5", "1")); expect(subscribe).toHaveBeenCalledTimes(1);
  // 다시 꺼지면 줌에 쓰지 않는다
  writes.mockClear(); act(() => root.render(<Board active={false} />));
  camera = { x: 0, y: 0, z: 1 }; act(() => listener(0));
  expect(writes).not.toHaveBeenCalled(); expect(sheet.textContent).toBe(rule("0.5", "1"));
});

it("화면 맞춤 도중 켜지면 지금 그려진 배율로 맞추고 남은 틱을 잇는다", () => {
  act(() => root.render(<Board active={false} />));
  camera = { x: 0, y: 0, z: 3 }; canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 0, 0)"; act(() => listener(250));
  time += 100; act(() => root.render(<Board active />));
  expect(style()!.textContent).toBe(rule("1.5", "1.5")); expect(frames.length).toBeGreaterThan(0);
  time += 200; canvas.style.transform = "matrix(3, 0, 0, 3, 0, 0)"; runFrames();
  expect(style()!.textContent).toBe(rule("0.5", "1"));
  runFrames(); expect(frames).toHaveLength(0);
});
