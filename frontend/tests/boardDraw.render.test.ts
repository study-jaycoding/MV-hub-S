import { expect, it } from "vitest";
import { boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem } from "../src/lib/boardCanvasDraw";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";
import type { Generation } from "../src/types";
import { box, context, model, recorder } from "./boardDrawK4Fixture";
import { scene } from "./boardDrawFixture";
import { buildHitIndex, hitTop } from "../src/features/canvas/gpu/gpuHit";

const card: SceneCard = { id: "r", kind: "render", x: 20, y: 30, unchecked: ["b"] };
const a: SceneCard = { id: "a", kind: "generation", x: 90, y: 80, genId: "a1", genIds: ["a1", "a2", "a3"] };
const b: SceneCard = { id: "b", kind: "generation", x: 10, y: 10 };
const edges: SceneEdge[] = [{ id: "ea", from: "a", to: "r", order: 0 }, { id: "eb", from: "b", to: "r", order: 1 }];
const genData = { a1: { id: "a1", assets: [{ type: "image", file_path: "/a.png" }] }, a2: { id: "a2", assets: [], deleted: true } } as unknown as Record<string, Generation>;
const ctx = () => context([card, a, b], edges, { genData, genMissing: id => id === "a3", disabled: id => id === "a1" });

it("선택한 Render의 아래 막대·입력 종류 수를 그리되 행별 결과 수는 밖으로 옮기지 않는다", () => {
  const comfy: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0 };
  const c = context([card, a, { ...b, genId: "b1" }, comfy], [...edges, { id: "ec", from: "comfy", to: "r" }],
    { genData: { ...genData, b1: { id: "b1", assets: [{ type: "video", file_path: "/b.mp4" }] } as Generation } });
  c.kinds!.render.showRenderBar = true;
  const gpu = model({ ...card, batchCount: 3 }, c), bar = gpu.quads.find(q => q.id === "render-bar:r")!;
  expect(bar.y + 36).toBe(card.y + box.h + 8); expect(bar.x + bar.w / 2).toBe(card.x + box.w / 2);
  const hit = buildHitIndex(gpu.cards);
  expect(hitTop(hit, bar.x + 37, bar.y + 40)?.id).toBe(card.id);
  expect(hitTop(hit, bar.x + bar.w - 37, bar.y + 60)?.id).toBe(card.id);
  expect(hitTop(hit, bar.x + 2, bar.y + 40)).toBeNull(); // 그림자 여백은 단추가 아니다.
  const paint = recorder(); gpu.requests.find(r => r.id === bar.id)!.draw(paint.g as CanvasRenderingContext2D, () => null);
  expect(paint.texts()).toEqual(["3", "Render ▶ 2"]); // 체크된 생성 하나 + 결과 없는 Comfy 하나
  expect(paint.calls).toContainEqual(["shadowBlur", 18]);
  const counts = recorder(); gpu.requests.find(r => r.id === "inputs:r")!.draw(counts.g as CanvasRenderingContext2D, () => null);
  expect(counts.texts()).toEqual(["1", "/", "1"]); // 체크 해제한 영상도 입력 수에는 포함
  expect(gpu.requests.some(r => r.id === "multi:r")).toBe(false);
  expect(scene(card, c, box, false).requests.some(r => r.id === bar.id)).toBe(false);
  c.kinds!.render.showRenderBar = false;
  expect(model(card, c).requests.some(r => r.id === bar.id)).toBe(false);
});

it("RenderCard와 같은 연결 순서·체크·휴지통 제외 결과 수·썸네일을 그린다", () => {
  const c = ctx(); c.kinds!.render.rowSelection = { listId: "r", cids: new Set(["a"]) }; c.kinds!.render.reorderFrom = "b";
  const item = buildBoardItem(card, box, c)!;
  expect(item).toMatchObject({ kind: "registered", appearance: { rows: [
    { count: 1, checked: true, off: true, selected: true, reordering: false },
    { count: 0, checked: false, off: false, selected: false, reordering: true },
  ] } });
  expect(boardItemSources(item)).toHaveLength(1);
  const draw = recorder(); drawBoardItem(draw.g, item, () => ({ width: 100, height: 50 }) as CanvasImageSource);
  expect(draw.texts()).toEqual(["▤ 1", "빈 카드"]);
  expect(draw.calls).toContainEqual(["globalAlpha", 0.5]);
  expect(draw.calls).toContainEqual(["globalAlpha", 0.4]);
  expect(draw.calls).toContainEqual(["filter", "grayscale(1)"]);
  expect(draw.calls.filter(c => c[0] === "drawImage")).toHaveLength(1);
  expect(draw.calls).toContainEqual(["lineTo", 27, 29]); // 체크 표시
});

it("빈 연결·결과 없는 Comfy·저장한 Comfy를 DOM과 같은 갈래로 표시한다", () => {
  const empty = recorder(); drawBoardItem(empty.g, buildBoardItem(card, box, context([card]))!, () => null);
  expect(empty.texts()).toEqual(["생성 노드 연결"]);
  const comfy: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0 };
  const c = context([card, comfy], [{ id: "e", from: "c", to: "r" }]);
  expect(buildBoardItem(card, box, c)).toMatchObject({ appearance: { rows: [] } });
  comfy.genId = "a1"; c.genData = genData;
  expect(buildBoardItem(card, box, c)).toMatchObject({ appearance: { rows: [{ count: 1 }] } });
});

it("표시 값·연결 순서는 열쇠를 바꾸고 위치·카드 id는 바꾸지 않는다", () => {
  const c = ctx(), key = model(card, c).requests[0].key;
  expect(model({ ...card, x: 500, y: 900 }, c).requests[0].key).toBe(key);
  const copy = { ...card, id: "copy" };
  expect(model(copy, context([copy, a, b], edges.map(e => ({ ...e, to: "copy" })), { genData, genMissing: c.genMissing, disabled: c.disabled })).requests[0].key).toBe(key);
  expect(model({ ...card, unchecked: [] }, c).requests[0].key).not.toBe(key);
  expect(model(card, { ...c, genMissing: () => false }).requests[0].key).not.toBe(key);
  expect(model(card, { ...c, disabled: () => false }).requests[0].key).not.toBe(key);
  expect(model(card, { ...c, resolvedEdges: edges.map(e => ({ ...e, order: 1 - e.order! })) }).requests[0].key).not.toBe(key);
  c.kinds!.render.rowSelection = { listId: "r", cids: new Set(["b"]) };
  expect(model(card, c).requests[0].key).not.toBe(key);
  c.kinds!.render.rowSelection = { listId: "", cids: new Set() }; c.kinds!.render.reorderFrom = "a";
  expect(model(card, c).requests[0].key).not.toBe(key);
});

it("GPU 지원·몸통·이름표·양쪽 가운데 포트와 투명 hover 계약을 연결한다", () => {
  const gpu = model(card, ctx());
  expect(gpu.undrawable).toEqual([]);
  expect(gpu.cards[0]).toMatchObject({ transparentBody: false, radius: 12, hitShape: { kind: "rect" } });
  expect(gpu.rects.map(r => [r.x + 8, r.y + 8])).toEqual([[-4, 95], [194, 95]]);
  expect(gpu.requests.some(r => r.id === "label:r")).toBe(true);
  expect(gpu.requests.some(r => r.id === "multi:r")).toBe(false); // 결과 수는 각 줄에만
  expect(boardHasReadBody("render")).toBe(false);
});

it("카드 밖 줄은 굽지 않고 큰 썸네일은 정사각형 안에 잘라 그린다", () => {
  const c = ctx(), draw = recorder();
  drawBoardItem(draw.g, buildBoardItem(card, { ...box, h: 40 }, c)!, () => ({ width: 100, height: 50 }) as CanvasImageSource);
  expect(draw.texts()).toEqual(["▤ 1"]);
  expect(draw.calls.find(c => c[0] === "drawImage")?.slice(-2)).toEqual([48, 24]);
});

it("작은 카드의 행은 CSS처럼 24px까지 줄어들고 행 간격은 3px를 지킨다", () => {
  const draw = recorder();
  drawBoardItem(draw.g, buildBoardItem(card, { ...box, h: 71 }, ctx())!, () => null);
  const labels = draw.calls.filter(c => c[0] === "fillText");
  expect(labels.map(c => c[3])).toEqual([22, 49]);
});
