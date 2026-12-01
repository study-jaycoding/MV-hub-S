// @vitest-environment jsdom
import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import { exportSceneText, exportSceneKeepText, parseSceneImport, readStoredScene, type Scene, type SceneCard } from "../src/lib/scenes";
import { cleanMemoAuthor, MEMO_COLORS, memoMeasureSig, normalizeMemoCard } from "../src/lib/sceneMemo";
import { applyCanvasEdit, type CanvasEditCommand } from "../src/features/canvas/edits";
import { canConnect } from "../src/lib/sceneEdges";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { immovableSceneCardIds } from "../src/lib/sceneGroupSelection";
import { BOARD_KINDS } from "../src/lib/boardCanvasDraw";
import { MemoPlacementPreview } from "../src/components/scene/MemoPlacementPreview";
import { flushCanvasMemoryReturn } from "../src/lib/popupWindows";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, rendered: vi.fn() }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/components/scene/SceneToolRail", async original => {
  const real = await original<typeof import("../src/components/scene/SceneToolRail")>();
  return { ...real, SceneToolRail: (props: ComponentProps<typeof real.SceneToolRail>) => { fixture.rendered(); return <real.SceneToolRail {...props} />; } };
});
let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[], memoHeight: number;
let observers: Array<() => void>;
const saved = vi.fn();
const actions: NonNullable<ComponentProps<typeof SceneBoard>["actionRef"]> = { current: null };
const base = (): Scene => ({ id: "memo-tests", name: "캔버스", created_at: 0, cards: [], edges: [], groups: [], camera: { x: 20, y: 30, z: .5 } });
function AppLike({ first }: { first: Scene }) {
  const [scene, setScene] = useState(first);
  return <SceneBoard actionRef={actions} memoAuthor={"  작성\n자\u202e  "} scene={scene} onChange={snapshot => { saved(snapshot); setScene(old => ({ ...old, ...snapshot })); }} />;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers = [];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { observers.push(callback); } observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("시험 네트워크 금지"))));
  frames = []; memoHeight = 176;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ x: 100, y: 50, left: 100, top: 50, width: 1000, height: 700, right: 1100, bottom: 750, toJSON() {} }));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".scene-card-memo") ? Math.max(memoHeight, parseFloat(this.style.minHeight) || 0) : 0; });
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); fixture.rendered.mockClear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const mouse = (target: EventTarget, type: string, extra: MouseEventInit = {}) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...extra })); });
const click = async (target: HTMLElement) => { await mouse(target, "mousedown"); await mouse(window, "mouseup"); await mouse(target, "click"); };
const button = (title: string) => q(`button[title="${title}"]`);
const key = (value: string, extra: KeyboardEventInit = {}) => act(async () => { q(".scene-board").dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...extra })); });
const flush = () => act(async () => { frames.splice(0).forEach(callback => callback(0)); });
const show = (scene = base()) => act(async () => root.render(<AppLike first={scene} />));
const latest = () => saved.mock.calls.at(-1)![0].cards as SceneCard[];
const type = (text: string) => act(async () => {
  const area = q(".scene-memonode-edit");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
  area.dispatchEvent(new Event("input", { bubbles: true }));
});
const create = async () => { await click(button("메모 놓기")); await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 }); await mouse(window, "mouseup"); };

it("막대 8색·놓기·기본값·쓴 사람·즉시 글쓰기·노드 메뉴 제외", async () => {
  await show(); await click(button("메모 놓기"));
  expect(q(".scene-memo-palette").parentElement).toBe(q(".scene-board"));
  expect(q(".scene-memo-palette").querySelectorAll("button")).toHaveLength(8);
  await click(q('[aria-label="메모 색 #fde68a"]'));
  expect(button("메모 놓기").getAttribute("aria-pressed")).toBe("true");
  await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 }); await mouse(window, "mouseup");
  expect(latest()[0]).toMatchObject({ kind: "memo", x: 360, y: 240, w: 176, h: 176, bg: "#fde68a", fontSize: 16, bold: false, author: "작성 자", hideAuthor: false });
  expect(document.activeElement).toBe(q(".scene-memonode-edit")); expect(q(".scene-memonode-author").textContent).toBe("작성 자");
  expect(q(".scene-card-memo").style.height).toBe(""); expect(q(".scene-card-memo").style.minHeight).toBe("176px");
  expect(q(".scene-card-memo").querySelector(".scene-port, .scene-card-hd")).toBeNull();
  expect(host.querySelector(".scene-memo-palette")).toBeNull(); expect(button("선택").getAttribute("aria-pressed")).toBe("true");
  await click(button("노드 추가 (Tab)")); expect(q(".scene-nodepick").textContent).not.toContain("메모");
});

it("메모의 빈 여백에서도 글쓰기가 열리고 이름이 없으면 사용자로 보인다", async () => {
  await show({ ...base(), cards: [{ id: "m", kind: "memo", x: 100, y: 100 }] });
  expect(q(".scene-memonode-author").textContent).toBe("사용자");
  await mouse(q(".scene-memonode"), "dblclick"); expect(document.activeElement).toBe(q(".scene-memonode-edit"));
});

it("첫 글은 400ms·2초 저장과 부모 반영 뒤에도 만들기와 Undo 한 번, 다음 스타일은 별도 걸음", async () => {
  await show(); await create(); vi.useFakeTimers();
  await type("첫 글"); await act(async () => vi.advanceTimersByTime(450));
  await type("둘째 글"); await act(async () => vi.advanceTimersByTime(2100));
  await type("마지막 글"); await act(async () => q(".scene-memonode-edit").blur());
  expect(latest()[0].text).toBe("마지막 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()[0].text).toBe("마지막 글");
  await click(q(".scene-card-memo")); await click(button("굵게")); expect(latest()[0].bold).toBe(true);
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()[0]).toMatchObject({ text: "마지막 글", bold: false });
});

it("첫 메모를 쓰던 중 두 번째 메모를 놓으면 각각의 첫 글이 별도 Undo 묶음이다", async () => {
  await show(); await create(); await type("첫 메모"); const firstId = latest()[0].id;
  await create(); expect(latest()).toHaveLength(2); expect(latest()[0]).toMatchObject({ id: firstId, text: "첫 메모" });
  await type("둘째 메모"); await act(async () => q(".scene-memonode-edit").blur());
  const secondId = latest()[1].id;
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toHaveLength(1); expect(latest()[0]).toMatchObject({ id: firstId, text: "첫 메모" });
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()).toHaveLength(1); expect(latest()[0].text).toBe("첫 메모");
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()[1]).toMatchObject({ id: secondId, text: "둘째 메모" });
});

it("막대 되돌리기는 메모 글쓰기를 끝내고 다시 실행해도 입력칸을 열지 않는다", async () => {
  await show({ ...base(), cards: [normalizeMemoCard({ id: "m", kind: "memo", x: 100, y: 100, text: "처음 글" })] });
  await mouse(q(".scene-memonode"), "dblclick"); await type("바꾼 글");
  const area = q(".scene-memonode-edit"); expect(document.activeElement).toBe(area);
  await click(button("되돌리기 (Ctrl+Z)"));
  expect(latest()[0].text).toBe("처음 글"); expect(host.querySelector(".scene-memonode-edit")).toBeNull(); expect(document.activeElement).not.toBe(area);
  await click(button("다시 (Ctrl+Shift+Z)"));
  expect(latest()[0].text).toBe("바꾼 글"); expect(host.querySelector(".scene-memonode-edit")).toBeNull();
});

it("입력칸 Ctrl+Z는 브라우저에 맡기고 캔버스 Ctrl+Z·Shift+Z는 글쓰기를 되살리지 않는다", async () => {
  await show({ ...base(), cards: [normalizeMemoCard({ id: "m", kind: "memo", x: 100, y: 100, text: "처음 글" })] });
  await mouse(q(".scene-memonode"), "dblclick"); await type("바꾼 글");
  const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { q(".scene-memonode-edit").dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(false); expect(saved).not.toHaveBeenCalled();
  await act(async () => q(".scene-memonode-edit").blur());
  await key("z", { ctrlKey: true }); expect(latest()[0].text).toBe("처음 글");
  await key("z", { ctrlKey: true, shiftKey: true }); expect(latest()[0].text).toBe("바꾼 글"); expect(host.querySelector(".scene-memonode-edit")).toBeNull();
});

it("만들며 쓰던 메모를 막대 Undo·Redo로 되살려도 글쓰기는 끝나 있다", async () => {
  await show(); await create(); await type("새 메모");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()[0].text).toBe("새 메모"); expect(host.querySelector(".scene-memonode-edit")).toBeNull();
});

it("쓰는 중 막대 다시 실행을 눌러도 먼저 글을 확정하고 글쓰기를 끝낸다", async () => {
  await show(); await create(); await type("확정할 글");
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()[0].text).toBe("확정할 글"); expect(host.querySelector(".scene-memonode-edit")).toBeNull();
});

it("글·색·쓴 사람·잠금, 잠긴 메모는 직접 선택만 하고 전체 선택·끌기·삭제·편집에서 빠진다", async () => {
  await show(); await create(); await type("내용");
  expect(q(".scene-memo-toolbar").querySelector('[title="기울임"], [title="밑줄"], [title="취소선"]')).toBeNull();
  await click(button("배경 색")); expect(host.querySelector('[title="배경 없음"]')).toBeNull(); await click(q('.scene-memo-toolbar [title="#86efac"]'));
  await click(button("쓴 사람")); expect(host.querySelector(".scene-memonode-author")).toBeNull(); expect(latest()[0].author).toBe("작성 자");
  await click(button("메모 잠그기")); expect(q(".scene-memo-toolbar").querySelectorAll("button")).toHaveLength(1);
  expect(q(".scene-memonode-lock")).not.toBeNull(); expect(host.querySelector(".scene-memonode-edit, .scene-memonode-resize")).toBeNull();
  const before = latest()[0]; await mouse(q(".scene-card-memo"), "mousedown", { clientX: 300, clientY: 200 }); await mouse(window, "mousemove", { clientX: 500, clientY: 400 }); await mouse(window, "mouseup");
  await key("Delete"); expect(latest()[0]).toEqual(before);
  await key("a", { ctrlKey: true }); expect(host.querySelector(".scene-card-memo.sel")).toBeNull();
  await click(q(".scene-card-memo")); expect(q(".scene-card-memo.sel")).not.toBeNull();
  await click(button("메모 잠금 풀기")); expect(latest()[0].locked).toBe(false);
});

it("늘어난 실제 높이로 막대·Fit·모서리를 계산하고 저장 h는 유지한다", async () => {
  await show(); await create(); await act(async () => q(".scene-memonode-edit").blur());
  memoHeight = 330; await act(async () => observers.forEach(callback => callback()));
  expect(latest()[0].h).toBe(176);
  await mouse(q(".scene-memonode-resize"), "mousedown", { clientX: 400, clientY: 400 });
  await mouse(window, "mousemove", { clientX: 422, clientY: 422, buttons: 1 }); await mouse(window, "mouseup");
  expect(latest()[0]).toMatchObject({ w: 220, h: 374 });
  await mouse(q(".scene-memonode-resize"), "mousedown", { clientX: 400, clientY: 400 });
  await mouse(window, "mousemove", { clientX: -1000, clientY: -1000, buttons: 1 }); await mouse(window, "mouseup");
  expect(latest()[0]).toMatchObject({ w: 88, h: 44 });
});

it("그룹 Fit과 자동 틀은 메모의 측정 높이를 쓰고 카메라는 그대로 둔다", async () => {
  const scene = base(); scene.cards = [normalizeMemoCard({ id: "m", kind: "memo", x: 100, y: 100 })];
  scene.groups = [{ id: "g", name: "그룹", cardIds: ["m"], rect: { x: 0, y: 0, w: 1000, h: 1000 } }];
  await show(scene); await click(q(".scene-group-hd")); const camera = q(".scene-canvas").style.transform;
  await click(q(".scene-group-fit")); const height = parseFloat(q(".scene-group").style.height);
  memoHeight = 330; await act(async () => observers.forEach(callback => callback()));
  expect(parseFloat(q(".scene-group").style.height) - height).toBe(154);
  expect(q(".scene-canvas").style.transform).toBe(camera); expect(latest()[0].h).toBe(176);
});

it.each(["Escape", "outside", "pagehide", "hidden", "flush", "handoff", "dispose"])("첫 글 묶음은 %s에서 끝나고 다음 글과 합쳐지지 않는다", async ending => {
  await show(); await create(); await type("첫 글");
  if (ending === "Escape") await act(async () => { q(".scene-memonode-edit").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  if (ending === "outside") { await mouse(q(".scene-board"), "mousedown", { clientX: 900, clientY: 600 }); await mouse(window, "mouseup"); }
  if (ending === "pagehide") await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  if (ending === "hidden") { vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"); await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); }
  if (ending === "flush") await act(async () => actions.current!.flushPending());
  if (ending === "handoff") await act(async () => flushCanvasMemoryReturn());
  if (ending === "dispose") {
    await act(async () => root.unmount()); root = createRoot(host);
    await show({ ...base(), cards: latest() });
  }
  expect(latest()[0].text).toBe("첫 글");
  await act(async () => { actions.current!.commitDocument({ type: "editNodeText", cardId: latest()[0].id, text: "다음 글" }); actions.current!.flushPending(); });
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()[0].text).toBe("첫 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
});

it("저장소에서 같은 메모의 새 객체를 받아도 첫 글 Undo는 한 묶음이다", async () => {
  const initial = base(); const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(initial); await create(); vi.useFakeTimers(); await type("첫 저장"); await act(async () => vi.advanceTimersByTime(450));
  await render(JSON.parse(JSON.stringify({ ...initial, cards: latest() })) as Scene);
  await type("마지막 저장"); await act(async () => q(".scene-memonode-edit").blur());
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
  await click(button("다시 (Ctrl+Shift+Z)")); expect(latest()[0].text).toBe("마지막 저장");
});

it("씬을 떠나기 전 글을 확정하고 새 씬에 메모 도구·입력이 새지 않는다", async () => {
  const initial = base(); await act(async () => root.render(<SceneBoard actionRef={actions} scene={initial} onChange={saved} />));
  await create(); await type("떠날 글"); await act(async () => actions.current!.flushPending());
  const old = { ...initial, cards: latest() }; const next = { ...base(), id: "next" };
  await act(async () => root.render(<SceneBoard actionRef={actions} scene={next} onChange={saved} />));
  expect(host.querySelector(".scene-card-memo, .scene-memonode-edit")).toBeNull(); expect(actions.current!.sceneId).toBe("next");
  await act(async () => root.render(<SceneBoard actionRef={actions} scene={old} onChange={saved} />));
  expect(q(".scene-memonode-text").textContent).toContain("떠날 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
});

it("맞춤 전환 250ms의 중간 배율을 따르고 같은 카메라 알림은 DOM에 다시 쓰지 않는다", async () => {
  const board = document.createElement("div"), canvas = document.createElement("div"); host.append(board); board.append(canvas);
  let camera = { x: 0, y: 0, z: 1 }, notify: (ms: number) => void = () => {};
  const off = vi.fn(), source = { getSnapshot: () => camera, subscribe: (listener: (ms: number) => void) => { notify = listener; return off; } };
  await act(async () => root.render(<MemoPlacementPreview enabled color="#e2e8f0" boardRef={{ current: board }} canvasRef={{ current: canvas }} cameraSource={source} />));
  await mouse(board, "mousemove", { clientX: 300, clientY: 200 });
  const preview = q(".scene-memo-preview"); camera = { x: 50, y: 50, z: 2 }; canvas.style.transform = "matrix(1.2, 0, 0, 1.2, 10, 10)";
  await act(async () => notify(250)); expect(preview.style.transform).toContain("scale(1.2)");
  canvas.style.transform = "matrix(1.8, 0, 0, 1.8, 40, 40)"; await flush(); expect(preview.style.transform).toContain("scale(1.8)");
  await act(async () => notify(0)); expect(preview.style.transform).toContain("scale(2)");
  const changes: MutationRecord[] = [], observer = new MutationObserver(records => changes.push(...records)); observer.observe(preview, { attributes: true });
  await act(async () => notify(0)); expect(changes).toHaveLength(0); observer.disconnect();
  await act(async () => root.render(<div />)); expect(off).toHaveBeenCalledOnce();
});

it("미리보기 이동·팬·줌은 React 렌더 없이 종이 하나만, 막대·판 밖·Esc에 숨긴다", async () => {
  await show(); await flush(); await click(button("메모 놓기")); fixture.rendered.mockClear();
  const preview = q(".scene-memo-preview"), board = q(".scene-board");
  await mouse(board, "mousemove", { clientX: 300, clientY: 200 }); expect(preview.hidden).toBe(false); expect(preview.style.transform).toBe("translate(200px, 150px) scale(0.5)");
  const changes: MutationRecord[] = [], observer = new MutationObserver(records => changes.push(...records)); observer.observe(preview, { attributes: true });
  await mouse(board, "mousemove", { clientX: 300, clientY: 200 }); expect(changes).toHaveLength(0);
  await mouse(board, "mousedown", { button: 1, clientX: 300, clientY: 200 }); await mouse(window, "mousemove", { clientX: 400, clientY: 300, buttons: 4 }); await flush(); await mouse(window, "mouseup");
  expect(changes).toHaveLength(0);
  await act(async () => { board.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 300, clientY: 200 })); });
  expect(preview.style.transform).not.toContain("scale(0.5)"); expect(fixture.rendered).not.toHaveBeenCalled();
  await mouse(q(".scene-tool-rail"), "mousemove"); expect(preview.hidden).toBe(true);
  await mouse(board, "mousemove", { clientX: 320, clientY: 210 }); await mouse(board, "mouseleave"); expect(preview.hidden).toBe(true);
  await mouse(board, "mousemove", { clientX: 320, clientY: 210 }); await key("Tab"); expect(preview.hidden).toBe(true); await key("Escape");
  await key("Escape"); expect(preview.hidden).toBe(true); expect(saved).not.toHaveBeenCalled(); observer.disconnect();
});

it("저장 관문은 같은 기본값·이름 정리를 쓰고 v2, 공유 파일도 숨긴 이름은 보존한다", () => {
  const card = { id: "m", kind: "memo", x: 0, y: 0, author: " \u1100\u1161\t나\u0000\u202e ", hideAuthor: true, italic: true, w: -1, h: NaN, fontSize: Infinity, bg: "bad", bold: "yes" } as unknown as SceneCard;
  const scene = { ...base(), cards: [card] };
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene, "보관")]) {
    expect(JSON.parse(text).version).toBe(2);
    expect(parseSceneImport(text).cards[0]).toMatchObject({ w: 88, h: 176, fontSize: 16, bg: MEMO_COLORS[0], bold: false, author: "가 나", hideAuthor: true });
    expect(parseSceneImport(text).cards[0]).not.toHaveProperty("italic");
  }
  expect(readStoredScene(scene).cards[0].author).toBe("가 나");
  expect(Array.from(cleanMemoAuthor("😀".repeat(121))!)).toHaveLength(120);
  expect(cleanMemoAuthor({})).toBeUndefined(); expect(normalizeMemoCard({ ...card, author: undefined, hideAuthor: "yes" } as unknown as SceneCard)).toMatchObject({ author: undefined, hideAuthor: false });
  expect(memoMeasureSig(card)).toBe(memoMeasureSig({ ...card, x: 500, y: 400 }));
});

it.each(["가".repeat(119) + " 나", "  가\t나\u202e ", "😀".repeat(121)])("작성자 정리는 두 번 해도 한 번과 같다: %s", value => {
  const cleaned = cleanMemoAuthor(value);
  expect(cleanMemoAuthor(cleaned)).toBe(cleaned); expect(cleaned).toBe(cleaned?.trim());
});

it("작성자 120글자 경계에서 가족·피부색·국기 이모지 묶음을 자르지 않는다", () => {
  for (const emoji of ["👨‍👩‍👧‍👦", "👍🏽", "🇰🇷"]) {
    const expected = "가".repeat(119) + emoji;
    expect(cleanMemoAuthor(expected + "나")).toBe(expected);
    expect(cleanMemoAuthor(cleanMemoAuthor(expected + "나"))).toBe(expected);
  }
});

it("작성자는 코드포인트 480개 안에서 온전한 글자 묶음까지만 남기고 두 번 정리해도 같다", () => {
  const giant = "a" + "\u0301".repeat(10000), family = "👨‍👩‍👧‍👦";
  for (const name of [giant, "이름 " + giant, "가".repeat(4) + family.repeat(69), family.repeat(68) + "    나"]) {
    const cleaned = cleanMemoAuthor(name);
    expect(Array.from(cleaned ?? "").length).toBeLessThanOrEqual(480);
    expect(cleanMemoAuthor(cleaned)).toBe(cleaned);
  }
  expect(cleanMemoAuthor(giant)).toBeUndefined(); expect(cleanMemoAuthor("이름 " + giant)).toBe("이름");
  expect(cleanMemoAuthor("가".repeat(4) + family.repeat(69))).toBe("가".repeat(4) + family.repeat(68));
  expect(cleanMemoAuthor(family.repeat(68) + "    나")).toBe(family.repeat(68));
});

it("글자 묶음 분할기가 없는 환경도 480코드포인트 이하이고 두 번 정리해도 같다", async () => {
  vi.resetModules();
  vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
  const { cleanMemoAuthor: clean } = await import("../src/lib/sceneMemo");
  expect(clean("😀".repeat(121))).toBe("😀".repeat(120));
  const name = "가".repeat(119) + " 나";
  expect(clean(name)).toBe("가".repeat(119)); expect(clean(clean(name))).toBe(clean(name));
  const long = clean("a" + "\u0301".repeat(10000));
  expect(Array.from(long ?? "").length).toBeLessThanOrEqual(480); expect(clean(long)).toBe(long);
});

it("메모 연결 거절·복사 작성자 보존·잠금 명령 방어·GPU 제외", () => {
  const memo = normalizeMemoCard({ id: "m", kind: "memo", x: 0, y: 0, text: "글", author: "원래 이름", hideAuthor: true, locked: true });
  const other: SceneCard = { id: "t", kind: "text", x: 0, y: 0 };
  expect(canConnect(memo, other)).toBe(false); expect(canConnect(other, memo)).toBe(false); expect(BOARD_KINDS.has("memo")).toBe(false);
  const copied = pasteSceneClipboard([], [], copySceneSelection([memo], [], ["m"]), () => "copy");
  expect(copied.cards[0]).toMatchObject({ author: "원래 이름", hideAuthor: true, locked: true });
  const snapshot = { cards: [memo], edges: [], groups: [{ id: "g", name: "그룹", cardIds: ["m"] }] };
  for (const command of [{ type: "editNodeText", cardId: "m", text: "바꿈" }, { type: "styleMemo", cardId: "m", style: { bold: true } }, { type: "removeCards", cardIds: ["m"] }] as CanvasEditCommand[]) expect(applyCanvasEdit(snapshot, command, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "deleteGroups", groupIds: ["g"] }, {})?.snapshot.cards).toEqual([memo]);
  expect(immovableSceneCardIds([memo], [])).toEqual(new Set(["m"]));
  expect(applyCanvasEdit({ ...snapshot, cards: [{ ...memo, locked: false }] }, { type: "styleMemo", cardId: "m", style: { author: "바꿈" } } as unknown as CanvasEditCommand, {})).toBeNull();
});

it("메모 커서는 덮개 하나, 고정 최소 높이·본문과 textarea 글 모양이 같다", () => {
  const css = readFileSync("src/styles/scene.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  expect(css).toContain(".scene-board.tool-memo::after");
  expect(css).not.toMatch(/\.scene-board\.tool-\w+\s+[^{]+\{/);
  expect(css).toContain(".scene-memonode-text, .scene-memonode-edit");
  expect(css).toContain("white-space: pre-wrap; overflow-wrap: anywhere");
});
