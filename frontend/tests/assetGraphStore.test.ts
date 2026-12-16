// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { makeStore } from "../src/lib/storage";
import { EMPTY_GRAPH_PLACE, GRAPH_PLACES_BUDGET, readGraphPlace, writeGraphPlace } from "../src/components/assets/graph/assetGraphStore";

beforeEach(() => localStorage.clear());
const stateOf = (n: number, width = 80) => {
  const ids = Array.from({ length: n }, (_, i) => `${"long/path/".repeat(Math.ceil(width / 10))}${i}`);
  const points = Object.fromEntries(ids.map((id, i) => [id, { x: 10 - i * 1.25, y: i / 3 }]));
  return { selected: ids.map(id => `kw:${id}`), picked: ids, pins: points, anchors: points, view: { x: 12, y: -23, z: .02 } };
};

it("round trips 2000 selected cards, held anchors and accumulated folder/file pins without truncation", () => {
  const store = makeStore("test."), state = stateOf(2000, 20);
  state.pins = { ...state.pins, ...Object.fromEntries(Object.entries(state.pins).map(([id, p]) => [`folder/${id}`, p])) };
  expect(writeGraphPlace(store, "mixed", state)).toBe("ok");
  expect(readGraphPlace(store, "mixed")).toEqual(state);
  expect(localStorage.getItem("test.graph.places")!.length).toBeLessThanOrEqual(GRAPH_PLACES_BUDGET);
});
it("evicts oldest other places first, keeping the current place whole", () => {
  const store = makeStore("test."), state = stateOf(1200);
  for (const place of ["old", "new", "current"]) expect(writeGraphPlace(store, place, state)).toBe("ok");
  expect(readGraphPlace(store, "old")).toEqual(EMPTY_GRAPH_PLACE);
  expect(readGraphPlace(store, "new")).toEqual(state);
  expect(readGraphPlace(store, "current")).toEqual(state);
});
it("over-budget current place reports budget and preserves all previous bytes", () => {
  const store = makeStore("test.");
  writeGraphPlace(store, "old", stateOf(10));
  writeGraphPlace(store, "current", stateOf(10));
  const before = localStorage.getItem("test.graph.places");
  expect(writeGraphPlace(store, "current", stateOf(2000, 250))).toBe("budget");
  expect(localStorage.getItem("test.graph.places")).toBe(before);
});
it("quota failure reports storage and preserves every previous place", () => {
  const store = makeStore("test.");
  writeGraphPlace(store, "old", stateOf(10));
  const before = localStorage.getItem("test.graph.places");
  const full = { ...store, trySetJSON: vi.fn(() => false) };
  expect(writeGraphPlace(full, "current", stateOf(2000, 20))).toBe("storage");
  expect(full.trySetJSON).toHaveBeenCalledOnce();
  expect(localStorage.getItem("test.graph.places")).toBe(before);
});
it("legacy stores still write through setJSON", () => {
  const store = { ...makeStore("legacy."), trySetJSON: undefined };
  expect(writeGraphPlace(store, "current", stateOf(2))).toBe("ok");
  expect(readGraphPlace(store, "current")).toEqual(stateOf(2));
});
it("the 200-place cap never evicts the current numeric-looking place", () => {
  const store = makeStore("test."), state = stateOf(1);
  store.setJSON("graph.places", Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`other/${i}`, state])));
  expect(writeGraphPlace(store, "1", state)).toBe("ok");
  expect(readGraphPlace(store, "1")).toEqual(state);
  expect(readGraphPlace(store, "other/0")).toEqual(EMPTY_GRAPH_PLACE);
  expect(Object.keys(store.loadJSON<object>("graph.places")!)).toHaveLength(200);
});
it("retains shape validation and clamps invalid zoom to a positive minimum", () => {
  const store = makeStore("test.");
  store.setJSON("graph.places", { p: { selected: [null, "a", "a"], picked: [1, "b"], pins: { good: { x: -1, y: 0 }, bad: { x: "1", y: 0 } }, view: { x: 0, y: 0, z: -1 } } });
  expect(readGraphPlace(store, "p")).toEqual({ selected: ["a"], picked: ["b"], pins: { good: { x: -1, y: 0 } }, anchors: {}, view: { x: 0, y: 0, z: .02 } });
});


it.each([false, true])("budget member accounting keeps the previous eviction result (empty current: %s)", empty => {
  const state = empty ? EMPTY_GRAPH_PLACE : stateOf(20), place = '1';
  const initial = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i % 2 ? `old/\"${i}\n` : String(i + 2), { selected: ["x".repeat(6500)], pins: {}, anchors: {}, picked: [] }]));
  const expected: Record<string, unknown> = { ...initial };
  if (!empty) expected[place] = state;
  const keys = Object.keys(expected), others = keys.filter(key => key !== place);
  for (let i = 0; i < keys.length - 200; i++) delete expected[others[i]];
  for (const key of Object.keys(expected)) {
    if (JSON.stringify(expected).length <= GRAPH_PLACES_BUDGET) break;
    if (key !== place) delete expected[key];
  }
  const store = makeStore("linear."); store.setJSON("graph.places", initial);
  const save = vi.fn(() => true), stringify = vi.spyOn(JSON, "stringify");
  try {
    expect(writeGraphPlace({ ...store, trySetJSON: save }, place, state)).toBe("ok");
    // Budget work serializes single members, never the shrinking whole object.
    expect(stringify.mock.calls.every(([value]) => Object.keys(value).length <= 1)).toBe(true);
    expect(save).toHaveBeenCalledExactlyOnceWith("graph.places", expected);
  } finally { stringify.mockRestore(); }
});

it.each([0, 1])("preserves the exact JSON budget boundary plus %i characters", extra => {
  const store = makeStore("boundary."), state = { ...EMPTY_GRAPH_PLACE, selected: [""] };
  state.selected[0] = "x".repeat(GRAPH_PLACES_BUDGET - JSON.stringify({ current: state }).length + extra);
  store.setJSON("graph.places", { old: stateOf(1) });
  const before = localStorage.getItem("boundary.graph.places");
  expect(writeGraphPlace(store, "current", state)).toBe(extra ? "budget" : "ok");
  if (extra) expect(localStorage.getItem("boundary.graph.places")).toBe(before);
  else {
    expect(localStorage.getItem("boundary.graph.places")!.length).toBe(GRAPH_PLACES_BUDGET);
    expect(readGraphPlace(store, "old")).toEqual(EMPTY_GRAPH_PLACE);
    expect(readGraphPlace(store, "current")).toEqual(state);
  }
});
