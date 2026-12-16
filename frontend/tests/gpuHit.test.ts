import { describe, expect, it, vi } from "vitest";
import { buildHitIndex, refreshHitIndex, updateHitIndex, hitPositionChanges, hitTop, isOccluded, queryRect, type HitBox } from "../src/features/canvas/gpu/gpuHit";

const box = (id: string, x = 0, y = 0, z = 0, w = 100, h = 100): HitBox => ({ id, x, y, z, w, h });

it("U23b sparse selection reorders hit ranks without rereading unchanged geometry", () => {
  const read = vi.fn(() => 100);
  const source = Array.from({ length: 2000 }, (_, i) => ({ ...box(String(i)), get w() { return read(); } }));
  const ix = refreshHitIndex(null, source);
  const changed = { ...source[0], transparentBody: true, hitExtras: [{ x: -30, y: 0, w: 20, h: 20 }], z: 1999 };
  const cards = [...source.slice(1), changed].map((c, z) => ({ ...c, z }));
  read.mockClear();
  const next = refreshHitIndex(ix, cards, undefined, { base: source, cards: [changed], order: cards });
  expect(read).not.toHaveBeenCalled();
  expect(hitTop(next, 10, 10)?.id).toBe("0"); expect(hitTop(next, -20, 10)?.id).toBe("0");
  expect(next.boxes.map(c => [c.id, c.z])).toEqual(cards.map(c => [c.id, c.z]));
  expect(next.byId.get("0")!.transparentBody).toBe(true);
  expect(next.cells).toBe(ix.cells);
  expect(() => refreshHitIndex(next, cards, undefined, { base: cards, cards: [], order: [{ id: "0", z: NaN }] })).toThrow(RangeError);
});

it.each([false, true])("U23 hit refresh ignores paint data on first selection (sparse=%s)", sparse => {
  const paint = vi.fn(() => [255, 255, 255, 255]);
  const source = Array.from({ length: 2000 }, (_, i) => ({ ...box(String(i), i * 300), get border() { return paint(); } }));
  const ix = refreshHitIndex(null, source), untouched = ix.byId.get("1999");
  const changed = source.slice(0, 14).map(card => ({ ...card, hitExtras: [{ x: card.x, y: -50, w: 30, h: 30 }] }));
  const selected = [...changed, ...source.slice(14)];
  paint.mockClear();
  const next = refreshHitIndex(ix, selected, undefined, sparse ? { base: source, cards: changed } : undefined);
  expect(paint).not.toHaveBeenCalled();
  expect(next.byId.get("1999")).toBe(untouched);
  expect(next.cells).toBe(ix.cells);
  for (let i = 0; i < 14; i++) expect(hitTop(next, i * 300 + 10, -40)?.id).toBe(String(i));
  expect(next.byId.get("1999")).not.toHaveProperty("border");
});

it("U23 full hit refresh writes a box once and clears removed hit fields while reordering", () => {
  const a = { ...box("a"), hitScale: 2, transparentBody: true, hitExtras: [{ x: -50, y: 0, w: 20, h: 20 }] };
  const ix = refreshHitIndex(null, [a, box("b")]), owned = ix.byId.get("a")!;
  const writes = vi.fn(); let z = owned.z;
  Object.defineProperty(owned, "z", { enumerable: true, configurable: true, get: () => z, set: value => { z = value; writes(); } });
  const next = refreshHitIndex(ix, [box("b"), box("a")]);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(next.byId.get("a")).toBe(owned);
  expect(owned.hitScale).toBeUndefined(); expect(owned.transparentBody).toBeUndefined(); expect(owned.hitExtras).toBeUndefined();
  expect(hitTop(next, -40, 10)).toBeNull(); expect(hitTop(next, 10, 10)?.id).toBe("a");
  expect(() => refreshHitIndex(next, [box("b"), box("a")], new Map([["a", { x: NaN, y: 0 }]]))).toThrow(RangeError);
});

describe("GPU 공간 색인", () => {
  it("U5 full position maps produce only moved boxes, including extras and return to origin", () => {
    const grid = Array.from({ length: 2000 }, (_, i) => ({ ...box(String(i), i * 300), hitExtras: [{ x: i * 300, y: -40, w: 40, h: 20 }] }));
    const ix = buildHitIndex(grid);
    const positions = new Map(grid.map(item => [item.id, { x: item.x, y: item.y }]));
    expect(hitPositionChanges(ix, positions)).toEqual([]);
    positions.set("1", { x: 1300, y: 200 }); positions.set("missing", { x: 1, y: 2 });
    const changes = hitPositionChanges(ix, positions);
    expect(changes).toHaveLength(1); expect(changes[0].hitExtras).toEqual([{ x: 1300, y: 160, w: 40, h: 20 }]);
    updateHitIndex(ix, changes);
    expect(hitTop(ix, 1310, 165)?.id).toBe("1"); expect(hitTop(ix, 310, -35)).toBeNull();
    expect(hitPositionChanges(ix, positions)).toEqual([]);
    positions.set("1", { x: 300, y: 0 }); updateHitIndex(ix, hitPositionChanges(ix, positions));
    expect(hitTop(ix, 310, -35)?.id).toBe("1"); expect(hitTop(ix, 1310, 165)).toBeNull();
  });
  it("현재 기하의 칸만 갱신하며 옛 자리·추가 영역·큰 상자·원래 겹침 순서를 지킨다", () => {
    const a = box("a"), b = box("b", 0, 0, 1);
    const ix = buildHitIndex([a, b]);
    const before = ix.cells;
    updateHitIndex(ix, [{ ...b, x: 1000, hitExtras: [{ x: 1000, y: 200, w: 100, h: 20 }] }]);
    expect(ix.cells).toBe(before); expect(hitTop(ix, 20, 20)?.id).toBe("a");
    expect(hitTop(ix, 1020, 210)?.id).toBe("b");
    updateHitIndex(ix, [{ ...b, x: 0, hitExtras: undefined, w: 1e7 }]);
    expect(ix.large).toHaveLength(1); expect(hitTop(ix, 20, 20)?.id).toBe("b");
    expect(hitTop(ix, 1020, 210)).toBeNull();
    updateHitIndex(ix, [{ ...b, w: 100 }]);
    expect(ix.large).toHaveLength(0); expect(queryRect(ix, { l: 1000, t: 0, r: 1100, b: 20 })).toEqual([]);
  });
  it("투명 몸통과 둘러싼 선은 덧판을 막지 않고 불투명 카드는 막는다", () => {
    const back = box("text", 100, 100);
    const ring = { ...box("ring", 0, 0, 1, 400, 400), hitShape: { kind: "path" as const, path: "", width: 4, segments: [0, 0, 400, 0, 400, 400, 0, 400, 0, 0] } };
    const ix = buildHitIndex([back, ring]);
    expect(hitTop(ix, 150, 150)).toBe(back);
    expect(isOccluded(ix, back)).toBe(false);
    expect(isOccluded(buildHitIndex([back, { ...box("transparent", 0, 0, 1, 400, 400), transparentBody: true }]), back)).toBe(false);
    expect(isOccluded(buildHitIndex([back, box("opaque", 150, 150, 2)]), back)).toBe(true);
  });

  it("카드 밖 실행 막대도 다른 격자 칸에서 원래 카드로 판정한다", () => {
    const render = { ...box("render", 250, 200), hitExtras: [{ x: 220, y: 300, w: 160, h: 40 }] };
    const ix = buildHitIndex([render]);
    expect(hitTop(ix, 225, 320)).toBe(render);
    expect(hitTop(ix, 375, 320)).toBe(render);
    expect(hitTop(ix, 375, 341)).toBeNull();
    expect(hitTop(ix, 225, 280)).toBeNull();
  });
  it("빈 색인·빈 곳·잘못된 질의", () => {
    const ix = buildHitIndex([]);
    expect(hitTop(ix, 0, 0)).toBeNull();
    expect(queryRect(ix, { l: -100, t: -100, r: 100, b: 100 })).toEqual([]);
    expect(queryRect(ix, { l: 1, t: 1, r: 0, b: 0 })).toEqual([]);
    expect(queryRect(ix, { l: 0, t: 0, r: Infinity, b: 0 })).toEqual([]);
    expect(isOccluded(ix, box("a"))).toBe(false);
  });

  it("음수 좌표·격자 경계·네 모서리와 테두리를 포함", () => {
    const a = box("a", -100, -100);
    const ix = buildHitIndex([a], 50);
    for (const [x, y] of [[-100, -100], [0, -100], [0, 0], [-100, 0], [-50, -50]]) expect(hitTop(ix, x, y)).toBe(a);
    expect(hitTop(ix, 0.001, 0)).toBeNull();
    expect(hitTop(ix, -100.001, 0)).toBeNull();
    expect(queryRect(ix, { l: 0, t: 0, r: 10, b: 10 })).toEqual([a]);
  });

  it("z가 큰 것이 앞, 같은 z면 입력 배열에서 나중에 그린 것이 앞", () => {
    const a = box("a", 0, 0, 2), b = box("b", 0, 0, 1), c = box("c", 0, 0, 2);
    expect(hitTop(buildHitIndex([a, b]), 50, 50)).toBe(a);
    expect(hitTop(buildHitIndex([a, b, c]), 50, 50)).toBe(c);
    expect(hitTop(buildHitIndex([c, a, b]), 50, 50)).toBe(a);
  });

  it("여러 칸을 덮는 상자도 질의 결과에 한 번만 포함", () => {
    const a = box("large", -1000, -1000, 0, 2000, 2000), b = box("small", 900, 900, 1);
    const ix = buildHitIndex([a, b], 100);
    expect(queryRect(ix, { l: -2000, t: -2000, r: 2000, b: 2000 })).toEqual([a, b]);
    expect(queryRect(ix, { l: -10, t: -10, r: 10, b: 10 })).toEqual([a]);
    expect(hitTop(ix, 950, 950)).toBe(b);
    expect(hitTop(ix, -999, -999)).toBe(a);
  });

  it("극단적으로 큰 상자는 빈 칸을 만들지 않고 같은 순서로 판정", () => {
    const a = box("huge", -1e6, -1e6, 0, 2e6, 2e6), b = box("small");
    const ix = buildHitIndex([a, b]);
    expect(ix.cells.size).toBe(1);
    expect(hitTop(ix, 50, 50)).toBe(b);
    expect(hitTop(buildHitIndex([b, a]), 50, 50)).toBe(a);
    expect(hitTop(ix, 900_000, 900_000)).toBe(a);
    expect(queryRect(ix, { l: 0, t: 0, r: 10, b: 10 })).toHaveLength(2);
  });

  it("일부라도 앞의 상자와 면적으로 겹치면 가림, 같은 z·뒷상자·닿기만 함은 제외", () => {
    const a = box("a");
    expect(isOccluded(buildHitIndex([a, box("b", 99, 99, 1)]), a)).toBe(true);
    expect(isOccluded(buildHitIndex([a, box("b", 99, 99, 0)]), a)).toBe(false);
    expect(isOccluded(buildHitIndex([a, box("b", 99, 99, -1)]), a)).toBe(false);
    expect(isOccluded(buildHitIndex([a, box("b", 100, 0, 1)]), a)).toBe(false);
    expect(isOccluded(buildHitIndex([a]), a)).toBe(false);
    expect(isOccluded(buildHitIndex([a, box("b", 10, 10, 1, 10, 10)]), a)).toBe(true);
  });

  it("0 크기·유효하지 않은 격자나 크기", () => {
    const a = box("point", 0, 0, 0, 0, 0);
    expect(hitTop(buildHitIndex([a]), 0, 0)).toBe(a);
    for (const cell of [0, -1, Infinity, NaN]) expect(() => buildHitIndex([], cell)).toThrow(RangeError);
    expect(() => buildHitIndex([box("bad", 0, 0, 0, -1)])).toThrow(RangeError);
  });

  it("2,000장 빌드 중앙값 10ms 미만·점 판정은 해당 칸만 읽는다", () => {
    const boxes = Array.from({ length: 2000 }, (_, i) => box(String(i), (i % 50) * 300, Math.floor(i / 50) * 250, i, 150, 120));
    buildHitIndex(boxes);
    const times = Array.from({ length: 7 }, () => {
      const start = performance.now();
      buildHitIndex(boxes);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(times[3]).toBeLessThan(10);
    const ix = buildHitIndex(boxes);
    let reads = 0;
    for (const b of boxes) {
      const x = b.x;
      Object.defineProperty(b, "x", { get: () => { reads++; return x; } });
    }
    expect(hitTop(ix, 10, 10)?.id).toBe("0");
    expect(reads).toBeLessThan(20);
  });
});

it("U8 model refresh updates one body while retaining spatial buckets and live positions", async () => {
  const { refreshHitIndex } = await import("../src/features/canvas/gpu/gpuHit");
  const boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 }, { id: "b", x: 400, y: 0, w: 100, h: 100, z: 1 }];
  const first = buildHitIndex(boxes.map(box => ({ ...box, transparentBody: true })));
  const next = refreshHitIndex(first, [{ ...boxes[0], h: 180 }, boxes[1]], new Map([["b", { x: 700, y: 0 }]]));
  expect(next.cells).toBe(first.cells);
  expect(next.byId.get("b")!.transparentBody).toBeUndefined();
  expect(hitTop(next, 20, 170)?.id).toBe("a"); expect(hitTop(next, 750, 20)?.id).toBe("b"); expect(hitTop(next, 450, 20)).toBeNull();
  const extra = refreshHitIndex(next, [{ ...boxes[0], hitExtras: [{ x: -50, y: -50, w: 40, h: 40 }] }, boxes[1]]);
  expect(hitTop(extra, -30, -30)?.id).toBe("a");
  expect(refreshHitIndex(extra, boxes.slice(1)).byId.has("a")).toBe(false);
});

it("U21e 2000장 중 선택 14장의 포트 추가·제거는 기존 격자와 나머지 상자를 보존한다", () => {
  const source = Array.from({ length: 2000 }, (_, i) => box(String(i), i * 300));
  const ix = refreshHitIndex(null, source), cells = ix.cells, untouched = ix.byId.get("1999");
  const selected = source.map((card, i) => i < 14 ? { ...card, hitExtras: [{ x: card.x, y: -300, w: 30, h: 30 }] } : card);
  const next = refreshHitIndex(ix, [...selected].reverse());
  expect(next.cells).toBe(cells);
  expect(next.byId.get("1999")).toBe(untouched);
  for (let i = 0; i < 14; i++) expect(hitTop(next, i * 300 + 10, -290)?.id).toBe(String(i));
  const end = refreshHitIndex(next, source);
  expect(end.cells).toBe(cells);
  expect(end.byId.get("1999")).toBe(untouched);
  for (let i = 0; i < 14; i++) expect(hitTop(end, i * 300 + 10, -290)).toBeNull();
  expect(end.cells.has("0,-2")).toBe(false);
  expect(end.boxes.map(card => card.id)).toEqual(source.map(card => card.id));
});

it("U21e 포트 영역이 큰 상자 경계를 드나들어도 판정·겹침 순서와 검증을 보존한다", () => {
  const source = [box("a", 0), box("b", 0)];
  const ix = refreshHitIndex(null, source), cells = ix.cells;
  const expanded = [{ ...source[0], hitExtras: [{ x: -20000, y: -20000, w: 40000, h: 40000 }] }, source[1]];
  const next = refreshHitIndex(ix, expanded);
  expect(next.cells).toBe(cells);
  expect(next.large.map(card => card.id)).toEqual(["a"]);
  expect(hitTop(next, -10000, -10000)?.id).toBe("a");
  const end = refreshHitIndex(next, [source[1], source[0]]);
  expect(end.large).toHaveLength(0);
  expect(hitTop(end, -10000, -10000)).toBeNull();
  expect(hitTop(end, 10, 10)?.id).toBe("a");
  expect(() => refreshHitIndex(end, [{ ...source[0], w: NaN }, source[1]])).toThrow(RangeError);
});

it("U21e 원점 그대로인 위치 표는 포트 좌표를 다시 복사하지 않고 실제 이동만 변환한다", () => {
  const reads = vi.fn(() => -40);
  const source = [{ ...box("a", 0), hitExtras: [{ get x() { return reads(); }, y: 0, w: 20, h: 20 }] }];
  const positions = new Map([["a", { x: 0, y: 0 }]]);
  const first = refreshHitIndex(null, source, positions);
  reads.mockClear();
  const next = refreshHitIndex(first, source, positions);
  expect(reads).not.toHaveBeenCalled();
  expect(next.byId.get("a")!.hitExtras).toBe(source[0].hitExtras);
  const moved = refreshHitIndex(next, source, new Map([["a", { x: 500, y: 0 }]]));
  expect(hitTop(moved, 470, 10)?.id).toBe("a");
  expect(hitTop(moved, -30, 10)).toBeNull();
});

it("U13 sparse hit refresh copies only changed bodies and reindexes their extras", () => {
  const reads = vi.fn(() => 100);
  const source = Array.from({ length: 2000 }, (_, i) => ({ ...box(String(i), i * 300), get w() { return reads(); } }));
  const ix = refreshHitIndex(null, source), untouched = ix.byId.get("0"), cells = ix.cells;
  const changed = { ...source[999], w: 180, hitExtras: [{ x: -500, y: -500, w: 30, h: 30 }] };
  const next = source.map(card => card.id === "999" ? changed : card);
  reads.mockClear();
  expect(refreshHitIndex(ix, next, undefined, { base: source, cards: [changed] })).toBe(ix);
  expect(reads).not.toHaveBeenCalled(); expect(ix.byId.get("0")).toBe(untouched); expect(ix.cells).toBe(cells);
  expect(hitTop(ix, -490, -490)?.id).toBe("999");
  const removed = { ...changed, hitExtras: undefined };
  const end = next.map(card => card.id === "999" ? removed : card);
  refreshHitIndex(ix, end, undefined, { base: next, cards: [removed] });
  expect(hitTop(ix, -490, -490)).toBeNull();
  expect(() => refreshHitIndex(ix, end, undefined, { base: end, cards: [{ ...removed, w: NaN }] })).toThrow(RangeError);
  const reordered = [...end].reverse();
  expect(refreshHitIndex(ix, reordered).boxes.map(card => card.id)).toEqual(reordered.map(card => card.id));
});
