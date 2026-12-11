import { expect, it, vi } from "vitest";
import { unifiedEdgesAt } from "../src/lib/unifiedBoardGeometry";
import { flattenPath } from "../src/features/canvas/gpu/gpuScene";
import { edgePathMerged, buildEdgeGeometry, edgeSourceOrderKey, resolvePortEdges, incomingTextOf, type EdgeGeometryInput } from "../src/lib/sceneEdges";

it("자르기는 겹친 선 전부, 다시 잇기는 같은 순서의 마지막 선을 찾는다", () => {
  const lines = ["first", "last"].map(id => ({ id, points: flattenPath("M 0 0 C 50 0 50 100 100 100") }));
  expect(unifiedEdgesAt(lines, 50, 50)).toEqual(["first", "last"]);
  expect(unifiedEdgesAt(lines, 0, 100)).toEqual([]);
});
it.each([false, true].flatMap(a => [false, true].map(b => [a, b] as const)))("합쳐진 선의 실제 GPU 궤적을 사용한다(%s/%s)", (a, b) => {
  const points = flattenPath(edgePathMerged(400, 50, 100, 350, a, b));
  for (let i = 0; i < points.length; i += 2) expect(unifiedEdgesAt([{ id: "edge", points }], points[i], points[i + 1])).toEqual(["edge"]);
});
it("선이 움직인 뒤 이전 위치를 잡지 않으며 DOM의 16px 잡는 띠를 유지한다", () => {
  const lines = [{ id: "moved", points: [100, 100, 200, 100] }];
  expect(unifiedEdgesAt(lines, 150, 108)).toEqual(["moved"]);
  expect(unifiedEdgesAt(lines, 150, 108.01)).toEqual([]);
  expect(unifiedEdgesAt(lines, 50, 0)).toEqual([]);
  expect(unifiedEdgesAt([{ id: "point", points: [100, 100, 100, 100] }], 100, 100)).toEqual(["point"]);
});

const geometryInput = (): EdgeGeometryInput => ({
  cacheKey: {}, edges: [{ id: "a-b", from: "a", to: "b" }, { id: "c-d", from: "c", to: "d" }],
  cardsById: new Map(["a", "b", "c", "d"].map((id, i) => [id, { id, kind: "text", x: i * 300, y: 0, w: 150, h: 130 }])),
  cardSize: vi.fn(card => ({ w: card.w!, h: card.h! })), laneDelta: () => 0,
  edgeRoles: new Map(), inEdges: new Map(), inEdgesLaned: new Map(), outEdges: new Map(),
  comfyMetadata: vi.fn(() => undefined), bridgeEdges: [{ id: "bridge", from: "c", to: "d" }],
  groupBridges: [{ id: "group", from: "c", to: "g", a: { x: 20, y: 20 }, b: { x: 50, y: 50 }, ref: false, refg: false }],
});
it("U7 incident geometry only; cached paths equal a full calculation", () => {
  const input = geometryInput(), first = buildEdgeGeometry(input);
  const moved = { ...input, cardsById: new Map(input.cardsById).set("a", { ...input.cardsById.get("a")!, x: 90, y: 80 }) };
  vi.mocked(input.cardSize).mockClear(); vi.mocked(input.comfyMetadata!).mockClear();
  const next = buildEdgeGeometry(moved, first);
  expect(input.cardSize).toHaveBeenCalledTimes(2); expect(input.comfyMetadata).toHaveBeenCalledTimes(1);
  expect(next.edges[1]).toBe(first.edges[1]); expect(next.bridges[0]).toBe(first.bridges[0]); expect(next.groupBridges[0]).toBe(first.groupBridges[0]);
  expect(next).toEqual(buildEdgeGeometry({ ...moved, cacheKey: undefined }));
  vi.mocked(input.cardSize).mockClear();
  buildEdgeGeometry(moved, next); expect(input.cardSize).not.toHaveBeenCalled();
});
it("U7 geometry invalidates content, size, ports, spotlight and group endpoints", () => {
  const input = geometryInput(), first = buildEdgeGeometry(input);
  const changed: EdgeGeometryInput = { ...input, cacheKey: {},
    cardsById: new Map(input.cardsById).set("b", { ...input.cardsById.get("b")!, kind: "generation", h: 260 }),
    edgeRoles: new Map([["a-b", "text"]]), laneDelta: () => 26,
    transformPoint: (card, p) => card.id === "b" ? { x: p.x * 1.35, y: p.y * 1.35 - 20 } : p,
  };
  const next = buildEdgeGeometry(changed, first);
  expect(next).toEqual(buildEdgeGeometry({ ...changed, cacheKey: undefined }));
  expect(next.edges[0].y2).not.toBe(first.edges[0].y2);
  const groupMoved = { ...changed, edges: changed.edges.slice(1), bridgeEdges: [],
    groupBridges: changed.groupBridges!.map(line => ({ ...line, a: { x: 400, y: 200 } })) };
  expect(buildEdgeGeometry(groupMoved, next)).toEqual(buildEdgeGeometry({ ...groupMoved, cacheKey: undefined }));
});
it("U7 no cache key retains the legacy full geometry path", () => {
  const input = { ...geometryInput(), cacheKey: undefined }, first = buildEdgeGeometry(input);
  vi.mocked(input.cardSize).mockClear();
  const next = buildEdgeGeometry(input, first);
  expect(input.cardSize).toHaveBeenCalledTimes(6); expect(next.edges[1]).not.toBe(first.edges[1]); expect(next).toEqual(first);
});
it("U7 input order key preserves direct and wireless position-dependent ordering", () => {
  const cards = new Map<string, import("../src/lib/scenes").SceneCard>([
    ["a", { id: "a", kind: "text", x: 0, y: 0, text: "A" }],
    ["b", { id: "b", kind: "text", x: 0, y: 200, text: "B" }],
    ["o", { id: "o", kind: "output", x: 300, y: 0 }],
    ["i", { id: "i", kind: "input", channel: "o", x: 600, y: 0 }],
    ["t", { id: "t", kind: "text", x: 900, y: 0 }],
  ]);
  const edges = [{ id: "ao", from: "a", to: "o" }, { id: "bo", from: "b", to: "o" }, { id: "it", from: "i", to: "t" }];
  const key = edgeSourceOrderKey(cards, edges);
  const moved = new Map(cards).set("a", { ...cards.get("a")!, x: 20, y: 50 });
  expect(edgeSourceOrderKey(moved, edges)).toBe(key);
  const crossed = new Map(cards).set("a", { ...cards.get("a")!, y: 250 });
  expect(edgeSourceOrderKey(crossed, edges)).not.toBe(key);
  expect(resolvePortEdges(cards, edges).find(edge => edge.id === "it")?.from).toBe("a");
  expect(resolvePortEdges(crossed, edges).find(edge => edge.id === "it")?.from).toBe("b");
  const direct = [{ id: "at", from: "a", to: "t" }, { id: "bt", from: "b", to: "t" }];
  expect(edgeSourceOrderKey(cards, direct)).not.toBe(edgeSourceOrderKey(crossed, direct));
  expect(incomingTextOf("t", cards, direct)).toBe("A\nB"); expect(incomingTextOf("t", crossed, direct)).toBe("B\nA");
  const singleOutput = edges.filter(edge => edge.id !== "bo").concat({ id: "bt", from: "b", to: "t" });
  expect(edgeSourceOrderKey(cards, singleOutput)).not.toBe(edgeSourceOrderKey(crossed, singleOutput));
  const cycle = new Map(cards).set("a", { id: "a", kind: "input", channel: "o", x: 0, y: 0 });
  expect(() => edgeSourceOrderKey(cycle, edges)).not.toThrow();
});

it("U8 long cubic follows the DOM curve: distance 9 misses and 7 hits", () => {
  const d = "M 284 440 C 5570 440, 5570 10520, 10856 10520";
  const points = flattenPath(d, 16, .5);
  for (let i = 5; i < 96; i++) {
    const t = i / 100, u = 1 - t;
    const x = u ** 3 * 284 + 3 * u * u * t * 5570 + 3 * u * t * t * 5570 + t ** 3 * 10856;
    const y = u ** 3 * 440 + 3 * u * u * t * 440 + 3 * u * t * t * 10520 + t ** 3 * 10520;
    const dx = 3 * (u * u * 5286 + t * t * 5286), dy = 6 * u * t * 10080, length = Math.hypot(dx, dy);
    for (const sign of [-1, 1]) {
      expect(unifiedEdgesAt([{ id: "EDGE0095", points }], x - sign * 9 * dy / length, y + sign * 9 * dx / length)).toEqual([]);
      expect(unifiedEdgesAt([{ id: "EDGE0095", points }], x - sign * 7 * dy / length, y + sign * 7 * dx / length)).toEqual(["EDGE0095"]);
    }
  }
  expect(points.length / 2).toBeLessThanOrEqual(257);
  const short = "M 0 0 C 10 0 10 10 20 10";
  expect(flattenPath(short, 16, .5)).toEqual(flattenPath(short));
});

it("U8 resize with the content basis unchanged refreshes only incident paths", () => {
  const input = geometryInput(), first = buildEdgeGeometry(input);
  const changed = { ...input, cardsById: new Map(input.cardsById).set("a", { ...input.cardsById.get("a")!, w: 370 }) };
  const next = buildEdgeGeometry(changed, first);
  expect(next).toEqual(buildEdgeGeometry({ ...changed, cacheKey: undefined }));
  expect(next.edges[1]).toBe(first.edges[1]);
});
