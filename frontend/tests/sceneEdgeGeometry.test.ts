// @vitest-environment jsdom
import { dynamicFixture } from "./comfyDynamicFixture";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import * as sceneEdges from "../src/lib/sceneEdges";
import { buildEdgeGeometry, buildWireTraceGeometry, edgeBoxOutside, edgeClassName, type EdgeGeometryInput, type EdgeLane } from "../src/lib/sceneEdges";
import type { SceneCard, SceneEdge, SceneEdgeRole } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { cacheComfyDisplayMetadata, comfyDisplayMetadataFor } from '../src/lib/comfyDisplayMetadata';
import { cacheComfyMetadata } from '../src/lib/comfyWorkflow';

it('H5 existing reference geometry is stable through incomplete inspection and recovers', () => {
  const f = dynamicFixture();
  f.card.w = 220; f.card.h = 160; f.ref.w = 100; f.ref.h = 100;
  cacheComfyDisplayMetadata(f.content, { node_metadata: f.metadata });
  const input = { ...inputFor([f.card, f.ref], f.edges), comfyMetadata: comfyDisplayMetadataFor };
  const before = buildEdgeGeometry(input);
  cacheComfyMetadata(f.content, { ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } });
  expect(buildEdgeGeometry(input)).toEqual(before);
  expect(buildEdgeGeometry(inputFor([f.card, f.ref], f.edges)).edges[0].invalid).toBe(true);
  cacheComfyMetadata(f.content, f.metadata);
  expect(buildEdgeGeometry(input)).toEqual(before);
  f.card.comfyCfg!.paramValues = { '7|model': 'other' };
  expect(buildEdgeGeometry(input).edges[0].invalid).toBe(true);
});

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));

const card = (id: string, kind: SceneCard["kind"], x: number, y: number, w = 152, h = 131): SceneCard => ({ id, kind, x, y, w, h });
const size = (c: SceneCard) => ({ w: c.w!, h: c.h! });

it.each([undefined, 1, 2] as const)("H1 v%s 높이 하한은 좌표 공식을 유지하고 SET 클릭 영역까지 포함한다", version => {
  const keys = Array.from({ length: 8 }, (_, i) => `1|text${i}`);
  const target: SceneCard = { ...card("c", "comfy", 0, 0), comfyCfg: { inputBindingVersion: version,
    content: JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: Object.fromEntries(keys.map(key => [key.split("|")[1], "file"])) } }),
    paramExposed: keys, params: keys.map(key => ({ key, label: key, type: "text", inputType: "STRING" })),
    ...(version === 2 ? { inputRoles: Object.fromEntries(keys.map(key => [key, "prompt" as const])) } : {}) } };
  target.h = sceneEdges.comfyMinCardHeight(target.comfyCfg);
  const ports = sceneEdges.comfyInputPorts(target.comfyCfg), count = version === undefined ? 2 : ports.length - 1;
  const delta = sceneEdges.comfyPortDelta(target, "$set");
  expect(delta).toBe(version === 2 ? (ports.length - 1) / 2 * 26 : (count - 1) / 2 * 26 + 26);
  expect(target.h / 2 + delta + 16.5).toBeLessThanOrEqual(target.h);
});
const laneDelta = (lane: EdgeLane, c: SceneCard) => {
  const slots: EdgeLane[] = c.kind === "generation" ? ["model", "ref", "text", "set"] : ["ref", "text"];
  const gap = Math.min(26, Math.max(8, (c.h! - 16) / (slots.length - 1)));
  const i = slots.indexOf(lane);
  return i < 0 ? 0 : (i - (slots.length - 1) / 2) * gap;
};
const laneOf = (role?: SceneEdgeRole): EdgeLane => role === "model" ? "model" : role === "text" ? "text" : role === "set" ? "set" : "ref";
const inputFor = (cards: SceneCard[], edges: SceneEdge[]): EdgeGeometryInput => {
  const inEdges = new Map<string, SceneEdge[]>(), outEdges = new Map<string, SceneEdge[]>(), inEdgesLaned = new Map<string, SceneEdge[]>();
  const add = (m: Map<string, SceneEdge[]>, key: string, e: SceneEdge) => m.set(key, [...m.get(key) ?? [], e]);
  for (const e of edges) {
    add(inEdges, e.to, e);
    add(outEdges, e.from, e);
    add(inEdgesLaned, e.to + ":" + laneOf(e.role), e);
  }
  return { cardsById: new Map(cards.map((c) => [c.id, c])), edges, cardSize: size, laneDelta,
    edgeRoles: new Map(edges.filter((e) => e.role).map((e) => [e.id, e.role!])), inEdges, outEdges, inEdgesLaned };
};

it("U18 3차: 상대 위아래를 넘겨도 포트 목록 순서는 선 기하에 영향이 없다", () => {
  const cards = [card("a", "text", 0, 0), card("b", "text", 0, 200), card("c", "generation", 600, 100)];
  const edges: SceneEdge[] = [{ id: "ac", from: "a", to: "c", role: "text" }, { id: "bc", from: "b", to: "c", role: "text" }, { id: "ab", from: "a", to: "b", role: "text" }];
  const input = { ...inputFor(cards, edges), cacheKey: {} };
  const before = buildEdgeGeometry(input);
  const moved = { ...input, cardsById: new Map(cards.map(c => [c.id, c.id === "a" ? { ...c, y: 400 } : c])) };
  const reverse = (map: Map<string, SceneEdge[]>) => new Map([...map].map(([id, list]) => [id, [...list].reverse()]));
  const fresh = buildEdgeGeometry({ ...moved, inEdges: reverse(input.inEdges), outEdges: reverse(input.outEdges), inEdgesLaned: reverse(input.inEdgesLaned) });
  expect(buildEdgeGeometry(moved, before)).toEqual(fresh);
});

it("inferred_set_edges_share_bundle_count", () => {
  const c: SceneCard = { ...card("c", "comfy", 400, 50, 180, 150), comfyCfg: { inputBindingVersion: 2, content: "{}", inputRoles: {} } };
  const sources = [card("s", "set", 0, 50), card("s2", "set", 0, 100)];
  const inferred: SceneEdge[] = sources.map(source => ({ id: source.id, from: source.id, to: "c" }));
  const explicit = inferred.map(edge => ({ ...edge, role: "set" as const }));
  const input = inputFor([...sources, c], inferred);
  input.edgeRoles = new Map(inferred.map(edge => [edge.id, "set" as const]));
  const actual = buildEdgeGeometry(input).edges;
  expect(actual).toEqual(buildEdgeGeometry(inputFor([...sources, c], explicit)).edges);
  expect(actual.map(edge => edge.m2)).toEqual([true, true]);
  expect(actual[0].y2).toBe(151); expect(actual[1].y2).toBe(151);
});

it.each([undefined, 1, 2])("set_connections_preserve_role_and_geometry v%s", version => {
  const c: SceneCard = { ...card("c", "comfy", 400, 50, 180, 150), comfyCfg: { inputBindingVersion: version, content: "{}", inputRoles: version === 2 ? {} : undefined } };
  const sources = [card("r", "reference", 0, 0), card("s", "set", 0, 50), card("s2", "set", 0, 100)];
  const edges: SceneEdge[] = [{ id: "r", from: "r", to: "c", role: "ref" }, { id: "s", from: "s", to: "c", role: "set" }, { id: "s2", from: "s2", to: "c", role: "set" }];
  const lines = buildEdgeGeometry({ ...inputFor([...sources, c], edges), laneDelta: () => 0 }).edges;
  expect(lines[1]).toMatchObject({ y2: 151, m2: true });
  expect(lines[1].invalid).toBeUndefined();
  expect(lines[2].y2).toBe(lines[1].y2);
  expect(lines[0].y2).toBe(version === 2 ? 99 : 125);
  expect(lines[0].m2).toBe(false);
});

it.each([0, 1, 3])("C1 Prompt %i개: 점이 생성 카드처럼 카드 가운데 대칭·SVG/GPU 공유 좌표", count => {
  const fields = Object.fromEntries(Array.from({ length: count }, (_, i) => [`prompt${i}`, `file${i}`]));
  const keys = Object.keys(fields).map(field => `7|${field}`);
  const target: SceneCard = { ...card("c", "comfy", 400, 50, 180, 184), comfyCfg: { inputBindingVersion: 2,
    content: JSON.stringify({ "7": { class_type: "Video", inputs: fields } }),
    inputRoles: Object.fromEntries(keys.map(key => [key, "prompt" as const])), params: keys.map(key => ({ key, label: key, type: "text", inputType: "STRING" })) } };
  const ports = sceneEdges.comfyInputPorts(target.comfyCfg);
  expect(ports.map(port => port.label)).toEqual(["Multimodal", ...Array(Math.max(1, count)).fill("Prompt"), "SET"]);
  const positions = ports.map(port => target.y + target.h! / 2 + sceneEdges.comfyPortDelta(target, port.key));
  // Jay 11-27 '카드에 맞춰서 정렬' — 생성 카드 laneDelta 와 같은 식: 가운데(142) 대칭, 간격 26px(16px 고리/클릭 영역보다 넓음)
  const center = target.y + target.h! / 2;
  expect(positions).toEqual(ports.map((_, i) => center + (i - (ports.length - 1) / 2) * 26));
  expect(ports.length === 3 ? positions : null).toEqual(ports.length === 3 ? [116, 142, 168] : null);
  const source = card("t", "text", 0, 0);
  const edges = keys.map((key, i) => ({ id: `p${i}`, from: "t", to: "c", comfyInput: key, role: "text" as const }));
  expect(buildEdgeGeometry(inputFor([source, target], edges)).edges.map(edge => edge.y2)).toEqual(positions.slice(1, 1 + count));
  expect(ports[0].enabled).toBe(false); expect(ports.at(-1)?.enabled).toBe(true);
  // Comfy 본문은 현재 GPU 지원 목록 밖이다. 포트 그리기 계약은 가짜 본문만 주고 별도로 확인한다.
  const gpu = buildGpuScene({ cards: [{ card: target, w: 180, h: 184 }], selected: new Set(["c"]), glow: new Set(), offServer: new Set(),
    boardDraw: { kinds: new Set(["comfy"]), build: () => ({ id: "c", kind: "text", x: 0, y: 0, w: 180, h: 184 }), sources: () => [], draw: () => {} },
    build: {}, listKind: () => null, lines: [], dots: [], groups: [], linkedPorts: () => "", variantCount: () => 0,
    folderChip: () => undefined, refTypeLabel: () => "", portGap: 24 } as unknown as GpuSceneInput);
  expect(gpu.rects.filter(rect => rect.x + rect.w / 2 === 376).map(rect => rect.y + rect.h / 2)).toEqual(positions);
  expect(gpu.quads.filter(quad => quad.id.startsWith("comfy-port:c:")).map(quad => quad.y + quad.h / 2)).toEqual(positions);
});

it("C1 API 교체로 무효인 선도 기하에 남고 붉은 점선 표시 상태를 가진다", () => {
  const target: SceneCard = { ...card("c", "comfy", 400, 0), comfyCfg: { inputBindingVersion: 2, inputRoles: {}, content: "{}" } };
  const wire = { id: "old", from: "r", to: "c" };
  const line = buildEdgeGeometry(inputFor([card("r", "reference", 0, 0), target], [wire])).edges[0];
  expect(line).toMatchObject({ id: "old", invalid: true });
  expect(edgeClassName({ active: false, ref: true, refg: false, invalid: line.invalid })).toContain("invalid");
});

// 추출 전의 끝점·문자열 계산을 독립적으로 고정해 같은 함수를 두 번 부르는 시험이 되지 않게 한다.
function oldGeometry(input: EdgeGeometryInput) {
  return input.edges.flatMap((e) => {
    const a = input.cardsById.get(e.from), b = input.cardsById.get(e.to);
    if (!a || !b) return [];
    const lane = laneOf(input.edgeRoles.get(e.id) || "ref");
    const laned = b.kind === "generation" || b.kind === "comfy";
    const fanList = laned ? input.inEdgesLaned.get(b.id + ":" + lane) : input.inEdges.get(b.id);
    const x1 = Math.round(a.x + input.cardSize(a).w + 24), y1 = Math.round(a.y + input.cardSize(a).h / 2);
    const x2 = Math.round(b.x - 24), y2 = Math.round(b.y + input.cardSize(b).h * 0.5 + (laned ? input.laneDelta(lane, b) : 0));
    const m1 = (input.outEdges.get(a.id)?.length ?? 0) > 1, m2 = (fanList?.length ?? 0) > 1;
    const sx = m1 ? x1 + 28 / 3 : x1, ex = m2 ? x2 - 28 / 3 : x2, mx = (sx + ex) / 2;
    const d = `M ${x1} ${y1}` + (m1 ? ` L ${sx} ${y1}` : "") + ` C ${mx} ${y1}, ${mx} ${y2}, ${ex} ${y2}` + (m2 ? ` L ${x2} ${y2}` : "");
    return [{ id: e.id, from: e.from, to: e.to, x1, y1, x2, y2, m1, m2, d,
      box: { l: Math.min(x1, x2), t: Math.min(y1, y2), r: Math.max(x1, x2), b: Math.max(y1, y2) } }];
  });
}

describe("buildEdgeGeometry", () => {
  it.each([false, true].flatMap((m1) => [false, true].map((m2) => ({ m1, m2 }))))("합쳐짐 $m1/$m2 와 역방향·소수·측정 크기의 문자열·상자 등가", ({ m1, m2 }) => {
    const cards = [card("a", "reference", 500.2, -10.8, 155, 115), card("b", "text", -100, 90), card("c", "text", 800, 200)];
    const edges: SceneEdge[] = [{ id: "e", from: "a", to: "b" }];
    if (m1) edges.push({ id: "out", from: "a", to: "c" });
    if (m2) edges.push({ id: "in", from: "c", to: "b" });
    edges.push({ id: "missing", from: "gone", to: "c" }); // 없는 카드의 선은 건너뛴다 — b 의 들어오는 선 수(m2)에는 넣지 않는다
    const input = inputFor(cards, edges);
    input.cardSize = (c) => c.id === "a" ? { w: 191, h: 117 } : size(c);
    const actual = buildEdgeGeometry(input), old = oldGeometry(input);
    expect(actual.edges).toEqual(old);
    expect(actual.edges[0]).toMatchObject({ m1, m2 });
    expect(actual.cullEdgeBoxes).toEqual(old.map((e) => e.box));
  });

  it.each(["generation", "comfy"] as const)("%s 다입력 레인별 합쳐짐·위치", (kind) => {
    const cards = [card("a", "text", 0, 0), card("b", kind, 700, 50, 200, 70), card("c", "model", 0, 300)];
    const edges: SceneEdge[] = ["model", "text", "set", "ref", "lineage"].map((role, i) => ({ id: "e" + i, from: i % 2 ? "a" : "c", to: "b", role: role as SceneEdgeRole }));
    const input = inputFor(cards, edges);
    const geometry = buildEdgeGeometry(input);
    const expected = oldGeometry(input);
    if (kind === "comfy") {
      const edge = expected[2];
      edge.y2 = 85 + 26; // 계약 set-connect: SET은 마지막 점 아래 26px.
      const { x1, y1, x2, y2, m1, m2 } = edge;
      const sx = m1 ? x1 + 28 / 3 : x1, ex = m2 ? x2 - 28 / 3 : x2, mx = (sx + ex) / 2;
      edge.d = `M ${x1} ${y1}` + (m1 ? ` L ${sx} ${y1}` : "") + ` C ${mx} ${y1}, ${mx} ${y2}, ${ex} ${y2}` + (m2 ? ` L ${x2} ${y2}` : "");
      edge.box = { l: Math.min(x1, x2), t: Math.min(y1, y2), r: Math.max(x1, x2), b: Math.max(y1, y2) };
    }
    expect(geometry.edges).toEqual(expected);
    expect(geometry.edges.map((e) => e.m2)).toEqual([false, false, false, true, true]);
    expect(geometry.cullEdgeBoxes).toEqual(expected.map((e) => e.box));
  });

  it("숨긴 우회선·접힌 그룹의 문자열과 일반선만 들어가는 컬링 순서", () => {
    const cards = [card("a", "text", 1, 2), card("b", "reference", 500, 400), card("hidden", "text", 250, 200)];
    const edges = [{ id: "e", from: "b", to: "a" }];
    const input = inputFor(cards, edges);
    input.bridgeEdges = sceneEdges.computeBridgeEdges(cards, [{ id: "x", from: "a", to: "hidden" }, { id: "y", from: "hidden", to: "b" }], new Set(["hidden"]));
    input.groupBridges = [{ id: "gb", from: "a", to: "b", a: { x: 10.2, y: 20.5 }, b: { x: 500.1, y: -3 }, role: "text", ref: false, refg: false }];
    const geometry = buildEdgeGeometry(input);
    const [a, b] = cards;
    const x1 = a.x + a.w!, y1 = a.y + a.h! / 2, x2 = b.x, y2 = b.y + b.h! / 2, mx = (x1 + x2) / 2;
    expect(geometry.bridges[0].d).toBe(`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`);
    expect(geometry.groupBridges[0].d).toBe("M 10.2 20.5 C 255.15 20.5, 255.15 -3, 500.1 -3");
    expect(geometry.cullEdgeBoxes).toEqual(oldGeometry(input).map((e) => e.box));
    const rect = geometry.cullEdgeBoxes[0];
    expect(edgeBoxOutside(rect, { l: rect.r, t: rect.b, r: rect.r + 10, b: rect.b + 10 })).toBe(false);
    expect(edgeBoxOutside(rect, { l: rect.r + 1, t: rect.b, r: rect.r + 10, b: rect.b + 10 })).toBe(true);
    expect(edgeBoxOutside(rect, null)).toBe(false);
  });

  it("무선 짝 화살표는 옛 path 그대로, 없는 카드·겹친 카드는 생략", () => {
    const cards = [card("out", "output", 0, 0, 100, 100), { ...card("in", "input", 400, 0, 100, 100), channel: "out" }];
    const byId = new Map(cards.map((c) => [c.id, c]));
    const pairs = sceneEdges.wireTracePairs("out", cards, byId);
    expect(buildWireTraceGeometry(pairs, byId, size)).toEqual([{ id: "trace:in", from: "out", to: "in", d: "M 106 50 Q 250 93.2 394 50" }]);
    expect(buildWireTraceGeometry([["gone", "in"], ["out", "out"]], byId, size)).toEqual([]);
    expect(buildWireTraceGeometry([["in", "out"]], byId, size)[0].d).toBe("M 394 50 Q 250 6.8 106 50");
  });

  it("색·선택·pending·cut 문자열은 기존 우선순위 그대로", () => {
    const roles: (SceneEdgeRole | undefined)[] = [undefined, "model", "text", "set", "ref", "lineage", "list"];
    for (const role of roles) for (let mask = 0; mask < 32; mask++) {
      const [active, ref, refg, pending, cut] = [1, 2, 4, 8, 16].map((bit) => !!(mask & bit));
      const old = "scene-edge" + (active ? (role === "model" ? " model" : role === "text" ? " text" : role === "set" ? " set" : ref ? " ref" : refg ? " refg" : role === "ref" ? " ref" : "") + " onsel" : " idle") + (pending ? " pending" : "") + (cut ? " cut" : "");
      expect(edgeClassName({ role, active, ref, refg, pending, cut })).toBe(old);
    }
  });
});

it("실제 SceneBoard는 선택만 바꾸면 일반선 기하를 재계산하지 않고 색만 바꾼다", async () => {
  const noop = () => {};
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("Unexpected socket"); } });
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network"))));
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = noop; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [w, h] = this.matches(".scene-board") ? [1000, 600] : [0, 0];
    return { x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h, toJSON: noop } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".scene-card") ? 131 : 0;
  });
  localStorage.clear();
  sessionStorage.clear();
  fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {} } as unknown as SceneGenDataApi;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const build = vi.spyOn(sceneEdges, "buildEdgeGeometry");
  const flush = () => act(async () => { for (let i = 0; i < 4; i++) frames.splice(0).forEach((cb) => cb(0)); });
  try {
    const scene = { id: "S", name: "S", created_at: 0, groups: [], cards: [card("a", "text", 100, 100), card("b", "text", 500, 100)], edges: [{ id: "e", from: "a", to: "b", role: "text" }] } as never;
    await act(async () => { root.render(createElement(SceneBoard, { scene, onChange: noop })); });
    await flush();
    const path = () => host.querySelector(".scene-edge")!;
    const before = path().getAttribute("d");
    expect(path().classList.contains("idle")).toBe(true);
    build.mockClear();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true })); });
    await flush();
    expect(path().classList.contains("onsel")).toBe(true);
    expect(path().getAttribute("d")).toBe(before);
    expect(build).not.toHaveBeenCalled();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true })); });
    await flush();
    expect(path().classList.contains("idle")).toBe(true);
    expect(build).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("U18 2차: 동일 연결의 입력 수는 위치 preview마다 다시 세지 않고 연결 변경 때 갱신한다", () => {
  const key = vi.fn(() => "");
  const edge = { id: "e", from: "a", to: "b", get comfyInput() { return key(); } };
  const input = { ...inputFor([card("a", "text", 0, 0, 100, 100), card("b", "text", 400, 0, 100, 100)], [edge]), cacheKey: {} };
  let geometry = buildEdgeGeometry(input);
  key.mockClear();
  for (let n = 0; n < 30; n++) geometry = buildEdgeGeometry(input, geometry);
  expect(key).not.toHaveBeenCalled();
  buildEdgeGeometry({ ...input, edges: [...input.edges] }, geometry);
  expect(key).toHaveBeenCalled();
});

it("multimodal_role_edges_keep_fixed_geometry_when_option_becomes_inactive", () => {
  const f = dynamicFixture();
  f.card.w = 220; f.card.h = 160; f.ref.w = 100; f.ref.h = 100;
  const initial = sceneEdges.comfyPortDelta(f.card, "");
  const geometry = buildEdgeGeometry(inputFor([f.card, f.ref], f.edges));
  expect(geometry).toBeTruthy();
  f.card.comfyCfg!.paramValues = { "7|model": "other" };
  expect(sceneEdges.comfyInputPorts(f.card.comfyCfg)[0].enabled).toBe(false);
  expect(sceneEdges.comfyPortDelta(f.card, "")).toBe(initial);
  const changed = buildEdgeGeometry(inputFor([f.card, f.ref], f.edges));
  expect(JSON.stringify(changed)).toContain('"invalid":true');
  f.card.comfyCfg!.paramValues = {};
  expect(sceneEdges.comfyInputPorts(f.card.comfyCfg)[0].enabled).toBe(true);
  expect(sceneEdges.comfyPortDelta(f.card, "")).toBe(initial);
});
