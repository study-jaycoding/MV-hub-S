// @vitest-environment jsdom
import { act, createRef, Profiler, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { DrawOverlay } from "../src/components/scene/DrawOverlay";
import { StrokeCard } from "../src/components/scene/cards/StrokeCard";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import type { Scene, SceneCard } from "../src/lib/scenes";
import { strokeFromPoints, STROKE_COLORS, STROKE_MAX_POINTS } from "../src/lib/sceneStroke";
import { STORAGE_KEYS } from "../src/lib/storageKeys";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[], current: Scene;
let replace: (scene: Scene) => void;
const saved = vi.fn(), commits = vi.fn();
const actions: NonNullable<ComponentProps<typeof SceneBoard>["actionRef"]> = { current: null };
const base = (): Scene => ({ id: "draw-tests", name: "캔버스", created_at: 0, cards: [], edges: [], groups: [], camera: { x: 0, y: 0, z: 1 } });
const stroke = (id = "line", y = 150): SceneCard => strokeFromPoints(id, [100, y, 250, y], 2, "#ffffff")!;
function AppLike({ first }: { first: Scene }) {
  const [scene, setScene] = useState(first);
  current = scene; replace = setScene;
  return <Profiler id="그리기 시험" onRender={commits}><SceneBoard actionRef={actions} scene={scene} onChange={snapshot => { saved(snapshot); setScene(old => ({ ...old, ...snapshot })); }} /></Profiler>;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("시험 네트워크 금지"))));
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ x: 100, y: 50, left: 100, top: 50, width: 1000, height: 700, right: 1100, bottom: 750, toJSON() {} }));
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); commits.mockClear(); actions.current = null;
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const button = (title: string) => q(`button[title="${title}"]`);
const mouse = (target: EventTarget, type: string, extra: MouseEventInit = {}) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...extra })); });
const click = async (target: Element) => { await mouse(target, "mousedown"); await mouse(window, "mouseup"); await mouse(target, "click"); };
const key = (key: string, extra: KeyboardEventInit = {}) => act(async () => { q(".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })); });
const frame = () => act(async () => { frames.splice(0).forEach(callback => callback(0)); });
const show = async (scene = base()) => { await act(async () => root.render(<AppLike first={scene} />)); await frame(); };
const at = (x: number, y: number): MouseEventInit => ({ clientX: 100 + x, clientY: 50 + y });
const start = (x = 100, y = 100, target: EventTarget = q(".scene-board")) => mouse(target, "mousedown", at(x, y));
const move = (x: number, y: number) => mouse(window, "mousemove", { ...at(x, y), buttons: 1 });
const up = (x = 200, y = 200) => mouse(window, "mouseup", at(x, y));
const draw = async () => { await start(); await move(150, 120); await up(200, 140); };
const enable = async () => { await click(button("그리기")); await frame(); };
const lines = () => current.cards.filter(card => card.kind === "stroke");
const selectLine = async (id = "line") => { await click(button("선택")); await click(q(`[data-id="${id}"] .scene-stroke-hit`)); };
// 고르기 창에서 끄는 한 걸음 = input 만(브라우저는 change 를 창을 닫을 때 한 번 보낸다 — closePicker)
const custom = (color: string) => act(async () => {
  const input = q('.scene-stroke-toolbar input[type="color"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, color);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const closePicker = () => act(async () => { q('.scene-stroke-toolbar input[type="color"]').dispatchEvent(new Event("change", { bubbles: true })); });

it("그리기 펼침은 펜·지우개·굵기 두 가지와 8색·직접을 보이고 마지막 설정을 이 PC에 기억한다", async () => {
  await show(); await enable();
  const palette = q(".scene-draw-palette");
  expect(palette.parentElement).toBe(q(".scene-board"));
  expect([...palette.querySelectorAll("button.scene-palette-dot")].map(item => (item as HTMLElement).style.background)).toHaveLength(8);
  expect(palette.querySelector('input[type="color"]')).not.toBeNull();
  await click(palette.querySelector('[aria-label="굵게"]')!);
  await click(palette.querySelector(`[aria-label$="${STROKE_COLORS[3]}"]`)!);
  await click(button("지우개"));
  expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.sceneDrawSettings)!)).toEqual({ tool: "eraser", width: 6, color: STROKE_COLORS[3] });
  await act(async () => root.unmount()); root = createRoot(host); await show(); await enable();
  expect(button("지우개").getAttribute("aria-pressed")).toBe("true");
  expect(q('.scene-draw-palette [aria-label="굵게"]').getAttribute("aria-pressed")).toBe("true");
});

it.each(["펜", "지우개"])("%s로 그리기 시작하면 옵션 줄만 숨고 그리기 단추를 다시 누르면 열린다", async name => {
  await show(); await enable(); const shown = () => !!host.querySelector(".scene-draw-palette");
  await click(button(name)); await click(q('.scene-draw-palette [aria-label="굵게"]')); await click(q(`.scene-draw-palette [aria-label$="${STROKE_COLORS[3]}"]`));
  expect(shown()).toBe(true);
  await start(); expect(shown()).toBe(false); await move(150, 120); await up(200, 140); expect(shown()).toBe(false);
  expect(button("그리기").getAttribute("aria-pressed")).toBe("true"); expect(q(".scene-tool-rail").classList.contains("open")).toBe(false);
  await draw(); expect(shown()).toBe(false); expect(lines()).toHaveLength(name === "펜" ? 2 : 0);
  await click(button("그리기")); expect(shown()).toBe(true); expect(q(".scene-draw-palette").style.left).not.toBe("");
  await click(button("그리기")); expect(shown()).toBe(true); // 떠 있을 때 다시 누름은 전과 같다
  await draw(); await click(button("선택")); await click(button("그리기")); expect(shown()).toBe(true);
});

it("한 프레임의 여러 점을 보존하고 움직이는 동안 React·저장 없이 SVG만 바꾸며 선 하나가 Undo 한 걸음이다", async () => {
  await show(); await enable(); saved.mockClear(); commits.mockClear();
  await start(); commits.mockClear(); await move(120, 130); await move(140, 90); await move(160, 150); await frame();
  expect(q(".scene-draw-overlay path").getAttribute("d")).toContain("Q");
  expect(commits).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  await up(180, 130);
  expect(saved).toHaveBeenCalledTimes(1); expect(lines()).toHaveLength(1); expect(lines()[0].stroke!.points).toHaveLength(10);
  expect(button("그리기").getAttribute("aria-pressed")).toBe("true");
  expect(q(".scene-draw-overlay path").hasAttribute("d")).toBe(false);
  await key("z", { ctrlKey: true }); expect(lines()).toHaveLength(0);
  await key("z", { ctrlKey: true, shiftKey: true }); expect(lines()).toHaveLength(1);
});

it("300개 선이 있어도 끄는 중에는 다시 그리지 않고 마지막에 선 하나만 더한다", async () => {
  await show({ ...base(), cards: Array.from({ length: 300 }, (_, index) => stroke(`line-${index}`, 100 + index)) });
  await enable(); commits.mockClear(); saved.mockClear();
  await start(300, 200); commits.mockClear();
  await act(async () => { for (let x = 310; x <= 600; x += 10) window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, ...at(x, 220) })); });
  await frame(); expect(commits).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  await up(610, 230); expect(lines()).toHaveLength(301); expect(saved).toHaveBeenCalledTimes(1);
});

it("카드 위에서도 펜이 먼저 동작하고 기존 카드는 고르거나 옮기지 않는다", async () => {
  const head: SceneCard = { id: "head", kind: "head", x: 100, y: 100, text: "제목" };
  await show({ ...base(), cards: [head] }); await enable();
  await start(100, 100, q('[data-id="head"]')); await move(170, 120); await up(220, 160);
  expect(current.cards.find(card => card.id === "head")).toMatchObject(head); expect(lines()).toHaveLength(1);
  expect(q('[data-id="head"]').classList.contains("sel")).toBe(false);
});

it("한 자리만 누르면 빈 선이나 Undo 기록을 만들지 않는다", async () => {
  await show(); await enable(); saved.mockClear(); await start(); await up(100, 100);
  expect(lines()).toEqual([]); expect(saved).not.toHaveBeenCalled();
  await key("z", { ctrlKey: true }); expect(lines()).toEqual([]);
});

it("프레임이 오기 전 놓아도 마지막 점을 확정한다", async () => {
  await show(); await enable(); await start(100, 100); await move(140, 110); await up(180, 150);
  const line = lines()[0], points = line.stroke!.points;
  expect(points.slice(-2).map((value, index) => value + (index ? line.y : line.x))).toEqual([180, 150]);
});

it("2000점 뒤에는 더 모으지 않고 놓을 때 한 번만 확정한다", async () => {
  await show(); await enable(); saved.mockClear(); await start(0, 100);
  await act(async () => { for (let index = 1; index < 2050; index++) window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, ...at(index, 100 + index % 2) })); });
  expect(saved).not.toHaveBeenCalled(); await up(3000, 200);
  expect(lines()).toHaveLength(1); expect(lines()[0].stroke!.points).toHaveLength(STROKE_MAX_POINTS * 2); expect(saved).toHaveBeenCalledTimes(1);
});

it("Esc는 미리보기를 버리고 저장하지 않으며 다음 끌기에서 다시 그린다", async () => {
  await show(); await enable(); await start(); await move(200, 200); await frame(); saved.mockClear();
  await key("Escape"); await up();
  expect(lines()).toEqual([]); expect(saved).not.toHaveBeenCalled(); expect(q(".scene-draw-overlay path").hasAttribute("d")).toBe(false);
  await enable(); await draw(); expect(lines()).toHaveLength(1);
});

it("창이 초점을 잃으면 마지막 유효 점까지 저장하고 뒤의 mouseup은 중복 저장하지 않는다", async () => {
  await show(); await enable(); await start(); await move(190, 160); saved.mockClear();
  await act(async () => { window.dispatchEvent(new Event("blur")); });
  expect(lines()).toHaveLength(1); expect(saved).toHaveBeenCalledTimes(1);
  await up(); expect(saved).toHaveBeenCalledTimes(1);
});

it("씬을 바꾸면 옛 씬의 그리는 중 자료를 새 씬에 저장하지 않는다", async () => {
  await show(); await enable(); await start(); await move(180, 150); await frame();
  await act(async () => replace({ ...base(), id: "다른-씬" })); saved.mockClear(); await up();
  expect(current.id).toBe("다른-씬"); expect(current.cards).toEqual([]); expect(saved).not.toHaveBeenCalled();
  expect(q(".scene-draw-overlay path").hasAttribute("d")).toBe(false);
});

it("빠른 지우개 선분이 지난 선은 통째 지우되 잠긴 선·잠긴 그룹·접힌 그룹·제목은 남긴다", async () => {
  const free = stroke("free"), locked = { ...stroke("locked"), locked: true }, grouped = stroke("grouped"), hidden = stroke("hidden");
  await show({ ...base(), cards: [free, locked, grouped, hidden, { id: "head", kind: "head", x: 150, y: 100, text: "남김" }], groups: [
    { id: "locked-group", name: "잠김", cardIds: ["grouped"], locked: true }, { id: "collapsed", name: "접힘", cardIds: ["hidden"], collapsed: true },
  ] });
  await enable(); await click(button("지우개")); saved.mockClear(); commits.mockClear();
  await start(175, 80); commits.mockClear(); await move(175, 220); await frame();
  expect(q('[data-id="free"]').style.opacity).toBe("0.2"); expect(commits).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  await up(175, 220); expect(current.cards.map(card => card.id)).toEqual(["locked", "grouped", "hidden", "head"]); expect(saved).toHaveBeenCalledTimes(1);
  await key("z", { ctrlKey: true }); expect(lines().map(card => card.id)).toEqual(["free", "locked", "grouped", "hidden"]);
});

it("지우개 Esc는 흐린 선을 복구하고 삭제·Undo 기록을 남기지 않는다", async () => {
  await show({ ...base(), cards: [stroke()] }); await enable(); await click(button("지우개"));
  await start(175, 80); await move(175, 220); await frame(); expect(q('[data-id="line"]').style.opacity).toBe("0.2"); saved.mockClear();
  await key("Escape"); await up(175, 220);
  expect(q('[data-id="line"]').style.opacity).toBe(""); expect(lines()).toHaveLength(1); expect(saved).not.toHaveBeenCalled();
});

it("지우개를 놓기 전에 잠긴 선은 삭제 대상을 다시 확인해 남긴다", async () => {
  await show({ ...base(), cards: [stroke()] }); await enable(); await click(button("지우개"));
  await start(175, 80); await move(175, 220); await frame();
  await act(async () => { actions.current!.commitDocument({ type: "styleStroke", cardId: "line", style: { locked: true } }); });
  await up(175, 220); expect(lines()).toHaveLength(1); expect(lines()[0].locked).toBe(true);
});

it("선의 잡는 path를 누르면 위 막대에서 굵기·색을 바꾸며 직접 색 연속 입력은 Undo 한 걸음이다", async () => {
  const original = stroke(); await show({ ...base(), cards: [original] }); await selectLine();
  expect(q(".scene-stroke-toolbar").parentElement).toBe(q(".scene-board"));
  await click(q('.scene-stroke-toolbar [aria-label="굵게"]')); expect(lines()[0].stroke!.width).toBe(6);
  expect(lines()[0].x + lines()[0].stroke!.points[0]).toBe(original.x + original.stroke!.points[0]);
  await click(q('.scene-stroke-toolbar button[title="선 색"]'));
  await custom("#123456");
  await act(async () => { actions.current!.commitDocument({ type: "synchronizeReferences" }); });
  await custom("#abcdef");
  await act(async () => { q('.scene-stroke-toolbar input[type="color"]').dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  expect(lines()[0].color).toBe("#abcdef");
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#ffffff"); expect(lines()[0].stroke!.width).toBe(6);
  await key("z", { ctrlKey: true }); expect(lines()[0].stroke!.width).toBe(2);
});

it("잠긴 선도 직접 고르면 잠금 풀기만 보이고 Delete·전체 선택에서는 보호된다", async () => {
  await show({ ...base(), cards: [{ ...stroke(), locked: true }] }); await selectLine();
  expect(q(".scene-stroke-toolbar").querySelectorAll("button")).toHaveLength(1);
  await key("Delete"); expect(lines()).toHaveLength(1);
  await key("a", { ctrlKey: true }); expect(q('[data-id="line"]').classList.contains("sel")).toBe(false);
  await selectLine(); await click(button("선 잠금 풀기")); expect(lines()[0].locked).toBe(false);
});

it("선은 복사·붙여넣기·그룹 만들기·범위 선택의 기존 길을 따른다", async () => {
  await show({ ...base(), cards: [stroke()] }); await selectLine();
  await key("c", { ctrlKey: true });
  await act(async () => { q(".scene-board").dispatchEvent(new Event("paste", { bubbles: true, cancelable: true })); });
  expect(lines()).toHaveLength(2); expect(lines()[1].stroke).toEqual(lines()[0].stroke);
  await key("a", { ctrlKey: true }); await key("g", { ctrlKey: true });
  expect(current.groups).toHaveLength(1); expect(current.groups![0].cardIds).toHaveLength(2);
  await key("Escape"); await start(50, 100); await move(350, 250); await up(350, 250);
  expect(host.querySelectorAll(".scene-card-stroke.sel")).toHaveLength(2);
});

it.each([.3, 1, 2.5])("배율 %s에서 잡는 띠는 화면 10px 이상이며 선 카드·SVG의 빈 곳은 누름을 받지 않는다", async z => {
  await show({ ...base(), cards: [stroke()], camera: { x: 0, y: 0, z } });
  const hit = q(".scene-stroke-hit");
  const cssWidth = Number(document.head.querySelector('style[data-scene-stroke-scale]')!.textContent!.match(/,([\d.e+-]+)px/)![1]);
  expect(Math.max(parseFloat(hit.style.getPropertyValue("--scene-stroke-width")), cssWidth) * z).toBeCloseTo(Math.max(10, 2 * z));
  const css = readFileSync("src/styles/scene.css", "utf8");
  expect(css).toMatch(/\.scene-card\.scene-card-stroke\s*\{[^}]*pointer-events:\s*none/s);
  expect(css).toMatch(/\.scene-stroke-svg\s*\{[^}]*pointer-events:\s*none/s);
  expect(css).toMatch(/\.scene-stroke-hit\s*\{[^}]*pointer-events:\s*stroke/s);
  expect(q(".scene-stroke-svg").querySelectorAll("path")).toHaveLength(2);
});

it("카메라 구독은 오버레이·잡는 띠를 React 없이 갱신하고 팬에서는 띠에 쓰지 않는다", async () => {
  let camera = { x: 0, y: 0, z: 1 };
  const listeners = new Set<(ms: number) => void>();
  const cameraSource = { getSnapshot: () => camera, subscribe: (listener: (ms: number) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
  const canvasRef = createRef<HTMLDivElement>(), pathRef = createRef<SVGPathElement>();
  await act(async () => root.render(<Profiler id="카메라 시험" onRender={commits}><div ref={canvasRef}><StrokeCard card={stroke()} /></div><DrawOverlay enabled pathRef={pathRef} canvasRef={canvasRef} cameraSource={cameraSource} /></Profiler>));
  const hit = q(".scene-stroke-hit"), write = vi.spyOn(hit, "setAttribute"); commits.mockClear();
  const scaleStyle = document.head.querySelector('style[data-scene-stroke-scale]')!;
  const hitWidth = () => Number(scaleStyle.textContent!.match(/,([\d.e+-]+)px/)![1]);
  const styleWrites = vi.spyOn(scaleStyle, "textContent", "set");
  await act(async () => { camera = { x: 20, y: 30, z: .5 }; for (const listener of listeners) listener(0); });
  expect(hitWidth()).toBe(20); expect(q(".scene-draw-overlay g").getAttribute("transform")).toBe("translate(20 30) scale(0.5)");
  expect(commits).not.toHaveBeenCalled(); write.mockClear(); styleWrites.mockClear();
  await act(async () => { camera = { ...camera, x: 60, y: 80 }; for (const listener of listeners) listener(0); });
  expect(q(".scene-draw-overlay g").getAttribute("transform")).toBe("translate(60 80) scale(0.5)");
  expect(write).not.toHaveBeenCalled(); expect(styleWrites).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
  vi.spyOn(window, "getComputedStyle").mockReturnValue({ transform: "matrix(0.8, 0, 0, 0.8, 30, 40)" } as CSSStyleDeclaration);
  await act(async () => { camera = { x: 100, y: 200, z: 2 }; for (const listener of listeners) listener(250); });
  expect(hitWidth() * .8).toBeCloseTo(10);
  expect(q(".scene-draw-overlay g").getAttribute("transform")).toBe("translate(30 40) scale(0.8)");
  expect(commits).not.toHaveBeenCalled();
});

it("5MiB를 넘는 선 생성·같은 크기 색 변경은 내용과 Undo를 보존하고 잠금 풀기·삭제는 허용한다", async () => {
  const first = { ...stroke(), locked: true }, bulk: SceneCard = { id: "bulk", kind: "text", text: "", prompt: "한".repeat(1800000), x: 10000, y: 0 };
  await show({ ...base(), cards: [first, bulk] }); await enable(); saved.mockClear(); await draw();
  expect(current.cards).toEqual([first, bulk]); expect(saved).not.toHaveBeenCalled();
  await key("z", { ctrlKey: true }); expect(current.cards).toEqual([first, bulk]);
  await selectLine(); await click(button("선 잠금 풀기")); expect(lines()[0].locked).toBe(false);
  const before = lines()[0]; saved.mockClear();
  let combined = true;
  await act(async () => { combined = actions.current!.commitDocument({ type: "styleStroke", cardId: before.id, style: { locked: false, color: "#22c55e", width: 6 } }); });
  expect(combined).toBe(false); expect(lines()[0]).toEqual(before); expect(saved).not.toHaveBeenCalled();
  await click(q('.scene-stroke-toolbar button[title="선 색"]')); await click(q('.scene-stroke-toolbar [aria-label="선 #22c55e"]'));
  expect(lines()[0]).toEqual(before); expect(saved).not.toHaveBeenCalled();
  await key("z", { ctrlKey: true }); expect(lines()[0].locked).toBe(true);
  await selectLine(); await click(button("선 잠금 풀기")); await click(button("선 삭제")); expect(lines()).toEqual([]);
});

// 묶음 리뷰 8 재확인 DR1 — 초점이 남은 채 고르기 창을 닫았다 다시 열어 고른 것은 다른 고르기
it("직접 색 고르기 창을 닫았다 다시 열면(초점 그대로) Undo 두 걸음", async () => {
  await show({ ...base(), cards: [stroke()] }); await selectLine();
  await click(q('.scene-stroke-toolbar button[title="선 색"]'));
  await custom("#123456"); await custom("#abcdef"); await closePicker();
  await custom("#aabbcc"); await closePicker();
  expect(lines()[0].color).toBe("#aabbcc");
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#abcdef");
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#ffffff");
});

it("직접 색 입력 중 Esc·선택 해제는 묶음을 끝내고 다음 굵기 변경과 Undo를 나눈다", async () => {
  await show({ ...base(), cards: [stroke()] }); await selectLine();
  await click(q('.scene-stroke-toolbar button[title="선 색"]')); await custom("#123456"); await custom("#abcdef"); await key("Escape");
  await selectLine(); await click(q('.scene-stroke-toolbar [aria-label="굵게"]'));
  await key("z", { ctrlKey: true }); expect(lines()[0]).toMatchObject({ color: "#abcdef", stroke: { width: 2 } });
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#ffffff");
  await key("z", { ctrlKey: true, shiftKey: true }); await key("z", { ctrlKey: true, shiftKey: true });
  await selectLine(); await click(q('.scene-stroke-toolbar button[title="선 색"]')); await custom("#111111"); await custom("#222222");
  await start(400, 350); await up(400, 350); expect(host.querySelector(".scene-stroke-toolbar")).toBeNull();
  await selectLine(); await click(q('.scene-stroke-toolbar [aria-label="얇게"]'));
  await key("z", { ctrlKey: true }); expect(lines()[0]).toMatchObject({ color: "#222222", stroke: { width: 6 } });
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#abcdef");
});

it("직접 색 입력 중 씬 전환은 옛 묶음을 끝내고 같은 ID 선의 새 씬 Undo에 섞지 않는다", async () => {
  await show({ ...base(), cards: [stroke()] }); await selectLine();
  await click(q('.scene-stroke-toolbar button[title="선 색"]')); await custom("#123456"); await custom("#abcdef");
  await act(async () => replace({ ...base(), id: "color-other", cards: [{ ...stroke(), color: "#22c55e" }] }));
  await selectLine(); await click(q('.scene-stroke-toolbar button[title="선 색"]')); await custom("#aabbcc"); await custom("#ddeeff");
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#22c55e");
  await key("z", { ctrlKey: true }); expect(lines()[0].color).toBe("#22c55e");
  await key("z", { ctrlKey: true, shiftKey: true }); expect(lines()[0].color).toBe("#ddeeff");
});

it("선 없는 판은 구독하지 않고 선/그리기가 켜진 동안만 한 번 듣고 거둔다", async () => {
  const listeners = new Set<(ms: number) => void>(), off = vi.fn();
  const cameraSource = { getSnapshot: () => ({ x: 0, y: 0, z: 1 }), subscribe: (listener: (ms: number) => void) => { listeners.add(listener); return () => { off(); listeners.delete(listener); }; } };
  const canvasRef = createRef<HTMLDivElement>(), pathRef = createRef<SVGPathElement>();
  const render = (enabled: boolean, count = 0) => act(async () => root.render(<div ref={canvasRef}>{Array.from({ length: count }, (_, index) => <StrokeCard key={index} card={stroke(String(index))} />)}<DrawOverlay enabled={enabled} pathRef={pathRef} canvasRef={canvasRef} cameraSource={cameraSource} /></div>));
  await render(false); expect(listeners.size).toBe(0); expect(document.head.querySelector('style[data-scene-stroke-scale]')).toBeNull();
  await render(true, 300); expect(listeners.size).toBe(1);
  const style = document.head.querySelector('style[data-scene-stroke-scale]')!, writes = vi.spyOn(style, "textContent", "set");
  const reads = vi.spyOn(window, "getComputedStyle").mockReturnValue({ transform: "matrix(0.8, 0, 0, 0.8, 10, 20)" } as CSSStyleDeclaration);
  await act(async () => { for (const listener of listeners) listener(250); });
  expect(reads).toHaveBeenCalledTimes(1); expect(writes).toHaveBeenCalledTimes(1);
  reads.mockClear(); writes.mockClear(); await frame();
  expect(reads).toHaveBeenCalledTimes(1); expect(writes).not.toHaveBeenCalled();
  expect(q('div').style.cssText).not.toContain('--scene-stroke');
  await render(false); expect(listeners.size).toBe(0); expect(off).toHaveBeenCalledTimes(1);
  expect(document.head.querySelector('style[data-scene-stroke-scale]')).toBeNull(); expect(canvasRef.current!.dataset.strokeScope).toBeUndefined();
});

it("공책의 정규화 전 선도 위치·SVG·선택·지우개가 같은 상자를 쓴다", async () => {
  const raw: SceneCard = { id: "raw", kind: "stroke", x: 0, y: 0, stroke: { points: [100, 100, 200, 100], width: 2 } };
  const original = JSON.stringify(raw);
  await show({ ...base(), cards: [raw] });
  const card = q('[data-id="raw"]');
  expect([card.style.left, card.style.top, card.style.width, card.style.height]).toEqual(["99px", "99px", "102px", "2px"]);
  expect(q('.scene-stroke-svg').getAttribute('viewBox')).toBe('0 0 102 2');
  expect(q('.scene-stroke-hit').getAttribute('d')).toBe('M 1 1 L 101 1');
  await start(90, 90); await move(210, 110); await up(210, 110); expect(card.classList.contains("sel")).toBe(true);
  expect(q('.scene-stroke-toolbar').style.transform).toContain('translate(150px, 53px)');
  expect(JSON.stringify(raw)).toBe(original); expect(saved).not.toHaveBeenCalled();
  await enable(); await click(button("지우개")); await start(150, 90); await move(150, 110); await up(150, 110);
  expect(lines()).toHaveLength(0); expect(JSON.stringify(raw)).toBe(original);
});
