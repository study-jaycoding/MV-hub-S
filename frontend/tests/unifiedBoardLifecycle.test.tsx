// @vitest-environment jsdom
import { act, useRef, useSyncExternalStore, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reconcileUnifiedCards, unifiedBoardEnabled, unifiedStack, useUnifiedBoard, type UnifiedBox } from "../src/lib/useUnifiedBoard";
import { createUnifiedStack, unifiedCardBox } from "../src/lib/unifiedBoardStore";
import { buildHitIndex, updateHitIndex, queryRect } from "../src/features/canvas/gpu/gpuHit";
import { comfyCardRunning, comfyRunningScope, setComfyRunning } from "../src/lib/sceneComfyRunningStore";
import type { SceneCard } from "../src/lib/scenes";

vi.mock("../src/features/canvas/gpu/gpuHit", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuHit")>();
  return { ...real, buildHitIndex: vi.fn(real.buildHitIndex), updateHitIndex: vi.fn(real.updateHitIndex), queryRect: vi.fn(real.queryRect) };
});

const boxes: UnifiedBox[] = [
  { id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 },
  { id: "b", x: 80, y: 0, w: 100, h: 100, z: 1 },
  { id: "c", x: 160, y: 0, w: 100, h: 100, z: 2 },
  { id: "far", x: 600, y: 0, w: 100, h: 100, z: 3 },
];
let host: HTMLDivElement, root: Root;
let frames: FrameRequestCallback[];
let api: ReturnType<typeof useUnifiedBoard>;
let model: object, popup: boolean;
const cancelGesture = vi.fn();
function Board({ enabled = true, sceneId = "s", pinned = new Set<string>(), geometry = boxes }: { enabled?: boolean; sceneId?: string; pinned?: Set<string>; geometry?: UnifiedBox[] }) {
  const boardRef = useRef<HTMLDivElement>(null);
  api = useUnifiedBoard({ enabled, sceneId, model, boxes: geometry, pinned, boardRef,
    hit: () => ({ id: "a", part: "card" }), blocked: () => false, popupOpen: () => popup, startGeometry: () => {}, cancelGesture });
  const liveIds = useSyncExternalStore(api.store.subscribe, api.store.getSnapshot);
  useLayoutEffect(api.committed, [liveIds]);
  return <div ref={boardRef} onPointerDownCapture={api.pointerDown} onMouseDownCapture={api.mouseDown}>
    {[...liveIds].map(id => <div className="scene-card" data-id={id} key={id}><input /><div className="scroll" /></div>)}
  </div>;
}
const frame = () => act(() => { frames.splice(0).forEach(fn => fn(performance.now())); });
const ids = () => [...host.querySelectorAll<HTMLElement>(".scene-card")].map(el => el.dataset.id);
const show = (props: Parameters<typeof Board>[0] = {}) => act(() => root.render(<Board {...props} />));
beforeEach(() => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = []; model = {}; popup = false; cancelGesture.mockClear();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
  localStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("개발 표식은 정확한 1만 켜지고, 꺼진 수명 훅은 DOM·계측을 만들지 않는다", () => {
  expect(unifiedBoardEnabled()).toBe(false);
  localStorage.setItem("mvhub.canvas.unifiedBoard", "true"); expect(unifiedBoardEnabled()).toBe(false);
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); expect(unifiedBoardEnabled()).toBe(true);
  show({ enabled: false, pinned: new Set(["a"]) });
  const marks = performance.getEntriesByName?.("mvhub.unified.hover-start").length ?? 0;
  act(() => api.hover("a")); frame();
  expect(ids()).toEqual([]); expect(window.__mvhubUnifiedProbe).toBeUndefined();
  expect(performance.getEntriesByName?.("mvhub.unified.hover-start").length ?? 0).toBe(marks);
});

it("겹친 앞 카드를 연쇄로 올리되 떨어진 선택 카드를 덧붙이지 않는다", () => {
  expect([...unifiedStack(boxes, new Set(["a"]))]).toEqual(["a", "b", "c"]);
  expect([...unifiedStack(boxes, new Set(["b"]))]).toEqual(["b", "c"]);
  const ties = boxes.map(box => ({ ...box, z: 0 }));
  expect([...unifiedStack(ties, new Set(["a"]))]).toEqual(["a", "b", "c"]);
});

it("다음 프레임에 올리고, 최신 굽기 전엔 유지하며 준비된 같은 렌더에서 내린다", () => {
  show(); act(() => api.hover("a")); expect(ids()).toEqual([]);
  frame(); expect(ids()).toEqual(["a", "b", "c"]);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ liveCount: 3, hiddenCount: 3 });
  act(() => api.hover(null)); frame(); expect(ids()).toHaveLength(3);
  act(() => api.onAtlasFrame("old", model, () => true)); expect(ids()).toHaveLength(3);
  act(() => api.onAtlasFrame("s", {}, () => true)); expect(ids()).toHaveLength(3);
  act(() => api.onAtlasFrame("s", model, id => id !== "a")); expect(ids()).toHaveLength(3);
  act(() => api.onAtlasFrame("s", model, () => true)); expect(ids()).toEqual([]);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ liveCount: 0, hiddenCount: 0 });
});

it("초점·한글 조합·카드 안 스크롤은 굽기가 끝나도 유지한다", () => {
  show(); act(() => api.hover("a")); frame();
  const input = host.querySelector("input")!;
  act(() => { input.focus(); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); api.hover(null); });
  act(() => api.onAtlasFrame("s", model, () => true)); expect(ids()).toHaveLength(3);
  act(() => input.blur()); frame(); expect(ids()).toHaveLength(3);
  const scroll = host.querySelector<HTMLElement>(".scroll")!;
  act(() => { scroll.scrollTop = 30; scroll.dispatchEvent(new Event("scroll")); input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
  frame(); expect(ids()).toHaveLength(3);
  act(() => { scroll.scrollTop = 0; scroll.dispatchEvent(new Event("scroll")); }); frame(); expect(ids()).toHaveLength(0);
});

it("여러 실행·워크플로 로딩의 유지 집합은 수로 자르지 않고, 종료 후 새 모델 굽기를 기다린다", () => {
  show({ pinned: new Set(["a", "far"]) }); expect(ids()).toHaveLength(4);
  act(() => api.onAtlasFrame("s", model, () => true));
  model = {}; show(); expect(ids()).toHaveLength(4);
  act(() => api.onAtlasFrame("s", model, () => true)); expect(ids()).toHaveLength(0);
});

it("Comfy 판정은 runtime false, store, 로컬 실행, status를 카드 본문과 같은 순서로 쓴다", () => {
  const card = { id: "a", kind: "comfy", comfyCfg: { status: "running" } } as SceneCard;
  expect(comfyCardRunning(card, "test", false, true)).toBe(false);
  expect(comfyCardRunning(card, "test", undefined, false)).toBe(true);
  const idle = { ...card, comfyCfg: { ...card.comfyCfg, status: "idle" } } as SceneCard;
  expect(comfyCardRunning(idle, "test", undefined, true)).toBe(true);
  expect(comfyCardRunning(idle, "test", undefined, false)).toBe(false);
  const scope = comfyRunningScope("test", "scene");
  setComfyRunning(["a", "b"], true, scope);
  try {
    expect(comfyCardRunning(idle, scope, undefined, false)).toBe(true);
    expect(comfyCardRunning({ ...idle, id: "b" }, scope, undefined, false)).toBe(true);
  } finally { setComfyRunning(["a", "b"], false, scope); }
});

it("씬을 바꾸면 같은 id도 옛 유지 이유와 굽기 알림을 버린다", () => {
  show(); act(() => api.hover("a")); frame(); expect(ids()).toHaveLength(3);
  show({ sceneId: "new" }); expect(ids()).toHaveLength(0);
  act(() => api.onAtlasFrame("s", model, () => true)); expect(ids()).toHaveLength(0);
});

it("산 카드 없는 범위 미리보기 중 껐다 켜도 옛 순서가 hover를 막지 않는다", () => {
  show();
  act(() => { api.onAtlasFrame("s", model, () => true); api.preview(["far", "c", "b", "a"]); });
  expect(ids()).toHaveLength(0);
  show({ enabled: false }); show();
  act(() => { api.onAtlasFrame("s", model, () => true); api.hover("a"); }); frame();
  expect(ids()).toEqual(["a", "b", "c"]);
});

it("삭제된 카드는 교체 대기 중이어도 정리한다", () => {
  expect([...reconcileUnifiedCards(boxes.slice(1), new Set(["a", "b"]), new Set(), () => false)]).toEqual(["b", "c"]);
});


it("400장 중 바뀐 카드 이웃만 조회하고 유지·왕복 때 색인과 전체 정렬을 다시 만들지 않는다", () => {
  const grid = Array.from({ length: 400 }, (_, i) => ({ id: String(i), x: (i % 20) * 300, y: Math.floor(i / 20) * 300, w: 100, h: 100, z: i }));
  const stack = createUnifiedStack(grid);
  vi.mocked(buildHitIndex).mockClear(); vi.mocked(queryRect).mockClear();
  const sort = vi.spyOn(Array.prototype, "sort");
  expect(stack(new Set(["0"]))).toEqual(new Set(["0"]));
  expect(stack(new Set(["0", "1"]))).toEqual(new Set(["0", "1"]));
  expect(stack(new Set(["0"]))).toEqual(new Set(["0"]));
  expect(buildHitIndex).not.toHaveBeenCalled(); expect(queryRect).toHaveBeenCalledTimes(2); expect(sort).not.toHaveBeenCalled();
});

it("U5 stack updates only the changed box and refreshes overlap in both directions", () => {
  const grid = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), x: i * 300, y: 0, w: 100, h: 100, z: i }));
  const stack = createUnifiedStack(grid);
  expect(stack(new Set(["0"]))).toEqual(new Set(["0"]));
  const next = grid.map(box => box.id === "1" ? { ...box, x: 80 } : box);
  vi.mocked(updateHitIndex).mockClear(); stack.update(next);
  expect.soft(vi.mocked(updateHitIndex).mock.calls.map(call => call[1].length)).toEqual([1]);
  expect(stack(new Set(["0"]))).toEqual(new Set(["0", "1"]));
  stack.update(grid);
  expect(stack(new Set(["0"]))).toEqual(new Set(["0"]));
  vi.mocked(updateHitIndex).mockClear(); stack.update([...grid]);
  expect(updateHitIndex).not.toHaveBeenCalled();
});


it("3차 실제 격자: 옛 40px 여백의 C44=168·C64=151을 재현하고 새 그림 범위는 한 장만 올린다", () => {
  const grid = Array.from({ length: 400 }, (_, i) => ({ id: `C${i}`, x: i % 20 * 260, y: Math.floor(i / 20) * 200,
    w: i % 3 === 2 ? 220 : 200, h: i % 3 === 2 ? 160 : 120, z: i }));
  const old = createUnifiedStack(grid.map(b => ({ ...b, x: b.x - 40, y: b.y - 40, w: b.w + 80, h: b.h + 80 })));
  expect(old(new Set(["C44"])).size).toBe(168); expect(old(new Set(["C64"])).size).toBe(151);
  expect(old(new Set(["C42"])).size).toBe(170); // C44만의 문제가 아니다
  const stack = createUnifiedStack(grid.map(b => unifiedCardBox(b, { scale: 1, shadow: true, glow: false, selected: false,
    fragments: [], ports: [{ x: b.x - 24, y: b.y + b.h / 2 }, { x: b.x + b.w + 24, y: b.y + b.h / 2 }] })));
  for (const b of grid) expect(stack(new Set([b.id]), b.id)).toEqual(new Set([b.id]));
});

it("3차 60px 틈은 연쇄 0, 실제 포트·이름표 겹침은 포함하고 빈 모서리는 뺀다", () => {
  const a = unifiedCardBox({ id: "a", x: 0, y: 0, w: 200, h: 120, z: 0 }, {
    scale: 1, shadow: true, glow: false, selected: false, ports: [{ x: 224, y: 60 }],
    fragments: [{ x: 0, y: -34, w: 60, h: 26 }],
  });
  const neighbors = [
    { id: "gap60", x: 260, y: 0, w: 100, h: 120, z: 1 },
    { id: "port", x: 228, y: 55, w: 5, h: 5, z: 2 },
    { id: "label", x: 20, y: -30, w: 5, h: 5, z: 3 },
    { id: "corner", x: 228, y: -30, w: 5, h: 5, z: 4 },
  ];
  expect(createUnifiedStack([a, ...neighbors])(new Set(["a"]), "a")).toEqual(new Set(["a", "port", "label"]));
});


it.each([8, 9])("3차 지나감 상한 경계 %s장: 부분 마운트하지 않고, 표식을 끄면 미승격 올림도 정리한다", count => {
  const geometry = Array.from({ length: count }, (_, i) => ({ id: i ? `p${i}` : "a", x: i * 2, y: i * 2, w: 100, h: 100, z: i }));
  show({ geometry }); act(() => api.hover("a")); frame();
  expect(ids()).toHaveLength(count <= 8 ? count : 0);
  show({ geometry, enabled: false }); show(); frame(); expect(ids()).toHaveLength(0);
  show({ geometry, pinned: new Set(["a"]) }); expect(ids()).toHaveLength(count); // 유지 이유는 상한으로 자르지 않는다
});

it("U9 preview rank updates do not recalculate geometry buckets", () => {
  const boxes = [{ id: "a", x: 0, y: 0, w: 100, h: 100, z: 0 }, { id: "b", x: 0, y: 0, w: 100, h: 100, z: 1 }];
  const stack = createUnifiedStack(boxes);
  expect(stack(new Set(["b"]))).toEqual(new Set(["b"]));
  vi.mocked(updateHitIndex).mockClear();
  stack.update(boxes, new Map([["a", 1], ["b", 0]]));
  expect(stack(new Set(["b"]))).toEqual(new Set(["a", "b"]));
  stack.update(boxes, null);
  expect(stack(new Set(["b"]))).toEqual(new Set(["b"]));
  expect(updateHitIndex).not.toHaveBeenCalled();
});

it("스크롤한 카드를 삭제하면 다른 그룹을 이동할 수 있다", () => {
  show(); act(() => api.hover("a")); frame();
  const el = host.querySelector<HTMLElement>(".scroll")!;
  act(() => { el.scrollTop = 10; el.dispatchEvent(new Event("scroll")); api.hover(null); });
  show({ geometry: boxes.slice(1) }); act(() => api.onAtlasFrame("s", model, () => true));
  act(() => { expect(api.beginGroup(["far"])).toBe(true); });
});
it("제품 기본 상태에서는 GPU 사용 중에도 전역 진단과 성능 기록을 만들지 않는다", () => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", undefined);
  const mark = vi.fn(), measure = vi.fn();
  vi.stubGlobal("performance", { now: () => 0, mark, measure, getEntriesByName: () => [{}] });
  show(); act(() => api.hover("a")); frame();
  expect(window.__mvhubUnifiedProbe).toBeUndefined();
  expect(mark).not.toHaveBeenCalled(); expect(measure).not.toHaveBeenCalled();
});
it("진단은 자체 기록만 제한하고 판을 내릴 때 정리한다", () => {
  const records = new Map<string, number>([["other", 1]]);
  const add = (key: string) => records.set(key, (records.get(key) ?? 0) + 1);
  const clear = (key: string) => records.delete(key);
  vi.stubGlobal("performance", { now: () => 0, mark: add, measure: add, clearMarks: clear, clearMeasures: clear,
    getEntriesByName: (key: string) => Array(records.get(key) ?? 0) });
  show(); act(() => api.onAtlasFrame("s", model, () => true));
  for (let i = 0; i < 140; i++) { act(() => api.hover("far")); frame(); act(() => api.hover(null)); frame(); }
  expect(records.get("mvhub.unified.attach")).toBeGreaterThan(0);
  expect(records.get("mvhub.unified.attach")).toBeLessThanOrEqual(128);
  show({ enabled: false });
  expect(records).toEqual(new Map([["other", 1]]));
  expect(window.__mvhubUnifiedProbe).toBeUndefined();
});
