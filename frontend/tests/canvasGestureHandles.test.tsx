// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCanvasGestures, type CanvasGestureActive, type CanvasGestures } from "../src/features/canvas/gestures";
import type { SceneCard, SceneEdge, SceneGroup } from "../src/lib/scenes";
import { useSceneHistory } from "../src/lib/useSceneHistory";
import { createMovePreview } from "../src/features/canvas/movePreview";
import { withCanvasReferences } from "../src/features/canvas/references";

vi.mock("../src/lib/sceneCardLinks", () => ({
  reviveCardGenerations: vi.fn(), markCardGenerationsRemoved: vi.fn(async () => {}),
  mergeCardLinksIntoScenes: () => null, serverCardLinks: () => ({}),
}));

const card = (id: string, x: number): SceneCard => ({ id, kind: "text", x, y: 0, text: id });
const rect = { x: 0, y: 0, w: 100, h: 100 };
let root: Root, host: HTMLDivElement;
let cardsRef: { current: SceneCard[] }, edgesRef: { current: SceneEdge[] }, groupsRef: { current: SceneGroup[] };
let activeRef: { current: CanvasGestureActive | null };
let history: ReturnType<typeof useSceneHistory>, gestures: CanvasGestures;
let alive: boolean;
const saved = vi.fn();
it.each(["finish", "cancel"])("U21b: no movement means no preview notification (%s)", ending => {
  const preview = createMovePreview(), notify = vi.fn();
  preview.subscribe(notify);
  const move = gestures.beginCardMove(["a"], [], preview);
  expect(preview.getSnapshot()).toBeNull(); expect(notify).not.toHaveBeenCalled();
  if (ending === "finish") move.finish(); else move.cancel();
  preview.acknowledge(cardsRef.current, groupsRef.current);
  expect(notify).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
});

it.each(["same", "lock", "delete", "group"])("U21b: finish reuses only the unchanged preview (%s)", change => {
  const preview = createMovePreview(), notify = vi.fn();
  preview.subscribe(notify);
  const move = gestures.beginCardMove(["a"], [], preview);
  move.preview({ positions: { a: { x: 88, y: 22 } } });
  const last = preview.getSnapshot(); notify.mockClear();
  if (change === "lock") groupsRef.current = [{ id: "lock", name: "lock", cardIds: ["a"], locked: true }];
  if (change === "delete") cardsRef.current = cardsRef.current.filter(card => card.id !== "a");
  if (change === "group") groupsRef.current = [{ id: "g", name: "new", cardIds: ["a"] }];
  move.finish();
  if (change === "same") {
    expect(notify).not.toHaveBeenCalled(); expect(preview.getSnapshot()).toBe(last);
  } else {
    expect(notify).toHaveBeenCalledTimes(1); expect(preview.getSnapshot()).not.toBe(last);
    if (change !== "group") expect(preview.getSnapshot()?.positions.a).toBeUndefined();
  }
  preview.acknowledge(cardsRef.current, groupsRef.current);
  expect(preview.getSnapshot()).toBeNull();
});

it("U21f: unchanged generation references do not publish a second final preview", () => {
  const cs = { current: [card("a", 0), { ...card("g", 100), kind: "generation", refs: [] }] as SceneCard[] };
  const preview = createMovePreview(), notify = vi.fn(); preview.subscribe(notify);
  const ports = createCanvasGestures({ cardsRef: cs, groupsRef, edgesRef, setCards: vi.fn(), setGroups: vi.fn(), history,
    current: () => true, activeRef, withGenerationRefs: (cards, edges) => withCanvasReferences(cards, edges, {}), cardSize: () => ({ w: 20, h: 20 }) });
  const move = ports.beginCardMove(["a"], [], preview);
  move.preview({ positions: { a: { x: 80, y: 20 } } });
  const last = preview.getSnapshot(); notify.mockClear();
  move.finish();
  expect(notify).not.toHaveBeenCalled();
  expect(preview.getSnapshot()).toBe(last);
});

it("U18: GPU 30걸음은 문서를 쓰지 않고 놓을 때 한 번, DOM과 같은 좌표·Undo·Redo", () => {
  const preview = createMovePreview(), write = vi.fn(setCards), writeGroup = vi.fn(setGroups);
  const gpu = createCanvasGestures({ cardsRef, edgesRef, groupsRef, setCards: write, setGroups: writeGroup, history,
    current: () => alive, activeRef, withGenerationRefs: reconcile, cardSize: () => ({ w: 20, h: 20 }) });
  const move = gpu.beginCardMove(["a"], [], preview);
  for (let step = 1; step <= 30; step++) move.preview({ positions: { a: { x: step * 8, y: 16 } } });
  expect(write).toHaveBeenCalledTimes(0);
  expect(writeGroup).toHaveBeenCalledTimes(0);
  expect(cardsRef.current[0].x).toBe(0);
  expect(preview.getSnapshot()?.positions.a).toEqual({ x: 240, y: 16 });
  move.finish();
  expect(write).toHaveBeenCalledTimes(1);
  expect(cardsRef.current[0].x).toBe(240);
  expect(preview.getSnapshot()).not.toBeNull();
  preview.acknowledge(cardsRef.current, groupsRef.current);
  expect(preview.getSnapshot()).toBeNull();
  history.undo(); expect(cardsRef.current[0].x).toBe(0);
  history.redo(); expect(cardsRef.current[0].x).toBe(240);
});

it.each(["card", "group"])("U18: %s 혼합 8장 preview·원점 복귀·소속 확정은 DOM과 같다", route => {
  const results: unknown[] = [];
  for (const deferred of [false, true]) {
    const preview = createMovePreview();
    const cs = { current: Array.from({ length: 8 }, (_, i) => ({ ...card(String(i), i * 100), kind: (["memo", "text", "list", "set", "table", "stroke", "reference", "comfy"] as const)[i] })) };
    const gs = { current: [{ id: "g", name: "g", cardIds: cs.current.map(c => c.id), rect }] as SceneGroup[] };
    const wc = vi.fn(), wg = vi.fn(), persist = vi.fn();
    const ports = createCanvasGestures({ cardsRef: cs, groupsRef: gs, edgesRef: { current: [] }, setCards: wc, setGroups: wg,
      history: { beginGesture: vi.fn(), endGesture: vi.fn(), persist }, current: () => true, activeRef: { current: null },
      withGenerationRefs: value => value, cardSize: () => ({ w: 20, h: 20 }) });
    const move = route === "card" ? ports.beginCardMove(cs.current.map(c => c.id), ["g"], deferred ? preview : undefined)
      : ports.beginGroupMove(cs.current.map(c => c.id), ["g"], deferred ? preview : undefined);
    for (let n = 1; n <= 30; n++) move.preview({ positions: Object.fromEntries(cs.current.map((c, i) => [c.id, { x: i * 100 + n * 8, y: n * 8 }])), rects: { g: { ...rect, x: n * 8, y: n * 8 } } });
    if (deferred) { expect(wc).not.toHaveBeenCalled(); expect(wg).not.toHaveBeenCalled(); }
    move.preview({ positions: Object.fromEntries(cs.current.map((c, i) => [c.id, { x: i * 100, y: 0 }])), rects: { g: rect } });
    move.preview({ positions: { "0": { x: 88, y: 176 } }, rects: { g: { ...rect, x: 88, y: 176 } } });
    if (deferred) { expect(wc).not.toHaveBeenCalled(); expect(wg).not.toHaveBeenCalled(); }
    move.finish();
    if (deferred) { expect(wc).toHaveBeenCalledTimes(1); expect(wg).toHaveBeenCalledTimes(1); }
    expect(persist).toHaveBeenCalledTimes(1);
    results.push({ cards: cs.current, groups: gs.current });
  }
  expect(results[1]).toEqual(results[0]);
});

it.each(["finish", "cancel"])("U18: 원격 내용·위치·삭제·잠금 뒤 %s는 DOM 기준과 같다", ending => {
  const results: unknown[] = [];
  for (const deferred of [false, true]) {
    const preview = createMovePreview(), cs = { current: [card("a", 0), card("b", 100), card("c", 200), card("d", 300)] };
    const gs = { current: [] as SceneGroup[] }, writes = vi.fn(), persist = vi.fn();
    const port = createCanvasGestures({ cardsRef: cs, groupsRef: gs, edgesRef: { current: [] }, setCards: writes, setGroups: vi.fn(),
      history: { beginGesture: vi.fn(), endGesture: vi.fn(), persist }, current: () => true, activeRef: { current: null },
      withGenerationRefs: value => value, cardSize: () => ({ w: 20, h: 20 }) });
    const move = port.beginCardMove(["a", "b", "c", "d"], [], deferred ? preview : undefined);
    move.preview({ positions: { a: { x: 80, y: 8 }, b: { x: 180, y: 8 }, c: { x: 280, y: 8 }, d: { x: 380, y: 8 } } });
    cs.current = [{ ...card("a", 900), text: "remote" }, card("b", 800), card("d", 700), card("new", 600)];
    gs.current = [{ id: "locked", name: "locked", locked: true, cardIds: ["b"] }];
    writes.mockClear(); move.rebase();
    if (deferred) {
      expect(writes).not.toHaveBeenCalled();
      expect(preview.getSnapshot()?.positions).toEqual({ a: { x: 80, y: 8 }, d: { x: 380, y: 8 } });
    }
    if (ending === "cancel") move.cancel(); else move.finish();
    results.push({ cards: cs.current, groups: gs.current, saved: persist.mock.calls });
  }
  expect(results[1]).toEqual(results[0]);
});

it("U18: 중간 저장 후 Esc는 이동만 버리고 다른 편집을 보존한다", () => {
  const preview = createMovePreview();
  const move = gestures.beginCardMove(["a"], [], preview);
  move.preview({ positions: { a: { x: 80, y: 24 } } });
  move.materialize!(); expect(cardsRef.current[0].x).toBe(80);
  history.persist(cardsRef.current, [], []);
  cardsRef.current = cardsRef.current.map(c => c.id === "b" ? { ...c, text: "other edit" } : c);
  history.persist(cardsRef.current, [], []);
  move.preview({ positions: { a: { x: 160, y: 24 } } }); move.cancel();
  expect(cardsRef.current[0].x).toBe(0); expect(cardsRef.current[1].text).toBe("other edit");
  preview.acknowledge(cardsRef.current, groupsRef.current); expect(preview.getSnapshot()).toBeNull();
});

it("U18: 반영 확인은 배열·제스처가 맞을 때만, 버린 세션의 알림은 다음 끌기를 지우지 않는다", () => {
  const store = createMovePreview(), old = {}, next = {}, cards = [card("a", 0)], groups: SceneGroup[] = [];
  store.begin(old); store.update(old, { a: { x: 100, y: 0 } }, {}); store.close(old, cards, groups);
  store.acknowledge([...cards], groups); expect(store.getSnapshot()?.positions.a.x).toBe(100);
  store.begin(next); store.update(next, { a: { x: 200, y: 0 } }, {});
  store.update(old, { a: { x: 999, y: 0 } }, {}); store.close(old, cards, groups); store.acknowledge(cards, groups);
  expect(store.getSnapshot()?.positions.a.x).toBe(200);
  store.clear(); store.update(next, { a: { x: 999, y: 0 } }, {}); expect(store.getSnapshot()).toBeNull();
});
it("U18 3차: 닫힌 표시의 옛/부분 커밋은 기다리되 별도 문서 변경에는 표시를 버린다", () => {
  const store = createMovePreview(), token = {}, before = [card("a", 0)], groups: SceneGroup[] = [];
  const final = [card("a", 100)], finalGroups: SceneGroup[] = [{ id: "g", name: "g", cardIds: ["a"] }];
  store.acknowledge(before, groups);
  store.begin(token); store.update(token, { a: { x: 100, y: 0 } }, {}); store.close(token, final, finalGroups);
  store.acknowledge(before, groups); expect(store.getSnapshot()).not.toBeNull();
  store.acknowledge(final, groups); expect(store.getSnapshot()).not.toBeNull();
  store.acknowledge([card("a", 20)], groups); expect(store.getSnapshot()).toBeNull();
});

const reconcile = vi.fn((cards: SceneCard[]) => cards);
const setCards = (next: SceneCard[] | ((cards: SceneCard[]) => SceneCard[])) => {
  cardsRef.current = typeof next === "function" ? next(cardsRef.current) : next;
};
const setEdges = (next: SceneEdge[] | ((edges: SceneEdge[]) => SceneEdge[])) => {
  edgesRef.current = typeof next === "function" ? next(edgesRef.current) : next;
};
const setGroups = (next: SceneGroup[] | ((groups: SceneGroup[]) => SceneGroup[])) => {
  groupsRef.current = typeof next === "function" ? next(groupsRef.current) : next;
};

it("잠긴 멤버·수동 틀은 다른 그룹과 함께 끌어도 멈추고 잠긴 그룹으로 편입하지 않는다", () => {
  groupsRef.current = [{ id: "locked", name: "잠김", locked: true, cardIds: ["a"], rect },
    { id: "open", name: "열림", cardIds: ["b"], rect: { ...rect, x: 200 } }];
  const move = gestures.beginGroupMove(["a", "b"], ["locked", "open"]);
  move.preview({ positions: { a: { x: 999, y: 0 }, b: { x: 250, y: 0 } }, rects: { locked: { ...rect, x: 999 }, open: { ...rect, x: 250 } } });
  move.finish();
  expect(cardsRef.current.map(card => card.x)).toEqual([0, 250]);
  expect(groupsRef.current.map(group => group.rect?.x)).toEqual([0, 250]);
  expect(gestures.beginCardResize("a").preview({ w: 99, h: 99 })).toBe(false);
  expect(gestures.beginGroupResize("locked", rect).preview({ ...rect, w: 999 })).toBe(false);
  const cardMove = gestures.beginCardMove(["b"], []);
  cardMove.preview({ positions: { b: { x: 20, y: 20 } } });
  cardMove.finish({ startFrames: [{ id: "locked", frame: rect }] });
  expect(groupsRef.current.find(group => group.id === "locked")!.cardIds).toEqual(["a"]);
});

it("다른 그룹 크기를 늘려도 겹친 잠긴 멤버를 가져가지 않는다", () => {
  groupsRef.current = [{ id: "locked", name: "잠김", locked: true, cardIds: ["a"], rect },
    { id: "open", name: "열림", cardIds: ["b"], rect: { ...rect, x: 200 } }];
  const resize = gestures.beginGroupResize("open", { ...rect, x: 200 });
  resize.preview({ ...rect, w: 400 }); resize.finish({ containedIds: ["a", "b"] });
  expect(groupsRef.current.map(group => group.cardIds)).toEqual([["a"], ["b"]]);
});

it("12-11 접힌 그룹은 놓기로 받지 않는다 — 펼친 틀 자리에 놓아도, 빠르게 튕겨 낸 카드가 떨어져도 숨지 않는다", () => {
  groupsRef.current = [{ id: "fold", name: "접힘", collapsed: true, cardIds: ["a"], rect }];
  cardsRef.current = [card("a", 0), card("b", 400), card("c", 600)];
  const drop = gestures.beginCardMove(["b"], []);
  drop.preview({ positions: { b: { x: 40, y: 40 } } }); drop.finish({ startFrames: [{ id: "fold", frame: rect }] });
  expect(groupsRef.current.map(group => [group.id, group.cardIds])).toEqual([["fold", ["a"]]]);
  groupsRef.current = [...groupsRef.current, { id: "open", name: "열림", cardIds: ["c"], rect: { ...rect, x: 600 } }];
  const fast = gestures.beginCardMove(["c"], []);
  fast.preview({ positions: { c: { x: 40, y: 40 } } });
  fast.finish({ startFrames: [{ id: "fold", frame: rect }, { id: "open", frame: { ...rect, x: 600 } }], ejected: new Set(["c"]) });
  expect(groupsRef.current.map(group => [group.id, group.cardIds])).toEqual([["fold", ["a"]]]);
});

it("12-11 다른 그룹 크기를 늘려도 접힌 그룹의 숨은 멤버는 가져오지 않는다 — 넘겨준 목록·직접 계산 둘 다", () => {
  const twoGroups = () => [{ id: "fold", name: "접힘", collapsed: true, cardIds: ["a"], rect },
    { id: "open", name: "열림", cardIds: ["b"], rect: { ...rect, x: 200 } }];
  groupsRef.current = twoGroups();
  const given = gestures.beginGroupResize("open", { ...rect, x: 200 });
  given.preview({ x: 0, y: 0, w: 400, h: 100 }); given.finish({ containedIds: ["a", "b"] });
  expect(groupsRef.current.map(group => [group.id, group.cardIds])).toEqual([["fold", ["a"]], ["open", ["b"]]]);
  groupsRef.current = twoGroups();
  const computed = gestures.beginGroupResize("open", { ...rect, x: 200 });
  computed.preview({ x: 0, y: 0, w: 400, h: 100 }); computed.finish();
  expect(groupsRef.current.map(group => [group.id, group.cardIds])).toEqual([["fold", ["a"]], ["open", ["b"]]]);
});

it("F: 잠긴 제목은 다른 카드·그룹과 함께 이동하거나 크기를 바꿀 수 없다", () => {
  cardsRef.current = [{ ...card("a", 0), kind: "head", locked: true }, card("b", 200)];
  groupsRef.current = [{ id: "g", name: "그룹", cardIds: ["a", "b"], rect }];
  const move = gestures.beginGroupMove(["a", "b"], ["g"]);
  move.preview({ positions: { a: { x: 100, y: 100 }, b: { x: 300, y: 100 } } }); move.finish();
  expect(cardsRef.current.map(card => card.x)).toEqual([0, 300]);
  expect(gestures.beginCardResize("a").preview({ w: 99, h: 99 })).toBe(false);
});

it("끌기 도중 받은 잠금은 rebase·다음 걸음·그룹 편입에도 즉시 적용한다", () => {
  groupsRef.current = [{ id: "g", name: "그룹", cardIds: ["a"], rect }];
  const move = gestures.beginCardMove(["a"], ["g"]);
  move.preview({ positions: { a: { x: 40, y: 0 } }, rects: { g: { ...rect, x: 40 } } });
  cardsRef.current = [card("a", 0), card("b", 200)];
  groupsRef.current = [{ id: "g", name: "그룹", cardIds: ["a"], rect, locked: true }];
  move.rebase(); move.preview({ positions: { a: { x: 80, y: 0 } } }); move.finish();
  expect(cardsRef.current[0].x).toBe(0); expect(groupsRef.current[0].rect).toEqual(rect);
});
function port(current = () => alive) {
  return createCanvasGestures({ cardsRef, edgesRef, groupsRef, setCards, setGroups, history, current,
    activeRef, withGenerationRefs: reconcile, cardSize: (item) => ({ w: item.w ?? 20, h: item.h ?? 20 }) });
}
function Harness() {
  history = useSceneHistory({ sceneId: "gesture-handles", initialSnapshot: { cards: cardsRef.current, edges: [], groups: groupsRef.current },
    sceneIdRef: { current: "gesture-handles" }, cardsRef, edgesRef, groupsRef, setCards, setEdges, setGroups,
    clearSelection: () => {}, onChange: saved, frozenRef: { current: false } });
  gestures = port();
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network in isolated gesture test"); }));
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("Unexpected socket in isolated gesture test"); } });
  localStorage.clear(); sessionStorage.clear(); saved.mockClear(); reconcile.mockClear();
  cardsRef = { current: [card("a", 0), card("b", 200)] };
  edgesRef = { current: [] }; groupsRef = { current: [] }; activeRef = { current: null }; alive = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  act(() => root.render(<Harness />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("이동 손잡이는 시작 때 잡은 ID의 기하만 바꾸고 Esc는 그사이 편집·결과·삭제를 보존한다", () => {
  const move = gestures.beginCardMove(["a", "b"], []);
  move.preview({ positions: { a: { x: 40, y: 30 }, b: { x: 240, y: 30 }, foreign: { x: 9, y: 9 } } });
  cardsRef.current = [{ ...cardsRef.current[0], text: "edited", genIds: ["result"] }, card("new", 700)];
  history.persist(cardsRef.current, [], []);
  move.cancel();
  expect(cardsRef.current.map((item) => [item.id, item.x, item.y, item.text])).toEqual([["a", 0, 0, "edited"], ["new", 700, 0, "new"]]);
  expect(cardsRef.current[0].genIds).toEqual(["result"]);
  expect(activeRef.current).toBeNull();
  history.undo();
  expect(cardsRef.current.map((item) => item.id)).toEqual(["a", "b"]);
});

it("다음 끌기는 앞 끌기를 먼저 확정하고 옛 token은 새 끌기를 바꾸거나 닫지 못한다", () => {
  const move = gestures.beginCardMove(["a"], []);
  move.preview({ positions: { a: { x: 40, y: 0 }, b: { x: 900, y: 0 } } });
  const resize = port().beginCardResize("b");
  const active = activeRef.current;
  expect(saved).toHaveBeenCalledTimes(1);
  expect(cardsRef.current[1].x).toBe(200);
  expect(move.preview({ positions: { a: { x: 999, y: 0 } } })).toBe(false);
  move.cancel(); move.finish(); move.rebase();
  expect(activeRef.current).toBe(active);
  resize.preview({ w: 80, h: 90 }); resize.finish();
  history.undo(); expect(cardsRef.current[1].w).toBeUndefined(); expect(cardsRef.current[0].x).toBe(40);
  history.undo(); expect(cardsRef.current[0].x).toBe(0);
  expect(reconcile).toHaveBeenCalledTimes(1);
});

it("다른 문서 세대의 옛 port·handle은 새 active를 탈취하거나 새 문서를 쓰지 못한다", () => {
  const old = gestures.beginCardMove(["a"], []);
  alive = false; activeRef.current = null; history.endGesture();
  const next = port(() => true).beginCardResize("a");
  const active = activeRef.current;
  old.preview({ positions: { a: { x: 999, y: 0 } } }); old.rebase(); old.cancel(); old.finish();
  gestures.beginCardResize("a").cancel();
  expect(activeRef.current).toBe(active); expect(saved).not.toHaveBeenCalled();
  next.preview({ w: 80, h: 90 }); next.finish();
  expect(cardsRef.current[0].x).toBe(0); expect(cardsRef.current[0].w).toBe(80);
});

it("없는 대상을 시작하거나 잘못된 기하를 보내도 현재 끌기는 그대로 유지한다", () => {
  const move = gestures.beginCardMove(["a"], []);
  const active = activeRef.current;
  gestures.beginCardMove(["gone"], []).finish();
  gestures.beginGroupMove([], ["gone"]).cancel();
  gestures.beginCardResize("gone").finish();
  gestures.beginGroupResize("gone", rect).finish();
  expect(activeRef.current).toBe(active);
  expect(move.preview({ positions: { a: { x: Number.NaN, y: 9 } } })).toBe(false);
  expect(cardsRef.current[0].x).toBe(0);
  move.finish(); expect(saved).not.toHaveBeenCalled();
});

it("가져온 문서의 객체 속성명 같은 ID도 시작 때 지정한 대상만 바꾼다", () => {
  cardsRef.current = [card("a", 0), card("toString", 200), card("constructor", 400)];
  const move = gestures.beginCardMove(["a"], []);
  move.preview({ positions: { a: { x: 40, y: 0 }, toString: { x: 999, y: 0 }, constructor: { x: 999, y: 0 } } });
  expect(cardsRef.current.map((item) => item.x)).toEqual([40, 200, 400]);
  move.cancel(); expect(cardsRef.current.map((item) => item.x)).toEqual([0, 200, 400]);
  const named = gestures.beginCardMove(["toString"], []);
  named.preview({ positions: { toString: { x: 240, y: 0 } } }); named.cancel();
  expect(cardsRef.current.map((item) => item.x)).toEqual([0, 200, 400]);
});

it("원래 없던 카드 크기는 Esc 뒤에도 없고 버린 끌기가 redo를 소비하지 않는다", () => {
  cardsRef.current = [{ ...cardsRef.current[0], text: "typed" }, cardsRef.current[1]];
  history.persist(cardsRef.current, []); history.undo();
  const resize = gestures.beginCardResize("a");
  resize.preview({ w: 60, h: 80 });
  history.persist(cardsRef.current, []);
  resize.cancel();
  expect(cardsRef.current[0].w).toBeUndefined(); expect(cardsRef.current[0].h).toBeUndefined();
  history.redo(); expect(cardsRef.current[0].text).toBe("typed");
});

it("움직이기 전 rebase는 최신 크기를 Undo 출발점으로 삼고 이후 rebase는 기하만 재적용한다", () => {
  const resize = gestures.beginCardResize("a");
  cardsRef.current = [{ ...cardsRef.current[0], w: 330, h: 200 }, cardsRef.current[1]];
  history.commitDerivedState({ cards: cardsRef.current, edges: [], groups: [] });
  resize.rebase(); resize.preview({ w: 400, h: 240 });
  cardsRef.current = [{ ...cardsRef.current[0], w: 330, h: 200, text: "arrived" }, cardsRef.current[1]];
  resize.rebase(); expect(cardsRef.current[0]).toMatchObject({ w: 400, h: 240, text: "arrived" });
  resize.cancel(); expect(cardsRef.current[0]).toMatchObject({ w: 330, h: 200, text: "arrived" });
});

it("통째 이동의 멤버는 재배정하지 않고 삭제된 시작 프레임은 되살리지 않는다", () => {
  groupsRef.current = [{ id: "whole", name: "whole", cardIds: ["a"], rect }, { id: "gone", name: "gone", cardIds: ["b"], rect }];
  const move = gestures.beginCardMove(["a"], ["whole"]);
  move.preview({ positions: { a: { x: 220, y: 0 } }, rects: { whole: { ...rect, x: 220 } } });
  groupsRef.current = groupsRef.current.filter((item) => item.id !== "gone");
  move.finish({ startFrames: [{ id: "gone", frame: { ...rect, x: 200 } }], ejected: new Set(["a"]) });
  expect(groupsRef.current).toEqual([{ id: "whole", name: "whole", cardIds: ["a"], rect: { ...rect, x: 220 } }]);
  const single = gestures.beginCardMove(["b"], []);
  single.preview({ positions: { b: { x: 220, y: 0 } } });
  single.finish({ startFrames: [{ id: "gone", frame: { ...rect, x: 200 } }] });
  expect(groupsRef.current.map((item) => item.id)).toEqual(["whole"]);
});

it("느리게 프레임 밖에 놓으면 멤버를 유지하고 빠른 이탈만 기존 소속을 뺀다", () => {
  groupsRef.current = [{ id: "g", name: "g", cardIds: ["a"], rect }];
  const frames = [{ id: "g", frame: rect }];
  const slow = gestures.beginCardMove(["a"], []);
  slow.preview({ positions: { a: { x: 400, y: 0 } } }); slow.finish({ startFrames: frames });
  expect(groupsRef.current[0].cardIds).toEqual(["a"]);
  const fast = gestures.beginCardMove(["a"], []);
  fast.preview({ positions: { a: { x: 500, y: 0 } } }); fast.finish({ startFrames: frames, ejected: new Set(["a"]) });
  expect(groupsRef.current).toEqual([]);
});

it("자동 그룹의 no-move rebase 뒤 Esc는 rect를 만들지 않고 놓기는 최신 관측 프레임으로 고정한다", () => {
  groupsRef.current = [{ id: "g", name: "g", cardIds: ["a"] }];
  const resized = gestures.beginGroupResize("g", rect);
  resized.rebase({ ...rect, w: 200 }); resized.preview({ ...rect, w: 220 }); resized.cancel();
  expect(groupsRef.current[0].rect).toBeUndefined();
  const pressed = gestures.beginGroupResize("g", rect);
  pressed.rebase({ ...rect, w: 200 }); pressed.finish({ containedIds: ["a", "deleted"] });
  expect(groupsRef.current[0].rect).toEqual({ ...rect, w: 200 });
  expect(groupsRef.current[0].cardIds).toEqual(["a"]);
});

it("그룹 크기 확정은 기존 멤버를 보존하고 실존 관측 카드만 옮기며 삭제된 대상은 아무 소속도 바꾸지 않는다", () => {
  groupsRef.current = [{ id: "target", name: "target", cardIds: ["a"], rect }, { id: "other", name: "other", cardIds: ["b"] }];
  const resized = gestures.beginGroupResize("target", rect);
  resized.preview({ ...rect, w: 300 }); resized.finish({ containedIds: ["b", "deleted"] });
  expect(groupsRef.current.map((item) => [item.id, item.cardIds])).toEqual([["target", ["a", "b"]]]);
  const deleted = gestures.beginGroupResize("target", rect);
  deleted.preview({ ...rect, w: 400 }); groupsRef.current = [{ id: "other", name: "other", cardIds: ["b"] }];
  const before = saved.mock.calls.length;
  deleted.finish({ containedIds: ["b"] });
  expect(groupsRef.current).toEqual([{ id: "other", name: "other", cardIds: ["b"] }]);
  expect(saved).toHaveBeenCalledTimes(before);
});
