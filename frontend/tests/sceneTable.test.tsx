// @vitest-environment jsdom
import { act, createRef, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import { exportSceneText, exportSceneKeepText, parseSceneImport, readStoredScene, sceneExportVersion, writeSceneSnapshot, type Scene, type SceneCard } from "../src/lib/scenes";
import { getAccountNamespace } from "../src/lib/accountScope";
import { cleanTableText, editTable, normalizeTableCard, normalizeTable, tableCellStyle, tableDragSize, tableMeasureSig, selectTableCell, moveTableCell, tableSelectionCells, type SceneTable } from "../src/lib/sceneTable";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { canConnect } from "../src/lib/sceneEdges";
import { immovableSceneCardIds } from "../src/lib/sceneGroupSelection";
import { BOARD_KINDS } from "../src/lib/boardCanvasDraw";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { flushCanvasMemoryReturn } from "../src/lib/popupWindows";
import { SceneObjectToolbar } from "../src/components/scene/SceneObjectToolbar";
import { normalizeStrokeCard } from "../src/lib/sceneStroke";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, renders: vi.fn() }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/components/scene/SceneToolRail", async original => {
  const real = await original<typeof import("../src/components/scene/SceneToolRail")>();
  return { ...real, SceneToolRail: (props: ComponentProps<typeof real.SceneToolRail>) => { fixture.renders(); return <real.SceneToolRail {...props} />; } };
});
let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[], measuredHeight: number, measuredRows: number[] | null, observers: Array<() => void>;
const saved = vi.fn();
const actions: NonNullable<ComponentProps<typeof SceneBoard>["actionRef"]> = { current: null };
const base = (): Scene => ({ id: "table-tests", name: "캔버스", created_at: 0, cards: [], edges: [], groups: [], camera: { x: 20, y: 30, z: .5 } });
const card = (table?: SceneTable): SceneCard => normalizeTableCard({ id: "table", kind: "table", x: 10, y: 20, table });
function AppLike({ first }: { first: Scene }) {
  const [scene, setScene] = useState(first);
  return <SceneBoard actionRef={actions} scene={scene} onChange={snapshot => { saved(snapshot); setScene(old => ({ ...old, ...snapshot })); }} />;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers = [];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { observers.push(callback); } observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("시험 네트워크 금지"))));
  frames = []; measuredHeight = 108; measuredRows = null;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ x: 100, y: 50, left: 100, top: 50, width: 1000, height: 700, right: 1100, bottom: 750, toJSON() {} }));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : -1;
    return this.matches(".scene-tablenode") ? measuredHeight : this.matches(".scene-table-row") ? Math.max(parseFloat(this.style.minHeight) || 36, measuredRows?.[index] ?? measuredHeight / 3) : 0;
  });
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); fixture.renders.mockClear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const button = (title: string) => q(`button[title="${title}"]`);
const label = (name: string) => q(`[aria-label="${name}"]`);
const mouse = (target: EventTarget, type: string, extra: MouseEventInit = {}) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...extra })); });
const click = async (target: HTMLElement) => { await mouse(target, "mousedown"); await mouse(window, "mouseup"); await mouse(target, "click"); };
const key = (key: string, target: EventTarget = q(".scene-board"), extra: KeyboardEventInit = {}) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })); });
const frame = () => act(async () => { frames.splice(0).forEach(callback => callback(0)); });
const show = (scene = base()) => act(async () => root.render(<AppLike first={scene} />));
const latest = () => saved.mock.calls.at(-1)![0].cards as SceneCard[];
const table = () => latest().find(c => c.kind === "table")!.table!;
// 표 도구는 누르기만 하면 3×3 미리보기, 한 번 더 누르면 만든다(Jay 12-10 시안 v5)
const press = async (clientX = 300, clientY = 200) => { await mouse(q(".scene-board"), "mousedown", { clientX, clientY }); await mouse(window, "mouseup"); };
const create = async () => { await click(button("표 놓기")); await press(); await press(); };
const openCell = async (index = 0) => { await mouse(host.querySelectorAll(".scene-table-cell")[index], "dblclick"); };
const type = (text: string) => act(async () => {
  const area = q(".scene-table-edit");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
  area.dispatchEvent(new Event("input", { bubbles: true }));
});

it.each([false, true])("늦게 돌아온 자기 저장본이 다음 글자를 지우지 않는다 (저장 복사=%s)", async copied => {
  vi.useFakeTimers();
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={snapshot => {
    if (copied) return writeSceneSnapshot({ accountNamespace: getAccountNamespace(), sceneId: first.id }, snapshot, (_id, value) => { saved(value); return true; });
    saved(snapshot);
  }} />));
  await render(first); await click(q(".scene-card-table")); await openCell();
  await type("가"); await act(async () => { vi.advanceTimersByTime(400); });
  const echo = { ...first, ...saved.mock.calls.at(-1)![0] };
  await type("가나");
  await render(echo);
  expect.soft((q("textarea") as HTMLTextAreaElement).value).toBe("가나");
  await type((q("textarea") as HTMLTextAreaElement).value + "다");
  await key("Escape", q("textarea"));
  expect(table().cells[0][0]).toBe("가나다");
  await key("z", undefined, { ctrlKey: true });
  await openCell(); expect((q("textarea") as HTMLTextAreaElement).value).toBe("");
});

it("자기 옛 글과 같은 외부 변경도 반영하고 칸 이동·재진입 때 현재 값을 읽는다", async () => {
  vi.useFakeTimers();
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(first); await click(q(".scene-card-table")); await openCell();
  await type("가"); await act(async () => { vi.advanceTimersByTime(400); });
  const echo = { ...first, ...saved.mock.calls.at(-1)![0] };
  await type("가나"); await render(echo);
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가나");
  const external = structuredClone(echo); external.cards[0].table!.cells[0][1] = "바깥 칸";
  await render(external);
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가");
  await key("Tab", q("textarea"));
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("바깥 칸");
  await key("Tab", q("textarea"), { shiftKey: true });
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가");
  await key("Escape", q("textarea")); await openCell();
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가");
});

it("한글 조합 중 자기 저장본과 글이 그대로인 외부 서식은 조합 글을 덮지 않고 blur로 저장한다", async () => {
  vi.useFakeTimers();
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(first); await click(q(".scene-card-table")); await openCell();
  await type("가"); await act(async () => { vi.advanceTimersByTime(400); });
  const echo = { ...first, ...saved.mock.calls.at(-1)![0] };
  await act(async () => q("textarea").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await type("가나"); await render(echo);
  const styled = structuredClone(echo); styled.cards[0].table!.style = { bold: true };
  await render(styled);
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가나");
  expect(q(".scene-table-cell-text").textContent).toBe("가나\u200b");
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => { q("textarea").dispatchEvent(tab); });
  expect(tab.defaultPrevented).toBe(true); expect(q("textarea").getAttribute("aria-label")).toBe("표 1줄 1열 내용");
  await act(async () => { q("textarea").blur(); });
  expect(table().cells[0][0]).toBe("가나");
});

it("자기 저장본이 늦게 돌아온 뒤 그 값으로 지워도 입력을 거절하지 않는다", async () => {
  vi.useFakeTimers();
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(first); await click(q(".scene-card-table")); await openCell();
  await type("가"); await act(async () => { vi.advanceTimersByTime(400); });
  const echo = { ...first, ...saved.mock.calls.at(-1)![0] };
  await type("가나"); await render(echo); await type("가");
  expect((q("textarea") as HTMLTextAreaElement).value).toBe("가");
  await key("Escape", q("textarea")); expect(table().cells[0][0]).toBe("가");
});

it("normalized_text_edit_copies_only_changed_row", () => {
  const original = card(), table = original.table!;
  const untouchedText = vi.fn(() => ""); Object.defineProperty(table.cells[0], "0", { get: untouchedText, configurable: true });
  const serialized = vi.spyOn(JSON, "stringify");
  const next = editTable(original, { type: "text", row: 1, col: 1, text: "😀".repeat(2001) })!;
  expect(serialized).not.toHaveBeenCalled(); expect(untouchedText).not.toHaveBeenCalled();
  expect(next.table).not.toBe(table); expect(next.table!.cells).not.toBe(table.cells);
  expect(next.table!.cells[0]).toBe(table.cells[0]); expect(next.table!.cells[2]).toBe(table.cells[2]);
  expect(next.table!.cells[1]).not.toBe(table.cells[1]); expect(table.cells[1][1]).toBe("");
  expect(Array.from(next.table!.cells[1][1])).toHaveLength(2000);
  expect(next.table!.style).toBe(table.style); expect(next.table!.cellStyle).toBe(table.cellStyle);
  expect(editTable(next, { type: "text", row: 1, col: 1, text: next.table!.cells[1][1] })).toBeNull();
  expect(editTable(next, { type: "text", row: .5, col: 1, text: "bad" })).toBeNull();
  expect(editTable(next, { type: "text", row: 1, col: -1, text: "bad" })).toBeNull();
  expect(editTable({ ...next, locked: true }, { type: "text", row: 1, col: 1, text: "bad" })).toBeNull();
});

it("measure_signature_is_cached_by_table_identity", () => {
  const original = card(), first = tableMeasureSig(original), serialized = vi.spyOn(JSON, "stringify");
  expect(tableMeasureSig({ ...original, x: 123 })).toBe(first); expect(serialized).not.toHaveBeenCalled();
  const changed = editTable(original, { type: "text", row: 0, col: 0, text: "new" })!;
  expect(tableMeasureSig(changed)).not.toBe(first); expect(serialized).toHaveBeenCalledTimes(1);
  expect(tableMeasureSig(changed)).toContain("new"); expect(serialized).toHaveBeenCalledTimes(1);
});

it("손상 원문·한도·스타일을 정리해도 입력은 그대로이며 두 번 정리한 결과가 같다", () => {
  const raw = { cols: [NaN, -1, Infinity, Number.MAX_VALUE], rows: [0, "bad"], cells: [["😀".repeat(2100), 5]], style: { color: "#AABBCC", fontSize: 1, bold: "yes", fontFamily: "bad" },
    cellStyle: { "0:0": { italic: true }, "00:0": { bold: true }, "200:0": { bold: true }, "__proto__": {} }, opts: { inside: false, outline: "bad" } };
  const before = JSON.stringify(raw), normalized = normalizeTable(raw);
  expect(normalized.cols.slice(0, 3)).toEqual([100, 40, 100]); expect(normalized.rows).toEqual([28, 36]);
  expect(Number.isFinite(normalized.cols.reduce((a, b) => a + b))).toBe(true);
  expect(Array.from(normalized.cells[0][0])).toHaveLength(2000); expect(normalized.cells[0][1]).toBe("");
  expect(normalized.style).toEqual({ color: "#aabbcc", fontSize: 12 }); expect(normalized.cellStyle).toEqual({ "0:0": { italic: true } });
  expect(normalized.opts).toEqual({ inside: false, outline: true, innerFill: true, outerFill: false });
  expect(normalizeTable(normalized)).toEqual(normalized); expect(JSON.stringify(raw)).toBe(before);
  expect(normalizeTable({ cols: [], rows: [] }).cells).toHaveLength(3);
  expect(normalizeTable({ cols: Array(50).fill(100), rows: Array(200).fill(36) }).cells).toHaveLength(100);
  expect(normalizeTable({ cols: Array(50).fill(100) }).cols).toHaveLength(20);
  expect(cleanTableText("a" + "\u0301".repeat(10000))).toHaveLength(2000);
});

it("줄·열 넣기/옮기기/지우기는 내용과 개별 서식을 같은 칸으로 옮긴다", () => {
  const original = card({ cols: [100, 120], rows: [36, 40], cells: [["가", "나"], ["다", "라"]], cellStyle: { "0:1": { bold: true }, "1:0": { italic: true } } });
  const moved = editTable(original, { type: "axis", axis: "col", operation: "move", index: 0, to: 1 })!;
  expect(moved.table!.cols).toEqual([120, 100]); expect(moved.table!.cells).toEqual([["나", "가"], ["라", "다"]]);
  expect(moved.table!.cellStyle).toEqual({ "0:0": { bold: true }, "1:1": { italic: true } });
  const inserted = editTable(moved, { type: "axis", axis: "row", operation: "insert", index: 0 })!;
  expect(inserted.table!.cellStyle).toEqual({ "1:0": { bold: true }, "2:1": { italic: true } });
  const reordered = editTable(inserted, { type: "axis", axis: "row", operation: "move", index: 2, to: 0 })!;
  expect(reordered.table!.cells).toEqual([["라", "다"], ["", ""], ["나", "가"]]);
  const deleted = editTable(reordered, { type: "axis", axis: "col", operation: "delete", index: 0 })!;
  expect(deleted.table!.cells).toEqual([["다"], [""], ["가"]]); expect(deleted.table!.cellStyle).toEqual({ "0:0": { italic: true } });
  expect(editTable(deleted, { type: "axis", axis: "col", operation: "delete", index: 0 })).toBeNull();
  expect(original.table!.cells).toEqual([["가", "나"], ["다", "라"]]);
});

it("표 전체 스타일은 바꾼 속성의 칸 덮어쓰기만 지우고 복사·Undo 원본은 건드리지 않는다", () => {
  const original = card({ cols: [100], rows: [36], cells: [["글"]], cellStyle: { "0:0": { bold: false, italic: true } } });
  const clipboard = copySceneSelection([original], [], [original.id])!;
  const next = editTable(original, { type: "style", style: { bold: true } })!;
  expect(tableCellStyle(next.table!, 0, 0)).toMatchObject({ bold: true, italic: true, fontSize: 16 });
  expect(original.table!.cellStyle!["0:0"].bold).toBe(false);
  expect(clipboard.cards[0].table!.cellStyle!["0:0"].bold).toBe(false);
  const pasted = pasteSceneClipboard([], [], clipboard, () => "copy");
  expect(pasted.cards[0].table).toEqual(original.table);
});

it("파일·보관·원문 읽기는 표를 정리하며 v2 판정은 표 없는 씬을 바꾸지 않는다", () => {
  const scene = { ...base(), cards: [card()] };
  for (const text of [exportSceneText(scene), exportSceneKeepText(scene)]) {
    expect(JSON.parse(text).version).toBe(2); expect(parseSceneImport(text).cards[0]).toEqual(scene.cards[0]);
  }
  expect(readStoredScene(scene).cards[0]).toEqual(scene.cards[0]);
  expect(sceneExportVersion(base())).toBe(1); expect(sceneExportVersion({ cards: [{ kind: "comfy" }] })).toBe(2);
  expect(tableMeasureSig(scene.cards[0])).toBe(tableMeasureSig({ ...scene.cards[0], x: 300, y: 500 }));
});

it("잠긴 표·잠긴 그룹 안 표의 변경을 명령에서도 막고 연결은 막되 GPU 읽기는 허용한다", () => {
  const locked = { ...card(), locked: true }, snapshot = { cards: [locked], edges: [], groups: [] };
  expect(applyCanvasEdit(snapshot, { type: "editTable", cardId: locked.id, action: { type: "text", row: 0, col: 0, text: "막음" } }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "removeCards", cardIds: [locked.id] }, {})).toBeNull();
  expect(immovableSceneCardIds([locked], []).has(locked.id)).toBe(true);
  expect(applyCanvasEdit({ ...snapshot, cards: [card()], groups: [{ id: "g", name: "그룹", cardIds: [locked.id], locked: true }] }, { type: "editTable", cardId: locked.id, action: { type: "lock", locked: false } }, {})).toBeNull();
  const grouped = { ...snapshot, cards: [card()], groups: [{ id: "g", name: "그룹", cardIds: [locked.id], locked: true }] };
  expect(applyCanvasEdit(grouped, { type: "removeCards", cardIds: [locked.id] }, {})).toBeNull();
  expect(applyCanvasEdit(grouped, { type: "setNodeColor", cardId: locked.id, color: "#ffffff" }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "editTable", cardId: locked.id, action: { type: "lock", locked: false } }, {})!.snapshot.cards[0].locked).toBe(false);
  const other: SceneCard = { id: "gen", kind: "generation", x: 0, y: 0 };
  expect(canConnect(locked, other)).toBe(false); expect(canConnect(other, locked)).toBe(false); expect(BOARD_KINDS.has("table")).toBe(true);
});

it("기존 색·크기 명령도 표 전체 스타일을 바꾸고 개별 칸의 다른 속성은 보존한다", () => {
  const original = card({ cols: [100], rows: [36], cells: [[""]], cellStyle: { "0:0": { color: "#ffffff", italic: true } } });
  const colored = applyCanvasEdit({ cards: [original], edges: [], groups: [] }, { type: "setNodeColor", cardId: original.id, color: "#22c55e" }, {})!;
  const sized = applyCanvasEdit(colored.snapshot, { type: "setNodeFontSize", cardId: original.id, fontSize: 40 }, {})!;
  expect(tableCellStyle(sized.snapshot.cards[0].table!, 0, 0)).toMatchObject({ color: "#22c55e", fontSize: 40, italic: true });
});

it("막대에서 3×3 표를 놓고 선택 도구로 돌아오며 표 설정·칸 스타일을 같은 위 막대에서 고친다", async () => {
  await show(); await create();
  expect(latest()[0]).toMatchObject({ kind: "table", x: 360, y: 240, w: 300, h: 108 });
  expect(table().cols).toEqual([100, 100, 100]); expect(table().cells).toHaveLength(3);
  expect(button("선택").getAttribute("aria-pressed")).toBe("true"); expect(host.querySelectorAll(".scene-table-cell")).toHaveLength(9);
  expect(q(".scene-table-toolbar").parentElement).toBe(q(".scene-board")); expect(host.querySelector('button[title="배경 색"]')).toBeNull();
  await click(button("표 설정"));
  expect([...host.querySelectorAll(".scene-table-options button")].map(el => el.textContent)).toEqual(["Inside borders", "Outline borders", "Inner grid", "Outer grid", "Delete table"]);
  await click(host.querySelectorAll<HTMLElement>(".scene-table-options button")[0]); expect(table().opts!.inside).toBe(false);
  await click(q(".scene-table-cell")); await click(button("굵게")); expect(table().cellStyle!["0:0"].bold).toBe(true); expect(table().style!.bold).toBeUndefined();
  await click(label("열 더하기")); expect(table().cols).toHaveLength(4);
  await click(label("2줄 앞에 넣기")); expect(table().rows).toHaveLength(4);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().rows).toHaveLength(3);
  await key("Tab"); expect([...host.querySelectorAll(".scene-node-picker button")].some(el => el.textContent === "표")).toBe(false);
});

it("표 도구 끌기 칸 수: 칸 단위 올림·1×1~30×12·왼쪽 위로 끌면 누른 곳이 오른쪽 아래 모서리", () => {
  expect(tableDragSize({ x: 10, y: 20 }, { x: 10, y: 20 })).toEqual({ rows: 1, cols: 1, x: 10, y: 20 });
  expect(tableDragSize({ x: 0, y: 0 }, { x: 401, y: 109 })).toEqual({ rows: 4, cols: 5, x: 0, y: 0 });
  expect(tableDragSize({ x: 0, y: 0 }, { x: 99999, y: -99999 })).toEqual({ rows: 30, cols: 12, x: 0, y: -1080 });
  expect(tableDragSize({ x: 500, y: 300 }, { x: 290, y: 250 })).toEqual({ rows: 2, cols: 3, x: 200, y: 228 });
});

it("표 도구: 끌어 4×5 미리보기 → Esc 는 미리보기만 → 누르기만 = 3×3 → 왼쪽 위로 끌어 2×3 → 한 번 더 눌러 만든다", async () => {
  await show(); await click(button("표 놓기"));
  const ghost = () => host.querySelector<HTMLElement>(".scene-table-ghost"), tag = () => q(".scene-table-ghost-label").textContent;
  // 배율 .5 · 판 왼쪽 위 (100, 50) · 카메라 (20, 30) → 화면 (300, 200) = 캔버스 (360, 240). 화면 230 = 캔버스 460 → 5열, 화면 60 = 120 → 4줄
  await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 });
  await mouse(window, "mousemove", { clientX: 530, clientY: 260, buttons: 1 }); await frame();
  expect(tag()).toBe("4행 × 5열"); expect(ghost()!.classList.contains("placed")).toBe(false); expect(ghost()!.querySelectorAll("i")).toHaveLength(20);
  await mouse(window, "mouseup");
  expect(ghost()!.classList.contains("placed")).toBe(true); expect(tag()).toBe("4행 × 5열한 번 더 누르면 만들기 · Esc 취소");
  expect(host.querySelector(".scene-table-cell")).toBeNull();
  await key("Escape");
  expect(ghost()).toBeNull(); expect(button("표 놓기").getAttribute("aria-pressed")).toBe("true");
  await press(); expect(tag()).toBe("3행 × 3열한 번 더 누르면 만들기 · Esc 취소"); expect(host.querySelector(".scene-table-cell")).toBeNull();
  await key("Escape");
  // 왼쪽 위로: 화면 -140 = 캔버스 -280 → 3열(x 360-300), 화면 -30 = -60 → 2줄(y 240-72)
  await mouse(q(".scene-board"), "mousedown", { clientX: 300, clientY: 200 });
  await mouse(window, "mousemove", { clientX: 160, clientY: 170, buttons: 1 }); await frame(); await mouse(window, "mouseup");
  expect(tag()).toBe("2행 × 3열한 번 더 누르면 만들기 · Esc 취소");
  await press(700, 500);
  expect(latest()[0]).toMatchObject({ kind: "table", x: 60, y: 168, w: 300, h: 72 }); expect(table().rows).toHaveLength(2); expect(table().cols).toHaveLength(3);
  expect(ghost()).toBeNull(); expect(button("선택").getAttribute("aria-pressed")).toBe("true");
});

it("칸 글쓰기와 Tab 이동은 칸마다 한 걸음이며 마지막 Tab의 줄 추가도 별도 한 걸음이다", async () => {
  await show(); await create(); await openCell(); await type("첫 칸");
  await key("Tab", q("textarea")); await type("다음 칸"); await key("Escape", q("textarea"));
  expect(table().cells[0].slice(0, 2)).toEqual(["첫 칸", "다음 칸"]);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0].slice(0, 2)).toEqual(["첫 칸", ""]);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
  await key("a", undefined, { ctrlKey: true }); await openCell(8); await type("끝"); await key("Tab", q("textarea"));
  expect(table().rows).toHaveLength(4); expect(q("textarea").getAttribute("aria-label")).toBe("표 4줄 1열 내용");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().rows).toHaveLength(3); expect(table().cells[2][2]).toBe("끝");
  expect(host.querySelector("textarea")).toBeNull();
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[2][2]).toBe("");
});

it("입력 대기 중 스타일은 최신 글을 포함하고 Undo는 스타일→글 순서다", async () => {
  await show(); await create(); await openCell(); await type("아직 저장 대기"); await click(button("굵게"));
  expect(table().cells[0][0]).toBe("아직 저장 대기"); expect(table().cellStyle!["0:0"].bold).toBe(true);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("아직 저장 대기"); expect(table().cellStyle!["0:0"]?.bold).not.toBe(true);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});

it("글쓰던 표가 열린 채 다른 표를 만들면 앞 칸 묶음부터 끝나고 Undo가 각각 돌아간다", async () => {
  await show(); await create(); await openCell(); await type("앞 표 글"); await create();
  expect(latest()).toHaveLength(2); expect(latest()[0].table!.cells[0][0]).toBe("앞 표 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toHaveLength(1); expect(table().cells[0][0]).toBe("앞 표 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});

it("막대 Undo/Redo는 칸 편집을 끝내며 되살려도 입력칸을 다시 열지 않는다", async () => {
  await show(); await create(); await openCell(); await type("글"); await click(button("되돌리기 (Ctrl+Z)"));
  expect(table().cells[0][0]).toBe(""); expect(host.querySelector("textarea")).toBeNull();
  await click(button("다시 (Ctrl+Shift+Z)")); expect(table().cells[0][0]).toBe("글"); expect(host.querySelector("textarea")).toBeNull();
});

it("줄·열 잡기는 해당 축 삭제에만 쓰며 마지막 축은 남긴다", async () => {
  await show(); await create();
  for (let n = 0; n < 3; n++) { await click(label("1열 잡기")); await key("Delete"); }
  expect(table().cols).toHaveLength(1); expect(latest()).toHaveLength(1);
});

it("리뷰: 한글 조합 중 Tab은 기본 동작도 막고 조합 종료 후 한도를 적용한다", async () => {
  await show(); await create(); await openCell();
  await act(async () => q("textarea").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await type("한".repeat(2001)); expect((q("textarea") as HTMLTextAreaElement).value).toHaveLength(2001);
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, isComposing: true });
  await act(async () => { q("textarea").dispatchEvent(tab); });
  expect(tab.defaultPrevented).toBe(true); expect(q("textarea").getAttribute("aria-label")).toBe("표 1줄 1열 내용");
  await act(async () => q("textarea").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await key("Escape", q("textarea")); expect(table().cells[0][0]).toHaveLength(2000);
});

it.each([.3, 1, 2.5])("리뷰: 표 막대 바닥은 배율 %s에서도 열 손잡이 위에 있다", async z => {
  const boardRef = createRef<HTMLDivElement>(), canvasRef = createRef<HTMLDivElement>();
  const camera = { x: 20, y: 30, z };
  const source = { subscribe: () => () => {}, getSnapshot: () => camera };
  await act(async () => root.render(<div ref={boardRef}><div ref={canvasRef} /><SceneObjectToolbar box={{ x: 100, y: 1000, w: 300, h: 108 }} boardRef={boardRef} canvasRef={canvasRef} cameraSource={source} target="table" headerHeight={0}><button>표 도구</button></SceneObjectToolbar></div>));
  const top = Number(q(".scene-table-toolbar").style.transform.match(/, ([\d.-]+)px\)/)![1]);
  const css = readFileSync("src/styles/scene.css", "utf8");
  const gripTop = Number(css.match(/\.scene-table-grip\.col \{[^}]*top: (-?[\d.]+)px/)![1]);
  const height = Number(css.match(/\.scene-object-toolbar \{[^}]*height: ([\d.]+)px/)![1]);
  expect(camera.y + (1000 + gripTop) * z - (top + height)).toBeGreaterThanOrEqual(6 - 1e-8);
});

it("리뷰: 소수 폭 68.2를 최소까지 줄여도 39.999 오차로 거절하지 않는다", async () => {
  const original = card({ cols: [68.2, 100], rows: [36], cells: [["", ""]] });
  const almost = 68.2 * (40 / 68.2);
  expect(almost).toBeLessThan(40);
  expect(editTable(original, { type: "resize", expected: original.table, cols: [almost, 100], rows: [28 - 1e-14] })?.table!.cols[0]).toBe(40);
  await show({ ...base(), cards: [original] }); await click(q(".scene-card-table"));
  await mouse(label("표 크기 조절 e"), "mousedown", { clientX: 300 });
  await mouse(window, "mousemove", { buttons: 1, clientX: -1000 }); await frame(); await mouse(window, "mouseup", { clientX: -1000 });
  expect(table().cols[0]).toBe(40); expect(table().cols[1]).toBeCloseTo(100 * 40 / 68.2);
});

it.each(["s", "n"])("리뷰: 넘친 표 전체 세로 크기는 실제 줄 비율에서 시작하고 %s 쪽 반대 변은 유지한다", async edge => {
  await show(); await create(); measuredHeight = 330; measuredRows = [250, 36, 44]; await act(async () => observers.forEach(callback => callback()));
  await mouse(label(`표 크기 조절 ${edge}`), "mousedown", { clientY: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientY: 200 }); await frame();
  expect(parseFloat(q(".scene-table-row").style.minHeight)).toBe(36);
  await mouse(window, "mousemove", { buttons: 1, clientY: edge === "s" ? 222 : 178 }); await frame();
  expect(parseFloat(q(".scene-table-row").style.minHeight)).toBeCloseTo(250 * 374 / 330);
  await mouse(window, "mouseup", { clientY: edge === "s" ? 222 : 178 }); expect(table().rows[0] / table().rows[1]).toBeCloseTo(250 / 36); expect(latest()[0].h).toBeCloseTo(374);
  expect(latest()[0].y).toBeCloseTo(edge === "n" ? 196 : 240);
});

it("리뷰: 연속 칸 입력은 전체 씬을 한 번만 재고 JSON 이스케이프까지 한도에 맞춘다", async () => {
  const scene = base(), bulk: SceneCard = { id: "bulk", kind: "text", text: "", prompt: "", x: 10000, y: 0 };
  scene.cards = [card(), bulk];
  const limit = 5 * 1024 * 1024;
  bulk.prompt = "a".repeat(limit - 7 - new TextEncoder().encode(JSON.stringify(scene)).byteLength);
  await show(scene);
  const stringify = JSON.stringify;
  let fullScenes = 0;
  const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: any, ...args: any[]) => {
    if (value?.id === scene.id && Array.isArray(value.cards)) fullScenes++;
    return stringify(value, ...args);
  }) as typeof JSON.stringify);
  const results: boolean[] = [];
  await act(async () => {
    for (const text of ["가", "가😀", "가😀x", "\\\n\"", "\ud800", "\ud800x", "\ud800xx"])
      results.push(actions.current!.commitDocument({ type: "editTable", cardId: "table", action: { type: "text", row: 0, col: 0, text } }));
    results.push(actions.current!.commitDocument({ type: "editTable", cardId: "table", action: { type: "text", row: 0, col: 1, text: "x" } }));
  });
  spy.mockRestore();
  expect(results).toEqual([true, true, false, true, true, true, false, false]);
  expect(fullScenes).toBe(1);
  await act(async () => { actions.current!.flushPending(); });
  expect(table().cells[0][0]).toBe("\ud800x");
  let accepted = true;
  await act(async () => {
    actions.current!.commitDocument({ type: "editCardPrompt", cardId: "bulk", prompt: bulk.prompt + "x" });
    accepted = actions.current!.commitDocument({ type: "editTable", cardId: "table", action: { type: "text", row: 0, col: 0, text: "가😀" } });
    actions.current!.flushPending();
  });
  expect(accepted).toBe(false); expect(table().cells[0][0]).toBe("\ud800x");
});

it("리뷰: 정리 전 원문 표의 첫 입력은 칸 차이로 추정하지 않고 늘어난 저장 필드까지 검사한다", async () => {
  const raw: SceneCard = { id: "raw", kind: "table", x: 0, y: 0, table: { cols: [100], rows: [36], cells: [[""]] } };
  const scene = { ...base(), cards: [raw, { id: "bulk", kind: "text" as const, x: 10000, y: 0, prompt: "" }] };
  scene.cards[1].prompt = "a".repeat(5 * 1024 * 1024 - 1 - new TextEncoder().encode(JSON.stringify(scene)).byteLength);
  await show(scene); saved.mockClear(); let accepted = true;
  await act(async () => { accepted = actions.current!.commitDocument({ type: "editTable", cardId: "raw", action: { type: "text", row: 0, col: 0, text: "x" } }); actions.current!.flushPending(); });
  expect(accepted).toBe(false); expect(saved).not.toHaveBeenCalled(); expect(raw.table!.cells[0][0]).toBe("");
});

it("그리기 리뷰: 연속 선 색은 전체 씬 한 번, 굵기·카드·배열·원문이 바뀌면 다시 잰다", async () => {
  const first = normalizeStrokeCard({ id: "line", kind: "stroke", x: 0, y: 0, stroke: { points: [1, 1, 101, 1], width: 2 } });
  const scene = { ...base(), cards: [first, { ...first, id: "other" }, { id: "bulk", kind: "text" as const, x: 10000, y: 0, prompt: "" }] };
  await show(scene);
  const stringify = JSON.stringify;
  let fullScenes = 0;
  const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: any, ...args: any[]) => {
    if (value?.id === scene.id && Array.isArray(value.cards)) fullScenes++;
    return stringify(value, ...args);
  }) as typeof JSON.stringify);
  const counts: number[] = [];
  await act(async () => {
    for (const command of [
      { type: "styleStroke", cardId: "line", style: { color: "#22c55e" } },
      { type: "styleStroke", cardId: "line", style: { color: "#5ac8fa" } },
      { type: "styleStroke", cardId: "line", style: { width: 6 } },
      { type: "styleStroke", cardId: "line", style: { color: "#ef4444" } },
      { type: "styleStroke", cardId: "other", style: { color: "#22c55e" } },
    ] as const) {
      expect(actions.current!.commitDocument(command)).toBe(true); counts.push(fullScenes);
    }
    expect(actions.current!.commitDocument({ type: "editCardPrompt", cardId: "bulk", prompt: "별도 변경" })).toBe(true);
    expect(actions.current!.commitDocument({ type: "styleStroke", cardId: "other", style: { color: "#5ac8fa" } })).toBe(true); counts.push(fullScenes);
  });
  expect(counts).toEqual([1, 1, 2, 3, 4, 5]);
  await act(async () => { expect(actions.current!.commitDocument({ type: "styleStroke", cardId: "other", style: { color: "#ef4444" } })).toBe(true); });
  spy.mockRestore();
  expect(fullScenes).toBe(6);
  expect(latest().find(card => card.id === "other")!.color).toBe("#ef4444");
});

it.each([false, true])("그리기 리뷰: 정리 여부 %s인 선의 한도 초과 색은 저장·Undo 없이 거절한다", async canonical => {
  const raw: SceneCard = { id: "line", kind: "stroke", x: 0, y: 0, color: "#ffffff", stroke: { points: [100, 100, 200, 100], width: 2 } };
  const line = canonical ? normalizeStrokeCard(raw) : raw;
  const bulk: SceneCard = { id: "bulk", kind: "text", x: 10000, y: 0, prompt: "" };
  const scene = { ...base(), cards: [line, bulk] };
  bulk.prompt = "a".repeat(5 * 1024 * 1024 + (canonical ? 1 : -1) - new TextEncoder().encode(JSON.stringify(scene)).byteLength);
  await show(scene); saved.mockClear();
  await act(async () => {
    for (const color of ["#22c55e", "#5ac8fa"])
      expect(actions.current!.commitDocument({ type: "styleStroke", cardId: "line", style: { color } })).toBe(false);
    actions.current!.flushPending();
  });
  expect(saved).not.toHaveBeenCalled(); expect(line.color).toBe("#ffffff");
  await click(button("되돌리기 (Ctrl+Z)"));
  expect(saved).not.toHaveBeenCalled(); expect(line.color).toBe("#ffffff");
});

it("넘침 실측은 카드 rect와 막대에 반영되지만 저장 rows/h를 덮지 않는다", async () => {
  await show(); await create(); const transform = q(".scene-table-toolbar").style.transform;
  measuredHeight = 420; await act(async () => observers.forEach(callback => callback()));
  expect(table().rows).toEqual([36, 36, 36]); expect(latest()[0].h).toBe(108);
  expect(q(".scene-card-table").style.height).toBe(""); expect(q(".scene-card-table").style.minHeight).toBe("108px");
  expect(q(".scene-table-toolbar").style.transform).toBe(transform);
});

it("열 선 끌기와 표 전체 크기 조절은 DOM만 바꾸고 놓을 때 한 번 저장하며 Esc는 버린다", async () => {
  await show(); await create(); await frame(); await frame(); saved.mockClear(); fixture.renders.mockClear();
  await mouse(label("1열 너비 조절"), "mousedown", { clientX: 200, clientY: 150 });
  fixture.renders.mockClear();
  await mouse(window, "mousemove", { buttons: 1, clientX: 230, clientY: 150 }); await frame();
  await act(async () => observers.forEach(callback => callback()));
  expect(q(".scene-card-table").style.width).toBe("360px"); expect(saved).not.toHaveBeenCalled(); expect(fixture.renders).not.toHaveBeenCalled();
  await mouse(window, "mouseup", { clientX: 230, clientY: 150 }); expect(saved).toHaveBeenCalledTimes(1); expect(table().cols).toEqual([160, 100, 100]);
  saved.mockClear();
  await mouse(label("표 크기 조절 se"), "mousedown", { clientX: 300, clientY: 250 });
  await mouse(window, "mousemove", { buttons: 1, clientX: 350, clientY: 280 }); await frame();
  await key("Escape"); expect(q(".scene-card-table").style.width).toBe("360px"); expect(saved).not.toHaveBeenCalled();
  await mouse(label("표 크기 조절 se"), "mousedown", { clientX: 300, clientY: 250 });
  await mouse(window, "mousemove", { buttons: 1, clientX: 350, clientY: 280 }); await frame(); await mouse(window, "mouseup", { clientX: 350, clientY: 280 });
  expect(saved).toHaveBeenCalledTimes(1); expect(latest()[0].w! % 22).toBeCloseTo(0); expect(table().cols[0] / table().cols[1]).toBeCloseTo(1.6);
});

it("그립 옮기기는 이동 중 저장·렌더 없이 놓을 때 내용·서식을 함께 옮긴다", async () => {
  await show({ ...base(), cards: [card({ cols: [100, 100], rows: [36], cells: [["앞", "뒤"]], cellStyle: { "0:0": { bold: true } } })] });
  await click(q(".scene-card-table")); await frame(); await frame(); saved.mockClear();
  await mouse(label("1열 잡기"), "mousedown", { clientX: 200 }); fixture.renders.mockClear();
  await mouse(window, "mousemove", { buttons: 1, clientX: 260 }); await frame(); expect(fixture.renders).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  await mouse(window, "mouseup", { clientX: 260 }); expect(table().cells).toEqual([["뒤", "앞"]]); expect(table().cellStyle!["0:1"].bold).toBe(true);
});

it("넘친 줄의 선은 실제 줄 높이에서 끌고, 저장값은 사용자가 정한 최소 높이만 바꾼다", async () => {
  await show(); await create(); measuredHeight = 330; await act(async () => observers.forEach(callback => callback()));
  await mouse(label("1줄 높이 조절"), "mousedown", { clientY: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientY: 220 }); await frame(); await mouse(window, "mouseup", { clientY: 220 });
  expect(table().rows).toEqual([150, 36, 36]);
  await mouse(label("1열 너비 조절"), "mousedown", { clientX: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientX: -500 }); await frame(); await mouse(window, "mouseup", { clientX: -500 });
  expect(table().cols).toEqual([40, 100, 100]);
});

it("창 인계·목록 이동 전 flush는 조합 대기 글도 먼저 확정하고 묶음을 끝낸다", async () => {
  await show(); await create(); await openCell(); await type("인계할 글");
  await act(async () => { flushCanvasMemoryReturn(); });
  expect(table().cells[0][0]).toBe("인계할 글"); expect(host.querySelector("textarea")).toBeNull();
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});

it.each(["Escape", "outside", "pagehide", "hidden", "flush", "dispose"])("칸 글 묶음은 %s에서 끝나고 다음 글과 합쳐지지 않는다", async ending => {
  await show(); await create(); await openCell(); await type("첫 글");
  if (ending === "Escape") await key("Escape", q("textarea"));
  if (ending === "outside") { await mouse(q(".scene-board"), "mousedown", { clientX: 900, clientY: 600 }); await mouse(window, "mouseup"); }
  if (ending === "pagehide") await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  if (ending === "hidden") { vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden"); await act(async () => { document.dispatchEvent(new Event("visibilitychange")); }); }
  if (ending === "flush") await act(async () => { actions.current!.flushPending(); });
  if (ending === "dispose") { await act(async () => root.unmount()); root = createRoot(host); await show({ ...base(), cards: latest() }); }
  expect(table().cells[0][0]).toBe("첫 글");
  await act(async () => { actions.current!.commitDocument({ type: "editTable", cardId: latest()[0].id, action: { type: "text", row: 0, col: 0, text: "다음 글" } }); actions.current!.flushPending(); });
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("첫 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toEqual([]);
});

it("표 글을 쓰다 메모를 만들 때도 두 묶음이 분리되고 메모의 첫 글 묶음은 유지된다", async () => {
  await show(); await create(); await openCell(); await type("표의 글");
  await click(button("메모 놓기")); await mouse(q(".scene-board"), "mousedown", { clientX: 600, clientY: 400 }); await mouse(window, "mouseup");
  expect(latest()).toHaveLength(2); expect(table().cells[0][0]).toBe("표의 글");
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toHaveLength(1);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});

it("표의 실측 높이로 그룹 Fit을 맞추고 카메라는 그대로 둔다", async () => {
  await show({ ...base(), cards: [card()], groups: [{ id: "g", name: "그룹", cardIds: ["table"], rect: { x: 0, y: 0, w: 500, h: 500 } }] });
  await click(q(".scene-group-hd")); const camera = q(".scene-canvas").style.transform;
  await click(q(".scene-group-fit")); const height = parseFloat(q(".scene-group").style.height);
  measuredHeight = 330; await act(async () => observers.forEach(callback => callback()));
  expect(parseFloat(q(".scene-group").style.height) - height).toBe(222);
  expect(latest()[0].h).toBe(108); expect(q(".scene-canvas").style.transform).toBe(camera);
});

it("같은 ID가 있는 씬으로 갈아 끼워도 표 끌기의 옛 폭을 새 씬에 저장하지 않는다", async () => {
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(first); await click(q(".scene-card-table"));
  await mouse(label("1열 너비 조절"), "mousedown", { clientX: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientX: 250 }); await frame();
  const next = { ...first, id: "other", cards: [{ ...card(), x: 600 }] };
  await render(next); saved.mockClear(); await mouse(window, "mouseup");
  expect(saved).not.toHaveBeenCalled(); expect(q(".scene-card-table").style.width).toBe("300px"); expect(q(".scene-card-table").hasAttribute("data-table-preview")).toBe(false);
});

it("끌다 잠기거나 구조가 바뀌면 미리보기만 정리하고 저장하지 않는다", async () => {
  const first = { ...base(), cards: [card()] };
  const render = (scene: Scene) => act(async () => root.render(<SceneBoard actionRef={actions} scene={scene} onChange={saved} />));
  await render(first); await click(q(".scene-card-table"));
  await mouse(label("1열 너비 조절"), "mousedown", { clientX: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientX: 250 }); await frame();
  await render({ ...first, cards: [{ ...first.cards[0], locked: true }] }); saved.mockClear();
  await mouse(window, "mouseup"); expect(saved).not.toHaveBeenCalled(); expect(q(".scene-card-table").style.width).toBe("300px");
});

it("Shift+Tab의 첫 칸과 최대 줄의 마지막 Tab은 표 밖으로 나가거나 줄을 더하지 않는다", async () => {
  await show({ ...base(), cards: [card(normalizeTable({ cols: [100], rows: Array(100).fill(36) }))] });
  await click(q(".scene-card-table")); await openCell(); await key("Tab", q("textarea"), { shiftKey: true });
  expect(q("textarea").getAttribute("aria-label")).toBe("표 1줄 1열 내용");
  await key("Escape", q("textarea")); await openCell(99); const count = saved.mock.calls.length;
  await key("Tab", q("textarea")); expect(q("textarea").getAttribute("aria-label")).toBe("표 100줄 1열 내용"); expect(saved.mock.calls.length).toBe(count);
  await act(async () => q("textarea").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await type("같은 끝 칸의 조합 글"); await act(async () => { actions.current!.flushPending(); });
  expect(table().cells[99][0]).toBe("같은 끝 칸의 조합 글");
});

it("5MiB를 넘는 변경은 내용과 Undo를 함께 보존하고 줄이는 변경은 허용한다", async () => {
  const big = card(); big.table!.cells[0][0] = "기존";
  const bulk: SceneCard = { id: "bulk", kind: "text", text: "", prompt: "한".repeat(1800000), x: 10000, y: 0 };
  await show({ ...base(), cards: [big, bulk] }); await click(q(".scene-card-table")); await openCell();
  const writes = saved.mock.calls.length;
  await type("늘어난 글"); await key("Escape", q("textarea"));
  expect(q(".scene-table-cell-text").textContent).toBe("기존\u200b"); expect(saved.mock.calls.length).toBe(writes);
  await openCell(); await type(""); await key("Escape", q("textarea")); expect(table().cells[0][0]).toBe("");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("기존");
});

it("이미 큰 옛 씬도 잠금을 풀어 내용을 줄일 수 있다", async () => {
  await show({ ...base(), cards: [{ ...card(), locked: true }, { id: "bulk", kind: "text", text: "", prompt: "한".repeat(1800000), x: 10000, y: 0 }] });
  await click(q(".scene-card-table")); expect(host.querySelectorAll(".scene-table-toolbar button")).toHaveLength(1);
  expect(host.querySelector(".scene-table-add")).toBeNull();
  await click(button("표 잠금 풀기")); expect(latest()[0].locked).toBe(false); expect(host.querySelector(".scene-table-add")).not.toBeNull();
});

it("표 붙여넣기도 5MiB를 넘으면 새 카드와 Undo를 만들지 않는다", async () => {
  await show({ ...base(), cards: [card(), { id: "bulk", kind: "text", text: "", prompt: "한".repeat(1800000), x: 10000, y: 0 }] });
  await click(q(".scene-card-table")); await key("c", undefined, { ctrlKey: true }); saved.mockClear();
  await act(async () => { q(".scene-board").dispatchEvent(new Event("paste", { bubbles: true, cancelable: true })); });
  expect(host.querySelectorAll(".scene-card-table")).toHaveLength(1); expect(saved).not.toHaveBeenCalled();
});

it("표 잠금·해제·Ctrl+A와 칸 Delete는 표 삭제와 구분된다", async () => {
  await show(); await create(); await openCell(); await type("지울 글"); await key("Escape", q("textarea"));
  await key("Delete"); expect(latest()).toHaveLength(1); expect(table().cells[0][0]).toBe("");
  await click(button("표 잠그기")); expect(latest()[0].locked).toBe(true);
  await key("a", undefined, { ctrlKey: true }); expect(host.querySelector(".scene-card-table.sel")).toBeNull();
  await click(q(".scene-card-table")); await key("Delete"); expect(latest()).toHaveLength(1);
  await click(button("표 잠금 풀기")); await click(q(".scene-card-table")); await key("Delete"); expect(latest()).toHaveLength(0);
});

it.each(["axis", "cells"])("%s 고름에서도 배율·팬은 저장과 React 렌더를 만들지 않으며 표 자신 밖에 CSS 변수를 쓰지 않는다", async mode => {
  await show(); await create();
  if (mode === "axis") await click(label("2열 잡기"));
  else { await clickCell(0); await clickCell(8, { shiftKey: true }); }
  await frame(); await frame(); fixture.renders.mockClear(); saved.mockClear();
  const outline = q(".scene-table-axis-outline");
  const board = q(".scene-board");
  await act(async () => board.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -25, clientX: 350, clientY: 250 })));
  await frame(); expect(fixture.renders).not.toHaveBeenCalled();
  await mouse(board, "mousedown", { button: 1, clientX: 200, clientY: 200 });
  await mouse(window, "mousemove", { buttons: 4, clientX: 210, clientY: 210 }); await frame(); expect(fixture.renders).not.toHaveBeenCalled();
  expect(board.style.cssText).not.toContain("--table"); expect(q(".scene-canvas").style.cssText).not.toContain("--table");
  expect(q(".scene-table-axis-outline")).toBe(outline);
  const css = readFileSync("src/styles/scene.css", "utf8"); expect(css).toContain(".scene-board.tool-table::after");
});


it("줄·열 전체 칠과 한 상자는 고른 표에만 보이고 칸·Esc·바깥 선택에서 풀린다", async () => {
  await show(); await create();
  await click(label("2줄 잡기"));
  expect(host.querySelectorAll('.scene-table-cell.axis-chosen[aria-selected="true"]')).toHaveLength(3);
  expect(host.querySelectorAll(".scene-table-row.axis-chosen")).toHaveLength(1);
  expect(q(".scene-table-row.axis-chosen")).toBe(host.querySelectorAll(".scene-table-row")[1]);
  await click(label("3열 잡기"));
  expect(host.querySelector(".scene-table-row.axis-chosen")).toBeNull();
  expect(host.querySelectorAll(".scene-table-axis-outline")).toHaveLength(1);
  expect([...host.querySelectorAll(".scene-table-cell.axis-chosen")].map(el => el.getAttribute("data-table-col"))).toEqual(["2", "2", "2"]);
  await click(q(".scene-table-cell"));
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
  await click(label("1열 잡기")); await key("Escape");
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
  expect(host.querySelector(".scene-table-toolbar")).not.toBeNull();
  await click(label("1줄 잡기"));
  await mouse(q(".scene-board"), "mousedown", { clientX: 1000, clientY: 650 }); await mouse(window, "mouseup");
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
  const css = readFileSync("src/styles/scene.css", "utf8");
  expect(css).toContain('.scene-tablenode .scene-table-cell.axis-chosen { background: rgba(var(--accent-rgb), .13); }');
  expect(css).toMatch(/\.scene-table-row\.axis-chosen::before, \.scene-table-axis-outline[^}]*pointer-events: none/);
});

it.each(["row", "col"] as const)("%s 스타일은 첫 칸 값을 보이고 모든 대상 칸만 한 걸음으로 고친다", async axis => {
  const original = card(normalizeTable({ cellStyle: { [axis === "row" ? "1:0" : "0:1"]: { fontSize: 24, bold: true }, "1:1": { italic: true } } }));
  await show({ ...base(), cards: [original] }); await click(q(".scene-card-table"));
  await click(label(axis === "row" ? "2줄 잡기" : "2열 잡기"));
  expect(button("글씨 크기").textContent).toContain("24px");
  expect(button("굵게").getAttribute("aria-pressed")).toBe("true");
  await click(button("취소선"));
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    expect(tableCellStyle(table(), r, c).strike).toBe((axis === "row" ? r : c) === 1);
  expect(table().style!.strike).toBeUndefined(); expect(table().cellStyle!["1:1"].italic).toBe(true);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(original.table);
  await click(button("다시 (Ctrl+Shift+Z)"));
  expect(tableCellStyle(table(), 1, 1).strike).toBe(true);
});

it("줄 선택의 색·글꼴·크기·정렬·BIUS는 같은 축 명령을 쓰고 각 Undo가 분리된다", async () => {
  await show(); await create(); await click(label("2줄 잡기"));
  const changes = [
    async () => { await click(button("글씨 색")); await click(q('.scene-palette button')); },
    async () => { await click(button("글꼴")); await click(host.querySelectorAll<HTMLElement>('.scene-head-menu button')[1]); },
    async () => { await click(button("글씨 크기")); await click(host.querySelectorAll<HTMLElement>('.scene-head-menu button')[2]); },
    async () => { await click(button("글씨 정렬")); await click(host.querySelectorAll<HTMLElement>('.scene-head-menu button')[1]); },
    ...["굵게", "기울임", "밑줄", "취소선"].map(title => async () => { await click(button(title)); }),
  ];
  for (const change of changes) {
    await click(q(".scene-card-table")); await click(label("2줄 잡기"));
    const before = JSON.parse(JSON.stringify(table())); await change();
    const after = JSON.parse(JSON.stringify(table()));
    expect(after).not.toEqual(before);
    expect(tableCellStyle(table(), 1, 0)).toEqual(tableCellStyle(table(), 1, 2));
    expect(tableCellStyle(table(), 0, 0)).toEqual(tableCellStyle(normalizeTable({}), 0, 0));
    await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(before);
    await click(button("다시 (Ctrl+Shift+Z)")); expect(table()).toEqual(after);
  }
});

it("표 위 막대는 잠금·… 순서이며 표만/칸 선택은 펼침에서 표 전체를 지운다", async () => {
  await show(); await create();
  const controls = [...q(".scene-table-toolbar").querySelectorAll("button")];
  expect(controls.slice(-2).map(el => el.title)).toEqual(["표 잠그기", "표 설정"]);
  expect(host.querySelector('button[title="표 삭제"]')).toBeNull();
  await click(button("표 설정"));
  expect(q(".scene-table-options-title").textContent).toBe("Table options");
  expect(q(".scene-table-options .scene-head-menu-sep + button").textContent).toBe("Delete table");
  await click(q(".scene-table-options .danger")); expect(latest()).toHaveLength(0);
  await click(button("되돌리기 (Ctrl+Z)")); expect(latest()).toHaveLength(1);
  await click(q(".scene-table-cell")); await click(button("표 설정"));
  expect(q(".scene-table-options .danger").textContent).toBe("Delete table");
  await click(q(".scene-table-options .danger")); expect(latest()).toHaveLength(0);
});

it.each(["row", "col"] as const)("…의 Delete %s는 한 걸음이며 삭제·Undo 뒤 축 고름이 남지 않는다", async axis => {
  await show(); await create(); await click(label(axis === "row" ? "2줄 잡기" : "2열 잡기"));
  const before = JSON.parse(JSON.stringify(table()));
  await click(button("표 설정"));
  expect(q(".scene-table-options .danger").textContent).toBe(axis === "row" ? "Delete row" : "Delete column");
  await click(q(".scene-table-options .danger"));
  expect(axis === "row" ? table().rows : table().cols).toHaveLength(2);
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline, .scene-table-options")).toBeNull();
  await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(before);
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
});

it.each(["row", "col"] as const)("마지막 %s는 흐린 삭제 단추·Delete 키 모두 막는다", async axis => {
  const original = card(normalizeTable({ cols: [100], rows: [36] }));
  await show({ ...base(), cards: [original] }); await click(q(".scene-card-table"));
  await click(label(axis === "row" ? "1줄 잡기" : "1열 잡기")); await click(button("표 설정"));
  const remove = q(".scene-table-options .danger") as HTMLButtonElement;
  expect(remove.disabled).toBe(true); const writes = saved.mock.calls.length;
  await click(remove); await key("Delete"); expect(saved.mock.calls.length).toBe(writes);
  expect(host.querySelector(".scene-table-toolbar")).not.toBeNull();
});

it("옮기기·잠금·씬 전환 뒤 축 고름을 정리하고 이후 스타일은 표 전체에 적용한다", async () => {
  let switchScene!: (next: Scene) => void;
  function Switchable() {
    const [scene, setScene] = useState({ ...base(), cards: [card(normalizeTable({ cells: [["앞"]] }))] });
    switchScene = setScene;
    return <SceneBoard actionRef={actions} scene={scene} onChange={snapshot => { saved(snapshot); setScene(old => ({ ...old, ...snapshot })); }} />;
  }
  await act(async () => root.render(<Switchable />)); await click(q(".scene-card-table"));
  await mouse(label("1열 잡기"), "mousedown", { clientX: 200 });
  await mouse(window, "mousemove", { buttons: 1, clientX: 280 }); await frame(); await mouse(window, "mouseup", { clientX: 280 });
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
  await click(button("굵게")); expect(table().style!.bold).toBe(true);
  await click(label("2줄 잡기")); await click(button("표 잠그기"));
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline")).toBeNull();
  expect(host.querySelectorAll(".scene-table-toolbar button")).toHaveLength(1);
  await click(button("표 잠금 풀기")); await click(label("2줄 잡기"));
  await act(async () => switchScene({ ...base(), id: "next", cards: [card()] }));
  expect(host.querySelector(".axis-chosen, .scene-table-axis-outline, .scene-table-options")).toBeNull();
  await click(q(".scene-card-table")); await click(button("굵게"));
  expect(table().style!.bold).toBe(true); expect(table().cellStyle).toEqual({});
});

it("축 스타일 명령은 잘못된 번호·잠금을 거절하고 원문을 바꾸지 않는다", () => {
  const original = card(), before = JSON.stringify(original);
  for (const axis of ["row", "col"] as const) {
    for (const index of [-1, 3, NaN, .5]) expect(editTable(original, { type: "style", axis, index, style: { bold: true } })).toBeNull();
    expect(editTable({ ...original, locked: true }, { type: "style", axis, index: 0, style: { bold: true } })).toBeNull();
    expect(applyCanvasEdit({ cards: [original], edges: [], groups: [{ id: "g", name: "그룹", cardIds: [original.id], locked: true }] },
      { type: "editTable", cardId: original.id, action: { type: "style", axis, index: 0, style: { bold: true } } }, {})).toBeNull();
  }
  expect(JSON.stringify(original)).toBe(before);
});


it("글쓰기에서 줄을 바로 고르고 스타일을 바꿔도 글과 축 스타일의 Undo가 섞이지 않는다", async () => {
  await show(); await create(); await openCell(); await type("마지막 입력");
  await click(label("1줄 잡기")); expect(host.querySelector("textarea")).toBeNull();
  await click(button("굵게"));
  expect(table().cells[0][0]).toBe("마지막 입력");
  expect(table().cellStyle).toEqual({ "0:0": { bold: true }, "0:1": { bold: true }, "0:2": { bold: true } });
  await click(button("되돌리기 (Ctrl+Z)"));
  expect(table().cells[0][0]).toBe("마지막 입력"); expect(table().cellStyle).toEqual({});
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});


it("빈 칸 안내 Add text는 글 쓰는 빈 칸 하나에만 보이고 고름 상태에서는 숨긴다", async () => {
  await show(); await create();
  const hints = () => [...host.querySelectorAll(".scene-table-placeholder")];
  const cells = () => [...host.querySelectorAll<HTMLElement>(".scene-table-cell")];
  expect(hints()).toHaveLength(0);
  await click(cells()[4]); expect(hints()).toHaveLength(0);
  expect(cells()[4].classList.contains("chosen")).toBe(true); expect(cells()[4].classList.contains("editing")).toBe(false);
  await openCell(4); expect(hints()).toHaveLength(1); expect(hints()[0].textContent).toBe("Add text"); expect(document.activeElement).toBe(q("textarea"));
  expect(cells()[4].classList.contains("editing")).toBe(true);
  await type("내용"); expect(hints()).toHaveLength(0);
  await type(""); expect(hints()).toHaveLength(1); expect(hints()[0].parentElement).toBe(cells()[4]);
  await click(cells()[8]); expect(hints()).toHaveLength(0);
  await click(label("2줄 잡기")); expect(hints()).toHaveLength(0);
  await click(label("2열 잡기")); expect(hints()).toHaveLength(0);
  await click(q(".scene-card-table")); expect(hints()).toHaveLength(0);
  await openCell(); await type("채운 칸"); await key("Escape", q("textarea"));
  expect(hints()).toHaveLength(0);
  await click(cells()[1]); expect(hints()).toHaveLength(0);
  await click(button("표 잠그기")); expect(hints()).toHaveLength(0);
});


const cells = () => [...host.querySelectorAll<HTMLElement>(".scene-table-cell")];
const chosen = () => cells().flatMap((el, i) => el.getAttribute("aria-selected") === "true" ? [i] : []);
const clickCell = async (index: number, extra: MouseEventInit = {}) => {
  await mouse(cells()[index], "mousedown", extra); await mouse(window, "mouseup"); await mouse(cells()[index], "click", extra);
};
// 안 골라진 표의 첫 누름 = 표 통째(Jay 12-04) — 칸부터 고르는 시험은 같은 칸을 한 번 더 누른다
const pickCell = async (index: number) => { await clickCell(index); await clickCell(index); };

it("안 골라진 표 첫 누름 = 표 통째(칸 안 고름) → 다시 누르면 그 칸 → 두 번 누르기 = 글쓰기 (Jay 12-04)", async () => {
  await show({ ...base(), cards: [card(), { ...card(), id: "second", x: 800 }] });
  await clickCell(4);
  expect(chosen()).toEqual([]); expect(host.querySelectorAll(".scene-card-table.sel")).toHaveLength(1);
  expect(host.querySelector(".scene-table-toolbar")).not.toBeNull(); expect(label("1줄 잡기")).not.toBeNull();
  await clickCell(4); expect(chosen()).toEqual([4]);
  await clickCell(4); await openCell(4); expect(cells()[4].classList.contains("editing")).toBe(true); expect(document.activeElement).toBe(q("textarea"));
  await key("Escape", q("textarea"));
  // 다른 표의 첫 누름도 통째 — 앞 표의 칸 고름을 가져가지 않고 Delete = 그 표 삭제
  await clickCell(13); expect(chosen()).toEqual([]);
  await key("Delete"); expect(latest().map(c => c.id)).toEqual(["table"]);
});

it("범위 계산은 역방향도 같은 네모이며 Ctrl/Cmd 토글과 빈 고름을 보존한다", () => {
  const first = selectTableCell(null, "table", { row: 2, col: 2 });
  const range = selectTableCell(first, "table", { row: 0, col: 1 }, { shiftKey: true });
  expect(tableSelectionCells(range)).toEqual([{ row: 0, col: 1 }, { row: 0, col: 2 }, { row: 1, col: 1 }, { row: 1, col: 2 }, { row: 2, col: 1 }, { row: 2, col: 2 }]);
  const toggled = selectTableCell(range, "table", { row: 1, col: 1 }, { metaKey: true });
  expect(toggled.anchor).toEqual({ row: 1, col: 1 }); expect(tableSelectionCells(toggled)).toHaveLength(5);
  expect(tableSelectionCells(selectTableCell(first, "table", { row: 2, col: 2 }, { ctrlKey: true }))).toEqual([]);
  expect(tableSelectionCells(selectTableCell(first, "other", { row: 0, col: 0 }, { shiftKey: true }))).toEqual([{ row: 0, col: 0 }]);
  const limits = normalizeTable({ cols: Array(20).fill(100), rows: Array(100).fill(36) });
  const all = selectTableCell(null, "table", { row: 0, col: 0 });
  expect(tableSelectionCells(selectTableCell(all, "table", { row: 99, col: 19 }, { shiftKey: true }))).toHaveLength(2000);
  expect(moveTableCell(first, normalizeTable({}), "ArrowDown", false).row).toBe(2);
  expect(moveTableCell(first, normalizeTable({}), "ArrowRight", false).col).toBe(2);
  expect(first.cells).toEqual([{ row: 2, col: 2 }]);
});

it("Shift 네모·Ctrl/Cmd 더하기/빼기는 칸만 고르고 판 선택·이동으로 새지 않는다", async () => {
  await show(); await create(); const writes = saved.mock.calls.length, position = latest()[0];
  await clickCell(0); await clickCell(4, { shiftKey: true }); expect(chosen()).toEqual([0, 1, 3, 4]);
  expect(host.querySelector(".scene-card-table.sel")).not.toBeNull();
  await clickCell(1, { ctrlKey: true }); expect(chosen()).toEqual([0, 3, 4]);
  await clickCell(8, { metaKey: true }); expect(chosen()).toEqual([0, 3, 4, 8]);
  await clickCell(8, { shiftKey: true }); expect(chosen()).toEqual([8]);
  await clickCell(8, { ctrlKey: true }); expect(chosen()).toEqual([]);
  expect(host.querySelector(".scene-table-toolbar")).not.toBeNull();
  await key("Delete"); await key("Backspace"); await click(button("굵게"));
  expect(saved.mock.calls.length).toBe(writes); expect(latest()[0]).toBe(position);
  await clickCell(4, { ctrlKey: true }); expect(chosen()).toEqual([4]);
  await clickCell(0, { shiftKey: true }); expect(chosen()).toEqual([0, 1, 3, 4]);
  expect(host.querySelector(".scene-marquee")?.getAttribute("style") ?? "").not.toContain("display: block");
});

it("방향키는 한 칸으로 옮기고 Shift 방향키는 기준을 고정해 늘렸다 줄이며 끝에서 멈춘다", async () => {
  await show(); await create(); await clickCell(4);
  await key("ArrowRight", undefined, { shiftKey: true }); expect(chosen()).toEqual([4, 5]);
  await key("ArrowDown", undefined, { shiftKey: true }); expect(chosen()).toEqual([4, 5, 7, 8]);
  await key("ArrowLeft", undefined, { shiftKey: true }); expect(chosen()).toEqual([4, 7]);
  await key("ArrowUp", undefined, { shiftKey: true }); expect(chosen()).toEqual([4]);
  await key("ArrowUp", undefined, { shiftKey: true }); expect(chosen()).toEqual([1, 4]);
  await key("ArrowUp"); expect(chosen()).toEqual([1]);
  await key("ArrowLeft"); await key("ArrowLeft"); await key("ArrowUp"); expect(chosen()).toEqual([0]);
  await key("ArrowRight"); expect(chosen()).toEqual([1]);
  await key("Escape"); expect(chosen()).toEqual([]); expect(host.querySelector(".scene-table-toolbar")).not.toBeNull();
  await key("Escape"); expect(host.querySelector(".scene-table-toolbar")).toBeNull();
});

it.each(["Delete", "Backspace"])("여러 칸 %s는 고른 글만 한 번에 지우고 한 Undo로 모두 되살린다", async remove => {
  const original = card(normalizeTable({ cells: [["가", "나", "다"], ["라", "마", "바"], ["사", "아", "자"]], cellStyle: { "1:1": { italic: true } } }));
  await show({ ...base(), cards: [original] }); await pickCell(0); await clickCell(4, { shiftKey: true }); await clickCell(1, { ctrlKey: true });
  const writes = saved.mock.calls.length;
  await key(remove); expect(table().cells).toEqual([["", "나", "다"], ["", "", "바"], ["사", "아", "자"]]);
  expect(table().cellStyle).toEqual(original.table!.cellStyle); expect(latest()).toHaveLength(1); expect(saved.mock.calls.length).toBe(writes + 1);
  await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(original.table);
  await click(button("다시 (Ctrl+Shift+Z)")); expect(table().cells[1][1]).toBe("");
});

it("여러 칸 막대는 기준 칸 값을 보이고 빠진 칸을 제외해 한 명령으로 스타일을 바꾼다", async () => {
  const original = card(normalizeTable({ cellStyle: { "0:0": { fontSize: 24 }, "1:1": { fontSize: 40, italic: true } } }));
  await show({ ...base(), cards: [original] }); await pickCell(0); await clickCell(4, { shiftKey: true });
  expect(button("글씨 크기").textContent).toContain("24px");
  await clickCell(4, { ctrlKey: true }); expect(button("글씨 크기").textContent).toContain("40px");
  await click(button("굵게"));
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    expect(tableCellStyle(table(), r, c).bold).toBe((r === 0 && c <= 1) || (r === 1 && c === 0));
  expect(table().cellStyle!["1:1"]).toEqual({ fontSize: 40, italic: true }); expect(table().style!.bold).toBeUndefined();
  await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(original.table);
});

it("더블클릭은 여러 칸 고름을 그 칸 하나의 글쓰기로 바꾸며 키는 입력칸에 남는다", async () => {
  await show(); await create(); await clickCell(0); await clickCell(8, { shiftKey: true }); expect(chosen()).toHaveLength(9);
  await openCell(4); expect(chosen()).toEqual([4]);
  expect(cells()[4].classList.contains("editing")).toBe(true); expect(q(".scene-table-placeholder").textContent).toBe("Add text");
  await type("입력 중"); const writes = saved.mock.calls.length;
  await key("ArrowDown", q("textarea"), { shiftKey: true }); await key("Delete", q("textarea")); await key("Backspace", q("textarea"));
  expect(chosen()).toEqual([4]); expect(saved.mock.calls.length).toBe(writes); expect(host.querySelector("textarea")).not.toBeNull();
  await key("Tab", q("textarea")); expect(q("textarea").getAttribute("aria-label")).toBe("표 2줄 3열 내용");
  expect(table().cells[1][1]).toBe("입력 중");
});

it("여러 칸 고름은 축 선택·구조 변경·잠금·Ctrl+A에서 정리된다", async () => {
  await show(); await create(); await clickCell(0); await clickCell(8, { shiftKey: true });
  await click(label("2열 잡기")); expect(host.querySelectorAll(".scene-table-cell.chosen")).toHaveLength(0);
  await clickCell(4); expect(host.querySelector(".scene-table-axis-outline")).toBeNull();
  await clickCell(8, { shiftKey: true }); await click(label("열 더하기")); expect(chosen()).toEqual([]);
  await clickCell(0); await clickCell(5, { shiftKey: true }); await click(button("표 잠그기"));
  expect(chosen()).toEqual([]); expect(host.querySelectorAll(".scene-table-toolbar button")).toHaveLength(1);
  await click(button("표 잠금 풀기")); await clickCell(0); await clickCell(5, { shiftKey: true });
  await key("a", undefined, { ctrlKey: true }); expect(host.querySelectorAll(".scene-table-cell.chosen")).toHaveLength(0);
});

it("여러 칸 명령은 빈 목록·범위 밖 한 칸·잠금을 원자적으로 거절한다", () => {
  const original = card(normalizeTable({ cells: [["가", "나"]] })), before = JSON.stringify(original);
  for (const targets of [[], [{ row: 0, col: 0 }, { row: -1, col: 1 }], [{ row: 0, col: 0 }, { row: 0, col: 3 }]]) {
    expect(editTable(original, { type: "clear", cells: targets })).toBeNull();
    expect(editTable(original, { type: "style", cells: targets, style: { bold: true } })).toBeNull();
  }
  expect(editTable({ ...original, locked: true }, { type: "clear", cells: [{ row: 0, col: 0 }] })).toBeNull();
  expect(JSON.stringify(original)).toBe(before);
  const css = readFileSync("src/styles/scene.css", "utf8");
  expect(css).toContain('.scene-tablenode .scene-table-cell.chosen { background: rgba(var(--accent-rgb), .13); }');
  expect(css).toContain('.scene-tablenode .scene-table-cell.editing { background: transparent; }');
  expect(css).toContain('.scene-table-options button.danger { color: #e5484d; }');
});


it("다른 표·같은 카드 id의 다른 씬으로 갈 때 칸 범위를 가져가지 않는다", async () => {
  let switchScene!: (scene: Scene) => void;
  function Switchable() {
    const [scene, setScene] = useState({ ...base(), cards: [card(), { ...card(), id: "second", x: 800 }] }); switchScene = setScene;
    return <SceneBoard actionRef={actions} scene={scene} onChange={snapshot => { saved(snapshot); setScene(old => ({ ...old, ...snapshot })); }} />;
  }
  await act(async () => root.render(<Switchable />));
  await pickCell(0); await clickCell(4, { shiftKey: true }); expect(chosen()).toEqual([0, 1, 3, 4]);
  // 다른 표 = 첫 누름은 그 표 통째(범위를 가져가지 않음), 다음 누름부터 칸
  await clickCell(9, { shiftKey: true }); expect(chosen()).toEqual([]); expect(host.querySelector('.scene-card-table.sel[data-id="second"]')).not.toBeNull();
  await clickCell(9, { shiftKey: true }); expect(chosen()).toEqual([9]);
  await clickCell(0, { ctrlKey: true }); expect(chosen()).toEqual([]);
  await clickCell(0, { ctrlKey: true }); expect(chosen()).toEqual([0]);
  await clickCell(8, { shiftKey: true }); expect(chosen()).toHaveLength(9);
  await act(async () => switchScene({ ...base(), id: "next-multi", cards: [card()] }));
  expect(chosen()).toEqual([]); await click(q(".scene-card-table")); await click(button("굵게"));
  expect(table().style!.bold).toBe(true); expect(table().cellStyle).toEqual({});
  expect(latest()[0]).not.toHaveProperty("anchor"); expect(latest()[0]).not.toHaveProperty("cells");
});

it("큰 씬의 여러 칸 스타일은 반영 전 통째로 거절하고 글 지우기는 줄어들면 한 번에 허용한다", async () => {
  const original = card(normalizeTable({ cells: [["가", "나"], ["다", "라"]] }));
  await show({ ...base(), cards: [original, { id: "bulk", kind: "text", x: 10000, y: 0, text: "", prompt: "한".repeat(1800000) }] });
  await pickCell(0); await clickCell(4, { shiftKey: true }); const writes = saved.mock.calls.length;
  await click(button("굵게")); expect(saved.mock.calls.length).toBe(writes); expect(chosen()).toEqual([0, 1, 3, 4]);
  expect(cells()[0].style.fontWeight).toBe("500");
  await key("Delete"); expect(table().cells[0].slice(0, 2)).toEqual(["", ""]); expect(table().cells[1].slice(0, 2)).toEqual(["", ""]);
  expect(table().cellStyle).toEqual({});
  await click(button("되돌리기 (Ctrl+Z)")); expect(table()).toEqual(original.table);
});


it("판에서 여러 표를 고른 뒤 Ctrl로 칸을 누르면 그 표 하나의 칸 선택으로 좁힌다", async () => {
  await show({ ...base(), cards: [card(), { ...card(), id: "second", x: 800 }] });
  await key("a", undefined, { ctrlKey: true }); expect(host.querySelectorAll(".scene-card-table.sel")).toHaveLength(2);
  await clickCell(0, { ctrlKey: true }); expect(chosen()).toEqual([0]);
  expect(host.querySelectorAll(".scene-card-table.sel")).toHaveLength(1);
  await clickCell(4, { shiftKey: true }); expect(chosen()).toEqual([0, 1, 3, 4]);
});

it("글쓰기 뒤 여러 칸 글 지우기의 Undo는 최신 입력과 섞이지 않는다", async () => {
  await show(); await create(); await openCell(); await type("최신 입력");
  await clickCell(4, { ctrlKey: true }); expect(chosen()).toEqual([0, 4]);
  await key("Delete"); expect(table().cells[0][0]).toBe("");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("최신 입력");
  await click(button("되돌리기 (Ctrl+Z)")); expect(table().cells[0][0]).toBe("");
});

it("고름 선은 표 가장자리에 딱 붙는다 — 표와 같은 6px 모서리, 안쪽 1.5px, 손잡이 가운데가 선 위(Jay 12-02 시안 ②)", () => {
  const css = readFileSync("src/styles/scene.css", "utf8");
  expect(css).toMatch(/\.scene-card\.scene-card-table \{[^}]*border-radius: 6px;/);
  expect(css).toContain(".scene-card-table.sel { outline: 1.5px solid var(--accent); outline-offset: -1.5px; }");
  for (const edge of ["top", "bottom", "left", "right"]) expect(css).toMatch(new RegExp(`\\.scene-table-resize\\.[nsew]{1,2}[^{]*\\{ ${edge}: -4px; \\}`));
  expect(css).not.toMatch(/\.scene-table-resize[^{]*\{ (top|bottom|left|right): -5px; \}/);
});

it.each(["1열 잡기", "1줄 잡기", "1열 너비 조절", "1줄 높이 조절", "표 크기 조절 se", "표 크기 조절 e"])("표 원점 복귀는 변경을 남기지 않는다 %s", async handle => {
  await show({ ...base(), cards: [card({ rows: [36, 36, 36], cols: [100, 100, 100], cells: [["a", "b", "c"], ["d", "e", "f"], ["g", "h", "i"]] })] });
  await click(q(".scene-card-table")); await frame(); await frame(); saved.mockClear();
  const origin = { clientX: 200, clientY: 150 };
  await mouse(label(handle), "mousedown", origin);
  await mouse(window, "mousemove", { buttons: 1, clientX: 280, clientY: 190 }); await frame();
  const back = handle.endsWith(" e") ? { clientX: 200, clientY: 190 }
    : handle === "1열 잡기" ? { clientX: 205, clientY: 150 } : origin;
  if (!handle.includes("너비")) {
    await mouse(window, "mousemove", { buttons: 1, ...back }); await frame();
    expect(q(".scene-card-table").style.width).toBe("300px");
    expect(host.querySelector('[style*="translateX("], [style*="translateY("]')).toBeNull();
  }
  await mouse(window, "mouseup", back);
  expect(saved).not.toHaveBeenCalled();
});
