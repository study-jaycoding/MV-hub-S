import { afterEach, expect, it, vi } from "vitest";
import { BOARD_KINDS, boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { normalizeStrokeCard, strokeFromPoints, strokeGeometry } from "../src/lib/sceneStroke";
import type { SceneCard } from "../src/lib/scenes";

const context = {} as BoardBuildContext;
const card = strokeFromPoints("s", [10, 20, 30, 40, 80, 20], 6, "#ef4444")!;
const box = { id: card.id, x: 0, y: 0, w: card.w, h: card.h };
const input = (c: SceneCard = card): GpuSceneInput => ({
  cards: [{ card: c, w: card.w, h: card.h }], build: context,
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([c.id]), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "", linkedPorts: () => "",
});
afterEach(() => vi.unstubAllGlobals());

it.each([2, 6] as const)("DOM과 같은 경로·색·굵기 %s와 둥근 끝을 그리며 사각형을 칠하지 않는다", width => {
  const c = normalizeStrokeCard({ ...card, stroke: { ...card.stroke, width } });
  const calls: Array<[string, ...unknown[]]> = [];
  const state: Record<string, unknown> = {};
  const g = new Proxy(state, { get: (target, name: string) => target[name] ?? ((...args: unknown[]) => calls.push([name, ...args])),
    set: (target, name: string, value) => { target[name] = value; calls.push([name, value]); return true; } });
  vi.stubGlobal("Path2D", class { constructor(public path: string) {} });
  const item = buildBoardItem(c, box, context)!;
  drawBoardItem(g as never, item, () => null);
  expect(calls).toContainEqual(["stroke", expect.objectContaining({ path: strokeGeometry(c).path })]);
  expect(calls).toContainEqual(["strokeStyle", "#ef4444"]);
  expect(calls).toContainEqual(["lineWidth", width]);
  expect(calls).toContainEqual(["lineCap", "round"]);
  expect(calls).toContainEqual(["lineJoin", "round"]);
  expect(calls.some(([name]) => ["fill", "fillRect", "rect", "roundRect", "scale"].includes(name))).toBe(false);
  expect(boardItemSources(item)).toEqual([]);
});

it("선은 지원 종류이며 투명 몸통·경로 판정만 갖고 포트·이름표·테두리를 만들지 않는다", () => {
  const model = buildGpuScene(input());
  expect(model.undrawable).toEqual([]);
  expect(model.cards[0]).toMatchObject({ transparentBody: true, radius: 0, borderWidth: 0, border: [0, 0, 0, 0],
    hitShape: { kind: "path", path: strokeGeometry(card).path, width: 6 } });
  expect(model.rects).toEqual([]); expect(model.quads).toEqual([]);
  expect(model.requests).toHaveLength(1);
  expect(boardHasReadBody("stroke")).toBe(false);
  expect(buildGpuScene({ ...input(), spot: { color: "#ff0000", hit: new Set([card.id]) } }).rects).toEqual([]);
});

it("선 모습 열쇠는 위치·id·잠금에 안 바뀌고 경로·색·굵기에 바뀐다", () => {
  const key = (c: SceneCard) => buildGpuScene(input(c)).requests[0].key;
  expect(key({ ...card, id: "copy", x: 800, y: 900, locked: true })).toBe(key(card));
  expect(key({ ...card, color: "#22c55e" })).not.toBe(key(card));
  expect(key({ ...card, stroke: { ...card.stroke, width: 2 } })).not.toBe(key(card));
  expect(key({ ...card, stroke: { ...card.stroke, points: [3, 3, 20, 12] } })).not.toBe(key(card));
});

it("손상된 선은 DOM처럼 표시를 건너뛰고 원문을 고치지 않는다", () => {
  const broken = { ...card, stroke: { points: [NaN, 0], width: 2 as const } };
  expect(buildBoardItem(broken, box, context)).toBeNull();
  expect(buildGpuScene(input(broken)).undrawable).toEqual([card.id]);
  expect(broken.stroke.points[0]).toBeNaN();
});
