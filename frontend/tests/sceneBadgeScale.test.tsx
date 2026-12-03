// @vitest-environment jsdom
// 결과 수 배지 화면 크기 — 줌과 함께 0.75~1.5 배(Jay 12-01). 배지 클래스 하나만 고르는 <style> 한 줄을 줌이 바뀔 때만 다시 쓴다.
import { act } from "react";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSceneBadgeScale } from "../src/lib/useSceneBadgeScale";
import type { SceneCamera } from "../src/lib/sceneViewport";

let root: Root, host: HTMLDivElement, canvas: HTMLDivElement;
let camera: SceneCamera, listener: (ms: number) => void, frames: FrameRequestCallback[], time: number;
const off = vi.fn();
const source = { getSnapshot: () => camera, subscribe: (next: typeof listener) => { listener = next; return off; } };
function Board({ enabled = true }: { enabled?: boolean }) { useSceneBadgeScale({ current: canvas }, source, enabled); return null; }
const style = () => document.head.querySelector<HTMLStyleElement>("style[data-scene-badge-scale]");
// 결과 배지 + 페이지 이름표(Jay 12-02) — 이름표는 따로 축소 하한만(Jay 12-03 ⑮-3 B)
const ruleFor = (scope: string | undefined, badge: string, page: string) => `[data-badge-scope="${scope}"] .scene-multi-badge{--scene-badge-scale:${badge}}[data-badge-scope="${scope}"] .scene-page-badge{--scene-badge-scale:${page}}`;
const rule = (badge: string, page: string) => ruleFor(canvas.dataset.badgeScope, badge, page);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  camera = { x: 0, y: 0, z: 1 }; frames = []; time = 1000; off.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => time);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  host = document.createElement("div"); canvas = document.createElement("div"); host.append(canvas); document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("줌마다 배지 배율 = clamp(z,0.75,1.5)/z — 35%·50% 는 화면 20px, 100% 그대로, 200%·300% 는 39px · 페이지 이름표 = max(z,0.75)/z(확대는 카드 따라, 축소만 하한)", () => {
  act(() => root.render(<Board />));
  const cases: Array<[number, string, string]> = [[.35, "2.143", "2.143"], [.5, "1.5", "1.5"], [.75, "1", "1"], [1, "1", "1"], [1.25, "1", "1"], [2, "0.75", "1"], [3, "0.5", "1"]];
  for (const [z, badge, page] of cases) {
    camera = { x: 0, y: 0, z }; act(() => listener(0));
    expect(style()!.textContent, String(z)).toBe(rule(badge, page));
  }
});

it("이 캔버스 층의 배지만 고른다 — 한 문서에 캔버스가 둘이어도 배율이 섞이지 않고, 해제하면 표식도 지운다(Codex 리뷰)", () => {
  const other = document.createElement("div"); host.append(other);
  let otherZ = 2; const otherSource = { getSnapshot: () => ({ x: 0, y: 0, z: otherZ }), subscribe: () => () => {} };
  function Two() { useSceneBadgeScale({ current: canvas }, source, true); useSceneBadgeScale({ current: other }, otherSource, true); return null; }
  camera = { x: 0, y: 0, z: .5 };
  act(() => root.render(<Two />));
  const [a, b] = [canvas.dataset.badgeScope, other.dataset.badgeScope];
  expect(a).toBeTruthy(); expect(b).toBeTruthy(); expect(a).not.toBe(b);
  const texts = [...document.head.querySelectorAll("style[data-scene-badge-scale]")].map(el => el.textContent);
  expect(texts).toEqual([ruleFor(a, "1.5", "1.5"), ruleFor(b, "0.75", "1")]);
  otherZ = 3;
  act(() => root.unmount()); root = createRoot(host);
  expect(canvas.dataset.badgeScope).toBeUndefined(); expect(document.head.querySelectorAll("style[data-scene-badge-scale]")).toHaveLength(0);
});

it("배지가 없는 판(enabled=false)은 카메라를 듣지 않고 style 도 없다 — 배지가 생기면 듣고, 없어지면 거둔다", () => {
  const subscribe = vi.spyOn(source, "subscribe");
  act(() => root.render(<Board enabled={false} />));
  expect(subscribe).not.toHaveBeenCalled(); expect(style()).toBeNull();
  act(() => root.render(<Board enabled />)); expect(subscribe).toHaveBeenCalledTimes(1); expect(style()).not.toBeNull();
  act(() => root.render(<Board enabled={false} />)); expect(off).toHaveBeenCalledTimes(1); expect(style()).toBeNull();
});

it("팬·같은 줌에는 쓰지 않고, 해제하면 style 을 지우고 구독을 닫는다", () => {
  act(() => root.render(<Board />));
  camera = { x: 0, y: 0, z: 2 }; act(() => listener(0));
  const writes = vi.spyOn(style()!, "textContent", "set");
  camera = { x: 300, y: -200, z: 2 }; act(() => listener(0)); act(() => listener(-1));
  expect(writes).not.toHaveBeenCalled();
  act(() => root.unmount()); root = createRoot(host);
  expect(style()).toBeNull(); expect(off).toHaveBeenCalledTimes(1);
});

it("화면 맞춤 250ms 동안은 목표가 아니라 지금 그려진 배율을 따른다", () => {
  act(() => root.render(<Board />));
  camera = { x: 0, y: 0, z: 3 }; canvas.style.transform = "matrix(0.5, 0, 0, 0.5, 0, 0)";
  act(() => listener(250)); expect(style()!.textContent).toBe(rule("1.5", "1.5"));
  time += 300; canvas.style.transform = "matrix(3, 0, 0, 3, 0, 0)";
  act(() => frames.splice(0).forEach(callback => callback(time)));
  expect(style()!.textContent).toBe(rule("0.5", "1"));
});

it("CSS — 배지는 scale 변수로, 기준점은 카드 윗변(배지 아래 8px) · Comfy 위 줄은 가운데 기준", () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  expect(css).toContain(".scene-multi-badge { scale: var(--scene-badge-scale, 1); transform-origin: 0 calc(100% + 8px); }");
  expect(css).toContain(".scene-comfy-topline .scene-multi-badge-comfy { transform-origin: 50% calc(100% + 8px); }");
});

it("페이지 이름표 — 같은 scale 변수·카드 왼쪽 끝 8px 위(View 이름표와 같은 자리, Jay 12-03 ⑮ B)·기준점 카드 왼쪽 위, 25% 이하 단순화 숨김 목록에는 없다(멀어져도 보임, Jay 12-02)", () => {
  const pages = readFileSync(new NodeURL("../src/styles/canvas-pages.css", import.meta.url), "utf8");
  expect(pages).toContain(".scene-page-badge { scale: var(--scene-badge-scale, 1); transform-origin: 0 calc(100% + 8px); }");
  expect(pages).toContain(".scene-page-badge { position: absolute; bottom: calc(100% + 8px); left: 0; ");
  expect(pages).not.toMatch(/\.scene-page-badge[^}]*translateX/); // 가운데로 옮기는 규칙이 남으면 왼쪽 끝이 아니다
  // 모양 = 노드 이름표(.scene-card-hd-float)와 같은 값(Jay 12-03 '똑같이 맞춰') — 노드 이름표를 바꾸면 이 시험이 알린다
  const node = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").match(/\.scene-card-hd\.scene-card-hd-float \{[^}]*\}/)![0];
  const badge = pages.match(/\.scene-page-badge \{ position: absolute;[^}]*\}/)![0];
  for (const decl of ["border-radius: 8px", "padding: 5px 11px", "font-size: 13px", "letter-spacing: 0.02em", "text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9)"]) { expect(node).toContain(decl); expect(badge).toContain(decl); }
  expect(node).toContain("12%, rgba(12, 14, 18, 0.94))"); expect(badge).toContain("background: color-mix(in srgb, var(--accent) 12%, rgba(12, 14, 18, 0.94))");
  expect(badge).toContain("font-weight: 800"); expect(badge).toContain("display: inline-flex; align-items: center;");
  expect(pages).not.toMatch(/\.scene-page-badge svg \{[^}]*vertical-align/); // 아이콘 처짐(1.6px) 되살아남 방지
  const scene = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
  const lod = scene.match(/\.scene-board\[data-lod-low\][^{]*\{\s*display: none;/)![0];
  expect(lod).toContain(".scene-multi-badge"); expect(lod).not.toContain(".scene-page-badge");
});
