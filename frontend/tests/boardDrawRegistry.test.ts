import { afterEach, expect, it, vi } from "vitest";
import { BOARD_KINDS, boardItemSources, buildBoardItem, drawBoardItem, boardRequiresDom, boardHasReadBody, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { defineBoardKind, registerBoardKind, boardMeasureSignature } from "../src/lib/boardDraw/registry";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { createGpuMeasureItem, gpuMeasureSignature, registerGpuMeasure, type GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";
import { gpuModeReducer, initialGpuMode } from "../src/features/canvas/gpu/gpuMode";
import type { SceneCard } from "../src/lib/scenes";

const probeKind = "probe-kind" as SceneCard["kind"];
const dispose: Array<() => void> = [];
afterEach(() => { dispose.splice(0).reverse().forEach(off => off()); });
const context: BoardBuildContext = {
  workspaceId: "ws", fill: true, cardsById: new Map(), resolvedEdges: [], genData: {},
  filters: {} as BoardBuildContext["filters"], folderSel: null, modelBlocked: () => false,
  waiting: () => false, genMissing: () => false, genKnown: () => true, disabled: () => false,
  hideFailed: false, lastViewedCardId: null, logo: "/logo.svg", refStatus: () => undefined, refHeldTitle: () => undefined,
};
const card: SceneCard = { id: "fake", kind: probeKind, x: 40, y: 60, text: "first" };
const box = { id: card.id, x: card.x, y: card.y, w: 200, h: 100 };
const draw = vi.fn();
const fake = defineBoardKind({
  kind: probeKind,
  build: (card, _box, ctx) => card.text === "invalid" ? null : { text: card.text, rows: ctx.measurement?.(card)?.extra?.rowHeights },
  draw,
  sources: data => [`/${data.text}.png`],
  appearance: data => [data.text, data.rows],
  rules: () => ({ transparentBody: true, border: "none", ports: [], label: null, hitShape: { kind: "path", path: "M 0 0 L 10 20", width: 3, segments: [0, 0, 10, 20] } }),
  measurement: card => card.text || "",
  requiresDom: card => card.text === "running",
});
const input = (c = card, ctx = context): GpuSceneInput => ({
  cards: [{ card: c, w: box.w, h: box.h }], build: ctx,
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([c.id]), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image", linkedPorts: () => "",
});

it("종류 모듈을 등록부보다 먼저 가져와도 초기화 순환이 없다", async () => {
  vi.resetModules();
  const io = await import("../src/lib/boardDraw/io");
  expect(io.input.kind).toBe("input");
  expect(io.output.kind).toBe("output");
  vi.resetModules();
  expect((await import("../src/lib/boardDraw/render")).render.kind).toBe("render");
  vi.resetModules();
  const { comfy } = await import("../src/lib/boardDraw/comfy");
  expect((await import("../src/lib/boardDraw/registry")).boardKind("comfy")).toBe(comfy);
});

it("한 종류를 등록하면 지원·그리기·소스·열쇠·투명 몸통·판정 경로가 함께 연결된다", () => {
  expect(buildGpuScene(input()).undrawable).toEqual([card.id]);
  dispose.push(registerBoardKind(fake));
  expect(BOARD_KINDS.has(probeKind)).toBe(true);
  const item = buildBoardItem(card, box, context)!;
  expect(boardItemSources(item)).toEqual(["/first.png"]);
  const model = buildGpuScene(input());
  expect(model.undrawable).toEqual([]);
  expect(model.cards[0]).toMatchObject({ transparentBody: true, radius: 0, borderWidth: 0, border: [0, 0, 0, 0], hitShape: { kind: "path", width: 3 } });
  expect(model.rects).toEqual([]);
  expect(model.quads).toEqual([]);
  const g = {} as CanvasRenderingContext2D, image = () => null;
  model.requests[0].draw(g, image);
  expect(draw).toHaveBeenLastCalledWith(g, { text: "first", rows: undefined }, expect.objectContaining({ x: 0, y: 0, w: 200, h: 100 }), image);
  expect(buildGpuScene(input({ ...card, id: "copy", x: 500 })).requests[0].key).toBe(model.requests[0].key);
  expect(buildGpuScene(input({ ...card, text: "changed" })).requests[0].key).not.toBe(model.requests[0].key);
  expect(buildGpuScene(input(card, { ...context, measurement: () => ({ w: 200, h: 100, extra: { rowHeights: [30, 70] } }) })).requests[0].key).not.toBe(model.requests[0].key);
  expect(buildGpuScene({ ...input(), spot: { color: "#ff0000", hit: new Set([card.id]) } }).rects).toEqual([]);
  expect(buildGpuScene(input({ ...card, text: "invalid" })).undrawable).toEqual([card.id]);
  expect(buildGpuScene(input({ ...card, kind: "unsupported-kind" as SceneCard["kind"] })).undrawable).toEqual([card.id]);
  expect(boardHasReadBody(probeKind)).toBe(false);
  expect(boardHasReadBody("memo")).toBe(false);
  expect(boardHasReadBody("text")).toBe(true);
  expect(() => registerBoardKind(fake)).toThrow("이미 등록");
});

it("그리기 등록은 React 없이 두고 UI 등록 한 줄로 측정 지문과 행 높이를 연결한다", () => {
  dispose.push(registerBoardKind(fake));
  const ctx: GpuMeasureContext = { build: context, widthOf: () => 200, legacySig: () => "legacy", kindSig: card => boardMeasureSignature(card, context), legacyNode: () => null };
  expect(createGpuMeasureItem(card, ctx)).toBeNull();
  dispose.push(registerGpuMeasure({ kind: probeKind, create: () => ({ className: "scene-card-memo", width: 200, node: null, readExtra: () => ({ rowHeights: [30, 70] }) }) }));
  const request = createGpuMeasureItem(card, ctx)!;
  expect(request).toMatchObject({ id: card.id, sig: gpuMeasureSignature(card, ctx), width: 200 });
  expect(request.readExtra?.({} as HTMLDivElement)).toEqual({ rowHeights: [30, 70] });
  expect(gpuMeasureSignature({ ...card, text: "changed" }, ctx)).not.toBe(request.sig);
  expect(gpuMeasureSignature(card, { ...ctx, widthOf: () => 400 })).not.toBe(request.sig);
});

it("등록 종류의 포트 방향·어긋남·색·이름표를 따른다", () => {
  dispose.push(registerBoardKind(defineBoardKind({
    kind: probeKind, build: () => true, draw: () => {}, sources: () => [], appearance: () => true,
    rules: () => ({ color: "#123456", radius: 4, label: "Input", ports: [
      { side: "in", key: "text", dy: -10, color: "#ff0000", label: "Text" },
      { side: "out", enabled: false },
    ] }),
  })));
  const c = { ...card, kind: probeKind };
  const model = buildGpuScene(input(c));
  expect(model.cards[0].radius).toBe(4);
  expect(model.rects).toMatchObject([
    { x: 8, y: 92, border: [1, 0, 0, 1], owner: c.id },
    { x: 256, y: 102, owner: c.id },
  ]);
  expect(model.requests.map(r => r.id)).toEqual([c.id, `port:${c.id}:in:text`, `label:${c.id}`]);
  expect(buildGpuScene({ ...input(c), selected: new Set() }).rects).toEqual([]);
});

it("아이콘 이름표와 결과 수를 종류 파일에서 공급한다", () => {
  const paint = vi.fn();
  dispose.push(registerBoardKind(defineBoardKind({
    kind: probeKind, build: card => card.text, draw: () => {}, sources: () => [], appearance: text => text,
    rules: text => ({ ports: [], resultCount: 3, label: { w: 30, h: 26, appearance: text, sources: ["/comfy.svg"], draw: paint } }),
  })));
  const c = { ...card, kind: probeKind };
  const model = buildGpuScene(input(c)), label = model.requests.find(request => request.id === `label:${c.id}`)!;
  expect(label.sources).toEqual(["/comfy.svg"]);
  expect(model.quads.find(quad => quad.id === label.id)).toMatchObject({ x: 40, y: 26, w: 30, h: 26, owner: c.id });
  expect(model.requests.some(request => request.id === `multi:${c.id}`)).toBe(true);
  label.draw({} as CanvasRenderingContext2D, () => null);
  expect(paint).toHaveBeenCalledTimes(1);
  expect(buildGpuScene(input({ ...c, text: "changed" })).requests.find(request => request.id === label.id)?.key).not.toBe(label.key);
});

it("일시 DOM은 씬 차단 기록을 남기지 않고 입력·줌이 끝난 뒤 자동으로 GPU로 돌아온다", () => {
  dispose.push(registerBoardKind(fake));
  let state = gpuModeReducer(initialGpuMode(), { type: "scene", sceneId: "s", unsupported: false });
  state = gpuModeReducer(state, { type: "flag", enabled: true });
  state = gpuModeReducer(state, { type: "prepared", token: state.token });
  state = gpuModeReducer(state, { type: "probe", token: state.token, medianMs: 1 });
  expect(state.phase).toBe("gpu");
  const oldToken = state.token;
  state = gpuModeReducer(state, { type: "temporary-dom", sceneId: "s", required: boardRequiresDom({ ...card, text: "running" }, context) });
  expect(state).toMatchObject({ phase: "dom", reason: "temporary-dom" });
  expect(state.blockedScenes.size).toBe(0);
  state = gpuModeReducer(state, { type: "idle", idle: false });
  state = gpuModeReducer(state, { type: "temporary-dom", sceneId: "s", required: boardRequiresDom(card, context) });
  expect(state).toMatchObject({ phase: "dom", reason: "busy" });
  state = gpuModeReducer(state, { type: "idle", idle: true });
  expect(state.phase).toBe("preparing");
  expect(gpuModeReducer(state, { type: "prepared", token: oldToken })).toBe(state);
  state = gpuModeReducer(state, { type: "prepared", token: state.token });
  state = gpuModeReducer(state, { type: "probe", token: state.token, medianMs: 1 });
  expect(state.phase).toBe("gpu");
  expect(state.blockedScenes.size).toBe(0);
  expect(gpuModeReducer(state, { type: "temporary-dom", sceneId: "old", required: true })).toBe(state);
  state = gpuModeReducer(state, { type: "temporary-dom", sceneId: "s", required: true });
  state = gpuModeReducer(state, { type: "zoom", scale: 3, zooming: true, now: 0 });
  state = gpuModeReducer(state, { type: "temporary-dom", sceneId: "s", required: false });
  expect(state.phase).toBe("dom");
  state = gpuModeReducer(state, { type: "scene", sceneId: "next", unsupported: false });
  expect(state.temporaryDom).toBe(false);
});
