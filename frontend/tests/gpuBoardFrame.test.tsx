// @vitest-environment jsdom
// GPU 판 칸(features/canvas/gpu/GpuBoard)의 프레임 루프 — 렌더러·아틀라스만 가짜로 두고 진짜 GpuBoard 를 돌린다
//  (docs/status/캔버스_GPU판설계_2026-11-11.md 계약 mode·transition·camera). jsdom 에는 WebGL 이 없다.
//  본다: 켤 때 검사는 표본 30개·모두 유한해야 믿는다 · 검사 결과는 카메라가 쉬고 화면을 끌지 않을 때 알린다 ·
//  렌더만 다시 해서(카메라 그대로) 알림이 와도 '조작 중'이 아니다 · 끝나면 컨텍스트를 놓는다.
import { act, createRef, StrictMode, Suspense, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blobOf, GPU_BLOB_CACHE_BYTES } from "../src/features/canvas/gpu/gpuImage";
import { getAccountScope, getConnectionKey, setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { useUnifiedBoard } from "../src/lib/useUnifiedBoard";
import { UnifiedCards } from "../src/components/scene/UnifiedCards";
import { createUnifiedBoardStore } from "../src/lib/unifiedBoardStore";
import { createSceneContentOffset } from "../src/lib/sceneViewport";
import { captureMoveViewport, createMovePreview } from "../src/features/canvas/movePreview";
import { buildHitIndex, updateHitIndex } from "../src/features/canvas/gpu/gpuHit";
import { buildGpuScene, patchGpuSceneCards, patchGpuSceneSelection, gpuScenePatch, type GpuSceneInput, type GpuSceneModel } from "../src/features/canvas/gpu/gpuScene";

import { BOARD_KINDS, buildBoardItem, boardItemSources, drawBoardItem } from "../src/lib/boardCanvasDraw";

const fx = vi.hoisted(() => ({ samples: [] as number[] | Error, timing: null as null | ((frames: number) => Promise<number[]>), destroyed: 0, draws: 0, timed: 0, hidden: [] as Array<string | null>,
  notReady: new Set<string>(), camera: vi.fn(), sync: vi.fn(), patch: vi.fn((..._args: unknown[]) => false), tick: vi.fn(), allocate: vi.fn(), upload: vi.fn(), setScene: vi.fn(), setPositions: vi.fn(() => 1), ready: vi.fn(), setHovered: vi.fn((_id: string | null) => false),
  setGroups: vi.fn(() => 1), setSelectionPreview: vi.fn(() => 2), setErasing: vi.fn(() => 1), setResultExport: vi.fn(() => 1), setConnections: vi.fn(() => ({ lineUploads: 1, lineUploadBytes: 312, dotUploads: 1, dotUploadBytes: 64 })),
  waiting: false, wake: undefined as undefined | (() => void),
  imageSize: undefined as undefined | ((id: string, size: { w: number; h: number }) => void),
  decode: null as null | ((src: string, w: number, h: number) => Promise<unknown>) }));
vi.mock("../src/features/canvas/gpu/gpuRenderer", () => ({
  createGpuRenderer: () => ({
    setErasing: fx.setErasing, setResultExport: fx.setResultExport, setSelectionPreview: fx.setSelectionPreview, setPositions: fx.setPositions, setGroups: fx.setGroups, setConnections: fx.setConnections, setHovered: fx.setHovered, setScene: fx.setScene, setHidden(id: string | null) { fx.hidden.push(id); }, setLowLod() {},
    draw(camera: unknown) { fx.draws++; fx.camera(camera); },
    timeGpu(frames: number) { fx.timed++; return fx.timing?.(frames) ?? (fx.samples instanceof Error ? Promise.reject(fx.samples) : Promise.resolve(fx.samples)); },
    textureBytes: () => 0, texturePeak: () => 0, lost: () => false,
    destroy() { fx.destroyed++; },
    ensurePage() {}, upload: fx.upload, deletePage() {},
  }),
}));
vi.mock("../src/features/canvas/gpu/cardAtlas", () => ({
  atlasTier: (scale: number) => scale,
  createCardAtlas: (deps: { onDecodeReady?: () => void; onImageSize?: typeof fx.imageSize; decode: (src: string, w: number, h: number) => Promise<unknown> }) => (fx.decode = deps.decode, fx.wake = deps.onDecodeReady, fx.imageSize = deps.onImageSize, {
    sync: fx.sync, patch: fx.patch, tick: () => { fx.tick(); if (fx.notReady.size) fx.allocate(); return { uploadedPx: 0, pending: fx.waiting ? 1 : 0, baked: 0, waitingForDecode: fx.waiting }; }, lookup: () => fx.waiting ? null : ({ page: 0 }), isReady: (r: { id: string }) => { fx.ready(r.id); return !fx.waiting && !fx.notReady.has(r.id); },
    textureBytes: () => 0, cpuBytes: () => 0, cpuPeak: () => 0, reset() {}, dispose() {},
  }),
}));
vi.mock("../src/features/canvas/gpu/gpuHit", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuHit")>();
  return { ...real, buildHitIndex: vi.fn(real.buildHitIndex), updateHitIndex: vi.fn(real.updateHitIndex) };
});
const { GpuBoard, imageSizeOf, decodeImage, useGpuBoardMode, UNDRAWABLE } = await import("../src/features/canvas/gpu/GpuBoard");
const { lazyGpuBoard } = await import("../src/features/canvas/gpu/gpuMode");

let host: HTMLDivElement;
let root: Root;
let now = 1000;
let frames: FrameRequestCallback[] = [];
let listeners: Array<(ms: number) => void> = [];
const cam = { z: 1, x: 0, y: 0 };
const source = {
  subscribe: (l: (ms: number) => void) => { listeners.push(l); return () => { listeners = listeners.filter((x) => x !== l); }; },
  getSnapshot: () => cam,
};
const model: GpuSceneModel = { requests: [], cards: [{ id: "a", x: 0, y: 0, w: 100, h: 100, radius: 12, border: [0, 0, 0, 0], borderWidth: 2, hidden: false, z: 0 }], lines: [], rects: [], dots: [], quads: [], undrawable: [] };

it.each([0, 16])("U21d: body hover removal and first preview x=%i draw once together", async x => {
  const store = createMovePreview(), token = {}, ref = createRef<HTMLDivElement>();
  let held = false, hovered: string | null = null;
  fx.setHovered.mockImplementation((id: string | null) => { const changed = id !== hovered; hovered = id; return changed; });
  const moveDrawing = { subscribe: store.subscribe, getSnapshot: () => {
    const point = store.getSnapshot()?.positions.a;
    return point ? { positions: new Map([["a", point]]), geometry: { groups: new Map(), lines: [], dots: [] } } : null;
  } };
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model}
    positions={new Map([["a", { x: 0, y: 0 }]])} moveDrawing={moveDrawing} bodyMoving={() => held} interacting={() => held}
    unified hiddenId={null} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  await frameAt(2000);
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 30, clientY: 30, bubbles: true })));
  expect(hovered).toBe("a");
  held = true; act(() => store.begin(token)); const before = fx.draws;
  fx.setPositions.mockReturnValue(x ? 1 : 0); fx.setGroups.mockReturnValue(0);
  fx.setConnections.mockReturnValue({ lineUploads: 0, lineUploadBytes: 0, dotUploads: 0, dotUploadBytes: 0 });
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 34, clientY: 32, buttons: 1, bubbles: true })));
  expect.soft(fx.draws).toBe(before); expect.soft(hovered).toBe("a");
  act(() => store.update(token, { a: { x, y: 0 } }, {}));
  expect(hovered).toBeNull(); expect(fx.draws).toBe(before + 1);
  await frameAt(2016); expect(fx.draws).toBe(before + 1);
});

it("U18 2차: 이동 rect는 30걸음 재측정 0, 스크롤·크기·줌 뒤 첫 읽기만 재측정한다", () => {
  const read = vi.spyOn(host, "getBoundingClientRect");
  let zoom = 1;
  const viewport = captureMoveViewport(host, () => zoom);
  expect(read).toHaveBeenCalledTimes(1);
  for (let n = 0; n < 30; n++) viewport.read();
  expect(read).toHaveBeenCalledTimes(1);
  for (const event of ["scroll", "resize"]) {
    window.dispatchEvent(new Event(event)); window.dispatchEvent(new Event(event));
    viewport.read(); viewport.read();
  }
  zoom = 2; viewport.read(); viewport.read();
  expect(read).toHaveBeenCalledTimes(4);
  viewport.dispose(); window.dispatchEvent(new Event("resize")); viewport.read();
  expect(read).toHaveBeenCalledTimes(4);
});

it("U18 2차: preview 알림의 위치 버퍼·색인은 전체 위치 표 대신 이동 대상만 받는다", async () => {
  const ref = createRef<HTMLDivElement>(), store = createMovePreview(), token = {};
  const base = new Map(Array.from({ length: 100 }, (_, i) => [String(i), { x: i * 200, y: 0 }]));
  const full = { ...model, cards: [...base].map(([id, p]) => ({ ...model.cards[0], id, ...p })) };
  const moveDrawing = { subscribe: store.subscribe, getSnapshot: () => {
    const point = store.getSnapshot()?.positions["0"];
    return point ? { positions: new Map([...base, ["0", point]]), changedPositions: new Map([["0", point]]), geometry: { groups: new Map(), lines: [], dots: [] } } : null;
  } };
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={full} positions={base} moveDrawing={moveDrawing}
    unified hiddenId={null} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  await frameAt(2000); act(() => store.begin(token));
  fx.setPositions.mockClear(); vi.mocked(updateHitIndex).mockClear();
  for (let n = 1; n <= 30; n++) act(() => store.update(token, { "0": { x: n * 8, y: 0 } }, {}));
  expect(fx.setPositions).toHaveBeenCalledTimes(30);
  for (const [points] of fx.setPositions.mock.calls) expect(points.size).toBe(1);
  for (const [, boxes] of vi.mocked(updateHitIndex).mock.calls) expect(boxes.map(b => b.id)).toEqual(["0"]);
  act(() => store.clear()); expect(fx.setPositions).toHaveBeenLastCalledWith(base);
});

it("U18: 렌더 없이 30 preview 알림으로 위치·선·그룹만 쓰고 취소 때 원복한다", async () => {
  const store = createMovePreview(), token = {}, ref = createRef<HTMLDivElement>();
  const base = new Map([["a", { x: 0, y: 0 }]]);
  const moveDrawing = { subscribe: store.subscribe, getSnapshot: () => {
    const point = store.getSnapshot()?.positions.a;
    return point ? { positions: new Map([["a", point]]), geometry: { groups: new Map([["g", { ...point, w: 200, h: 150 }]]),
      lines: [{ id: "e", points: new Float32Array([point.x, point.y, 500, 0]), color: [1, 1, 1, 1] as [number, number, number, number], width: 2, dash: 0 }], dots: [] } } : null;
  } };
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} positions={base}
    geometry={{ groups: new Map(), lines: [], dots: [] }} moveDrawing={moveDrawing} bodyMoving={() => true}
    unified hiddenId={null} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  await frameAt(2000);
  const expensive = [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, vi.mocked(buildHitIndex)];
  expensive.forEach(mock => mock.mockClear());
  act(() => store.begin(token));
  for (let n = 1; n <= 30; n++) {
    act(() => store.update(token, { a: { x: n * 8, y: 16 } }, {})); await frameAt(2000 + n * 16);
    expect(fx.setPositions).toHaveBeenLastCalledWith(new Map([["a", { x: n * 8, y: 16 }]]));
    expect(fx.setGroups).toHaveBeenLastCalledWith(new Map([["g", { x: n * 8, y: 16, w: 200, h: 150 }]]));
    expect(fx.setConnections.mock.calls.at(-1)![0][0].points[0]).toBe(n * 8);
  }
  act(() => store.clear());
  expect(fx.setPositions).toHaveBeenLastCalledWith(base);
  expensive.forEach(mock => expect(mock).not.toHaveBeenCalled());
});

it("U18: 이동 중 모델·아틀라스 갱신도 문서의 옛 자리 대신 표시 좌표를 쓴다", async () => {
  const store = createMovePreview(), token = {}, ref = createRef<HTMLDivElement>();
  const base = new Map([["a", { x: 10000, y: 0 }]]);
  const moveDrawing = { subscribe: store.subscribe, getSnapshot: () => {
    const point = store.getSnapshot()?.positions.a;
    return point ? { positions: new Map([["a", point]]), geometry: { groups: new Map(), lines: [], dots: [] } } : null;
  } };
  const render = () => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s"
    model={{ ...model, cards: [{ ...model.cards[0], x: 10000 }] }} positions={base} moveDrawing={moveDrawing}
    unified hiddenId={null} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>);
  act(render); await frameAt(2000);
  act(() => { store.begin(token); store.update(token, { a: { x: 0, y: 0 } }, {}); });
  fx.setPositions.mockClear(); fx.sync.mockClear();
  act(render);
  expect(fx.setPositions.mock.calls.length).toBeGreaterThan(0);
  for (const call of fx.setPositions.mock.calls) expect(call[0]).toEqual(new Map([["a", { x: 0, y: 0 }]]));
  expect(fx.sync.mock.calls.at(-1)![1].has("a")).toBe(true);
});

beforeEach(() => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  frames = [];
  listeners = [];
  now = 1000;
  Object.assign(fx, { samples: Array(30).fill(2), timing: null, destroyed: 0, draws: 0, timed: 0, hidden: [] });
  fx.waiting = false; fx.notReady.clear(); fx.patch.mockReturnValue(false);
  fx.setHovered.mockReturnValue(false); fx.setPositions.mockReturnValue(1); fx.setGroups.mockReturnValue(1);
  fx.setConnections.mockReturnValue({ lineUploads: 1, lineUploadBytes: 312, dotUploads: 1, dotUploadBytes: 64 });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(performance, "now").mockImplementation(() => now);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.__mvhubUnifiedProbe;
});

/** at 시각에 걸린 프레임을 돌리고, 검사 약속(마이크로태스크)을 푼다 */
const frameAt = (at: number) => act(async () => {
  now = at;
  for (const cb of frames.splice(0)) cb(at);
  await Promise.resolve();
  await Promise.resolve();
});
function mount(dispatch: ReturnType<typeof vi.fn>, phase: "probing" | "gpu" = "probing", unified = false, interacting?: () => boolean) {
  const boardRef = createRef<HTMLDivElement>();
  function Harness() {
    return (
      <div className="scene-board" ref={boardRef}>
        <GpuBoard phase={phase} token={1} sceneId="s" model={model} hiddenId={null} cameraSource={source} boardRef={boardRef}
          unified={unified} interacting={interacting} dispatch={dispatch} onHover={() => {}} overlayPinned={false} />
      </div>
    );
  }
  act(() => root.render(<Harness />));
  return boardRef;
}
const probes = (d: ReturnType<typeof vi.fn>) => d.mock.calls.map((c) => c[0]).filter((e) => e.type === "probe");

it.each(["hover", "press", "drag", "focus", "composition"])("U5 review clears hover once at drag start but preserves %s ownership", async reason => {
  let api: ReturnType<typeof useUnifiedBoard>;
  const ref = createRef<HTMLDivElement>(), hover = vi.fn(), empty = new Set<string>(), pinned = new Set(["a"]), order = new Map([["a", 0]]);
  const m = { ...model, requests: [{ id: "a", key: "latest", w: 100, h: 100, sources: [], draw() {} }] };
  const renderCard = (id: string) => <div key={id} className="scene-card" data-id={id}><input defaultValue="draft" /></div>;
  function Harness({ held }: { held: boolean }) {
    const keep = held && reason === "drag" ? pinned : empty;
    api = useUnifiedBoard({ enabled: true, sceneId: "s", model: m, boxes: m.cards, pinned: keep, boardRef: ref,
      hit: () => ({ id: "a", part: "card" }), blocked: () => false, popupOpen: () => false, startGeometry() {}, cancelGesture() {} });
    return <div ref={ref} onPointerDownCapture={api.pointerDown}>
      <GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null} unified unifiedStore={api.store}
        interacting={() => held} boardRef={ref} cameraSource={source} dispatch={() => {}} overlayPinned={false}
        onHover={id => { hover(id); api.hover(id); }} onAtlasFrame={api.onAtlasFrame} />
      <UnifiedCards store={api.store} enabled order={order} pinned={keep} committed={api.committed} renderCard={renderCard} fallback={() => []} />
    </div>;
  }
  act(() => root.render(<Harness held={false} />)); await frameAt(2000);
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 30, clientY: 30, bubbles: true })));
  await frameAt(2016);
  const card = host.querySelector(".scene-card")!, input = host.querySelector("input")!;
  expect(card).not.toBeNull();
  if (reason === "press") act(() => card.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
  if (reason === "focus") act(() => input.focus());
  if (reason === "composition") act(() => { input.focus(); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
  hover.mockClear(); fx.setHovered.mockClear(); fx.setScene.mockClear();
  const measure = vi.spyOn(ref.current!, "getBoundingClientRect"); measure.mockClear();
  act(() => root.render(<Harness held />)); await frameAt(2032);
  expect.soft(hover.mock.calls).toEqual([[null]]); expect.soft(fx.setHovered.mock.calls).toEqual([[null]]);
  for (let i = 0; i < 3; i++) {
    act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 300, clientY: 300, buttons: 1, bubbles: true })));
    await frameAt(2048 + i * 16);
    expect.soft(host.querySelector(".scene-card")).toBe(reason === "hover" ? null : card);
  }
  expect(hover.mock.calls).toEqual([[null]]); expect(measure).not.toHaveBeenCalled(); expect(fx.setScene).not.toHaveBeenCalled();
  if (reason === "focus" || reason === "composition") { expect(document.activeElement).toBe(input); expect(input.value).toBe("draft"); }
  act(() => root.render(<Harness held={false} />)); await frameAt(2100);
  if (reason === "hover") expect(host.querySelector(".scene-card")).toBeNull(); // 놓은 뒤 포인터를 옮기지 않는다.
});

it("U5 GPU hit index receives only one changed card from 2000 positions", async () => {
  const ref = createRef<HTMLDivElement>();
  const many = { ...model, cards: Array.from({ length: 2000 }, (_, i) => ({ ...model.cards[0], id: String(i), x: i * 300 })) };
  const positions = new Map(many.cards.map(box => [box.id, { x: box.x, y: box.y }]));
  const render = (points: typeof positions) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={many} positions={points}
    hiddenId={null} unified cameraSource={source} boardRef={ref} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  render(positions); await frameAt(2000); vi.mocked(updateHitIndex).mockClear();
  render(new Map(positions).set("0", { x: 20, y: 40 }));
  expect(vi.mocked(updateHitIndex).mock.calls.map(call => call[1].length)).toEqual([1]);
  vi.mocked(updateHitIndex).mockClear(); render(positions);
  expect(vi.mocked(updateHitIndex).mock.calls.map(call => call[1].length)).toEqual([1]);
});

it.each([false, true])("U5 held drag skips unified hover layout, then resumes (unified=%s)", async unified => {
  const ref = createRef<HTMLDivElement>(), hover = vi.fn();
  let held = true;
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null}
    unified={unified} interacting={() => held} cameraSource={source} boardRef={ref}
    dispatch={() => {}} onHover={hover} overlayPinned={false} /></div>));
  await frameAt(2000);
  const measure = vi.spyOn(ref.current!, "getBoundingClientRect"); measure.mockClear();
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 30, clientY: 30, bubbles: true })));
  expect.soft(measure).toHaveBeenCalledTimes(unified ? 0 : 1);
  if (unified) expect.soft(hover.mock.calls).toEqual([[null]]);
  held = false; measure.mockClear();
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { clientX: 30, clientY: 30, bubbles: true })));
  expect(measure).toHaveBeenCalledTimes(1);
  if (unified) expect(hover).toHaveBeenLastCalledWith("a");
});

it("U3 passed probe activation waits for camera rest, pan and marquee completion", async () => {
  const dispatch = vi.fn(), ref = createRef<HTMLDivElement>();
  let dragging = false;
  act(() => root.render(<div ref={ref}><GpuBoard phase="probing" token={7} sceneId="s" model={model} hiddenId={null}
    unified activationPending cameraSource={source} boardRef={ref} interacting={() => dragging}
    dispatch={dispatch} onHover={() => {}} overlayPinned={false} /></div>));
  const activations = () => dispatch.mock.calls.filter(([event]) => event.type === "activate");
  act(() => listeners.forEach(listener => listener(0)));
  await frameAt(1100); expect(activations()).toHaveLength(0);
  ref.current!.setAttribute("data-panning", "");
  await frameAt(1200); expect(activations()).toHaveLength(0);
  ref.current!.removeAttribute("data-panning"); dragging = true;
  await frameAt(1300); expect(activations()).toHaveLength(0);
  dragging = false; await frameAt(1400);
  expect(activations()).toEqual([[{ type: "activate", token: 7 }]]);
});

it("U2 내용 이동·표시 카메라는 즉시 같은 프레임에 그리며 끌기 중 굽기·모습 업로드 0", async () => {
  const offset = createSceneContentOffset(), ref = createRef<HTMLDivElement>(), before = { ...cam };
  let held = false;
  Object.assign(cam, { x: 10, y: 20, z: .75 });
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null} unified
    contentOffset={offset} interacting={() => held} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  try {
    await frameAt(2000);
    fx.tick.mockClear(); fx.setScene.mockClear(); fx.upload.mockClear(); fx.setPositions.mockClear();
    held = true;
    for (const x of [22, 44, 66]) {
      act(() => offset.set(x, 110));
      expect(fx.camera.mock.calls.at(-1)![0]).toMatchObject({ x: cam.x + x * cam.z, y: cam.y + 110 * cam.z, z: cam.z });
      await frameAt(now + 200);
    }
    Object.assign(cam, { x: 100, y: 50, z: .8 });
    act(() => listeners.forEach(listener => listener(0)));
    expect(fx.camera.mock.calls.at(-1)![0]).toMatchObject({ x: 100 + 66 * .8, y: 50 + 110 * .8, z: .8 });
    expect(fx.tick).not.toHaveBeenCalled(); expect(fx.setScene).not.toHaveBeenCalled();
    expect(fx.upload).not.toHaveBeenCalled(); expect(fx.setPositions).not.toHaveBeenCalled();
    act(() => offset.set(0, 0)); held = false;
    await frameAt(now + 300);
    expect(fx.tick).toHaveBeenCalled();
  } finally { Object.assign(cam, before); }
});

it.each([1, 1.25, 1.5, 2])("축소 중에는 굽지 않고 쉰 뒤 하한 적용 전 화면 배율(51.3%% × 기기 배율 %s)을 넘긴다", async dpr => {
  vi.stubGlobal("devicePixelRatio", dpr);
  const before = { ...cam }, ref = createRef<HTMLDivElement>();
  Object.assign(cam, { z: 1, x: 0, y: 0 });
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null} unified
    boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  try {
    await frameAt(2000);
    fx.sync.mockClear(); fx.tick.mockClear(); fx.setScene.mockClear();
    for (let step = 1; step <= 7; step++) {
      now = 2000 + step * 50; cam.z = 1 / 1.1 ** step;
      act(() => listeners.forEach(listener => listener(0)));
      await frameAt(now);
    }
    await frameAt(2499);
    expect(fx.sync).not.toHaveBeenCalled(); expect(fx.tick).not.toHaveBeenCalled();
    await frameAt(2500);
    expect(fx.sync).toHaveBeenCalledTimes(1);
    expect(fx.sync.mock.calls[0].slice(2)).toEqual([cam.z * dpr, expect.any(Number), dpr]);
    expect(fx.setScene).not.toHaveBeenCalled();
    await frameAt(3500); expect(fx.sync).toHaveBeenCalledTimes(1);
  } finally { Object.assign(cam, before); }
});

it("Windows 끌기 표식은 부분 표시만 바꾸고 모델이 바뀌어도 최신 대상을 다시 반영한다", async () => {
  const ref = createRef<HTMLDivElement>();
  const render = (ids?: ReadonlySet<string>, m = model) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null} unified
    resultExportIds={ids} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  render(); await frameAt(2000);
  const expensive = [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, vi.mocked(buildHitIndex)];
  expensive.forEach(mock => mock.mockClear()); fx.setResultExport.mockClear();
  const ids = new Set(["a"]); render(ids);
  expect(fx.setResultExport).toHaveBeenLastCalledWith(ids);
  expensive.forEach(mock => expect(mock).not.toHaveBeenCalled());
  render(ids, { ...model });
  expect(fx.setResultExport).toHaveBeenLastCalledWith(ids);
  render(); expect(fx.setResultExport).toHaveBeenLastCalledWith(undefined);
});

it("지우개 예고·취소는 아틀라스·전체 업로드 없이 해당 표시만 바꾼다", async () => {
  const ref = createRef<HTMLDivElement>();
  const render = (erasedIds?: ReadonlySet<string>) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null} unified
    erasedIds={erasedIds} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  render(); await frameAt(2000);
  const expensive = [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, vi.mocked(buildHitIndex)];
  expensive.forEach(mock => mock.mockClear()); fx.setErasing.mockClear();
  const ids = new Set(["a"]); render(ids); expect(fx.setErasing).toHaveBeenLastCalledWith(ids);
  render(); expect(fx.setErasing).toHaveBeenLastCalledWith(undefined);
  expensive.forEach(mock => expect(mock).not.toHaveBeenCalled());
});

it("화면 밖 카드를 끌어 넣으면 놓은 프레임 뒤 150ms 쉴 때 현재 위치로 한 번 굽기 준비한다", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const ref = createRef<HTMLDivElement>(); let moving = true;
  const outside = { ...model, cards: [{ ...model.cards[0], x: 10000 }], requests: [{ id: "a", key: "a", w: 100, h: 100, sources: [], draw() {} }] };
  const render = (x: number) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={outside} hiddenId={null} unified
    positions={new Map([["a", { x, y: 0 }]])} bodyMoving={() => moving} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  try {
    render(10000); await frameAt(2000); fx.sync.mockClear(); fx.setScene.mockClear();
    render(0); await act(async () => vi.advanceTimersByTime(400));
    expect(fx.sync).not.toHaveBeenCalled();
    moving = false; act(() => window.dispatchEvent(new MouseEvent("mouseup")));
    await act(async () => vi.advanceTimersByTime(149));
    expect(fx.sync).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1)); await frameAt(2400);
    expect(fx.sync).toHaveBeenCalledTimes(1); expect(fx.sync.mock.calls[0][1].has("a")).toBe(true);
    expect(fx.setScene).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(500)); await frameAt(2900);
    expect(fx.sync).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("범위 미리보기는 GPU 표시만 쓰고 장면·색인·아틀라스는 건드리지 않는다", async () => {
  const ref = createRef<HTMLDivElement>();
  const preview = { current: null as null | ((cards: ReadonlySet<string> | null, groups: ReadonlySet<string> | null, order: readonly string[]) => void) };
  window.__mvhubUnifiedProbe = { liveCount: 0, hiddenCount: 0, native: 0, forwarded: 0, geometry: 0, duplicates: 0, liveIds: [] };
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null} unified
    selectionPreviewRef={preview} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  await frameAt(2000);
  const expensive = [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, vi.mocked(buildHitIndex)];
  expensive.forEach(mock => mock.mockClear()); fx.setSelectionPreview.mockClear();
  act(() => { preview.current!(new Set(["a"]), new Set(["g"]), ["a"]); preview.current!(null, null, []); preview.current!(null, new Set(["g"]), []); });
  expect(fx.setSelectionPreview).toHaveBeenCalledTimes(3);
  expect(fx.setSelectionPreview).toHaveBeenLastCalledWith(null, new Set(["g"]), []);
  expect(window.__mvhubUnifiedProbe?.selectionPreviewWrites).toBe(6);
  expensive.forEach(mock => expect(mock).not.toHaveBeenCalled());
});

it("G0 교체 준비는 몸통뿐 아니라 딸린 최신 이름표 굽기도 확인한다", async () => {
  const ref = createRef<HTMLDivElement>(), readyValues: boolean[] = [];
  const request = (id: string) => ({ id, key: "latest", w: 100, h: 100, sources: [], draw() {} });
  const m: GpuSceneModel = { ...model, requests: [request("a"), request("label:a")],
    quads: [{ id: "label:a", owner: "a", x: 0, y: -20, w: 100, h: 20 }] };
  fx.notReady.add("label:a");
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null}
    unified hiddenIds={new Set(["a"])} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false}
    onAtlasFrame={(_scene, _model, ready) => readyValues.push(ready("a"))} /></div>));
  await frameAt(2000); expect(readyValues.at(-1)).toBe(false);
});

it("켤 때 검사 결과는 카메라가 150ms 쉰 뒤에야 알린다 — 검사 도중 시작한 이동 사이에 판을 바꾸지 않는다", async () => {
  const dispatch = vi.fn();
  mount(dispatch);
  act(() => listeners.forEach((l) => l(0))); // 검사가 도는 사이 화면을 옮김(now=1000)
  await frameAt(1010); // 검사 시작 → 결과가 옴
  expect(fx.timed).toBe(1);
  await frameAt(1100); // 아직 쉬는 중이 아님
  expect(probes(dispatch)).toEqual([]);
  await frameAt(1160);
  expect(probes(dispatch)).toEqual([{ type: "probe", token: 1, medianMs: 2 }]);
});

it("화면을 끄는 동안(data-panning)은 쉬어도 검사 결과를 붙잡아 둔다", async () => {
  const dispatch = vi.fn();
  const board = mount(dispatch);
  board.current!.setAttribute("data-panning", "");
  await frameAt(1200);
  await frameAt(1400);
  expect(probes(dispatch)).toEqual([]);
  board.current!.removeAttribute("data-panning");
  await frameAt(1420);
  expect(probes(dispatch)).toHaveLength(1);
});

it.each([
  ["몇 개 뒤 끊긴 짧은 배열", [1, 1, Infinity]],
  ["유한하지 않은 표본", [...Array(29).fill(1), NaN]],
  ["거부(측정 실패)", new Error("disjoint")],
])("표본이 정확히 30개·모두 유한이 아니면 느린 GPU 로 본다 — %s", async (_name, samples) => {
  fx.samples = samples as number[] | Error;
  const dispatch = vi.fn();
  mount(dispatch);
  await frameAt(1200);
  await frameAt(1210);
  expect(probes(dispatch)).toEqual([{ type: "probe", token: 1, medianMs: Infinity }]);
});

it("실제 화면 이동 중 50ms 넘는 프레임 3번이면 느린 GPU 로 잠근다(알림은 한 번) — 값이 그대로인 알림은 카메라 출처가 거른다(sceneViewport 시험)", async () => {
  const dispatch = vi.fn();
  mount(dispatch, "gpu");
  await frameAt(1000);
  // 실제 이동: 50ms 넘는 프레임 3번 → 느린 GPU
  for (let i = 0; i < 3; i++) {
    cam.x += 10;
    act(() => listeners.forEach((l) => l(0)));
    await frameAt(now + 5);
    await frameAt(now + 70);
  }
  expect(dispatch.mock.calls.map((c) => c[0])).toContainEqual({ type: "failure", reason: "slow-frames" });
  cam.x = 0;
});

describe("긴 프레임 까닭(LoAF)", () => {
  let deliver: ((entries: unknown[]) => void) | null = null;
  let buffered: unknown[] = []; // 콜백은 아직 안 왔지만 관찰자 버퍼에는 있는 보고(takeRecords 가 가져간다)
  let observeThrows = false;
  let made = 0;
  beforeEach(() => {
    buffered = [];
    observeThrows = false;
    made = 0;
    class FakeObserver {
      static supportedEntryTypes = ["long-animation-frame"];
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) { made++; deliver = (entries) => cb({ getEntries: () => entries }); }
      observe() { if (observeThrows) throw new Error("observe failed"); }
      takeRecords() { return buffered.splice(0); }
      disconnect() {}
    }
    vi.stubGlobal("PerformanceObserver", FakeObserver);
  });
  /** 저장(IndexedDB)만으로 늦어진 프레임 하나 — 보고는 how 대로(deliver = 콜백, buffer = 버퍼에만, none = 안 옴). 보고 구간 끝 = 후보 끝 */
  const idbFrame = async (how: "deliver" | "buffer" | "none", gap = 65) => {
    cam.x += 10;
    act(() => listeners.forEach((l) => l(0)));
    const from = now + 5;
    await frameAt(from);
    await frameAt(from + gap);
    const entry = { startTime: from, duration: gap, scripts: [{ invoker: "IDBRequest.onsuccess", startTime: from, duration: gap - 5 }] };
    if (how === "deliver") act(() => deliver!([entry]));
    if (how === "buffer") buffered.push(entry);
    return entry;
  };
  const idle = async (ms: number) => { const end = now + ms; while (now < end) await frameAt(now + 16); };
  // scripts 는 간격 시작(from)부터 차례로 돈 것으로 둔다 — shift 로 앞당기면(음수) 간격 밖에서 시작한 일이 된다
  const moveWithLongFrames = async (scripts: Array<{ invoker: string; invokerType?: string; duration: number }>, gap = 65, shift = 0) => {
    for (let i = 0; i < 3; i++) {
      cam.x += 10;
      act(() => listeners.forEach((l) => l(0)));
      const from = now + 5;
      await frameAt(from);
      await frameAt(from + gap);
      let at = from + shift;
      const timed = scripts.map((x) => { const t = { ...x, startTime: at }; at += x.duration; return t; });
      act(() => deliver!([{ startTime: from + Math.min(0, shift), duration: gap - Math.min(0, shift), scripts: timed }]));
      for (let k = 0; k < 4; k++) await frameAt(now + 16); // 회차 사이를 띄운다 — 앞당긴 일이 앞 회차 간격에 겹치지 않게
    }
    await frameAt(now + 150);
    await frameAt(now + 150);
    cam.x = 0;
  };
  const failures = (d: ReturnType<typeof vi.fn>) => d.mock.calls.map((c) => c[0]).filter((e) => e.type === "failure");

  it.each([false, true])("U10 scriptless CPU gaps with fast GPU: unified=%s", async unified => {
    fx.samples = [2, 2, 2];
    const dispatch = vi.fn(); mount(dispatch, "gpu", unified); await frameAt(1000);
    await moveWithLongFrames([], 105);
    expect(failures(dispatch)).toEqual(unified ? [] : [{ type: "failure", reason: "slow-frames" }]);
    expect(fx.timed).toBe(unified ? 1 : 0);
  });

  it("U10 scriptless gaps with GPU delay still lock after three measured slow draws", async () => {
    fx.samples = [65, 72, 61];
    const dispatch = vi.fn(); mount(dispatch, "gpu", true); await frameAt(1000);
    await moveWithLongFrames([], 105);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
    expect(fx.timed).toBe(1);
  });

  it.each([new Error("timeout"), [2, 2], [65, NaN, 65], [65, -1, 65], [65, 2, 65]])("U10 failed or insufficient GPU evidence does not turn CPU gaps into a lock (%j)", async samples => {
    fx.samples = samples;
    const dispatch = vi.fn(); mount(dispatch, "gpu", true); await frameAt(1000);
    await moveWithLongFrames([], 105);
    expect(failures(dispatch)).toEqual([]); expect(fx.timed).toBe(1);
  });

  it.each(["unavailable", "missing-report"])("U10 CPU-only gaps stay unlocked when LoAF is %s", async reason => {
    if (reason === "unavailable") vi.stubGlobal("PerformanceObserver", undefined);
    fx.samples = [2, 2, 2];
    const dispatch = vi.fn(); mount(dispatch, "gpu", true); await frameAt(1000);
    for (let i = 0; i < 3; i++) await idbFrame("none", 105);
    await idle(1500);
    expect(failures(dispatch)).toEqual([]); expect(fx.timed).toBe(1);
  });

  it("U10 long draw still locks without LoAF or a GPU recheck", async () => {
    vi.stubGlobal("PerformanceObserver", undefined);
    const dispatch = vi.fn(); mount(dispatch, "gpu", true); await frameAt(1000);
    cam.x += 10; act(() => listeners.forEach(l => l(0)));
    for (let i = 0; i < 3; i++) {
      await frameAt(now + 5);
      fx.camera.mockImplementationOnce(() => { now += 55; });
      cam.x += 10; act(() => listeners.forEach(l => l(0)));
      await frameAt(now + 5);
    }
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
    expect(fx.timed).toBe(0); cam.x = 0;
  });

  it("U10 a fast recheck does not disable later slow-GPU locking", async () => {
    fx.samples = [2, 2, 2];
    const dispatch = vi.fn(); mount(dispatch, "gpu", true); await frameAt(1000);
    await moveWithLongFrames([], 105); expect(failures(dispatch)).toEqual([]);
    fx.samples = [51, 51, 51];
    await moveWithLongFrames([], 105);
    expect(fx.timed).toBe(2); expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  it("U10 pending frame reports do not start a runtime probe after returning to preparation", async () => {
    const dispatch = vi.fn(), boardRef = createRef<HTMLDivElement>();
    const show = (phase: "gpu" | "preparing") => act(() => root.render(
      <div ref={boardRef}><GpuBoard phase={phase} token={1} sceneId="s" model={model} hiddenId={null} cameraSource={source}
        boardRef={boardRef} unified dispatch={dispatch} onHover={() => {}} overlayPinned={false} /></div>));
    show("gpu"); await frameAt(1000);
    for (let i = 0; i < 3; i++) await idbFrame("none", 105);
    show("preparing"); await idle(1500);
    expect(fx.timed).toBe(0); expect(failures(dispatch)).toEqual([]);
  });

  it.each(["current", "scene", "scene-roundtrip", "token", "disabled", "phase", "unmount", "expired"])("U10 one GPU recheck in flight ignores stale result: %s", async end => {
    let resolve!: (ms: number[]) => void;
    fx.timing = vi.fn(frames => { expect(frames).toBe(3); return new Promise(done => { resolve = done; }); });
    const dispatch = vi.fn(), boardRef = createRef<HTMLDivElement>();
    const show = (sceneId = "s", token = 1, unified = true, phase: "gpu" | "preparing" = "gpu") => act(() => root.render(
      <div ref={boardRef}><GpuBoard phase={phase} token={token} sceneId={sceneId} model={model} hiddenId={null} cameraSource={source}
        boardRef={boardRef} unified={unified} dispatch={dispatch} onHover={() => {}} overlayPinned={false} /></div>));
    show(); await frameAt(1000);
    await moveWithLongFrames([], 105); await moveWithLongFrames([], 105);
    expect(fx.timed).toBe(1); expect(failures(dispatch)).toEqual([]);
    if (end === "scene" || end === "scene-roundtrip") show("next");
    if (end === "scene-roundtrip") show();
    if (end === "token") show("s", 2);
    if (end === "disabled") show("s", 1, false);
    if (end === "phase") show("s", 1, true, "preparing");
    if (end === "unmount") { act(() => root.unmount()); root = createRoot(host); }
    if (end === "expired") now += 10001;
    await act(async () => { resolve([65, 65, 65]); await Promise.resolve(); });
    expect(failures(dispatch)).toEqual(end === "current" ? [{ type: "failure", reason: "slow-frames" }] : []);
  });

  it.each([
    { invoker: "MessagePort.onmessage" },
    { invoker: "DIV.onwheel", invokerType: "event-listener" },
    { invoker: "Window.onpointermove", invokerType: "event-listener" },
  ].flatMap(script => [false, true].map(unified => ({ ...script, unified }))))("U4 shared CPU $invoker: unified=$unified changes only unified attribution", async ({ unified, ...script }) => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu", unified, () => true); await frameAt(1000);
    await moveWithLongFrames([{ ...script, duration: 60 }]);
    expect(failures(dispatch)).toEqual(unified ? [] : [{ type: "failure", reason: "slow-frames" }]);
    expect(fx.timed).toBe(0); // 조작마다 추가 GPU 검사/그리기를 만들지 않는다.
  });

  it.each([
    { invoker: "FrameRequestCallback", duration: 60, gap: 65 },
    { invoker: "unknown", duration: 60, gap: 65 },
    { invoker: "MessagePort.onmessage", duration: 60, gap: 130 },
    { invoker: "DIV.onwheel", invokerType: "event-listener", duration: 30, gap: 85 },
  ])("U4 unified residual GPU delay still locks: $invoker/$gap", async ({ gap, ...script }) => {
    fx.samples = [65, 65, 65]; // U10: 귀속 불명 간격은 실제 GPU 지연을 확인한 뒤 같은 잠금 결과.
    const dispatch = vi.fn();
    mount(dispatch, "gpu", true); await frameAt(1000);
    await moveWithLongFrames([script], gap);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  it.each([5, 55])("U4 event CPU subtraction preserves renderer.draw time (%i ms)", async drawMs => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu", true, () => true); await frameAt(1000);
    cam.x += 10;
    act(() => listeners.forEach(l => l(0)));
    for (let i = 0; i < 3; i++) {
      await frameAt(now + 5);
      const from = now;
      fx.camera.mockImplementationOnce(() => { now += drawMs; });
      cam.x += 10;
      act(() => listeners.forEach(l => l(0))); // wheel/event 안에서 바로 그리는 길
      now += 60; // 같은 이벤트의 CPU 편집 비용
      await frameAt(now + 5);
      act(() => deliver!([{ startTime: from, duration: now - from, scripts: [
        { invoker: "DIV.onwheel", invokerType: "event-listener", startTime: from, duration: drawMs + 60 },
      ] }]));
      await frameAt(now + 16);
    }
    expect(failures(dispatch)).toEqual(drawMs > 50 ? [{ type: "failure", reason: "slow-frames" }] : []);
    cam.x = 0;
  });

  it.each(["unavailable", "missing-report"])("U4 unified keeps conservative locking when LoAF is %s", async reason => {
    fx.samples = [65, 65, 65]; // LoAF가 없어도 GPU 근거가 있으면 잠근다.
    if (reason === "unavailable") vi.stubGlobal("PerformanceObserver", undefined);
    const dispatch = vi.fn();
    mount(dispatch, "gpu", true); await frameAt(1000);
    for (let i = 0; i < 3; i++) await idbFrame("none");
    await idle(1500);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  it("GPU 판과 무관한 일(씬 저장 IndexedDB·응답 JSON)로 늦어진 프레임은 세지 않는다 — 1배 2,060장에서 저장 때문에 잠기던 것", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    await moveWithLongFrames([{ invoker: "IDBRequest.onsuccess", duration: 40 }, { invoker: "Response.json.then", duration: 20 }]);
    expect(failures(dispatch)).toEqual([]);
  });

  it.each([
    ["판 그리기(rAF 콜백)만 있는 늦은 프레임", [{ invoker: "FrameRequestCallback", duration: 6 }], 65],
    ["React 렌더(출처가 판일 수 있음)로 늦은 프레임", [{ invoker: "MessagePort.onmessage", duration: 60 }], 65],
    ["저장이 섞였어도 덜고 50ms 넘게 남는 프레임(저장 60 + 나머지 70)", [{ invoker: "IDBRequest.onsuccess", duration: 60 }], 130, 0],
    ["간격 앞에서 시작한 저장은 겹친 만큼만 던다(간격 80·저장 60 중 겹침 20 → 남는 60, 통째로 덜면 20 이라 놓쳤다)", [{ invoker: "IDBRequest.onsuccess", duration: 60 }], 80, -40],
  ])("%s 은 GPU 느림으로 센다 — 3번이면 잠금", async (_name, scripts, gap, shift = 0) => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    await moveWithLongFrames(scripts, gap, shift);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  // J(docs/status/캔버스_카메라저장묶기_2026-11-11.md) — 뒤에 긴 프레임이 이어지면 관찰자 콜백이 120ms 넘게 늦는다. 판정은 버퍼(takeRecords)를 먼저 받고,
  //  보고가 후보 끝까지 오면 판정한다. 끝내 안 오면 후보 뒤 1초에 받은 것만으로(덜 것 없이) 센다 — 규정된 보수적 판정.
  it("보고 콜백이 120ms 넘게 늦어도 버퍼(takeRecords)의 저장 시간을 덜어 세지 않는다", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    for (let i = 0; i < 3; i++) {
      await idbFrame("buffer");
      await idle(200); // 120ms 넘게 콜백이 안 온다 — 옛 판정은 여기서 빈 기록으로 셌다
    }
    await idle(1500); // 상한(1초)도 지나 — 버퍼를 안 받았다면 덜 것 없이 세어 잠갔을 것이다
    expect(failures(dispatch)).toEqual([]);
  });

  it("보고가 끝내 안 오면 1초 뒤 덜지 않고 센다 — 3번이면 잠금, 후보가 남아 다시 판정되지 않는다", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    for (let i = 0; i < 3; i++) await idbFrame("none");
    await idle(400);
    expect(failures(dispatch)).toEqual([]); // 아직 기다리는 중(1초 전)
    await idle(1200);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
    await idle(2000);
    expect(failures(dispatch)).toHaveLength(1);
  });

  it("세 번째 후보까지 상한으로 세어 잠근 뒤 늦은 저장 보고가 와도 잠금 통지는 한 번·되돌리지 않고, 늦은 보고 오판을 진단에 센다", async () => {
    const dispatch = vi.fn();
    const boardRef = mount(dispatch, "gpu");
    await frameAt(1000);
    const late = [];
    for (let i = 0; i < 3; i++) late.push(await idbFrame("none"));
    await idle(1500);
    expect(failures(dispatch)).toHaveLength(1);
    act(() => deliver!(late));
    await idle(100);
    expect(failures(dispatch)).toHaveLength(1);
    expect(Number(boardRef.current!.querySelector("canvas")!.getAttribute("data-loaf-late"))).toBeGreaterThanOrEqual(1);
  });

  it("저장 보고를 받은 뒤 판정 전에 숨어 15초 넘게 지나 돌아와도, 받은 저장 시간을 덜어 세지 않는다(기다리는 후보와 겹친 기록은 남긴다)", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    const got = [];
    for (let i = 0; i < 3; i++) got.push(await idbFrame("none"));
    act(() => deliver!(got)); // 보고는 받았지만 판정 프레임 전에 숨었다(프레임이 안 돈다)
    await frameAt(now + 20_000); // 20초 뒤 돌아온 첫 프레임 — 이 간격은 조작 창 밖이라 후보가 아니다
    await idle(100);
    expect(failures(dispatch)).toEqual([]);
  });

  it("늦은 보고 오판은 상한으로 센 후보가 늦은 저장 시간을 덜어 50ms 이하로 뒤집힐 때만 한 번 센다", async () => {
    const dispatch = vi.fn();
    const boardRef = mount(dispatch, "gpu");
    await frameAt(1000);
    const late = (e: { startTime: number }, duration: number) => ({ startTime: e.startTime, duration, scripts: [{ invoker: "IDBRequest.onsuccess", startTime: e.startTime, duration }] });
    const a = await idbFrame("none"); // 상한으로 센다 — 늦게 1ms 저장: 64ms 남아 판정 그대로(오판 아님)
    await idle(1200);
    const b = await idbFrame("none"); // 상한으로 센다 — 늦게 60ms 저장: 5ms 남아 뒤집힘(오판 1)
    await idle(1200);
    const c = await idbFrame("deliver"); // 보고가 제때 와서 덜었다(세지 않음) — 늦은 보고가 더 와도 셀 대상이 아니다
    await idle(200);
    act(() => deliver!([late(a, 1), late(b, 60), late(c, 30)]));
    await idle(50);
    expect(failures(dispatch)).toEqual([]); // 센 것은 a·b 두 번뿐 — 잠그지 않았다
    expect(boardRef.current!.querySelector("canvas")!.getAttribute("data-loaf-late")).toBe("1");
  });

  it("후보를 기다리는 중 내려가면(언마운트) 관찰자를 놓고, 그 뒤 온 보고는 아무 일도 하지 않는다", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    const e = await idbFrame("none");
    act(() => root.unmount());
    expect(() => act(() => deliver!([e]))).not.toThrow();
    expect(failures(dispatch)).toEqual([]);
    root = createRoot(host); // afterEach 가 내릴 뿌리
  });

  it("늦게 한꺼번에 받은 후보 여럿은 발생 순서대로 한 번씩 — 실패 통지는 한 번", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    const held = [];
    for (let i = 0; i < 4; i++) {
      cam.x += 10;
      act(() => listeners.forEach((l) => l(0)));
      const from = now + 5;
      await frameAt(from);
      await frameAt(from + 65);
      held.push({ startTime: from, duration: 65, scripts: [{ invoker: "MessagePort.onmessage", startTime: from, duration: 60 }] }); // 판의 일 — 센다
    }
    expect(failures(dispatch)).toEqual([]);
    act(() => deliver!(held));
    await idle(50);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  it("10초 창은 후보가 생긴 시각 기준 — 첫 후보와 10초 넘게 떨어진 세 번째는 첫 것을 밀어내 잠그지 않는다", async () => {
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    for (const wait of [0, 5000, 5600]) {
      await idle(wait);
      cam.x += 10;
      act(() => listeners.forEach((l) => l(0)));
      const from = now + 5;
      await frameAt(from);
      await frameAt(from + 65);
      act(() => deliver!([{ startTime: from, duration: 65, scripts: [{ invoker: "MessagePort.onmessage", startTime: from, duration: 60 }] }]));
      await idle(50);
    }
    expect(failures(dispatch)).toEqual([]);
  });

  it("관찰자 observe 가 실패하면 덜지 않고 바로 판정한다(저장 프레임도 센다)", async () => {
    observeThrows = true;
    const dispatch = vi.fn();
    mount(dispatch, "gpu");
    await frameAt(1000);
    for (let i = 0; i < 3; i++) await idbFrame("deliver");
    await idle(100);
    expect(failures(dispatch)).toEqual([{ type: "failure", reason: "slow-frames" }]);
  });

  it("StrictMode(설정→정리→재설정)에서도 새 관찰자의 보고로 덜어 세지 않는다", async () => {
    const dispatch = vi.fn();
    const boardRef = createRef<HTMLDivElement>();
    act(() => root.render(
      <StrictMode>
        <div className="scene-board" ref={boardRef}>
          <GpuBoard phase="gpu" token={1} sceneId="s" model={model} hiddenId={null} cameraSource={source} boardRef={boardRef}
            dispatch={dispatch} onHover={() => {}} overlayPinned={false} />
        </div>
      </StrictMode>,
    ));
    expect(made).toBeGreaterThanOrEqual(2);
    await frameAt(1000);
    for (let i = 0; i < 3; i++) {
      await idbFrame("deliver");
      await idle(50);
    }
    expect(failures(dispatch)).toEqual([]);
  });
});

it("숨었다 돌아오면 프레임 간격 기준을 새로 잡는다 — 돌아온 첫 프레임 간격을 긴 프레임으로 세지 않는다", async () => {
  const dispatch = vi.fn();
  mount(dispatch, "gpu"); // 관찰자 없음(jsdom) — 덜지 않고 바로 판정하는 길
  await frameAt(1000);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    for (let i = 0; i < 3; i++) {
      cam.x += 10;
      act(() => listeners.forEach((l) => l(0)));
      await frameAt(now + 5);
      act(() => { document.dispatchEvent(new Event("visibilitychange")); }); // 숨었다 막 돌아왔다
      await frameAt(now + 90); // 조작 창(300ms) 안의 90ms 간격 — 기준을 새로 잡았으니 세지 않는다
    }
    expect(dispatch.mock.calls.map((c) => c[0]).filter((e) => e.type === "failure")).toEqual([]);
  } finally {
    visible.mockRestore();
    cam.x = 0; // 실패해도 다음 시험의 카메라를 흐리지 않게
  }
});

describe("덧판 고르기(계약 overlay)", () => {
  const card = (id: string, x: number, y: number, z: number) => ({ id, x, y, w: 100, h: 100, radius: 12, border: [0, 0, 0, 0] as [number, number, number, number], borderWidth: 2, hidden: false, z });
  const modelOf = (...cards: ReturnType<typeof card>[]): GpuSceneModel => ({ ...model, cards });
  function Board(p: { m: GpuSceneModel; hiddenId?: string | null; hiddenIds?: ReadonlySet<string>; unified?: boolean; pinned?: boolean; onHover: (id: string | null) => void; boardRef: React.RefObject<HTMLDivElement | null> }) {
    return (
      <div className="scene-board" ref={p.boardRef}>
        <GpuBoard phase="gpu" token={1} sceneId="s" model={p.m} hiddenId={p.hiddenId ?? null} cameraSource={source} boardRef={p.boardRef}
          dispatch={() => {}} onHover={p.onHover} overlayPinned={!!p.pinned} unified={p.unified} hiddenIds={p.hiddenIds} />
      </div>
    );
  }
  const move = (board: HTMLElement, x: number, y: number) => act(() => { board.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })); });

  it("둘러싼 선 안의 글 카드에도 머문 뒤 덧판을 요청한다", () => {
    const onHover = vi.fn(), ref = createRef<HTMLDivElement>();
    const ring = { ...card("ring", -100, -100, 1), w: 400, h: 400, transparentBody: true,
      hitShape: { kind: "path" as const, path: "", width: 4, segments: [0, 0, 400, 0, 400, 400, 0, 400, 0, 0] } };
    act(() => root.render(<Board m={modelOf(card("text", 0, 0, 0), ring)} onHover={onHover} boardRef={ref} />));
    move(ref.current!, 50, 50);
    act(() => { vi.advanceTimersByTime(120); });
    expect(onHover.mock.calls).toEqual([["text"]]);
  });
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("G0은 머묾 타이머 없이 겹친 뒤 카드도 알리고, 숨김 집합을 같은 layout에서 그린다", () => {
    const onHover = vi.fn(), ref = createRef<HTMLDivElement>();
    const m = modelOf(card("a", 0, 0, 0), card("b", 50, 50, 1));
    act(() => root.render(<Board m={m} unified onHover={onHover} boardRef={ref} />));
    move(ref.current!, 20, 20); expect(onHover.mock.calls).toEqual([["a"]]);
    const hidden = new Set(["a", "b"]), draws = fx.draws;
    act(() => root.render(<Board m={m} unified hiddenIds={hidden} onHover={onHover} boardRef={ref} />));
    expect(fx.hidden.at(-1)).toEqual(hidden); expect(fx.draws).toBe(draws + 1);
  });

  it("U3 unified hover uses the displayed camera immediately without legacy rest/dwell", () => {
    const onHover = vi.fn(), ref = createRef<HTMLDivElement>();
    const before = { ...cam };
    try {
      act(() => root.render(<Board m={modelOf(card("a", 0, 0, 0))} unified onHover={onHover} boardRef={ref} />));
      cam.x = 10;
      act(() => listeners.forEach(listener => listener(0)));
      onHover.mockClear();
      move(ref.current!, 30, 20);
      expect(onHover.mock.calls).toEqual([["a"]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { Object.assign(cam, before); }
  });

  it("마우스 아래 맨 앞 카드에 120ms 머물러야 고른다 — 빨리 지나가면 안 고른다", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board m={modelOf(card("a", 0, 0, 0), card("b", 300, 0, 1))} onHover={onHover} boardRef={ref} />));
    move(ref.current!, 50, 50);
    act(() => { vi.advanceTimersByTime(100); });
    move(ref.current!, 350, 50); // 120ms 전에 다른 카드로
    act(() => { vi.advanceTimersByTime(119); });
    expect(onHover).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onHover.mock.calls).toEqual([["b"]]);
  });

  it("그 카드보다 앞의 카드와 겹치면 덧판을 띄우지 않는다(null) — 앞 카드를 덮지 않게", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board m={modelOf(card("a", 0, 0, 0), card("c", 50, 50, 1))} onHover={onHover} boardRef={ref} />));
    move(ref.current!, 20, 20); // a 만 있는 자리지만 a 는 c 에 일부 가려짐
    act(() => { vi.advanceTimersByTime(120); });
    expect(onHover.mock.calls).toEqual([[null]]);
  });

  it("덧판 안 초점·덧판에서 연 창이 있으면(붙잡힘) 마우스가 떠나도 내리지 않고 다른 카드에 새 덧판도 안 띄운다", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board m={modelOf(card("a", 0, 0, 0), card("b", 300, 0, 1))} pinned onHover={onHover} boardRef={ref} />));
    move(ref.current!, 350, 50);
    act(() => { vi.advanceTimersByTime(200); });
    move(ref.current!, 700, 500); // 카드 밖
    act(() => { ref.current!.dispatchEvent(new MouseEvent("mouseleave")); });
    expect(onHover).not.toHaveBeenCalled();
  });

  it("덧판이 붙는(hiddenId) 같은 렌더 단계에서 그 카드 GPU 그림을 감추고 다시 그린다 — 떼면 같은 단계에서 되살린다(깜박임 없음)", () => {
    const ref = createRef<HTMLDivElement>();
    const m = modelOf(card("a", 0, 0, 0));
    act(() => root.render(<Board m={m} onHover={() => {}} boardRef={ref} />));
    const draws = fx.draws;
    act(() => root.render(<Board m={m} hiddenId="a" onHover={() => {}} boardRef={ref} />));
    expect(fx.hidden.at(-1)).toBe("a");
    expect(fx.draws).toBe(draws + 1); // 프레임을 기다리지 않고 layout 단계에서 그렸다
    act(() => root.render(<Board m={m} hiddenId={null} onHover={() => {}} boardRef={ref} />));
    expect(fx.hidden.at(-1)).toBeNull();
    expect(fx.draws).toBe(draws + 2);
  });

  it("화면을 옮긴 직후(150ms 안)·끄는 중(data-panning)엔 덧판을 고르지 않는다", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board m={modelOf(card("a", 0, 0, 0))} onHover={onHover} boardRef={ref} />));
    act(() => listeners.forEach((l) => l(0))); // now=1000 에 카메라 변화
    move(ref.current!, 50, 50);
    act(() => { vi.advanceTimersByTime(200); });
    expect(onHover).not.toHaveBeenCalled();
    now = 1300;
    ref.current!.setAttribute("data-panning", "");
    move(ref.current!, 60, 60);
    act(() => { vi.advanceTimersByTime(200); });
    expect(onHover).not.toHaveBeenCalled();
    ref.current!.removeAttribute("data-panning");
    move(ref.current!, 61, 61);
    act(() => { vi.advanceTimersByTime(120); });
    expect(onHover.mock.calls).toEqual([["a"]]);
  });
});

describe("카메라 알림 종류·덧판 예약", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());
  const twoCards: GpuSceneModel = { ...model, cards: [{ ...model.cards[0] }] };
  function Board(p: { onHover: (id: string | null) => void; boardRef: React.RefObject<HTMLDivElement | null> }) {
    return (
      <div className="scene-board" ref={p.boardRef}>
        <GpuBoard phase="gpu" token={1} sceneId="s" model={twoCards} hiddenId={null} cameraSource={source} boardRef={p.boardRef} dispatch={() => {}} onHover={p.onHover} overlayPinned={false} />
      </div>
    );
  }
  const move = (el: HTMLElement) => act(() => { el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 50, clientY: 50 })); });

  it("머무는 중 화면이 움직이면(휠·F) 걸어 둔 덧판 예약을 버린다 — 포인터 아래에서 떠난 카드 덧판이 늦게 뜨지 않게", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board onHover={onHover} boardRef={ref} />));
    move(ref.current!);
    act(() => { vi.advanceTimersByTime(60); });
    act(() => listeners.forEach((l) => l(0)));
    act(() => { vi.advanceTimersByTime(300); });
    expect(onHover).not.toHaveBeenCalled();
  });

  it("기기 배율 바뀜(-1)은 다시 그리되 조작으로 세지 않는다 — 바로 뒤 마우스 올림도 덧판을 고른다", () => {
    const onHover = vi.fn();
    const ref = createRef<HTMLDivElement>();
    act(() => root.render(<Board onHover={onHover} boardRef={ref} />));
    act(() => listeners.forEach((l) => l(-1)));
    move(ref.current!);
    act(() => { vi.advanceTimersByTime(120); });
    expect(onHover.mock.calls).toEqual([["a"]]);
  });
});

describe("그림 파일 머리 크기(imageSizeOf)", () => {
  const bytes = (n: number, set: Array<[number, number[]]>) => { const b = new Uint8Array(n); for (const [i, v] of set) b.set(v, i); return b; };
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  it("PNG·GIF·WebP(VP8X) 크기를 읽는다", () => {
    expect(imageSizeOf(bytes(24, [[0, [0x89, ...ascii("PNG")]], [16, [0, 0, 1, 44]], [20, [0, 0, 9, 96]]]))).toEqual({ w: 300, h: 2400 });
    expect(imageSizeOf(bytes(10, [[0, ascii("GIF89a")], [6, [100, 0, 50, 0]]]))).toEqual({ w: 100, h: 50 });
    expect(imageSizeOf(bytes(30, [[0, ascii("RIFF")], [8, ascii("WEBPVP8X")], [24, [199, 0, 0]], [27, [99, 0, 0]]]))).toEqual({ w: 200, h: 100 });
  });
  it("JPEG 는 SOF 의 크기, EXIF 방향 6(90도)이면 가로세로를 바꾼다 — 모르는 형식은 null", () => {
    // FFD8 · APP1 Exif(II, IFD0 에 0x0112=6) · SOF0(높이 100, 폭 400)
    const app1 = [0xff, 0xe1, 0, 34, ...ascii("Exif"), 0, 0, ...ascii("II"), 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];
    const sof = [0xff, 0xc0, 0, 17, 8, 0, 100, 1, 144, 3];
    const jpeg = new Uint8Array([0xff, 0xd8, ...app1, ...sof, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(imageSizeOf(jpeg)).toEqual({ w: 100, h: 400 });
    const plain = new Uint8Array([0xff, 0xd8, ...sof, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(imageSizeOf(plain)).toEqual({ w: 400, h: 100 });
    expect(imageSizeOf(new Uint8Array(40))).toBeNull();
  });
});

describe("compressed GPU thumbnail cache", () => {
  it("동시 요청은 공유하고 같은 URL의 404만 1초 유예한 뒤 200으로 복구한다", async () => {
    const blob = new Blob(["ok"]);
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValue({ ok: true, blob: async () => blob });
    vi.stubGlobal("fetch", fetcher);
    const url = "/retry/404";
    const first = blobOf(url);
    expect(blobOf(url)).toBe(first);
    expect(await first).toBeNull();
    now += 999;
    expect(await blobOf(url)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await blobOf(url + "?v=2")).toBe(blob);
    now++;
    expect(await blobOf(url)).toBe(blob);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("계정·연결 변경 시 404와 진행 중 요청, 성공한 이미지도 재사용하지 않는다", async () => {
    const account = getAccountScope(), connection = getConnectionKey();
    const gone = { ok: false, status: 404 };
    const blob = new Blob(["ok"]);
    const fetcher = vi.fn().mockResolvedValue(gone);
    vi.stubGlobal("fetch", fetcher);
    try {
      const url = "/retry/context";
      await blobOf(url);
      setAccountScope("gpu-other");
      await blobOf(url);
      expect(fetcher).toHaveBeenCalledTimes(2);
      setConnectionKey("gpu-other-hub");
      const pending = blobOf(url);
      setConnectionKey(connection);
      fetcher.mockResolvedValueOnce({ ok: true, blob: async () => blob });
      const fresh = blobOf(url);
      expect(fresh).not.toBe(pending);
      await pending;
      expect(await fresh).toBe(blob);
      expect(await blobOf(url)).toBe(blob);
      setAccountScope(account);
      expect(await blobOf(url)).toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(5);
    } finally { setAccountScope(account); setConnectionKey(connection); }
  });

  it("404 유예는 최근 512건까지만 보관하고 인증·서버 오류는 즉시 재시도한다", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    vi.stubGlobal("fetch", fetcher);
    for (let i = 0; i <= 512; i++) await blobOf("/missing/" + i);
    await blobOf("/missing/512");
    expect(fetcher).toHaveBeenCalledTimes(513);
    await blobOf("/missing/0");
    expect(fetcher).toHaveBeenCalledTimes(514);
    for (const status of [401, 403, 500]) {
      fetcher.mockResolvedValue({ ok: false, status });
      await blobOf("/retry/" + status); await blobOf("/retry/" + status);
    }
    expect(fetcher).toHaveBeenCalledTimes(520);
  });

  it("reopening 2000 thumbnails and decoding another tier share the fetched blobs", async () => {
    const bytes = new Uint8Array(24); bytes.set([0x89, 0x50, 0x4e, 0x47]);
    bytes.set([0, 0, 1, 0], 16); bytes.set([0, 0, 1, 0], 20);
    const fetcher = vi.fn(async () => ({ ok: true, blob: async () => ({ size: 16000, type: "image/png", slice: () => ({ arrayBuffer: async () => bytes.buffer }) }) }));
    vi.stubGlobal("fetch", fetcher);
    const bitmap = vi.fn(async (_source: unknown, _options: ImageBitmapOptions) => ({ close() {} })); vi.stubGlobal("createImageBitmap", bitmap);
    for (const tier of [32, 32, 128]) for (let i = 0; i < 2000; i++) await decodeImage(`/cache-reopen/${i}`, tier, tier);
    expect(fetcher).toHaveBeenCalledTimes(2000); expect(bitmap).toHaveBeenCalledTimes(6000);
    expect(bitmap.mock.calls.at(-1)?.[1]).toMatchObject({ resizeWidth: 128, resizeHeight: 128 });
  });
  it("byte budget evicts least recently used blobs, not the hottest entry", async () => {
    const fetcher = vi.fn(async () => ({ ok: true, blob: async () => ({ size: GPU_BLOB_CACHE_BYTES / 3 }) }));
    vi.stubGlobal("fetch", fetcher);
    await blobOf("/cache-budget/a"); await blobOf("/cache-budget/b"); await blobOf("/cache-budget/a"); await blobOf("/cache-budget/c");
    await blobOf("/cache-budget/a"); expect(fetcher).toHaveBeenCalledTimes(3);
    await blobOf("/cache-budget/b"); expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("oversized blobs are returned but never retained; failures retry and concurrent calls deduplicate", async () => {
    const fetcher = vi.fn(async () => ({ ok: true, blob: async () => ({ size: GPU_BLOB_CACHE_BYTES + 1 }) }));
    vi.stubGlobal("fetch", fetcher);
    const first = blobOf("/cache-huge"); expect(blobOf("/cache-huge")).toBe(first); expect(await first).toBeTruthy();
    await blobOf("/cache-huge"); expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockRejectedValueOnce(new Error("offline"));
    expect(await blobOf("/cache-failed")).toBeNull(); expect(await blobOf("/cache-failed")).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe("디코드 크기(decodeImage)", () => {
  const calls: Array<{ source: unknown; opts: ImageBitmapOptions }> = [];
  // jsdom 의 Blob 에는 arrayBuffer 가 없다 — 머리 읽기에 쓰는 slice().arrayBuffer() 만 흉내 낸다
  const serve = (bytes: Uint8Array, type: string) =>
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => ({ type, size: bytes.length, slice: (a: number, b: number) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }) }) })));
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("createImageBitmap", vi.fn(async (source: unknown, opts: ImageBitmapOptions) => {
      calls.push({ source, opts });
      return { width: opts.resizeWidth ?? 0, height: opts.resizeHeight ?? 0, close() {} };
    }));
  });

  it("graph size notifications use original dimensions before bounded decoding, sharing the old export", async () => {
    const image = await import("../src/features/canvas/gpu/gpuImage");
    expect(image.decodeImage).toBe(decodeImage); expect(image.imageSizeOf).toBe(imageSizeOf);
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47]); png.set([0, 0, 4, 0], 16); png.set([0, 0, 32, 0], 20);
    serve(png, "image/png"); const size = vi.fn();
    await image.decodeImage("/graph-size.png", 100, 100, size);
    expect(size).toHaveBeenCalledWith({ w: 1024, h: 8192 });
    expect(calls[0].opts).toMatchObject({ resizeWidth: 12, resizeHeight: 100 });
  });

  it("머리로 크기를 아는 그림은 처음 디코드부터 두 변을 상자 안으로(폭만 주는 디코드 없음) — 1:8 긴 PNG", async () => {
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    png.set([0, 0, 4, 0], 16); // 1024
    png.set([0, 0, 32, 0], 20); // 8192
    serve(png, "image/png");
    await decodeImage("/a-long.png", 2048, 2048);
    expect(calls).toHaveLength(1);
    expect(calls[0].opts).toMatchObject({ resizeWidth: 256, resizeHeight: 2048 });
  });

  it("원본 크기를 디코드 없이 알 수 없는 그림은 디코드하지 않고 '그릴 수 없음' — 원본 디코드가 예산 밖 메모리를 쓰지 않게, 빗금으로 정보를 빼지 않게", async () => {
    serve(new Uint8Array(64), "image/tiff");
    expect(await decodeImage("/a-unknown.tiff", 2048, 2048)).toBe(UNDRAWABLE);
    expect(calls).toHaveLength(0);
  });

  it("BMP 도 머리로 크기를 읽는다(아래로 쌓인 BMP 의 음수 높이 포함)", () => {
    const bmp = new Uint8Array(30);
    bmp.set([0x42, 0x4d], 0);
    bmp.set([0x40, 1, 0, 0], 18); // 320
    bmp.set([0x10, 0xff, 0xff, 0xff], 22); // -240
    expect(imageSizeOf(bmp)).toEqual({ w: 320, h: 240 });
  });
});

describe("배율 상한 판정(실제 모드 훅)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => { vi.useRealTimers(); cam.z = 1; });
  let seen: { phase: string; reason: string | null } = { phase: "", reason: null };
  function ModeHarness() {
    const g = useGpuBoardMode({ flag: true, sceneId: "s", unsupported: false, busy: false, cameraSource: source, flash: () => {} });
    seen = { phase: g.mode.phase, reason: g.mode.reason };
    return null;
  }
  const advance = (ms: number) => act(() => { now += ms; vi.advanceTimersByTime(ms); });

  it("U3 probing listens to typing and keeps IME busy until composition ends", () => {
    let state!: ReturnType<typeof useGpuBoardMode>;
    function UnifiedMode() {
      state = useGpuBoardMode({ flag: true, unified: true, sceneId: "s", unsupported: false, busy: false, cameraSource: source, flash: () => {} });
      return <textarea />;
    }
    act(() => root.render(<UnifiedMode />));
    act(() => state.dispatch({ type: "prepared", token: state.mode.token }));
    act(() => { state.dispatch({ type: "idle", idle: false }); state.dispatch({ type: "probe", token: state.mode.token, medianMs: 1 }); });
    advance(1000);
    expect(state.mode.phase).toBe("probing"); expect(state.mode.idle).toBe(true);
    const input = host.querySelector("textarea")!;
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })));
    expect(state.mode.idle).toBe(false);
    advance(600); act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    advance(600); expect(state.mode.idle).toBe(false);
    act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    advance(1500); expect(state.mode.idle).toBe(false);
    act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    advance(1000); expect(state.mode.idle).toBe(true); expect(state.mode.phase).toBe("probing");
  });

  it("설정에서 끄면(표식 false) 열린 채로 바로 DOM(off)으로 돌아가고, 다시 켜면 준비한다", () => {
    function FlagHarness({ flag }: { flag: boolean }) {
      const g = useGpuBoardMode({ flag, sceneId: "s", unsupported: false, busy: false, cameraSource: source, flash: () => {} });
      seen = { phase: g.mode.phase, reason: g.mode.reason };
      return null;
    }
    act(() => root.render(<FlagHarness flag />));
    expect(seen.phase).toBe("preparing");
    act(() => root.render(<FlagHarness flag={false} />));
    expect(seen).toEqual({ phase: "dom", reason: "off" });
    act(() => root.render(<FlagHarness flag />));
    expect(seen.phase).toBe("preparing");
  });

  it("처음부터 배율이 상한(2.5)을 넘고 카메라 알림이 없어도 쉼 판정으로 DOM(확대)에 둔다 — 준비에 멈추지 않는다", () => {
    cam.z = 3;
    act(() => root.render(<ModeHarness />));
    advance(170);
    expect(seen).toEqual({ phase: "dom", reason: "zoom" });
  });

  it("화면 맞춤 미끄러짐으로 상한을 넘으면 미끄러짐이 끝난 뒤에야 바꾼다", () => {
    act(() => root.render(<ModeHarness />));
    expect(seen.phase).toBe("preparing");
    cam.z = 3;
    act(() => listeners.forEach((l) => l(250)));
    advance(300); // 미끄러짐(250) 도중 + 50 — 아직 바꾸지 않는다
    expect(seen.phase).toBe("preparing");
    advance(120);
    expect(seen).toEqual({ phase: "dom", reason: "zoom" });
  });

  it("미끄러짐 중에 기기 배율 알림(-1)이 와도 미끄러짐이 끝나기 전엔 바꾸지 않는다", () => {
    act(() => root.render(<ModeHarness />));
    cam.z = 3;
    act(() => listeners.forEach((l) => l(250)));
    advance(20);
    act(() => listeners.forEach((l) => l(-1)));
    advance(200); // 시작 220ms — 미끄러짐(250) 중
    expect(seen.phase).toBe("preparing");
    advance(200);
    expect(seen).toEqual({ phase: "dom", reason: "zoom" });
  });
});

it("내려가면 렌더러를 놓는다(destroy — 컨텍스트 놓기는 렌더러 시험이 본다)", () => {
  mount(vi.fn());
  act(() => root.render(<div />));
  expect(fx.destroyed).toBe(1);
});

it("본체를 켤 때 불러오기 — 실패하면(덩어리 404) 오류를 위로 던지지 않고 생성 실패로 잠그고, 성공하면 그 본체를 그린다", async () => {
  const dispatch = vi.fn();
  const Failed = lazyGpuBoard(() => Promise.reject(new Error("chunk 404")));
  await act(async () => { root.render(<Suspense fallback={null}><Failed {...({ dispatch } as never)} /></Suspense>); });
  await act(async () => {});
  expect(dispatch).toHaveBeenCalledWith({ type: "failure", reason: "creation" });
  const seen: unknown[] = [];
  const Loaded = lazyGpuBoard(() => Promise.resolve({ GpuBoard: (p: unknown) => { seen.push(p); return null; } }));
  await act(async () => { root.render(<Suspense fallback={null}><Loaded {...({ dispatch, token: 7 } as never)} /></Suspense>); });
  await act(async () => {});
  expect(seen).toEqual([expect.objectContaining({ token: 7 })]);
});


it("G0 숨김 30회 교체는 색인·전체 업로드·atlas sync/tick/allocate를 0회 호출한다", async () => {
  const ref = createRef<HTMLDivElement>(), store = createUnifiedBoardStore();
  const cards = Array.from({ length: 400 }, (_, i) => ({ ...model.cards[0], id: `cost-${i}`, x: (i % 20) * 320, y: Math.floor(i / 20) * 300, z: i }));
  const m = { ...model, cards, requests: cards.map(c => ({ id: c.id, key: "v1", w: c.w, h: c.h, sources: [], draw() {} })) };
  const onAtlasFrame = vi.fn();
  act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null}
    unified unifiedStore={store} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} onAtlasFrame={onAtlasFrame} /></div>));
  await frameAt(2000);
  for (const mock of [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, fx.ready, onAtlasFrame, vi.mocked(buildHitIndex)]) mock.mockClear();
  for (let i = 0; i < 30; i++) { act(() => store.publish(new Set([`cost-${i}`]))); await frameAt(2100 + i * 16); }
  for (const mock of [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, onAtlasFrame, vi.mocked(buildHitIndex)]) expect(mock).not.toHaveBeenCalled();
  expect(fx.ready).toHaveBeenCalledTimes(30); // 전체 400장 대신 이번에 올라온 한 장만
  expect(fx.hidden.at(-1)).toEqual(new Set(["cost-29"]));
});

it.each([1, 50])("GPU %i장 몸통 이동: 시작·매 걸음·놓기·취소에 전체 갱신과 재굽기 0", async count => {
  window.__mvhubUnifiedProbe = { liveCount: 0, hiddenCount: 0, native: 0, forwarded: 0, geometry: 0, duplicates: 0, liveIds: [] };
  const ref = createRef<HTMLDivElement>(), hover = vi.fn();
  const cards = Array.from({ length: 60 }, (_, i) => ({ ...model.cards[0], id: `m${i}`, x: i * 300, z: i }));
  const m = { ...model, cards, requests: cards.map(c => ({ id: c.id, key: "v1", w: c.w, h: c.h, sources: [], draw() {} })) };
  let moving = true;
  const render = (positions: Map<string, { x: number; y: number }>) => act(() => root.render(<div ref={ref}>
    <GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null} unified positions={positions} bodyMoving={() => moving}
      geometry={{ groups: new Map([["g", { ...positions.get("m0")!, w: 500, h: 200 }]]),
        lines: [{ points: new Float32Array([positions.get("m0")!.x, 0, 300, 0]), color: [1, 1, 1, 1], width: 2, dash: 0 }],
        dots: [{ x: positions.get("m0")!.x, y: 0, r: 5, fill: [1, 1, 1, 1], border: [0, 0, 0, 1] }] }}
      boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={hover} overlayPinned={false} />
  </div>));
  const at = (dx: number) => new Map(cards.map((c, i) => [c.id, { x: c.x + (i < count ? dx : 0), y: c.y }]));
  render(at(0)); await frameAt(2000);
  const expensive = [fx.sync, fx.tick, fx.allocate, fx.upload, fx.setScene, vi.mocked(buildHitIndex)];
  for (const [stage, dx] of [["start", 0], ["move", 110], ["move", 220], ["drop", 220], ["cancel", 0]] as const) {
    expensive.forEach(mock => mock.mockClear()); fx.setPositions.mockClear(); fx.setGroups.mockClear(); fx.setConnections.mockClear();
    render(at(dx)); await frameAt(now + 16);
    for (const mock of expensive) expect(mock, stage).not.toHaveBeenCalled();
    expect(fx.setPositions).toHaveBeenCalledWith(at(dx));
    expect(fx.setGroups).toHaveBeenCalledWith(new Map([["g", { x: dx, y: 0, w: 500, h: 200 }]]));
    expect(fx.setConnections.mock.calls[0][0][0].points[0]).toBe(dx);
    expect(at(dx).get("m59")).toEqual({ x: 17700, y: 0 });
  }
  expect(window.__mvhubUnifiedProbe).toMatchObject({ sceneUploads: 1, lineUploads: 6, lineUploadBytes: 6 * 312,
    dotUploads: 6, dotUploadBytes: 6 * 64, groupWrites: 6 });
  render(at(220)); moving = false;
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 230, clientY: 10 })));
  expect(hover).toHaveBeenLastCalledWith("m0");
  act(() => ref.current!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 10 })));
  expect(hover).toHaveBeenLastCalledWith(null);
});


it("준비 단계에서 굽기가 끝나도 GPU 진입 때 준비 계약을 받고, 같은 입력 DOM을 유지한 뒤 내린다", async () => {
  let api: ReturnType<typeof useUnifiedBoard>;
  const request = { id: "a", key: "latest", w: 100, h: 100, sources: [], draw() {} };
  const m = { ...model, requests: [request] }, order = new Map([["a", 0]]), empty = new Set<string>();
  const renderCard = (id: string) => <div key={id} data-id={id} className="scene-card"><input defaultValue="abc" /></div>;
  function Harness({ phase, pin = false }: { phase: "preparing" | "gpu"; pin?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    api = useUnifiedBoard({ enabled: phase === "gpu", sceneId: "s", model: m, boxes: m.cards, pinned: pin ? new Set(["a"]) : empty, boardRef: ref,
      hit: () => null, blocked: () => false, popupOpen: () => false, startGeometry() {}, cancelGesture() {} });
    return <div ref={ref}>
      <GpuBoard phase={phase} token={1} sceneId="s" model={m} hiddenId={null} unified unifiedStore={api.store}
        boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={api.hover} overlayPinned={false} onAtlasFrame={api.onAtlasFrame} />
      <UnifiedCards store={api.store} enabled={phase === "gpu"} order={order} pinned={pin ? new Set(["a"]) : empty}
        committed={api.committed} renderCard={renderCard} fallback={() => [renderCard("a")]} />
    </div>;
  }
  act(() => root.render(<Harness phase="preparing" />)); await frameAt(2000);
  const input = host.querySelector("input")!; act(() => input.focus());
  act(() => root.render(<Harness phase="gpu" pin />)); await frameAt(2100);
  expect(host.querySelector("input")).toBe(input); expect(document.activeElement).toBe(input);
  // 유지 이유가 빠져도 준비 단계에 끝난 텍스처를 알고 있다.
  act(() => { input.blur(); root.render(<Harness phase="gpu" />); }); await frameAt(2200);
  expect(api!.ids.size).toBe(0); expect(host.querySelector("input")).toBeNull();
});

it("U8 content-only model refresh keeps the hit index and uses live connection geometry in setScene", async () => {
  const ref = createRef<HTMLDivElement>();
  const geometry = { groups: new Map(), lines: [], dots: [] };
  const render = (m: GpuSceneModel) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={m} hiddenId={null} unified
    geometry={geometry} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  render(model); await frameAt(2000);
  vi.mocked(buildHitIndex).mockClear(); fx.setScene.mockClear();
  render({ ...model, cards: model.cards.map(card => ({ ...card, h: 150 })) });
  expect(buildHitIndex).not.toHaveBeenCalled();
  expect(fx.setScene.mock.calls.at(-1)![0].lines).toBe(geometry.lines);
});

it.each([false, true])("U13 model commits forward sparse renderer/atlas work only in unified (%s)", async unified => {
  const card = { id: "a", kind: "text" as const, x: 0, y: 0, w: 100, h: 100, text: "before" };
  const input: GpuSceneInput = {
    cards: [{ card, w: 100, h: 100 }], selected: new Set(), glow: new Set(), offServer: new Set(), listKind: () => null,
    groups: [], lines: [], dots: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "",
    boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
    build: { workspaceId: "ws", fill: true, cardsById: new Map([["a", card]]), resolvedEdges: [], genData: {}, filters: {} as never,
      folderSel: null, modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true,
      disabled: () => false, hideFailed: false, lastViewedCardId: null, logo: "", refStatus: () => undefined, refHeldTitle: () => undefined },
  };
  const original = buildGpuScene(input), ref = createRef<HTMLDivElement>(), hidden = new Set(["a"]);
  const render = (m: GpuSceneModel) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={m}
    hiddenId={null} hiddenIds={hidden} unified={unified} boardRef={ref} cameraSource={source}
    dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  render(original); await frameAt(2000);
  const next = patchGpuSceneCards(original, { ...input, cards: [{ card: { ...card, text: "latest" }, w: 100, h: 100 }] }, new Set(["a"]), ["a"]);
  fx.sync.mockClear(); fx.patch.mockClear(); fx.setScene.mockClear(); fx.patch.mockReturnValue(true);
  render(next);
  expect(fx.setScene.mock.calls.at(-1)![2]).toBe(unified ? gpuScenePatch(next) : undefined);
  if (unified) {
    expect(fx.patch).toHaveBeenCalledTimes(1); expect(fx.sync).not.toHaveBeenCalled();
    expect((fx.patch.mock.calls[0][0] as Array<{ key: string }>)[0].key).toBe(next.requests[0].key);
    expect((fx.patch.mock.calls[0][2] as Set<string>).has("a")).toBe(true);
  } else { expect(fx.patch).not.toHaveBeenCalled(); expect(fx.sync).toHaveBeenCalled(); }
  // A fresh model without matching predecessor must use the existing full sync.
  fx.sync.mockClear(); fx.patch.mockClear(); render(buildGpuScene(input));
  expect(fx.patch).not.toHaveBeenCalled(); expect(fx.sync).toHaveBeenCalled();
});

it("U23b selection forwards sparse order and complete new label requests, with atlas fallback", async () => {
  const cards = ["a", "b", "c"].map((id, i) => ({ card: { id, kind: "text" as const, text: id, x: i * 150, y: 0 }, w: 100, h: 100 }));
  let input: GpuSceneInput = { cards, reserveSelection: true, selected: new Set(), glow: new Set(), offServer: new Set(), listKind: () => null,
    groups: [], lines: [], dots: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "", linkedPorts: () => "",
    boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
    build: { workspaceId: "ws", fill: true, cardsById: new Map(cards.map(c => [c.card.id, c.card])), resolvedEdges: [], genData: {}, filters: {} as never,
      folderSel: null, modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true,
      disabled: () => false, hideFailed: false, lastViewedCardId: null, logo: "", refStatus: () => undefined, refHeldTitle: () => undefined } };
  const ref = createRef<HTMLDivElement>();
  const render = (model: GpuSceneModel) => act(() => root.render(<div ref={ref}><GpuBoard phase="gpu" token={1} sceneId="s" model={model}
    unified hiddenId={null} boardRef={ref} cameraSource={source} dispatch={() => {}} onHover={() => {}} overlayPinned={false} /></div>));
  let model = buildGpuScene(input); render(model); await frameAt(2000);
  for (const id of ["a", "b"]) {
    const selected = new Set([id]), order = cards.map(c => c.card.id).filter(key => key !== id).concat(id);
    const next = patchGpuSceneSelection(model, input, selected, order), delta = gpuScenePatch(next)!;
    fx.setScene.mockClear(); fx.sync.mockClear(); fx.patch.mockClear(); fx.patch.mockReturnValue(id === "a");
    render(next);
    expect(fx.setScene.mock.calls.at(-1)![2]).toBe(delta); expect(delta).toBeDefined();
    expect(fx.patch).toHaveBeenCalledTimes(1);
    expect((fx.patch.mock.calls[0][0] as Array<{ id: string }>).some(r => r.id === `label:${id}`)).toBe(true);
    if (id === "a") expect(fx.sync).not.toHaveBeenCalled();
    else expect(fx.sync.mock.calls.at(-1)![0].every((r: unknown) => r !== undefined)).toBe(true);
    model = next; input = { ...input, selected };
  }
  fx.patch.mockClear(); fx.sync.mockClear(); render(buildGpuScene({ ...input, cards: cards.slice(1) }));
  expect(fx.patch).not.toHaveBeenCalled(); expect(fx.sync).toHaveBeenCalled();
});

it("준비 중 썸네일 대기만 남으면 프레임을 멈추고 완료 신호로 준비를 끝낸다", async () => {
  const dispatch = vi.fn(), ref = createRef<HTMLDivElement>();
  fx.waiting = true;
  const waitingModel = { ...model, requests: [{ id: "a", key: "a", w: 100, h: 100, sources: ["a"], draw() {} }] };
  act(() => root.render(<div ref={ref}><GpuBoard phase="preparing" token={2} sceneId="s" model={waitingModel}
    hiddenId={null} cameraSource={source} boardRef={ref} dispatch={dispatch} onHover={() => {}} overlayPinned={false} /></div>));
  await frameAt(2000);
  expect(frames).toHaveLength(0);
  expect(dispatch).not.toHaveBeenCalled();
  fx.waiting = false;
  fx.wake!();
  expect(frames).toHaveLength(1);
  await frameAt(2016);
  expect(dispatch).toHaveBeenCalledWith({ type: "prepared", token: 2 });
});

it.each([300, 150])("Masonry 마지막 300×%i 그림의 굽기가 비율 반영보다 먼저 끝나도 준비에서 검사로 넘어간다", async height => {
  const { SceneBoard } = await import("../src/components/scene/SceneBoard");
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(130);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 600));
  const card = { id: "square", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/square.png", name: "square" }] };
  const scene = { id: "ratio", name: "ratio", created_at: 0, groups: [], edges: [], cards: [card], camera: { z: 0.5, x: 0, y: 0 } };
  try {
    fx.waiting = true;
    await act(async () => root.render(<SceneBoard scene={scene as never} cardShape="masonry" onChange={vi.fn()} />));
    for (let i = 0; i < 6; i++) await frameAt(2000 + i * 16);
    const phase = () => host.querySelector(".scene-board")?.getAttribute("data-gpu");
    expect(phase()).toBe("preparing");
    fx.waiting = false;
    fx.tick.mockImplementationOnce(() => fx.imageSize!("square", { w: 300, h: height }));
    fx.wake!();
    await frameAt(2200);
    expect(phase()).toBe("preparing");
    for (let i = 1; i <= 5; i++) await frameAt(2200 + i * 16);
    expect(fx.timed).toBe(1);
    expect(phase()).toBe("gpu");
    expect(fx.destroyed).toBe(0);
  } finally {
    localStorage.removeItem("mvhub.canvas.gpuBoard");
    localStorage.removeItem("mvhub.canvas.unifiedBoard");
  }
});

it("추가 측정 중에는 프레임을 쉬고 최신 그림이 구워진 뒤에만 준비를 알린다", async () => {
  const dispatch = vi.fn(), ref = createRef<HTMLDivElement>();
  const measured = { ...model, requests: [{ id: "a", key: "latest", w: 100, h: 100, sources: [], draw() {} }] };
  const render = (pending: boolean) => act(() => root.render(<div ref={ref}><GpuBoard phase="preparing" token={2} sceneId="s"
    model={measured} measurementsPending={pending} hiddenId={null} cameraSource={source} boardRef={ref}
    dispatch={dispatch} onHover={() => {}} overlayPinned={false} /></div>));
  render(true); await frameAt(2000);
  expect(dispatch).not.toHaveBeenCalled();
  expect(frames).toHaveLength(0);
  fx.notReady.add("a");
  render(false); await frameAt(2016);
  expect(dispatch).not.toHaveBeenCalled();
  expect(fx.ready).toHaveBeenCalledWith("a");
  fx.notReady.clear(); await frameAt(2032);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "prepared", token: 2 });
  expect(fx.destroyed).toBe(0);
});
