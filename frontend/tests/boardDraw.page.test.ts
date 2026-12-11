import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem } from "../src/lib/boardCanvasDraw";
import { buildSceneNodePreview } from "../src/lib/sceneKeep";
import type { Scene, SceneCard } from "../src/lib/scenes";
import { box, context, recorder, scene } from "./boardDrawFixture";

const card: SceneCard = { id: "page", kind: "page", x: 40, y: 50 };
const child = { id: "child", name: "제작 페이지", cards: [{ id: "t", kind: "text", x: 0, y: 0 }, { id: "g", kind: "generation", x: 300, y: 100 }],
  edges: [{ from: "t", to: "g" }] } as Scene;
const data = { page: child, childCount: 2, nodeCount: 2, generationCount: 1, preview: buildSceneNodePreview(child.cards, child.edges) };
const ctx = () => context({ page: () => data });
beforeEach(() => vi.stubGlobal("Path2D", class { constructor(public path: string) {} }));
afterEach(() => vi.unstubAllGlobals());

it("페이지 이름·노드/생성/자식 수와 DOM에서 공급한 미리보기 경로를 그린다", () => {
  const item = buildBoardItem(card, box, ctx())!, r = recorder(); drawBoardItem(r.g, item, () => null);
  expect(boardItemSources(item)).toEqual([]);
  expect(r.texts()).toEqual(["제작 페이지", "2", "1", "2"]);
  expect(r.calls).toContainEqual(["stroke", expect.objectContaining({ path: data.preview!.links })]);
  for (const [, path] of data.preview!.boxes) expect(r.calls).toContainEqual(["fill", expect.objectContaining({ path })]);
  expect(r.calls).toContainEqual(["roundRect", 2, 2, 256, 116, [14, 14, 0, 0]]);
});

it("빈 페이지 안내·0 통계를 그리고 자식이 없으면 자식 수는 숨긴다", () => {
  const r = recorder(), c = context({ page: () => ({ ...data, page: { ...child, cards: [], edges: [] }, preview: null, nodeCount: 0, generationCount: 0, childCount: 0 }) });
  drawBoardItem(r.g, buildBoardItem(card, box, c)!, () => null);
  expect(r.texts()).toEqual(["더블클릭해 들어가기", "제작 페이지", "0", "0"]);
});

it("없는 페이지는 번역된 안내 세 줄과 점선 테두리, 통계·이름·미리보기 없음", () => {
  const c = context({ translate: t => `번역:${t}` }), r = recorder();
  drawBoardItem(r.g, buildBoardItem(card, box, c)!, () => null);
  expect(r.texts()).toEqual(["번역:페이지를 찾을 수 없습니다", "번역:지워졌거나 아직 받지 못했어요", "번역:이 카드는 지워도 됩니다"]);
  expect(r.calls).toContainEqual(["setLineDash", [6, 4]]);
});

it("긴 이름은 말줄임표 없이 끝을 흐리며 주어진 카드 높이에 맞춰 footer를 옮긴다", () => {
  const c = context({ page: () => ({ ...data, page: { ...child, name: "아주 긴 페이지 이름".repeat(10) } }) }), r = recorder();
  drawBoardItem(r.g, buildBoardItem(card, { ...box, h: 240 }, c)!, () => null);
  expect(r.calls.filter(c => c[0] === "globalAlpha" && Number(c[1]) < 1)).toHaveLength(26);
  expect(r.texts().some(t => String(t).includes("…"))).toBe(false);
  expect(r.calls).toContainEqual(["roundRect", 2, 2, 256, 176, [14, 14, 0, 0]]);
});

it("모습 열쇠는 이름·각 통계·미리보기·번역·크기를 포함하고 바깥 위치·식별자는 뺀다", () => {
  const key = scene(card, ctx()).requests[0].key;
  expect(scene({ ...card, id: "copy", x: 900, y: 100 }, ctx()).requests[0].key).toBe(key);
  for (const change of [{ page: { ...child, name: "새 이름" } }, { nodeCount: 8 }, { childCount: 3 }, { generationCount: 9 }, { preview: null }, { page: undefined }]) {
    expect(scene(card, context({ page: () => ({ ...data, ...change }) })).requests[0].key).not.toBe(key);
  }
  expect(scene(card, context({ page: () => data, translate: t => `en:${t}` })).requests[0].key).not.toBe(key);
  expect(scene(card, ctx(), { ...box, w: 300 }).requests[0].key).not.toBe(key);
});

it("미지원에서 빠지고 포트 없는 16px 둥근 몸통과 겹친 장+Page 이름표를 등록한다", () => {
  const model = scene(card, ctx());
  expect(model.undrawable).toEqual([]); expect(model.rects).toEqual([]);
  expect(model.cards[0]).toMatchObject({ radius: 16, transparentBody: false, hitShape: { kind: "rect" } });
  const label = model.requests.find(r => r.id === "label:page")!, r = recorder();
  label.draw(r.g as CanvasRenderingContext2D, () => null);
  expect(r.texts()).toEqual(["Page"]);
  expect(r.calls).toContainEqual(["stroke", expect.objectContaining({ path: "M8 3h12v15H8zM4 7v14h12" })]);
  expect(boardHasReadBody("page")).toBe(false);
  expect(buildBoardItem(card, box, { ...context(), kinds: undefined })).toBeNull();
});

it("페이지 종류를 먼저 불러와도 등록 함수의 초기화 순환이 없다", async () => {
  vi.resetModules();
  const { page } = await import("../src/lib/boardDraw/page");
  const { boardKind } = await import("../src/lib/boardDraw/registry");
  expect(boardKind("page")).toBe(page);
});

it("Page 이름표는 미선택 때도 남고 축소 하한은 DOM과 같은 0.75배다", () => {
  const model = scene(card, ctx(), box, false);
  expect(model.quads.find(q => q.id === "label:page")).toMatchObject({ minScreenScale: .75, x: card.x, y: card.y - 34 });
  expect(model.requests.find(q => q.id === "label:page")).toMatchObject({ minScreenScale: .75 });
});
