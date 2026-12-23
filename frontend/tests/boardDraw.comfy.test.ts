import { afterEach, expect, it, vi } from "vitest";
import { BOARD_KINDS, boardHasReadBody, boardItemSources, boardRequiresDom, buildBoardItem, drawBoardItem, type BoardBuildContext, type Ctx2D } from "../src/lib/boardCanvasDraw";
import { boardMeasureSignature } from "../src/lib/boardDraw/registry";
import type { BoardKindContext, RegisteredBoardItem } from "../src/lib/boardDraw/types";
import type { ComfyLayout } from "../src/lib/boardDraw/comfy";
import { comfyInputPorts, comfyPortDelta } from "../src/lib/sceneEdges";
import { comfyMiniGraph } from "../src/lib/comfyCardVisuals";
import { parseComfyWorkflow } from "../src/lib/comfyWorkflow";
import * as workflow from "../src/lib/comfyWorkflow";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import type { SceneCard } from "../src/lib/scenes";
import type { Generation } from "../src/types";
import { v3Fixture } from "./comfyDynamicFixture";

const content = JSON.stringify({ "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } });

it("대기 미니 그래프는 내용이 같으면 그리기·측정 지문 사이에서도 다시 해석하지 않는다", () => {
  const parse = vi.spyOn(workflow, "parseComfyWorkflow");
  for (const content of ['{"unique":{"class_type":"SaveImage","inputs":{}}}', '{"review_empty":true}']) {
    const c = { ...card, comfyCfg: { content } };
    const before = parse.mock.calls.length;
    build(c);
    const afterFirst = parse.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(before);
    boardMeasureSignature(c, context()); build({ ...c, x: 900 });
    expect(parse).toHaveBeenCalledTimes(afterFirst);
  }
  parse.mockRestore();
});
const card: SceneCard = { id: "c", kind: "comfy", x: 40, y: 50, w: 200, h: 180, comfyCfg: { content, name: "workflow" } };
type ComfyState = ReturnType<BoardKindContext["comfy"]>;
const context = (state: Partial<ComfyState> = {}): BoardBuildContext => ({
  workspaceId: "ws", fill: false, cardsById: new Map([[card.id, card]]), resolvedEdges: [], genData: {},
  filters: { typeFilter: "all", sharedOnly: false, commentOnly: false, finalOnly: false }, folderSel: null,
  modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true, disabled: () => false,
  hideFailed: false, lastViewedCardId: null, logo: "/logo.svg", refStatus: () => undefined, refHeldTitle: () => undefined,
  kinds: { sceneId: "s", cards: [card], edges: [], refParents: {}, translate: s => s,
    page: () => ({ page: undefined, childCount: 0, nodeCount: 0, generationCount: 0, preview: null }), view: () => ({ clips: [], texts: [], inputTexts: [] }),
    render: { rowSelection: { listId: "", cids: new Set() }, reorderFrom: null, showRenderBar: false },
    comfy: c => ({ card: c, displayCard: c, runtimeRunning: undefined, runningStore: false, runningLocal: false,
      loadingWorkflow: false, metadata: {}, choices: new Map(), notice: "", ...state }) },
});
const box = { id: card.id, x: card.x, y: card.y, w: card.w!, h: card.h! };
const build = (c = card, ctx = context()) => buildBoardItem(c, { ...box, id: c.id, x: c.x, y: c.y }, ctx) as RegisteredBoardItem;
const input = (c = card, ctx = context()): GpuSceneInput => ({ cards: [{ card: c, w: 200, h: 180 }], build: ctx,
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([c.id]), glow: new Set(), offServer: new Set(), listKind: () => null, lines: [], dots: [], groups: [],
  variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "Image" });
const canvas = () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const methods = ["save", "restore", "translate", "scale", "beginPath", "rect", "roundRect", "clip", "fill", "stroke", "fillRect", "fillText", "drawImage",
    "moveTo", "lineTo", "arcTo", "arc", "ellipse", "closePath", "setLineDash", "bezierCurveTo", "quadraticCurveTo"];
  const g = Object.fromEntries(methods.map(name => [name, (...args: unknown[]) => calls.push([name, ...args])])) as unknown as Ctx2D;
  g.measureText = value => ({ width: value.length * 6 }) as TextMetrics;
  (g as CanvasRenderingContext2D).createLinearGradient = () => ({ addColorStop: vi.fn() }) as unknown as CanvasGradient;
  vi.stubGlobal("Path2D", class { constructor(public path: string) {} });
  return { g, calls };
};
afterEach(() => vi.unstubAllGlobals());

it("미설정·대기·완료·실패가 모두 지원되고 이름표·입력/출력·불투명 몸통·사각 판정을 쓴다", () => {
  for (const cfg of [undefined, { content }, { content, status: "done" as const }, { content, status: "failed" as const, error: "원인" }]) {
    const c = { ...card, comfyCfg: cfg }, item = build(c), model = buildGpuScene(input(c));
    expect(model.undrawable).toEqual([]);
    expect(item.rules).toMatchObject({ transparentBody: false, border: "default", radius: 12, hitShape: { kind: "rect" },
      label: { w: 28, h: 26 }, ports: [{ side: "in", dy: 0 }, { side: "in", key: "$set", dy: 26 }, { side: "out" }] });
    expect(model.requests.some(r => r.id === "label:c")).toBe(true);
  }
  expect(boardHasReadBody("comfy")).toBe(false);
});

it("빈 Comfy 는 잰 값과 무관하게 로고를 제 크기·로고 색으로 그린다", () => {
  const c = { ...card, comfyCfg: undefined }, { g, calls } = canvas();
  const ctx = { ...context(), measurement: () => ({ w: 200, h: 180, extra: { comfy: { texts: [], failTexts: [], previews: [], empty: { x: 0, y: 90, w: 138, h: 0 } } } }) } as unknown as BoardBuildContext;
  drawBoardItem(g, build(c, ctx), () => ({ width: 278, height: 78 }) as HTMLImageElement);
  const [, , , , w, h] = calls.find(([name]) => name === "drawImage")! as [string, unknown, number, number, number, number];
  expect(w).toBeCloseTo(137.76); // (200 - 32) * 82%
  expect(h).toBeCloseTo(137.76 * 78 / 278);
  expect(g.filter).toBeUndefined(); // 회색은 올렸을 때(실제 카드)만
});

it("실행 판정은 runtime 우선, 없으면 store·local·status 합집합이며 읽기 덮개는 별도다", () => {
  for (const runtimeRunning of [undefined, false, true]) for (const runningStore of [false, true]) for (const runningLocal of [false, true])
    for (const status of ["idle", "running", "done", "failed"] as const) for (const loadingWorkflow of [false, true]) {
      const c = { ...card, comfyCfg: { content, status } }, ctx = context({ runtimeRunning, runningStore, runningLocal, loadingWorkflow });
      expect(boardRequiresDom(c, ctx)).toBe(loadingWorkflow || (runtimeRunning ?? (runningStore || runningLocal || status === "running")));
    }
  expect(boardRequiresDom(card, context({ card: { ...card, comfyCfg: { content, status: "running" } } }))).toBe(true);
});

it("미설정은 흐린 로고, 대기는 DOM과 같은 미니 배치, 완료는 결과만, 실패는 원인과 상세 정보", () => {
  const { g, calls } = canvas(), image = { width: 278, height: 78 } as CanvasImageSource;
  drawBoardItem(g, build({ ...card, comfyCfg: undefined }), () => image);
  expect(calls.some(([name]) => name === "drawImage")).toBe(true);
  calls.length = 0;
  drawBoardItem(g, build(), () => null);
  const mini = comfyMiniGraph(parseComfyWorkflow(content))!;
  expect(calls.filter(([name, path]) => name === "stroke" && path)).toHaveLength(mini.links.length + mini.tails.length);
  expect(calls.some(([name, value]) => name === "fillText" && value === "대기")).toBe(false);
  calls.length = 0;
  drawBoardItem(g, build({ ...card, comfyCfg: { content, status: "done", outputs: [{ kind: "text", text: "완성 글" }, { kind: "image", url: "/result.png" }] } }), () => image);
  expect(calls.some(([name, value]) => name === "fillText" && value === "완성 글")).toBe(true);
  expect(calls.some(([name, value]) => name === "fillText" && ["완료", "대기"].includes(value as string))).toBe(false);
  calls.length = 0;
  drawBoardItem(g, build({ ...card, comfyCfg: { content, status: "failed", error: "\n 원인 첫 줄 \n둘째 줄" } }), () => null);
  expect(calls.filter(([name]) => name === "fillText").map(([, value]) => value)).toEqual(["⚠", "실패", "원인 첫 줄", "상세 정보"]);
});

it("키별 포트 자리·비활성 색은 표시 카드와 최신 메타데이터를 따른다", () => {
  const f = v3Fixture(), ctx = context({ metadata: f.metadata });
  const ports = comfyInputPorts(f.card.comfyCfg, f.metadata), item = build(f.card, ctx);
  expect(item.rules.ports).toEqual([...ports.map(p => ({ side: "in", key: p.key, enabled: p.enabled,
    dy: comfyPortDelta(f.card, p.key, f.metadata), color: { ref: "#7fa9ff", text: "#b57aff", set: "#e8c341" }[p.lane] })),
    expect.objectContaining({ side: "out" })]);
  const display = { ...f.card, comfyCfg: { ...f.card.comfyCfg, inputRoles: {} } };
  expect(build(f.card, context({ metadata: f.metadata, displayCard: display })).appearance).not.toEqual(item.appearance);
});

it("모습 열쇠는 이동·카드 id에 같고 투영 결과·값·선택지·알림·측정·상태에 바뀐다", () => {
  const key = (c = card, ctx = context()) => buildGpuScene(input(c, ctx)).requests[0].key;
  expect(key({ ...card, id: "copy", x: 900, y: -800 })).toBe(key());
  for (const cfg of [{ status: "done" as const }, { outputs: [{ kind: "text" as const, text: "새 결과" }] }, { paramValues: { seed: 3 } }])
    expect(key({ ...card, comfyCfg: { ...card.comfyCfg, ...cfg } })).not.toBe(key());
  for (const ctx of [context({ notice: "이전 노드 정보" }), context({ choices: new Map([["model", ["새 선택지"]]]) }),
    context({ card: { ...card, comfyCfg: { content, status: "done", output: { kind: "image", url: "/new.png" } } } }),
    { ...context(), measurement: () => ({ w: 200, h: 180, extra: { comfy: { texts: [], failTexts: [], previews: [], mini: { x: 10, y: 8, w: 180, h: 164 } } } }) }])
    expect(key(card, ctx)).not.toBe(key());
  expect(boardMeasureSignature({ ...card, id: "copy", x: 900 }, context())).toBe(boardMeasureSignature(card, context()));
});

it("측정한 글 줄·실패 높이와 좌표를 그대로 그린다", () => {
  const layout: ComfyLayout = { texts: [{ box: { x: 10, y: 8, w: 180, h: 45 }, lines: [{ text: "측정한 줄", x: 19, y: 15, h: 13 }], font: "400 11px Arial", color: "#123456" }],
    previews: [], fail: { x: 10, y: 59, w: 180, h: 113 }, failTexts: [{ box: { x: 20, y: 100, w: 160, h: 20 },
      lines: [{ text: "측정한 원인", x: 50, y: 102, h: 14 }], font: "600 10.5px Arial", color: "#f2b3b3" }] };
  const c = { ...card, comfyCfg: { content, status: "failed" as const, error: "원인", outputs: [{ kind: "text" as const, text: "원문" }] } };
  const { g, calls } = canvas();
  drawBoardItem(g, build(c, { ...context(), measurement: () => ({ w: 200, h: 180, extra: { comfy: layout } }) }), () => null);
  expect(calls).toContainEqual(["fillText", "측정한 줄", 19, 21.5]);
  expect(calls).toContainEqual(["fillText", "측정한 원인", 50, 109]);
  expect(calls).toContainEqual(["roundRect", 10, 59, 180, 113, 9]);
});

it("실행 뒤 투영한 대표 결과·그림 갱신으로 다시 굽고 휴지통을 뺀 결과 수를 보인다", () => {
  const c = { ...card, genId: "g", genIds: ["g", "gone"], comfyCfg: { content, status: "done" as const } };
  const gen = { id: "g", status: "done", is_mine: true, assets: [{ type: "image", file_path: "/first.png" }] } as Generation;
  const ctx = { ...context(), genData: { g: gen }, genMissing: (id: string) => id === "gone" };
  const first = build(c, ctx);
  expect(first.rules.resultCount).toBe(1);
  expect(buildGpuScene(input(c, ctx)).requests.some(r => r.id === "multi:c")).toBe(true);
  const next = build(c, { ...ctx, genData: { g: { ...gen, color: "#ff0000", assets: [{ ...gen.assets[0], file_path: "/second.png" }] } } });
  expect(next.appearance).not.toEqual(first.appearance);
  expect(boardItemSources(next)).not.toEqual(boardItemSources(first));
  expect(boardRequiresDom(c, context())).toBe(false);
});
