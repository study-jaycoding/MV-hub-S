// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, boardHasReadBody, type BoardBuildContext, type Ctx2D } from "../src/lib/boardCanvasDraw";
import { boardMeasureSignature } from "../src/lib/boardDraw/registry";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { createGpuMeasureItem, gpuMeasureSignature, type GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";
import { normalizeTableCard, type SceneTable } from "../src/lib/sceneTable";
import type { SceneCard } from "../src/lib/scenes";
import type { BoardMeasurement } from "../src/lib/boardDraw/types";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const build: BoardBuildContext = {
  workspaceId: "ws", fill: true, cardsById: new Map(), resolvedEdges: [], genData: {},
  filters: {} as never, folderSel: null, modelBlocked: () => false, waiting: () => false,
  genMissing: () => false, genKnown: () => true, disabled: () => false, hideFailed: false,
  lastViewedCardId: null, logo: "", refStatus: () => undefined, refHeldTitle: () => undefined,
};
const card = (table: Partial<SceneTable> = {}): SceneCard => normalizeTableCard({
  id: "t", kind: "table", x: 25, y: 45,
  table: { cols: [100, 100], rows: [36, 36], cells: [["첫 행", ""], ["내용", "끝"]], ...table },
});
const input = (c = card(), measurement?: BoardMeasurement): GpuSceneInput => ({
  cards: [{ card: c, w: c.w!, h: measurement?.h ?? c.h! }], build: { ...build, measurement: () => measurement },
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([c.id]), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "", linkedPorts: () => "in out",
});
function canvas() {
  const calls: Array<{ op: string; args: unknown[]; color: unknown; font: string }> = [];
  const g = { fillStyle: "", strokeStyle: "", font: "", lineWidth: 1, globalAlpha: 1, textAlign: "left", textBaseline: "alphabetic",
    measureText: (text: string) => ({ width: Array.from(text).length * 8, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4 }),
  } as unknown as Ctx2D;
  for (const op of ["save", "restore", "beginPath", "rect", "clip", "roundRect", "fillRect", "fillText", "stroke", "translate", "scale", "moveTo", "lineTo", "arc"] as const)
    Object.assign(g, { [op]: (...args: unknown[]) => calls.push({ op, args, color: op === "stroke" ? g.strokeStyle : g.fillStyle, font: g.font }) });
  return { g, calls };
}
const measureContext: GpuMeasureContext = {
  build, widthOf: c => c.w!, legacySig: () => "", kindSig: c => boardMeasureSignature(c, build), legacyNode: () => null,
};

it("선택 테두리는 표 그림 위에 DOM과 같은 안쪽 1.5px로 그린다", () => {
  const model = buildGpuScene(input()), r = canvas();
  model.requests.find(r => r.id === "bleed:t")!.draw(r.g as CanvasRenderingContext2D, () => null);
  expect(model.quads.find(q => q.id === "bleed:t")?.under).toBe(false);
  expect(r.calls).toContainEqual(expect.objectContaining({ op: "roundRect", args: [.75, .75, 198.5, 70.5, 5.25] }));
  expect(r.calls).toContainEqual(expect.objectContaining({ op: "stroke", color: "#c4e84a" }));
  const off = buildGpuScene({ ...input(), selected: new Set() }), empty = canvas();
  off.requests.find(r => r.id === "bleed:t")!.draw(empty.g as CanvasRenderingContext2D, () => null);
  expect(empty.calls).toEqual([]);
  expect(off.requests[0].key).toBe(model.requests[0].key);
});

it("표를 등록해 미지원에서 빼고 투명 몸통·포트 없음·이름표 없음·사각 판정을 쓴다", () => {
  const model = buildGpuScene(input());
  expect(model.undrawable).toEqual([]);
  expect(model.cards[0]).toMatchObject({ transparentBody: true, borderWidth: 0, hitShape: { kind: "rect" } });
  expect(model.rects).toEqual([]); expect(model.quads).toEqual([expect.objectContaining({ id: "bleed:t", under: false })]);
  expect(model.requests.map(r => r.id)).toEqual(["t", "bleed:t"]);
  expect(model.requests[0].sources).toEqual([]);
  expect(boardHasReadBody("table")).toBe(false);
});

it("격자는 실제 행 높이를 쓰고 글은 측정 좌표·꾸밈을 그대로 그린다", () => {
  const c = card({ cellStyle: { "1:0": { color: "#123456", bold: true, italic: true, underline: true, strike: true, align: "right", fontFamily: "serif" } } });
  const measured = { w: 200, h: 116, extra: { rowHeights: [80, 36], textRuns: [{ row: 1, col: 0, text: "내용", x: 64, y: 86, w: 28, h: 20 }] } };
  const { g, calls } = canvas(); buildGpuScene(input(c, measured)).requests[0].draw(g as CanvasRenderingContext2D, () => null);
  expect(calls).toContainEqual(expect.objectContaining({ op: "fillRect", args: [0, 79, 200, 1], color: "rgba(255,255,255,.12)" }));
  expect(calls).toContainEqual(expect.objectContaining({ op: "fillRect", args: [99, 0, 1, 116] }));
  expect(calls.filter(c => c.op === "fillText")).toEqual([expect.objectContaining({ args: ["내용", 64, 100], color: "#123456", font: expect.stringContaining("italic 700 16px") })]);
  expect(calls.filter(c => c.op === "fillRect" && c.color === "#123456")).toHaveLength(2);
  expect(calls).toContainEqual(expect.objectContaining({ op: "rect", args: [0, 0, 200, 116] }));
});

it("빈 칸·첫 행/열은 별도 머리색 없이 같은 채움이며 네 옵션과 잠금이 그림에 반영된다", () => {
  const c = card({ cells: [["", ""], ["", ""]], opts: { inside: false, outline: false, innerFill: false, outerFill: false } });
  const { g, calls } = canvas(); buildGpuScene(input(c)).requests[0].draw(g as CanvasRenderingContext2D, () => null);
  expect(calls.filter(c => ["fillRect", "fillText", "stroke"].includes(c.op))).toEqual([]);
  const filled = canvas();
  buildGpuScene(input({ ...card({ cells: [["", ""], ["", ""]], opts: { inside: true, outline: true, innerFill: true, outerFill: true } }), locked: true }))
    .requests[0].draw(filled.g as CanvasRenderingContext2D, () => null);
  expect(filled.calls.filter(c => c.op === "fillRect" && c.color === "rgba(255,255,255,.035)")).toHaveLength(2);
  expect(filled.calls.filter(c => c.op === "stroke")).toHaveLength(3);
});

it("모습 열쇠는 글·서식·옵션·잠금·측정값에 바뀌지만 위치·id와 측정 지문에는 안 바뀐다", () => {
  const c = card(), m = { id: "t", sig: "one", w: 200, h: 72, extra: { rowHeights: [36, 36], textRuns: [] } };
  const key = (c: SceneCard, m?: BoardMeasurement) => buildGpuScene(input(c, m)).requests[0].key;
  const original = key(c, m);
  expect(key({ ...c, id: "copy", x: 900, y: 800 }, { ...m, id: "copy", sig: "two" } as BoardMeasurement)).toBe(original);
  for (const changed of [card({ cells: [["바뀜", ""], ["내용", "끝"]] }), card({ style: { fontSize: 32 } }),
    card({ cellStyle: { "0:0": { color: "#ff0000" } } }), card({ opts: { inside: false, outline: true, innerFill: true, outerFill: false } }), { ...c, locked: true }])
    expect(key(changed, m)).not.toBe(original);
  expect(key(c, { ...m, extra: { rowHeights: [37, 35], textRuns: [] } })).not.toBe(original);
  expect(key(c, { ...m, extra: { ...m.extra, textRuns: [{ row: 0, col: 0, text: "a", x: 8, y: 6, w: 8, h: 16 }] } })).not.toBe(original);
  expect(key(c, { ...m, w: 201 })).not.toBe(original);
});

it("측정 전에도 줄바꿈·빈 줄·좁은 칸·가운데/오른쪽 정렬을 그리며 최대 100×20으로 제한한다", () => {
  const c = card({ cols: [40, 100], rows: [120], cells: [["ab\n\n가나다라", "right"]], cellStyle: { "0:0": { align: "center" }, "0:1": { align: "right" } } });
  const { g, calls } = canvas(); buildGpuScene(input(c)).requests[0].draw(g as CanvasRenderingContext2D, () => null);
  const texts = calls.filter(c => c.op === "fillText");
  expect(texts.map(c => c.args[0])).toEqual(["ab", "가나다", "라", "right"]);
  expect(texts[0].args[1]).toBe(12); expect(texts.at(-1)?.args[1]).toBe(92);
  const huge = card({ rows: Array(101).fill(28), cols: Array(21).fill(40) });
  expect(huge.table?.rows).toHaveLength(100); expect(huge.table?.cols).toHaveLength(20);
});

function mount(c: SceneCard) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"), root = createRoot(host), request = createGpuMeasureItem(c, measureContext)!;
  document.body.append(host);
  let measured: BoardMeasurement | undefined;
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++next, cb); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  act(() => root.render(createElement("div", { className: `scene-card ${request.className}`, style: { width: request.width } }, request.renderMeasurement!(value => { measured = value; }))));
  return { request, element: host.firstElementChild as HTMLDivElement,
    measure() {
      for (let i = 0; i < 1000 && !measured; i++) act(() => { const due = [...frames.values()]; frames.clear(); due.forEach(cb => cb(0)); });
      expect(measured).toBeDefined(); return measured!;
    }, close() { act(() => root.unmount()); host.remove(); } };

}

it("읽기 부품으로 행별 소수 높이와 전체 폭을 재고 내용·폭이 바뀌면 다시 잰다", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.matches(".scene-table-row") ? (this.dataset.lastRow === "true" ? 36.5 : 80.25) : 116.75, left: 0, top: 0 } as DOMRect;
    });
  const c = card(), before = JSON.stringify(c), view = mount(c);
  try {
    expect(view.request.width).toBe(200);
    expect(view.element.querySelectorAll('[role="cell"]')).toHaveLength(2);
    expect(view.element.querySelector("textarea,button")).toBeNull();

    expect(view.measure().extra?.rowHeights).toEqual([80.25, 36.5]);
    expect(JSON.stringify(c)).toBe(before);
    expect(gpuMeasureSignature({ ...c, x: 100 }, measureContext)).toBe(view.request.sig);
    expect(gpuMeasureSignature(card({ style: { bold: true } }), measureContext)).not.toBe(view.request.sig);
    expect(gpuMeasureSignature(card({ cols: [120, 100] }), measureContext)).not.toBe(view.request.sig);
  } finally { view.close(); }
});

it("DOM Range의 줄바꿈·띄어쓰기 위치를 읽고 줄에 걸친 단어는 이모지를 쪼개지 않는다", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: -100000, top: 0, height: 80 } as DOMRect);
  const view = mount(card({ rows: [80], cols: [100], cells: [["ab cdef😀\n"]] }));
  try {

    let start = 0, end = 0;
    const offsets: Array<[number, number]> = [];
    vi.spyOn(document, "createRange").mockReturnValue({
      setStart: (_node: Node, offset: number) => { start = offset; }, setEnd: (_node: Node, offset: number) => { end = offset; },
      getClientRects: () => {
        offsets.push([start, end]);
        const rect = { left: -99992 + start * 8, top: start >= 5 ? 40 : 6, width: (end - start) * 8, height: 20 } as DOMRect;
        return start === 3 && end === 7 ? [rect, { ...rect, top: 40 }] : [rect];
      },
    } as unknown as Range);
    const extra = view.measure().extra!;
    expect(extra.textRuns).toEqual([
      { row: 0, col: 0, text: "ab", x: 8, y: 6, w: 16, h: 20 },
      { row: 0, col: 0, text: " ", x: 24, y: 6, w: 8, h: 20 },
      ...["c", "d", "e", "f"].map((text, i) => ({ row: 0, col: 0, text, x: 32 + i * 8, y: i < 2 ? 6 : 40, w: 8, h: 20 })),
      { row: 0, col: 0, text: "😀", x: 64, y: 40, w: 16, h: 20 },
    ]);
    expect(offsets).toContainEqual([7, 9]);
    expect(offsets.some(([a, b]) => a === 8 || b === 8)).toBe(false);
  } finally { view.close(); }
});

it("30×20 표의 그리기·읽기 부품 비용을 16ms 기준과 함께 기록한다(가짜 Canvas·jsdom, 실제 굽기 아님)", () => {
  const c = card({ rows: Array(30).fill(36), cols: Array(20).fill(100), cells: Array.from({ length: 30 }, () => Array(20).fill("한글 text")) });
  let rangeStart = 0, rangeEnd = 0;
  // jsdom에는 배치가 없다. Range 결과만 흉내 내 글 조각을 읽고 굽는 비용도 포함한다.
  vi.spyOn(document, "createRange").mockReturnValue({
    setStart: (_node: Node, offset: number) => { rangeStart = offset; }, setEnd: (_node: Node, offset: number) => { rangeEnd = offset; },
    getClientRects: () => [{ left: 8 + rangeStart * 8, top: 6, width: (rangeEnd - rangeStart) * 8, height: 20 }],
  } as unknown as Range);
  const start = performance.now(), view = mount(c), mounted = performance.now();
  try {
    const measurement = { w: 2000, h: 1080, extra: view.measure().extra };
    const measured = performance.now(), { g, calls } = canvas();
    buildGpuScene(input(c, measurement)).requests[0].draw(g as CanvasRenderingContext2D, () => null);
    const painted = performance.now();
    expect(view.element.querySelectorAll('[role="cell"]')).toHaveLength(20);
    expect(calls.filter(c => c.op === "fillText")).toHaveLength(1800);
    console.info(`K2 30x20: mount=${(mounted - start).toFixed(2)}ms, readExtra(mock Range)=${(measured - mounted).toFixed(2)}ms, build+draw(mock)=${(painted - measured).toFixed(2)}ms; atlas budget=16ms (browser layout/raster unmeasured)`);
  } finally { view.close(); }
});
