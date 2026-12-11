// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { InputCard } from "../src/components/scene/cards/InputCard";
import { OutputCard } from "../src/components/scene/cards/OutputCard";
import { boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem } from "../src/lib/boardCanvasDraw";
import { boardMeasureSignature } from "../src/lib/boardDraw/registry";
import { createGpuMeasureItem, type GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";
import { outputPickGroup, resolvePortEdges } from "../src/lib/sceneEdges";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";
import { box, context, model, recorder } from "./boardDrawK4Fixture";

const output: SceneCard = { id: "o", kind: "output", x: 10, y: 20, text: "  배경 채널  " };
const input: SceneCard = { id: "i", kind: "input", x: 220, y: 20, channel: "o" };
const source: SceneCard = { id: "s", kind: "text", x: 0, y: 0, text: "배경" };
const edges: SceneEdge[] = [{ id: "so", from: "s", to: "o" }, { id: "ig", from: "i", to: "g" }];
const cards = [source, output, input, { id: "g", kind: "generation", x: 0, y: 0 } as SceneCard];
const ctx = () => { const c = context(cards, edges); c.resolvedEdges = resolvePortEdges(c.cardsById, edges); return c; };
const noop = () => {};

it.each(["text", "model", "reference"] as const)("%s 무리와 무선 소스를 원래 연결로 해석한다", kind => {
  const updated = cards.map(c => c.id === "s" ? { ...c, kind } : c);
  const c = context(updated, edges); c.resolvedEdges = []; // 풀어 둔 연결을 쓰면 source를 잃는 반례
  const tone = outputPickGroup("o", c.cardsById, edges);
  for (const card of [input, output]) {
    expect(buildBoardItem(card, box, c)).toMatchObject({ appearance: { tone, text: "배경 채널", placeholder: false } });
  }
});

it("이름 없는 채널·사라진 채널·소스 없음·순환을 DOM과 같은 글과 회색으로 표시한다", () => {
  const c = ctx();
  expect(buildBoardItem({ ...input, channel: "" }, box, c)).toMatchObject({ appearance: { text: "출력 선택", tone: "none" } });
  expect(buildBoardItem({ ...input, channel: "gone" }, box, c)).toMatchObject({ appearance: { text: "⚠ 미연결", tone: "none" } });
  expect(buildBoardItem({ ...output, text: "" }, box, c)).toMatchObject({ appearance: { text: "채널 이름", placeholder: true } });
  expect(buildBoardItem({ ...output, text: "" }, box, context(cards))).toMatchObject({ appearance: { text: "소스 연결", tone: "none" } });
  // 유효한 이름은 소스가 끊겨도 남는다. 경고를 덮어 쓰지 않는다.
  expect(buildBoardItem(input, box, context(cards))).toMatchObject({ appearance: { text: "배경 채널", tone: "none", placeholder: false } });
  const unnamed = cards.map(c => c.id === "o" ? { ...c, text: "" } : c);
  expect(buildBoardItem(input, box, context(unnamed, edges))).toMatchObject({ appearance: { text: "⚠ 미연결", tone: "text" } });
  expect(buildBoardItem(input, box, context(cards, [{ id: "loop", from: "i", to: "o" }]))).toMatchObject({ appearance: { tone: "none" } });
  expect(buildBoardItem(input, box, { ...c, kinds: undefined })).toBeNull();
});

it.each([input, output])("$kind는 실제 DOM 본문으로 자동 높이를 재고 편집 도구·저장 콜백을 만들지 않는다", card => {
  const c = ctx(), change = vi.fn();
  const measureContext: GpuMeasureContext = { build: c, widthOf: () => 150, legacySig: () => "", legacyNode: () => null,
    kindSig: card => boardMeasureSignature(card, c) };
  const request = createGpuMeasureItem(card, measureContext)!;
  expect(request).toMatchObject({ className: "scene-card-" + card.kind, width: 150 });
  const node = card.kind === "input"
    ? createElement(InputCard, { card, sel: false, cards, cardsById: c.cardsById, edges, setNodeChannel: change, onOutPortDown: noop })
    : createElement(OutputCard, { card, sel: false, cardsById: c.cardsById, edges, setNodeText: change, flushPending: change });
  const dom = document.createElement("div"), measurement = document.createElement("div");
  dom.innerHTML = renderToStaticMarkup(node); measurement.innerHTML = renderToStaticMarkup(request.node);
  expect(measurement.firstElementChild?.outerHTML).toBe(dom.querySelector(".scene-card-inner")?.outerHTML);
  expect(measurement.querySelector("input, select, button, .scene-port")).toBeNull();
  Object.defineProperty(measurement.querySelector(".scene-card-hd"), "offsetHeight", { value: 23 });
  Object.defineProperty(measurement.querySelector(".scene-portnode-val"), "offsetWidth", { value: 92 });
  expect(request.readExtra!(measurement)).toEqual({ headerHeight: 23, chipWidth: 92 });
  expect(change).not.toHaveBeenCalled();
});

it("머리 높이·칩 폭 측정값으로 그리고 측정값·표시 값만 열쇠에 넣는다", () => {
  const c = ctx(); c.measurement = () => ({ w: 150, h: 59, extra: { headerHeight: 23, chipWidth: 92 } });
  const item = buildBoardItem(input, { ...box, h: 59 }, c)!, draw = recorder();
  expect(boardItemSources(item)).toEqual([]);
  drawBoardItem(draw.g, item, () => null);
  expect(draw.texts()).toEqual(["I", "N", "P", "U", "T", "배경 채널"]);
  expect(draw.calls).toContainEqual(["fillRect", 2, 2, 146, 23]);
  expect(draw.calls).toContainEqual(["roundRect", 48.5, 31.5, 91, 19, 8]);
  expect(draw.calls).toContainEqual(["fillText", "배경 채널", 58, 41]);
  const key = model(input, c).requests[0].key;
  expect(model({ ...input, x: 700, y: 800 }, c).requests[0].key).toBe(key);
  const copied = { ...input, id: "copy" };
  expect(model(copied, { ...c, cardsById: new Map(c.cardsById).set(copied.id, copied), kinds: { ...c.kinds!, cards: [...cards, copied] } }).requests[0].key).toBe(key);
  expect(model(input, { ...c, measurement: () => ({ w: 150, h: 59, extra: { headerHeight: 20, chipWidth: 80 } }) }).requests[0].key).not.toBe(key);
  expect(model({ ...input, channel: "gone" }, c).requests[0].key).not.toBe(key);
  expect(model(input, { ...c, cardsById: new Map(c.cardsById).set("o", { ...output, text: "새 이름" }) }).requests[0].key).not.toBe(key);
  expect(boardMeasureSignature({ ...input, x: 800 }, c)).toBe(boardMeasureSignature(input, c));
  expect(boardMeasureSignature({ ...input, channel: "gone" }, c)).not.toBe(boardMeasureSignature(input, c));
});

it.each([input, output])("$kind의 포트는 흐름 방향 가운데 한 개, 머리 줄은 안쪽, hover는 투명 덧판", card => {
  const gpu = model(card, ctx(), 150, 59);
  expect(gpu.undrawable).toEqual([]);
  expect(gpu.cards[0]).toMatchObject({ transparentBody: false, radius: 14, hitShape: { kind: "rect" } });
  expect(gpu.rects).toHaveLength(1);
  expect([gpu.rects[0].x + 8, gpu.rects[0].y + 8]).toEqual([card.x + (card.kind === "input" ? 174 : -24), card.y + 29.5]);
  expect(gpu.requests.map(r => r.id)).toEqual([card.id]);
  expect(boardHasReadBody(card.kind)).toBe(false);
});
