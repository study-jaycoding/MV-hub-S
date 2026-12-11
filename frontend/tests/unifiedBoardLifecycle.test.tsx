// @vitest-environment jsdom
import { act, useRef, useSyncExternalStore, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reconcileUnifiedCards, unifiedBoardEnabled, unifiedStack, useUnifiedBoard, type UnifiedBox } from "../src/lib/useUnifiedBoard";
import { createUnifiedStack } from "../src/lib/unifiedBoardStore";
import { buildHitIndex, queryRect } from "../src/features/canvas/gpu/gpuHit";
import { comfyCardRunning, comfyRunningScope, setComfyRunning } from "../src/lib/sceneComfyRunningStore";
import type { SceneCard } from "../src/lib/scenes";

vi.mock("../src/features/canvas/gpu/gpuHit", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuHit")>();
  return { ...real, buildHitIndex: vi.fn(real.buildHitIndex), queryRect: vi.fn(real.queryRect) };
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
function Board({ enabled = true, sceneId = "s", pinned = new Set<string>() }: { enabled?: boolean; sceneId?: string; pinned?: Set<string> }) {
  const boardRef = useRef<HTMLDivElement>(null);
  api = useUnifiedBoard({ enabled, sceneId, model, boxes, pinned, boardRef,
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
