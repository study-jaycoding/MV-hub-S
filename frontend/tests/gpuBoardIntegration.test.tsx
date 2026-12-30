// @vitest-environment jsdom
import * as minimapModule from "../src/components/scene/SceneMinimap";
// GPU 보기 모드를 실제 SceneBoard 로 본다(docs/status/캔버스_GPU판설계_2026-11-11.md 계약 off·mode·readonly·data·transition).
//  jsdom 에는 WebGL 이 없어 GPU 판 칸(GpuBoard)만 가짜로 바꾼다 — 준비 끝·켤 때 검사를 바로 알려 보기 모드(gpu)로 들어간다.
//  모드 관리(useGpuBoardMode)·편집 막기·세션 실행점·덧판은 진짜다.
import { act, Profiler, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { boardMeasureSignature, buildBoardItem } from "../src/lib/boardCanvasDraw";
import * as recentDone from "../src/lib/sceneRecentDoneStore";
import { saveGpuBoard, saveGpuMode, setGpuModeDefaultForTest } from "../src/lib/theme";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import type { GpuBoardProps } from "../src/features/canvas/gpu/GpuBoard";
import { defineBoardKind, registerBoardKind } from "../src/lib/boardDraw/registry";
import { registerGpuMeasure } from "../src/features/canvas/api";
import type { Scene, SceneCard } from "../src/lib/scenes";
import { missingGenerationIds } from "../src/lib/scenes";
import { collectSceneGenerationCardInput } from "../src/lib/sceneGenerationInputs";
import { mountPrompt, settle } from "./seedanceRenderHarness";
import { recorder } from "./boardDrawFixture";
import { buildGpuConnections, flattenPath, patchGpuSceneCards, gpuScenePatch } from "../src/features/canvas/gpu/gpuScene";
import { buildHitIndex, updateHitIndex } from "../src/features/canvas/gpu/gpuHit";
import { strokeFromPoints } from "../src/lib/sceneStroke";
import { api } from "../src/api";
import { DRAG_TYPES } from "../src/lib/dragTypes";
import { encodeSceneFolderDrag } from "../src/lib/sceneSet";
import { v3Fixture, v3ImageRefsFixture } from "./comfyDynamicFixture";
import { comfyInputPorts, comfyPortDelta, collectListInputs, resolvePortEdges, buildEdgeGeometry, edgeClassName } from "../src/lib/sceneEdges";
import { unifiedPorts } from "../src/lib/unifiedBoardGeometry";
import type { UnifiedBox, UnifiedHit } from "../src/lib/useUnifiedBoard";
import { comfyDisplayMetadataFor } from "../src/lib/comfyDisplayMetadata";

import { parseComfyWorkflow } from "../src/lib/comfyWorkflow";
import { driveTextParams } from "../src/lib/sceneComfyInputs";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, models: [] as number[], probe: 1, hold: null as null | "preparing" | "probing", mounts: 0, unmounts: 0,
  holdMeasurements: false, measurement: null as null | Parameters<typeof import("../src/features/canvas/gpu/GpuMeasure").GpuMeasure>[0],
  acknowledge: vi.fn(), moveReads: vi.fn(), moveWrites: vi.fn(), groupMoveWrites: vi.fn(), renders: 0, builds: vi.fn(), uploads: vi.fn(), preview: vi.fn(),
  props: null as null | GpuBoardProps, boxes: [] as readonly UnifiedBox[], moveBoxes: undefined as Parameters<typeof import("../src/lib/useUnifiedBoard").useUnifiedBoard>[0]["moveBoxes"], hit: null as null | ((x: number, y: number) => UnifiedHit | null) }));
vi.mock("../src/features/canvas/gpu/GpuMeasure", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/GpuMeasure")>();
  return { ...real, GpuMeasure: (props: Parameters<typeof real.GpuMeasure>[0]) => {
    fixture.measurement = props;
    return fixture.holdMeasurements ? null : <real.GpuMeasure {...props} />;
  } };
});
vi.mock("../src/features/canvas/movePreview", async original => {
  const real = await original<typeof import("../src/features/canvas/movePreview")>();
  return { ...real, createMovePreview: () => {
    const store = real.createMovePreview();
    return { ...store, acknowledge: (...args: Parameters<typeof store.acknowledge>) => {
      fixture.acknowledge();
      if (store.getSnapshot()) fixture.moveReads(fixture.props?.moveDrawing?.getSnapshot());
      store.acknowledge(...args);
    } };
  } };
});
vi.mock("../src/features/canvas/gestures", async original => {
  const real = await original<typeof import("../src/features/canvas/gestures")>();
  return { ...real, createCanvasGestures: (options: Parameters<typeof real.createCanvasGestures>[0]) => real.createCanvasGestures({ ...options,
    setCards: value => { fixture.moveWrites(); options.setCards(value); },
    setGroups: value => { fixture.groupMoveWrites(); options.setGroups(value); },
  }) };
});
vi.mock("../src/lib/useUnifiedBoard", async original => {
  const real = await original<typeof import("../src/lib/useUnifiedBoard")>();
  return { ...real, useUnifiedBoard: (options: Parameters<typeof real.useUnifiedBoard>[0]) => {
    fixture.boxes = options.boxes; fixture.moveBoxes = options.moveBoxes; fixture.hit = options.hit; return real.useUnifiedBoard(options);
  } };
});
vi.mock("../src/lib/comfyDisplayMetadata", async original => {
  const real = await original<typeof import("../src/lib/comfyDisplayMetadata")>();
  return { ...real, comfyDisplayMetadataFor: vi.fn(real.comfyDisplayMetadataFor) };
});
vi.mock("../src/lib/sceneComfyInputs", async original => {
  const real = await original<typeof import("../src/lib/sceneComfyInputs")>();
  return { ...real, driveTextParams: vi.fn(real.driveTextParams) };
});
vi.mock("../src/lib/comfyWorkflow", async original => {
  const real = await original<typeof import("../src/lib/comfyWorkflow")>();
  return { ...real, parseComfyWorkflow: vi.fn(real.parseComfyWorkflow) };
});
vi.mock("../src/lib/unifiedBoardGeometry", async original => {
  const real = await original<typeof import("../src/lib/unifiedBoardGeometry")>();
  return { ...real, unifiedPorts: vi.fn(real.unifiedPorts) };
});
vi.mock("../src/lib/sceneEdges", async original => {
  const real = await original<typeof import("../src/lib/sceneEdges")>();
  return { ...real, edgeClassName: vi.fn(real.edgeClassName), collectListInputs: vi.fn(real.collectListInputs), resolvePortEdges: vi.fn(real.resolvePortEdges), buildEdgeGeometry: vi.fn(real.buildEdgeGeometry) };
});
vi.mock("../src/lib/boardCanvasDraw", async original => {
  const real = await original<typeof import("../src/lib/boardCanvasDraw")>();
  return { ...real, boardMeasureSignature: vi.fn(real.boardMeasureSignature), buildBoardItem: vi.fn(real.buildBoardItem) };
});
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => { fixture.renders++; return fixture.data; } }));
vi.mock("../src/features/canvas/gpu/GpuBoard", async (original) => {
  const real = await original<typeof import("../src/features/canvas/gpu/GpuBoard")>();
  function FakeGpuBoard(props: GpuBoardProps) {
    const moving = useSyncExternalStore(props.moveDrawing?.subscribe ?? (() => () => {}), props.moveDrawing?.getSnapshot ?? (() => null));
    if (moving) props = { ...props, positions: moving.positions, geometry: moving.geometry };
    const hidden = useSyncExternalStore(props.unifiedStore?.subscribe ?? (() => () => {}), props.unifiedStore?.getSnapshot ?? (() => undefined));
    if (hidden) props = { ...props, hiddenIds: hidden };
    fixture.models.push(props.model.cards.length);
    fixture.props = props;
    if (props.selectionPreviewRef) props.selectionPreviewRef.current = fixture.preview;
    useEffect(() => { fixture.mounts++; return () => { fixture.unmounts++; }; }, []);
    // 실제 GpuBoard의 setScene 효과와 같은 의존값이다. GL 쓰기 자체는 gpuBoardFrame에서 센다.
    useEffect(() => { fixture.uploads(); }, [props.model]);
    useEffect(() => {
      // hold = 그 단계에서 멈춰 둔다(준비가 안 끝남·검사가 안 끝남)
      if (props.phase === "preparing" && fixture.hold !== "preparing") props.dispatch({ type: "prepared", token: props.token });
      if (props.phase === "probing" && fixture.hold !== "probing") props.dispatch({ type: "probe", token: props.token, medianMs: fixture.probe });
      if (props.phase === "probing" && props.activationPending && fixture.hold !== "probing") props.dispatch({ type: "activate", token: props.token });
    }, [props.phase, props.token, props.activationPending]);
    return <canvas className="scene-gpu-board" data-phase={props.phase} data-cards={props.model.cards.length} />;
  }
  return { ...real, GpuBoard: FakeGpuBoard };
});
vi.mock("../src/features/canvas/gpu/gpuScene", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuScene")>();
  return { ...real, patchGpuSceneCards: vi.fn(real.patchGpuSceneCards), flattenPath: vi.fn(real.flattenPath), buildGpuScene: (...args: Parameters<typeof real.buildGpuScene>) => { fixture.builds(args[0]); return real.buildGpuScene(...args); } };
});
vi.mock("../src/features/canvas/gpu/gpuHit", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/gpuHit")>();
  return { ...real, buildHitIndex: vi.fn(real.buildHitIndex), updateHitIndex: vi.fn(real.updateHitIndex) };
});
// GPU 판 본체는 canvas api 가 켤 때 불러온다(lazy) — 파일 첫 시험이 그 불러오기를 기다리지 않게 미리 불러 둔다
beforeAll(async () => { await import("../src/features/canvas/gpu/GpuBoard"); });

const probeKind = "probe-kind" as SceneCard["kind"];
const noop = () => {};
let host: HTMLDivElement;
let root: Root;
let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let onChange: ReturnType<typeof vi.fn>;
// 거절 안내 — flashMsg 는 앱 이벤트(ch:flash)로 나간다. 모드 단추 글('보기 모드(GPU)')과 섞이지 않게 이벤트를 센다
let notices: string[] = [];
const onFlash = (e: Event) => notices.push(String((e as CustomEvent).detail));
const refusals = () => notices.filter((n) => n.startsWith("보기 모드"));

beforeEach(() => {
  vi.stubGlobal("__mvhubUnifiedDiagnostics", true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("Unexpected socket in isolated UI test"); } });
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network in isolated UI test"))));
  frames = new Map();
  nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++nextFrame, cb); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [w, h] = this.matches(".scene-board") ? [1000, 600] : [0, 0];
    return { x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h, toJSON: noop } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".scene-card") ? 130 : 0;
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => ({ x: 0, y: 0, left: 0, top: 0, width: 1, height: 14, right: 1, bottom: 14 }) });
  localStorage.clear();
  sessionStorage.clear();
  fixture.models = [];
  fixture.probe = 1;
  fixture.hold = null;
  fixture.holdMeasurements = false; fixture.measurement = null;
  fixture.mounts = 0; fixture.unmounts = 0;
  fixture.data = {
    genData: {}, genDataRef: { current: {} }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {},
  } as unknown as SceneGenDataApi;
  onChange = vi.fn();
  notices = [];
  window.addEventListener("ch:flash", onFlash);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.removeEventListener("ch:flash", onFlash);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const textCard = (id: string, x: number, y: number) => ({ id, kind: "text", x, y, w: 152, h: 130, text: id });
type Action = { commitDocument: (c: never) => boolean; deleteSelected: () => void; zoomFit: () => void; selection: () => { cardIds: string[]; groupIds: string[] } };
const actionRef: { current: Action | null } = { current: null };
const sceneOf = (cards: object[], id = "s1") => ({ id, name: id, created_at: 0, groups: [], edges: [], camera: { z: 0.5, x: 0, y: 0 }, cards }) as never;
const show = (cards: object[], id = "s1", extra: Partial<Scene> = {}) => act(async () => {
  root.render(<SceneBoard scene={{ ...sceneOf(cards, id), ...extra }} onChange={onChange} actionRef={actionRef as never} />);
});
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { const due = [...frames.values()]; frames.clear(); due.forEach(cb => cb(0)); }); };

it.each(["dom", "unified"])("U7 position-only derivations and incident geometry (%s)", async mode => {
  const unified = mode === "unified";
  if (mode !== "dom") localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  if (unified) localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("move", 0, 0), kind: "text" },
    { ...textCard("list", 600, 0), kind: "list" },
    { ...textCard("source", 900, 0), kind: "text" },
    { ...textCard("comfy", 1200, 0), kind: "comfy", comfyCfg: { content: "{}", params: [{ key: "1|text", type: "STRING" }], paramValues: {} } },
  ];
  const edges = [{ id: "moving", from: "move", to: "list" }, { id: "still", from: "source", to: "comfy", role: "text" as const }];
  await show(cards, "u7", { edges }); await flush();
  if (unified) { await atlasReady(); await act(async () => fixture.props!.onHover("move")); await flush(); }
  const target = host.querySelector<HTMLElement>('.scene-card[data-id="move"]')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  const before = vi.mocked(buildEdgeGeometry).mock.results.at(-1)!.value;
  vi.mocked(driveTextParams).mockClear(); vi.mocked(collectListInputs).mockClear(); vi.mocked(flattenPath).mockClear(); vi.mocked(resolvePortEdges).mockClear();
  for (let step = 0; step < 30; step++) { await bodyEvent(window, "mousemove", { clientX: 70 + step, clientY: 85 }); await flush(); }
  const after = vi.mocked(buildEdgeGeometry).mock.results.at(-1)!.value;
  expect(after.edges.find((e: { id: string }) => e.id === "moving").d).not.toBe(before.edges.find((e: { id: string }) => e.id === "moving").d);
  if (unified) {
    expect.soft(resolvePortEdges).not.toHaveBeenCalled();
    expect.soft(driveTextParams).not.toHaveBeenCalled();
    expect.soft(collectListInputs).not.toHaveBeenCalled();
    expect.soft(after.edges.find((e: { id: string }) => e.id === "still")).toBe(before.edges.find((e: { id: string }) => e.id === "still"));
    expect.soft(vi.mocked(flattenPath).mock.calls.length).toBeLessThanOrEqual(3);
  } else {
    expect(driveTextParams).not.toHaveBeenCalled(); expect(collectListInputs).toHaveBeenCalled();
  }
  await bodyEvent(window, "mouseup", { clientX: 100, clientY: 85 }); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "comfy").comfyCfg).toEqual(cards[3].comfyCfg);
  await key("z", { ctrlKey: true }); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "move")).toMatchObject({ x: 0, y: 0 });
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "comfy").comfyCfg).toEqual(cards[3].comfyCfg);
  vi.mocked(driveTextParams).mockClear(); vi.mocked(collectListInputs).mockClear();
  await show(cards.map(card => card.id === "source" ? { ...card, text: "changed" } : card), "u7", { edges }); await flush();
  expect(driveTextParams).toHaveBeenCalled(); expect(collectListInputs).toHaveBeenCalled();
  vi.mocked(resolvePortEdges).mockClear();
  await show(cards, "u7", { edges: edges.slice(0, 1) }); await flush();
  expect(resolvePortEdges).toHaveBeenCalled();
});

it.each(["dom", "gpu-only", "unified"])("U7 cached display preserves position ordering, content and edge changes (%s)", async mode => {
  const unified = mode === "unified";
  if (mode !== "dom") localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  if (unified) localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("a", 0, 0), kind: "text", text: "A" },
    { ...textCard("b", 0, 200), kind: "text", text: "B" },
    { ...textCard("c", 600, 0), kind: "comfy", comfyCfg: {
      content: JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "base" } } }),
      paramValues: { "1|text": "base" }, params: [{ key: "1|text", label: "Text", type: "text" }],
    } },
  ];
  const edges = [{ id: "ac", from: "a", to: "c", role: "text" as const }, { id: "bc", from: "b", to: "c", role: "text" as const }];
  const displayed = () => vi.mocked(buildEdgeGeometry).mock.calls.at(-1)![0].cardsById.get("c")!.comfyCfg!.paramValues!["1|text"];
  await show(cards, "u7-order", { edges }); await flush(); if (unified) await atlasReady();
  expect(displayed()).toBe("A\nB");
  vi.mocked(driveTextParams).mockClear();
  const moved = cards.map(card => card.id === "a" ? { ...card, x: 20, y: 50 } : card);
  await show(moved, "u7-order", { edges }); await flush();
  expect(displayed()).toBe("A\nB");
  expect(vi.mocked(buildEdgeGeometry).mock.calls.at(-1)![0].cardsById.get("a")).toMatchObject({ x: 20, y: 50 });
  if (mode !== "gpu-only") expect(driveTextParams).not.toHaveBeenCalled(); else expect(driveTextParams).toHaveBeenCalled();
  const crossed = moved.map(card => card.id === "a" ? { ...card, y: 250 } : card);
  await show(crossed, "u7-order", { edges }); await flush();
  expect(displayed()).toBe("B\nA");
  const changed = crossed.map(card => card.id === "a" ? { ...card, text: "new" } : card);
  await show(changed, "u7-order", { edges }); await flush(); expect(displayed()).toBe("B\nnew");
  await show(changed, "u7-order", { edges: edges.slice(0, 1) }); await flush(); expect(displayed()).toBe("new");
});

it.each([false, true])("U18-6 DOM Comfy display follows new source text in the same render (chain=%s)", async chain => {
  const cards: SceneCard[] = [
    { ...textCard("source", 0, 0), kind: "text", text: "before" },
    { ...textCard("middle", 300, 0), kind: "text", text: "" },
    { ...textCard("comfy", 600, 0), kind: "comfy", comfyCfg: {
      content: JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "base" } } }),
      paramValues: { "1|text": "base" }, params: [{ key: "1|text", label: "Text", type: "text" }],
    } },
  ];
  const edges = chain ? [{ id: "sm", from: "source", to: "middle" }, { id: "mc", from: "middle", to: "comfy" }]
    : [{ id: "sc", from: "source", to: "comfy" }];
  await show(cards, "u18-6-value", { edges }); await flush();
  const value = (map: ReadonlyMap<string, SceneCard>) => map.get("comfy")!.comfyCfg!.paramValues!["1|text"];
  expect(value(vi.mocked(buildEdgeGeometry).mock.calls.at(-1)![0].cardsById)).toBe("before");
  vi.mocked(buildEdgeGeometry).mockClear();
  await show(cards.map(card => card.id === "source" ? { ...card, text: "새 글" } : card), "u18-6-value", { edges });
  // Inspect every render, before advancing frames: no intermediate new-source/old-display pair.
  const maps = vi.mocked(buildEdgeGeometry).mock.calls.map(([input]) => input.cardsById).filter(map => map.get("source")!.text === "새 글");
  expect(maps.length).toBeGreaterThan(0);
  for (const map of maps) expect(value(map)).toBe("새 글");
  expect(onChange).not.toHaveBeenCalled();
});

it.each(["memo", "table"] as const)("U18-6 same-size GPU measurement releases offscreen %s without another render", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  fixture.hold = "preparing"; fixture.holdMeasurements = true;
  const card: SceneCard = { ...textCard("far", 20000, 0), kind,
    ...(kind === "table" ? { table: { rows: [36], cols: [100], cells: [["before"]] } } : { text: "before" }) };
  await show([textCard("near", 0, 0), card], "u18-6-cull"); await flush();
  const changed = kind === "table" ? { ...card, table: { ...card.table!, cells: [["after"]] } } : { ...card, text: "after" };
  await show([textCard("near", 0, 0), changed], "u18-6-cull"); await flush();
  expect(host.querySelector('.scene-card[data-id="far"]')).not.toBeNull();
  const measure = fixture.measurement!, item = measure.items.find(item => item.id === "far")!;
  expect(item).toBeDefined();
  const before = fixture.renders;
  await act(async () => measure.onMeasured(measure.sceneId, [{ id: item.id, sig: item.sig, h: 130, w: item.width ?? 152 }], true));
  expect(host.querySelector('.scene-card[data-id="far"]')).toBeNull();
  expect(fixture.measurement!.items.some(item => item.id === "far")).toBe(false);
  expect(fixture.renders - before).toBe(1);
  await flush(); expect(fixture.renders - before).toBe(1);
  expect(onChange).not.toHaveBeenCalled();
});

it.each(["resize", "table", "connect", "cut"])("U8 local %s keeps unrelated Comfy builds and measurement cached", async operation => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("a", 0, 0), kind: "text" }, { ...textCard("b", 300, 0), kind: "list" },
    { ...textCard("unrelated", 900, 0), kind: "comfy", comfyCfg: { content: "{}", paramValues: {} } },
    { ...textCard("o", 1200, 0), kind: "output" },
  ];
  if (operation === "table") cards[0] = { ...cards[0], kind: "table", table: { rows: [36, 36], cols: [100, 100], cells: {} } } as SceneCard;
  const edge = { id: "ab", from: "a", to: "b" };
  const edges = operation === "connect" ? [] : [edge];
  await show(cards, "u8", { edges }); await flush(); await atlasReady();
  fixture.builds.mockClear(); vi.mocked(boardMeasureSignature).mockClear(); vi.mocked(buildBoardItem).mockClear(); vi.mocked(driveTextParams).mockClear(); vi.mocked(unifiedPorts).mockClear(); vi.mocked(parseComfyWorkflow).mockClear();
  const next = cards.map(card => card.id !== "a" ? card : operation === "resize" ? { ...card, w: 210 }
    : operation === "table" ? { ...card, table: { ...card.table!, cells: { "0:0": { text: "changed" } } } } : card);
  await show(next, "u8", { edges: operation === "connect" ? [edge] : operation === "cut" ? [] : edges }); await flush();
  expect.soft(fixture.builds).not.toHaveBeenCalled();
  expect.soft(vi.mocked(boardMeasureSignature).mock.calls.map(([card]) => card.id)).not.toContain("unrelated");
  expect.soft(vi.mocked(buildBoardItem).mock.calls.map(([card]) => card.id)).not.toContain("unrelated");
  if (operation === "resize" || operation === "table") {
    expect.soft(driveTextParams).not.toHaveBeenCalled(); expect.soft(parseComfyWorkflow).not.toHaveBeenCalled();
    expect.soft(vi.mocked(unifiedPorts).mock.calls.map(([card]) => card.id)).not.toContain("unrelated");
  }
  const input = vi.mocked(patchGpuSceneCards).mock.calls.at(-1)![1];
  const { buildGpuScene: fullBuild } = await vi.importActual<typeof import("../src/features/canvas/gpu/gpuScene")>("../src/features/canvas/gpu/gpuScene");
  const expected = fullBuild(input), actual = fixture.props!.model;
  expect(actual.cards).toEqual(expected.cards);
  expect(actual.requests.map(request => [request.id, request.key]).sort()).toEqual(expected.requests.map(request => [request.id, request.key]).sort());
});

it("U9 table text keeps unrelated connected Comfy geometry and parsing", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("t", 0, 0), kind: "table", table: { rows: [36], cols: [100], cells: [["before"]] } },
    { ...textCard("s", 300, 0), kind: "set", setCfg: {} },
    { ...textCard("c", 600, 0), kind: "comfy", comfyCfg: { content: "{}", paramValues: {} } },
  ];
  const edges = [{ id: "sc", from: "s", to: "c", role: "set" as const }];
  await show(cards, "u9-table", { edges }); await flush(); await atlasReady();
  const line = fixture.props!.geometry!.lines[0]; expect(line).toBeDefined();
  vi.mocked(parseComfyWorkflow).mockClear();
  const changed = cards.map(card => card.id === "t" ? { ...card, table: { ...card.table!, cells: [["after"]] } } : card);
  await show(JSON.parse(JSON.stringify(changed)), "u9-table", { edges: JSON.parse(JSON.stringify(edges)) }); await flush();
  expect(parseComfyWorkflow).not.toHaveBeenCalled();
  expect(fixture.props!.geometry!.lines[0]).toBe(line);
  const content = '{"1":{"class_type":"SyntheticText","inputs":{"text":"changed"}}}';
  await show(changed.map(card => card.id === "c" ? { ...card, comfyCfg: { ...card.comfyCfg, content } } : card), "u9-table", { edges }); await flush();
  expect(parseComfyWorkflow).toHaveBeenCalledWith(content);
});

it("U6 saved mixed scene: JSON echo after drop preserves the GPU model and hit index", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = Array.from({ length: 2000 }, (_, i) => ({ ...textCard(`s${i}`, i % 50 * 300, Math.floor(i / 50) * 200), kind: "text" }));
  cards[1] = { ...cards[1], kind: "output" };
  cards[2] = { ...cards[2], kind: "comfy", comfyCfg: { content: "{}", status: "idle", paramValues: {} } };
  cards[3] = { ...cards[3], kind: "model", modelCfg: {} };
  cards[4] = { ...cards[4], kind: "set", setCfg: { tagsText: "합성" } };
  cards[5] = { ...cards[5], kind: "generation", genIds: [], status: "empty" };
  const initial: Scene = { ...sceneOf(cards, "saved-mixed"), edges: [{ id: "s-edge", from: "s0", to: "s1" }] };
  function Parent() {
    const [pages, setPages] = useState([initial]);
    return <SceneBoard scene={pages[0]} pageScenes={pages} actionRef={actionRef as never} onChange={snapshot => {
      onChange(snapshot);
      setPages(previous => [{ ...previous[0], ...JSON.parse(JSON.stringify(snapshot)) }]);
    }} />;
  }
  await act(async () => root.render(<Parent />)); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await act(async () => fixture.props!.onHover("s0")); await flush();
  const target = host.querySelector<HTMLElement>('.scene-card[data-id="s0"]')!;
  const model = fixture.props!.model;
  fixture.builds.mockClear(); fixture.uploads.mockClear(); vi.mocked(buildHitIndex).mockClear(); vi.mocked(boardMeasureSignature).mockClear(); onChange.mockClear();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  for (const clientX of [70, 85, 100]) { await bodyEvent(window, "mousemove", { clientX, clientY: 85 }); await flush(); }
  await bodyEvent(window, "mouseup", { clientX: 100, clientY: 85 }); await flush(); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect.soft(fixture.builds).not.toHaveBeenCalled(); expect.soft(fixture.uploads).not.toHaveBeenCalled();
  expect.soft(boardMeasureSignature).not.toHaveBeenCalled(); expect.soft(buildHitIndex).not.toHaveBeenCalled();
  expect(fixture.props!.model).toBe(model);
  expect(fixture.props!.positions!.get("s0")).toEqual({ x: 132, y: 110 });
}, 15000);

it.each(["text", "refs-value", "refs-order"])("U6 content %s: changed values rebuild only their card", async mode => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const refs = [{ file_path: "a.png", type: "image", name: "합성 A" }, { file_path: "b.png", type: "image", name: "합성 B" }];
  const cards: SceneCard[] = Array.from({ length: 200 }, (_, i) => ({ ...textCard(`v${i}`, i * 300, 0), kind: "text" }));
  if (mode !== "text") cards[0] = { ...cards[0], kind: "reference", refs };
  await show(cards); await flush(); await atlasReady();
  const oldKey = fixture.props!.model.requests.find(request => request.id === "v0")!.key;
  fixture.builds.mockClear(); vi.mocked(buildBoardItem).mockClear();
  const next = cards.map((card, i) => i ? card : mode === "text" ? { ...card, text: "바뀐 합성 글" }
    : { ...card, refs: mode === "refs-order" ? [...refs].reverse() : [{ ...refs[0], name: "바뀐 합성 이름", file_path: "changed.png" }, refs[1]] });
  await show(next); await flush();
  expect(fixture.props!.model.requests.find(request => request.id === "v0")!.key).not.toBe(oldKey);
  expect.soft(fixture.builds).not.toHaveBeenCalled();
  expect(new Set(vi.mocked(buildBoardItem).mock.calls.map(([card]) => card.id))).toEqual(new Set(["v0"]));
});

it("U6 Ctrl+A and multi-select partial models equal full models", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([cards3[0], { ...cards3[1], kind: "generation", status: "empty" },
    { ...cards3[2], kind: "comfy", comfyCfg: { content: "{}", status: "idle" } }]); await flush(); await atlasReady();
  const input = fixture.builds.mock.calls.at(-1)![0];
  const { buildGpuScene: fullBuild } = await vi.importActual<typeof import("../src/features/canvas/gpu/gpuScene")>("../src/features/canvas/gpu/gpuScene");
  const normalize = (model: ReturnType<typeof fullBuild>) => JSON.parse(JSON.stringify({ ...model,
    requests: [...model.requests].sort((a, b) => a.id.localeCompare(b.id)),
    rects: [...model.rects].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    quads: [...model.quads].sort((a, b) => a.id.localeCompare(b.id)),
  }));
  fixture.builds.mockClear();
  await key("a", { ctrlKey: true }); await flush();
  for (let i = 0; i < 2; i++) {
    const selected = new Set(actionRef.current!.selection().cardIds);
    expect(selected.size).toBe(i === 0 ? 3 : 2);
    const cards = [...input.cards].sort((a, b) => Number(selected.has(a.card.id)) - Number(selected.has(b.card.id)));
    expect(normalize(fixture.props!.model)).toEqual(normalize(fullBuild({ ...input, cards, selected })));
    expect(fixture.builds).not.toHaveBeenCalled();
    if (!i) {
      await act(async () => fixture.props!.onHover("b")); await flush();
      await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="b"]')!, "mousedown", { ctrlKey: true });
      await bodyEvent(window, "mouseup", { ctrlKey: true }); await flush();
    }
  }
});

it("U6 content patch refreshes wireless readers and preserves an untouched moved card origin", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("a", 0, 0), kind: "text" }, { ...textCard("still", 1500, 0), kind: "text" },
    { ...textCard("out", 300, 0), kind: "output" }, { ...textCard("in", 600, 0), kind: "input", channel: "out" },
    { ...textCard("view", 900, 0), kind: "view" },
  ];
  const edges = [{ id: "e", from: "a", to: "out" }, { id: "wireless", from: "in", to: "view" }];
  await show(cards, "readers", { edges }); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!;
  await bodyEvent(target, "mousedown"); await bodyEvent(window, "mousemove", { clientX: 100, clientY: 85 }); await flush();
  await bodyEvent(window, "mouseup", { clientX: 100, clientY: 85 }); await flush();
  const saved = onChange.mock.calls.at(-1)![0].cards as SceneCard[];
  const at = fixture.props!.positions!.get("a");
  fixture.builds.mockClear(); vi.mocked(buildBoardItem).mockClear();
  const next = saved.map(card => card.id === "still" ? { ...card, text: "합성 변경" } : card);
  await show(next, "readers", { edges }); await flush();
  expect(new Set(vi.mocked(buildBoardItem).mock.calls.map(([card]) => card.id))).toEqual(new Set(["still"]));
  expect(fixture.props!.positions!.get("a")).toEqual(at);
  vi.mocked(buildBoardItem).mockClear();
  await show(next.map(card => card.id === "a" ? { ...card, text: "무선으로 바뀐 합성 글" } : card), "readers", { edges }); await flush();
  expect(new Set(vi.mocked(buildBoardItem).mock.calls.map(([card]) => card.id))).toEqual(new Set(["a", "out", "in", "view"]));
  expect(fixture.builds).not.toHaveBeenCalled();
  const painted = recorder();
  fixture.props!.model.requests.find(request => request.id === "view")!.draw(painted.g as CanvasRenderingContext2D, () => null);
  expect(painted.texts()).toContain("무선으로 바뀐 합성 글");
});

it("U6 mixed cards: selection, drag and drop do not rebuild the scene or remeasure unchanged content", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = Array.from({ length: 2000 }, (_, i) => ({ ...textCard(`u${i}`, i % 50 * 300, Math.floor(i / 50) * 200), kind: "text" }));
  cards[1] = { ...cards[1], kind: "output" }; cards[2] = { ...cards[2], kind: "input", channel: "u1" };
  cards[3] = { ...cards[3], kind: "generation", status: "empty" };
  cards[4] = { ...cards[4], kind: "comfy", comfyCfg: { status: "idle", content: "{}" } };
  cards[5] = { ...cards[5], kind: "reference", refs: [{ file_path: "synthetic.png", type: "image", name: "합성" }] };
  cards[6] = { ...cards[6], kind: "generation", status: "empty" };
  const edges = [{ id: "e", from: "u0", to: "u1" }, { id: "wireless", from: "u2", to: "u3", role: "text" as const }, { id: "ref", from: "u5", to: "u3", role: "ref" as const }];
  await show(cards, "u6", { edges }); await flush(); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await act(async () => fixture.props!.onHover("u0")); await flush();
  const target = host.querySelector<HTMLElement>('.scene-card[data-id="u0"]')!;
  fixture.builds.mockClear(); vi.mocked(boardMeasureSignature).mockClear(); onChange.mockClear();
  await bodyEvent(target, "mousedown"); await bodyEvent(window, "mouseup"); await flush();
  expect(actionRef.current!.selection().cardIds).toEqual(["u0"]);
  expect(fixture.builds).not.toHaveBeenCalled(); expect(boardMeasureSignature).not.toHaveBeenCalled();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  expect.soft(fixture.builds).not.toHaveBeenCalled();
  expect.soft(boardMeasureSignature).not.toHaveBeenCalled();
  fixture.builds.mockClear(); vi.mocked(boardMeasureSignature).mockClear();
  for (const clientX of [70, 85, 100]) { await bodyEvent(window, "mousemove", { clientX, clientY: 85 }); await flush(); }
  await bodyEvent(window, "mouseup", { clientX: 100, clientY: 85 }); await flush();
  expect.soft(fixture.builds).not.toHaveBeenCalled();
  expect.soft(boardMeasureSignature).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledTimes(1);
  const saved = onChange.mock.calls[0][0];
  await show(saved.cards.map((card: SceneCard) => card.id === "u4" ? { ...card, comfyCfg: { ...card.comfyCfg, content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } } : card), "u6", { edges });
  await flush();
  expect(vi.mocked(boardMeasureSignature).mock.calls.some(([card]) => card.id === "u4")).toBe(true);
}, 15000); // 전체 시험 병렬 실행에서도 2,000장 준비 시간을 허용한다(성능 한계는 호출 수로 검증).

it("U5 2000-card drag retains untouched boxes and skips empty Comfy lookups", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = Array.from({ length: 2000 }, (_, i) => ({ ...textCard(`u${i}`, i % 50 * 300, Math.floor(i / 50) * 200), kind: i % 3 === 2 ? "list" : "text" }));
  await show(cards); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await act(async () => fixture.props!.onHover("u0")); await flush();
  const target = host.querySelector<HTMLElement>('.scene-card[data-id="u0"]')!;
  expect(target).not.toBeNull();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 85, clientY: 85 }); await flush();
  const before = new Map(fixture.boxes.map(box => [box.id, box]));
  const selection = actionRef.current!.selection();
  fixture.builds.mockClear(); fixture.uploads.mockClear(); vi.mocked(comfyDisplayMetadataFor).mockClear(); vi.mocked(updateHitIndex).mockClear();
  for (const clientX of [100, 115]) { await bodyEvent(window, "mousemove", { clientX, clientY: 85 }); await flush(); }
  expect.soft(fixture.boxes.filter(box => box.id !== "u0").every(box => box === before.get(box.id))).toBe(true);
  // U21 keeps the document geometry fixed; only the GPU preview moves until drop.
  expect(fixture.boxes.find(box => box.id === "u0")).toBe(before.get("u0"));
  expect(fixture.props!.moveDrawing!.getSnapshot()!.positions.get("u0")).toEqual({ x: 176, y: 110 });
  fixture.hit!(30, 30);
  expect.soft(vi.mocked(comfyDisplayMetadataFor).mock.calls.length).toBe(0);
  expect(vi.mocked(updateHitIndex).mock.calls.every(call => call[1].length <= 1)).toBe(true);
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  expect(host.querySelectorAll(".scene-card").length).toBeLessThan(10);
  const lastDisplay = fixture.props!.moveDrawing!.getSnapshot()!, lastBoxes = fixture.moveBoxes!.getSnapshot();
  await bodyEvent(window, "mouseup", { clientX: 115, clientY: 85 }); await flush();
  expect(fixture.props!.positions).toBe(lastDisplay.positions);
  expect(fixture.boxes).toBe(lastBoxes);
  expect(onChange).toHaveBeenCalledTimes(1);
  const saved = onChange.mock.calls[0][0].cards;
  expect(saved.filter((card: SceneCard, i: number) => card.x !== cards[i].x || card.y !== cards[i].y)).toHaveLength(1);
  expect(saved[0]).toMatchObject({ x: 176, y: 110 });
  expect(actionRef.current!.selection()).toEqual(selection);
  await key("z", { ctrlKey: true }); await flush();
  expect(fixture.props!.positions!.get("u0")).toEqual({ x: 0, y: 0 });
});

it("U12 unified marquee ranks each card once and preserves stable glow/selected stacking", async () => {
  const cards = Array.from({ length: 200 }, (_, i) => ({ ...textCard(`rank${i}`, i % 20 * 220, Math.floor(i / 20) * 180),
    kind: "generation" as const, status: "empty" as const, genId: `result${i}`, refs: [] }));
  const glowing = (id: string) => Number(id.replace("result", "")) % 3 === 0;
  const recent = vi.spyOn(recentDone, "isRecentlyDone").mockImplementation(glowing);
  try {
    localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); await act(async () => saveGpuBoard(true));
    await show(cards, "u12-marquee"); await flush(); await atlasReady();
    await bodyEvent(board(), "mousedown", { clientX: -50, clientY: -50 }); await flush();
    recent.mockClear(); fixture.preview.mockClear(); fixture.builds.mockClear(); fixture.uploads.mockClear();
    await bodyEvent(window, "mousemove", { clientX: 480, clientY: 280 }); await flush();
    const preview = fixture.preview.mock.calls.at(-1)!;
    const picked = preview[0] as Set<string>, order = preview[2] as string[];
    expect(picked.size).toBeGreaterThan(0);
    expect(order).toEqual([
      ...cards.filter(card => !picked.has(card.id) && !glowing(card.genId)),
      ...cards.filter(card => !picked.has(card.id) && glowing(card.genId)),
      ...cards.filter(card => picked.has(card.id)),
    ].map(card => card.id));
    expect(recent.mock.calls.length).toBeLessThanOrEqual(cards.length);
    // U21e: 같은 집합의 다음 이동과 놓기 재판정은 순위·GPU 미리보기를 다시 만들지 않는다.
    recent.mockClear(); fixture.preview.mockClear();
    await bodyEvent(window, "mousemove", { clientX: 481, clientY: 281 }); await flush();
    expect(recent).not.toHaveBeenCalled();
    expect(fixture.preview).not.toHaveBeenCalled();
    await bodyEvent(window, "mouseup", { clientX: 480, clientY: 280 }); await flush();
    expect(fixture.preview.mock.calls.every(([cards]) => cards === null)).toBe(true);
    expect(new Set(actionRef.current!.selection().cardIds)).toEqual(picked);
    expect(onChange).not.toHaveBeenCalled(); expect(fixture.builds).not.toHaveBeenCalled();
  } finally { recent.mockRestore(); }
});

it.each(["drop", "shift", "ctrl", "blur", "Escape", "scene", "outside", "spot"])("400장 범위 선택 %s: DOM과 같은 카드·그룹, 미리보기 재구성 0·확정 최대 1", async ending => {
  const cards = Array.from({ length: 400 }, (_, i) => ({ ...textCard(`m${i}`, i % 20 * 220, Math.floor(i / 20) * 180), ...(i === 5 ? { genId: "highlight" } : {}) }));
  fixture.data = { ...fixture.data, genData: { highlight: { id: "highlight", prompt: "", status: "done", is_final: true, is_mine: true, assets: [] } } } as unknown as SceneGenDataApi;
  const endX = ending === "spot" ? 540 : 480;
  const groups = [{ id: "g", name: "G", cardIds: ["m0", "m1"] }, { id: "lock", name: "L", locked: true, cardIds: ["m2"] },
    { id: "fold", name: "F", collapsed: true, cardIds: ["m20", "m21"] }];
  const results: unknown[] = [];
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    const scale = Number(host.querySelector<HTMLElement>(".scene-canvas")?.style.transform.match(/scale\(([^)]+)\)/)?.[1] ?? 1);
    let x = parseFloat(this.style.left) * scale || 0, y = parseFloat(this.style.top) * scale || 0;
    let w = this.matches(".scene-board") ? 1000 : parseFloat(this.style.width) * scale || 0;
    let h = this.matches(".scene-board") ? 600 : parseFloat(this.style.height) * scale || 0;
    if (this.matches(".scene-card.spot-hit")) { x -= w * 0.35 / 2; y -= h * 0.35 / 2 + 3 * scale; w *= 1.35; h *= 1.35; }
    return { x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, toJSON: noop } as DOMRect;
  });
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await act(async () => root.render(<SceneBoard scene={{ ...sceneOf(cards, "marquee-many"), groups }} finalOnly={ending === "spot"} onChange={onChange} actionRef={actionRef as never} />)); await flush();
    if (ending === "shift" || ending === "ctrl") {
      await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="m40"]')!, "mousedown"); await bodyEvent(window, "mouseup");
    }
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    fixture.preview.mockClear(); fixture.builds.mockClear(); vi.mocked(buildHitIndex).mockClear();
    const init = { clientX: -50, clientY: -50, shiftKey: ending === "shift", ctrlKey: ending === "ctrl" };
    await bodyEvent(ending === "outside" ? document.body : board(), "mousedown", init);
    await bodyEvent(window, "mousemove", { ...init, clientX: endX, clientY: 280 }); await flush();
    const preview = gpu ? fixture.preview.mock.calls.at(-1) : [
      new Set([...host.querySelectorAll<HTMLElement>(".scene-card.sel")].map(el => el.dataset.id)),
      new Set([...host.querySelectorAll<HTMLElement>(".scene-group.selected")].map(el => el.dataset.groupId)),
    ];
    expect(preview?.[0].size).toBeGreaterThan(0);
    if (ending === "spot") expect(preview![0].has("m5")).toBe(true);
    if (gpu) {
      expect(fixture.builds).not.toHaveBeenCalled(); expect(buildHitIndex).not.toHaveBeenCalled();
      const order = preview![2] as string[], picked = preview![0] as Set<string>;
      expect(order.slice(-picked.size).every(id => picked.has(id))).toBe(true);
      expect(window.__mvhubUnifiedProbe?.selectedCount).toBe(ending === "shift" || ending === "ctrl" ? 1 : 0);
    }
    if (ending === "scene") { await show([textCard("other", 0, 0)], "other"); await flush(); }
    else if (ending === "Escape") { await key("Escape"); await bodyEvent(window, "mouseup", { ...init, clientX: 480, clientY: 280, buttons: 0 }); }
    else if (ending === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
    else await bodyEvent(window, "mouseup", { ...init, clientX: endX, clientY: 280, buttons: 0 });
    await flush();
    const selected = actionRef.current!.selection();
    results.push({ preview: [preview![0], preview![1]], selected });
    if (gpu) {
      expect(fixture.builds.mock.calls.length).toBeLessThanOrEqual(ending === "scene" ? 2 : 1);
      expect(fixture.preview.mock.calls.at(-1)?.slice(0, 2)).toEqual([null, new Set(selected.groupIds)]);
      expect(window.__mvhubUnifiedProbe?.selectedCount).toBe(selected.cardIds.length);
    }
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("범위 선택 직후 새 누름은 미리보기에서 앞으로 온 카드를 잡는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ ...textCard("a", 0, 0), w: 300 }, { ...textCard("b", 200, 0), w: 300 }]); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="a"]') ?? board() });
  await bodyEvent(board(), "mousedown", { clientX: -10, clientY: -10 });
  await bodyEvent(window, "mousemove", { clientX: 50, clientY: 50 }); await flush();
  await bodyEvent(board(), "pointerdown", { clientX: 125, clientY: 30 });
  expect(domCards()).toBe(0); // U17: 앞으로 온 차가운 몸통도 새 DOM 없이 잡는다.
  await bodyEvent(board(), "mousedown", { clientX: 125, clientY: 30 });
  await bodyEvent(window, "mouseup", { clientX: 125, clientY: 30, buttons: 0 }); await flush();
  expect(actionRef.current!.selection().cardIds).toEqual(["a"]);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 1, duplicates: 0 });
});

it.each(["auto", "manual", "folded", "locked", "edge", "Escape", "blur"])("그룹 %s: 머리/테두리 이동의 좌표·rect·소속은 DOM과 같고 순수 이동 재구성 0", async mode => {
  const cards = [textCard("a", 0, 0), textCard("b", 300, 0), textCard("still", 2000, 0)];
  const groups = [{ id: "g", name: "G", cardIds: ["a", "b"], locked: mode === "locked", collapsed: mode === "folded",
    ...(mode === "manual" ? { rect: { x: -30, y: -30, w: 700, h: 300 } } : {}) }];
  const edges = [{ id: "e", from: "a", to: "still" }];
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, "group-move", { groups, edges }); await flush();
    const header = () => host.querySelector<HTMLElement>('.scene-group-hd[data-group-id="g"]')!;
    await bodyEvent(header(), "mousedown"); await bodyEvent(window, "mouseup"); await flush();
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    const target = mode === "edge" ? host.querySelector<HTMLElement>(".scene-group-edge")! : mode === "locked" ? host.querySelector<HTMLElement>(".scene-group-lock-shield")! : header();
    expect(target).not.toBeNull();
    fixture.builds.mockClear(); vi.mocked(buildHitIndex).mockClear(); onChange.mockClear();
    const noRebuild = () => { if (gpu) { expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled(); expect(buildHitIndex).not.toHaveBeenCalled(); } };
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush(); noRebuild();
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush(); noRebuild();
    const group = host.querySelector<HTMLElement>('.scene-group[data-group-id="g"]')!;
    const box = [group.style.left, group.style.top, group.style.width, group.style.height];
    if (gpu) expect(fixture.props!.geometry!.groups.get("g")).toEqual({ x: parseFloat(box[0]), y: parseFloat(box[1]), w: parseFloat(box[2]), h: parseFloat(box[3]) });
    if (mode === "Escape") await key("Escape");
    else if (mode === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
    else await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 });
    await flush(); noRebuild();
    results.push({ saved: onChange.mock.calls, box, selection: actionRef.current!.selection() });
    if (mode === "locked") expect(onChange).not.toHaveBeenCalled();
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("hover는 장면을 다시 만들지 않고 View·Render 한 장의 입력 수만 덧판에 올린다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const cards = [textCard("text", 0, 0), { ...textCard("view", 300, 0), kind: "view" }, { ...textCard("render", 600, 0), kind: "render" }];
  await show(cards); await flush();
  const model = fixture.props!.model;
  // 표시 자료를 공급해 덧판 경로만 검증한다. 종류별 수집 계산은 boardDraw 시험에서 확인한다.
  model.cards.find(c => c.id === "view")!.inputCounts = [["image", 2], ["text", 1]];
  model.cards.find(c => c.id === "render")!.inputCounts = [["video", 3], ["image", 1]];
  for (const [id, label] of [["text", null], ["view", "입력 이미지 2, 텍스트 1"], ["render", "입력 영상 3, 이미지 1"], ["text", null]] as const) {
    await act(async () => fixture.props!.onHover(id));
    expect(fixture.props!.model).toBe(model);
    const counts = host.querySelectorAll(".scene-gpu-overlay .scene-input-count");
    expect(counts).toHaveLength(label ? 1 : 0);
    if (label) expect(counts[0].getAttribute("aria-label")).toBe(label);
  }
  expect(onChange).not.toHaveBeenCalled();
});

it("U11 unified keeps completed measurement progress without rebuilding the board every 32 cards", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const read = vi.fn((_id: string) => { clock += 1; return {}; });
  const removeKind = registerBoardKind(defineBoardKind({ kind: probeKind, build: () => ({}), draw: () => {},
    sources: () => [], appearance: () => null, measurement: () => "same", rules: () => ({}) }));
  const removeMeasure = registerGpuMeasure({ kind: probeKind, create: card => ({ className: "probe", node: <span />, readExtra: () => read(card.id) }) });
  const scene = sceneOf(Array.from({ length: 80 }, (_, i) => ({ ...textCard("p" + i, i * 200, 0), kind: probeKind })));
  const tick = () => act(async () => { const due = [...frames.values()]; frames.clear(); due.forEach(cb => cb(clock)); });
  try {
    await act(async () => root.render(<SceneBoard scene={scene} onChange={onChange} />));
    fixture.builds.mockClear(); vi.mocked(patchGpuSceneCards).mockClear();
    for (let i = 0; i < 50 && read.mock.calls.length < 40; i++) await tick();
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(40);
    expect(fixture.builds).not.toHaveBeenCalled();
    expect(patchGpuSceneCards).not.toHaveBeenCalled();
    await key("Shift"); const paused = read.mock.calls.length;
    await tick(); expect(read).toHaveBeenCalledTimes(paused);
    await act(async () => { vi.advanceTimersByTime(1100); });
    for (let i = 0; i < 60 && phase() !== "gpu"; i++) await tick();
    expect(phase()).toBe("gpu");
    for (let i = 0; i < 32; i++) expect(read.mock.calls.filter(([id]) => id === "p" + i)).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  } finally { removeMeasure(); removeKind(); vi.useRealTimers(); }
});

it("측정 문맥 갱신·32장 결과 반영 뒤에도 같은 지문은 한 번만 재고 GPU 진입을 마친다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const read = vi.fn(() => ({}));
  const removeKind = registerBoardKind(defineBoardKind({ kind: probeKind, build: () => ({}), draw: () => {},
    sources: () => [], appearance: () => null, measurement: () => "same", rules: () => ({}) }));
  const removeMeasure = registerGpuMeasure({ kind: probeKind, create: () => ({ className: "probe", node: <span />, readExtra: read }) });
  const scene = sceneOf(Array.from({ length: 36 }, (_, i) => ({ ...textCard("p" + i, i * 200, 0), kind: probeKind })));
  try {
    for (let i = 0; i < 14; i++) {
      await act(async () => root.render(<SceneBoard scene={scene} onChange={onChange} onRenderCards={async () => {}} />));
      await act(async () => { const due = [...frames.values()]; frames.clear(); due.forEach(cb => cb(0)); });
    }
    await flush();
    expect(phase()).toBe("gpu");
    expect(read).toHaveBeenCalledTimes(36);
    await act(async () => fixture.props!.dispatch({ type: "user-mode", mode: "dom" }));
    await act(async () => host.querySelector('[data-id="p0"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
    await act(async () => window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })));
    expect(host.querySelector('[data-id="p0"]')!.classList.contains("sel")).toBe(true);
    await act(async () => fixture.props!.dispatch({ type: "user-mode", mode: "gpu" })); await flush();
    expect(phase()).toBe("gpu");
    expect(read).toHaveBeenCalledTimes(36);
  } finally { removeMeasure(); removeKind(); }
});

it.each(["batch", "render"])("GPU 실행 막대의 %s 단추는 DOM 전환 후 기존 동작을 한 번 부른다", async action => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "preparing";
  const onRender = vi.fn(async () => {});
  const scene = { ...(sceneOf([{ ...textCard("r", 300, 0), kind: "render" }, { ...textCard("g", 0, 0), kind: "generation" }]) as Scene),
    edges: [{ id: "e", from: "g", to: "r" }] };
  await act(async () => root.render(<SceneBoard scene={scene} onChange={onChange} onRenderCards={onRender} />));
  await act(async () => fixture.props!.dispatch({ type: "user-mode", mode: "dom" }));
  await act(async () => host.querySelector('[data-id="r"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
  await act(async () => window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })));
  fixture.hold = null;
  await act(async () => fixture.props!.dispatch({ type: "user-mode", mode: "gpu" })); await flush();
  expect(phase()).toBe("gpu");
  expect(fixture.props!.model.cards.find(c => c.id === "r")!.renderBar?.count).toBe(1);
  await act(async () => fixture.props!.onHover("r"));
  const selector = action === "batch" ? '.scene-cardgen-step[title="배치 늘리기"]' : ".scene-cardgen-go";
  const button = host.querySelector<HTMLButtonElement>(".scene-gpu-overlay " + selector)!;
  expect(button).not.toBeNull();
  await act(async () => button.click());
  expect(phase()).toBeNull();
  if (action === "render") expect(onRender).toHaveBeenCalledTimes(1);
  else { expect(onChange).toHaveBeenCalled(); expect(onRender).not.toHaveBeenCalled(); }
});
const board = () => host.querySelector<HTMLElement>(".scene-board")!;
const phase = () => board().getAttribute("data-gpu");
const domCards = () => host.querySelectorAll(".scene-card:not(.scene-gpu-overlay)").length;
const key = (k: string, opts: KeyboardEventInit = {}) => act(async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k === "`" ? "Backquote" : k.length === 1 ? `Key${k.toUpperCase()}` : k, bubbles: true, cancelable: true, ...opts }));
});
const cards3 = [textCard("a", 0, 0), textCard("b", 300, 0), textCard("c", 600, 0)];

const bodyEvent = async (target: HTMLElement | Window, type: string, opts: MouseEventInit = {}) => act(async () => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1, detail: 1, ...opts });
  if (type.startsWith("pointer")) Object.defineProperty(event, "pointerId", { value: 17 });
  target.dispatchEvent(event);
});
const atlasReady = () => act(async () => { const p = fixture.props!; p.onAtlasFrame?.(p.sceneId, p.model, () => true); });

it.each([false, true].flatMap(warm => ["drag", "click", "double", "ctrl", "shift"].map(route => ({ warm, route }))))("U18/U21: 글 한 장 $route는 DOM과 같다 (hover=$warm)", async ({ warm, route }) => {
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards3, "u18-cold-text"); await flush();
    const modifiers = { ctrlKey: route === "ctrl", shiftKey: route === "shift" };
    if (modifiers.ctrlKey || modifiers.shiftKey) {
      await bodyEvent(host.querySelector<HTMLElement>('[data-id="b"]')!, "mousedown");
      await bodyEvent(window, "mouseup", { buttons: 0 }); await flush();
    }
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); expect(domCards()).toBe(0); }
    if (gpu && warm) { await act(async () => fixture.props!.onHover("a")); await flush(); }
    const target = () => gpu && !warm ? board() : host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline') ?? host.querySelector<HTMLElement>('[data-id="a"]') ?? board();
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('[data-id="a"] .scene-textview-inline') ?? host.querySelector('[data-id="a"]') ?? board() });
    onChange.mockClear(); fixture.moveWrites.mockClear();
    await bodyEvent(target(), "pointerdown", modifiers); await bodyEvent(target(), "mousedown", modifiers); await flush();
    if (gpu) expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
    if (route === "drag") {
      await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
      if (gpu) { expect(fixture.moveWrites).not.toHaveBeenCalled(); expect(domCards()).toBe(0); }
      await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
      if (gpu) expect(fixture.moveWrites).toHaveBeenCalledTimes(1);
    } else {
      await act(async () => {
        window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 30 }));
        target().dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 30, clientY: 30, detail: 1 }));
      });
      if (route === "double") {
        await bodyEvent(target(), "pointerdown", { detail: 2 }); await bodyEvent(target(), "mousedown", { detail: 2 });
        await act(async () => {
          window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 30 }));
          for (const type of ["click", "dblclick"]) target().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 30, clientY: 30, detail: 2 }));
        });
      }
      await flush(); expect(onChange).not.toHaveBeenCalled();
    }
    const editor = host.querySelector<HTMLElement>('[data-id="a"] .scene-textedit');
    if (route === "double") expect(editor).not.toBeNull();
    results.push({ saved: onChange.mock.calls, selection: actionRef.current!.selection(), editing: !!editor });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("U18: 그룹 머리 30걸음은 부모 렌더·문서 쓰기 0, 틀·이름표·선·미니맵은 DOM과 같다", async () => {
  const results: unknown[] = [];
  const extra = { groups: [{ id: "g", name: "G", cardIds: ["a", "b"], rect: { x: -24, y: -24, w: 500, h: 200 } }], edges: [{ id: "e", from: "a", to: "c" }] };
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards3, "u18-group", extra); await flush();
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    const header = host.querySelector<HTMLElement>('.scene-group-hd[data-group-id="g"]')!;
    await bodyEvent(header, "pointerdown"); await bodyEvent(header, "mousedown"); await flush();
    onChange.mockClear(); fixture.moveWrites.mockClear(); fixture.groupMoveWrites.mockClear();
    let renders = 0;
    for (let n = 1; n <= 30; n++) {
      await bodyEvent(window, "mousemove", { clientX: 30 + n * 8, clientY: 30 + n * 4 }); await flush();
      if (gpu) {
        expect(fixture.moveWrites).not.toHaveBeenCalled(); expect(fixture.groupMoveWrites).not.toHaveBeenCalled();
        if (n === 1) renders = fixture.renders; else expect(fixture.renders).toBe(renders);
        expect(domCards()).toBe(0);
        const at = fixture.props!.geometry!.groups.get("g")!;
        expect(header.style.left).toBe(at.x + "px"); expect(header.style.top).toBe(at.y + "px");
      }
    }
    const mini = [...host.querySelectorAll<HTMLElement>(".scene-minimap-card,.scene-minimap-group")].map(el => el.getAttribute("style"));
    const frame = host.querySelector<HTMLElement>('.scene-group[data-group-id="g"]')!;
    const box = [frame.style.left, frame.style.top, frame.style.width, frame.style.height, header.style.left, header.style.top];
    const lines = gpu ? fixture.props!.geometry!.lines : buildGpuConnections({ curveTolerance: .5, lines: [...host.querySelectorAll<SVGPathElement>("path.scene-edge:not(.scene-edge-hit)")].map(el => ({ d: el.getAttribute("d")!, cls: el.getAttribute("class")! })), dots: [] }).lines;
    await bodyEvent(window, "mouseup", { clientX: 270, clientY: 150, buttons: 0 }); await flush();
    if (gpu) { expect(fixture.moveWrites).toHaveBeenCalledTimes(1); expect(fixture.groupMoveWrites).toHaveBeenCalledTimes(1); }
    results.push({ saved: onChange.mock.calls, mini, box, lines: lines.map(line => ({ ...line, id: undefined })) });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("U18 2차: 실제 board mousemove 30번은 레이아웃·부모 렌더 0, 닿은 선·색인만 갱신한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([...cards3, textCard("d", 900, 0)], "u18-work", { edges: [{ id: "moving", from: "a", to: "b" }, { id: "fixed", from: "c", to: "d" }] });
  await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(board(), "mousemove", { clientX: 40, clientY: 40 }); await flush();
  const fixed = fixture.props!.geometry!.lines.find(line => line.id === "edge:fixed");
  expect(fixed).toBeTruthy();
  const read = vi.spyOn(board(), "getBoundingClientRect"), renders = fixture.renders;
  read.mockClear();
  fixture.moveWrites.mockClear(); vi.mocked(edgeClassName).mockClear(); vi.mocked(updateHitIndex).mockClear();
  for (let n = 1; n <= 30; n++) {
    await bodyEvent(board(), "mousemove", { clientX: 40 + n * 11, clientY: 40 + n * 11 }); await flush();
    expect(fixture.props!.geometry!.lines.find(line => line.id === "edge:fixed")).toBe(fixed);
    expect(fixture.renders).toBe(renders);
  }
  expect(read).not.toHaveBeenCalled(); expect(fixture.moveWrites).not.toHaveBeenCalled();
  expect(edgeClassName).toHaveBeenCalledTimes(30);
  expect(vi.mocked(updateHitIndex).mock.calls.length).toBeGreaterThan(0);
  for (const [, boxes] of vi.mocked(updateHitIndex).mock.calls) expect(boxes.every(box => box.id === "a")).toBe(true);
  await bodyEvent(window, "mouseup", { clientX: 370, clientY: 370, buttons: 0 }); await flush();
  expect(fixture.moveWrites).toHaveBeenCalledTimes(1);
});

it.each(["scene", "account"])("U18: %s 전환은 옛 표시 저장소와 늦은 놓기를 다음 문서에서 격리한다", async boundary => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u18-before"); await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const old = fixture.props!.moveDrawing!;
  expect(old.getSnapshot()).not.toBeNull();
  if (boundary === "account") {
    const { setAccountScope } = await import("../src/lib/accountScope");
    setAccountScope("synthetic-u18");
  }
  await show([textCard("next", 500, 0)], boundary === "scene" ? "u18-after" : "u18-before"); await flush();
  expect(old.getSnapshot()).toBeNull();
  onChange.mockClear();
  await bodyEvent(window, "mousemove", { clientX: 300, clientY: 300 }); await bodyEvent(window, "mouseup"); await flush();
  expect(onChange).not.toHaveBeenCalled();
  expect(fixture.props!.positions!.get("next")).toEqual({ x: 500, y: 0 });
});

it.each(["card", "group"].flatMap(route => ["scene", "unmount"].map(ending => ({ route, ending }))))("U18 3차: $route 끌기 $ending 종료는 viewport 감시를 해제한다", async ({ route, ending }) => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "release-before", { groups: [{ id: "g", name: "G", cardIds: ["a", "b"] }] }); await flush(); await atlasReady();
  const observers: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn(); unobserve() {} disconnect = vi.fn();
    constructor() { observers.push(this); }
  });
  const add = vi.spyOn(window, "addEventListener"), remove = vi.spyOn(window, "removeEventListener");
  const target = route === "card" ? board() : host.querySelector<HTMLElement>('.scene-group-hd[data-group-id="g"]')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  const scroll = add.mock.calls.find(([type, , capture]) => type === "scroll" && capture === true);
  expect(scroll).toBeDefined();
  const viewport = observers.find(observer => observer.observe.mock.calls.some(([node]) => node === board()));
  expect(viewport).toBeDefined();
  if (ending === "scene") await show([textCard("next", 500, 0)], "release-after");
  else { act(() => root.unmount()); root = createRoot(host); }
  await flush();
  expect(viewport!.disconnect).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("scroll", scroll![1], true);
  expect(remove).toHaveBeenCalledWith("resize", scroll![1]);
});

it("U18 3차: 스포트라이트와 접힌 그룹 브릿지는 누름 전후 끝점이 같다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  fixture.data = { ...fixture.data, genData: { highlight: { id: "highlight", prompt: "", status: "done", is_final: true, is_mine: true, assets: [] } } } as unknown as SceneGenDataApi;
  const cards = [{ ...textCard("a", 0, 0), kind: "generation", genId: "highlight" }, textCard("b", 600, 0)];
  await act(async () => root.render(<SceneBoard scene={{ ...sceneOf(cards), groups: [{ id: "moving", name: "M", cardIds: ["a"] }, { id: "fold", name: "F", collapsed: true, cardIds: ["b"] }], edges: [{ id: "e", from: "a", to: "b" }] } as Scene} finalOnly onChange={onChange} actionRef={actionRef as never} />));
  await flush(); await atlasReady();
  const before = fixture.props!.geometry!.lines.find(line => line.id === "group:e")!.points;
  const target = host.querySelector<HTMLElement>('.scene-group-hd[data-group-id="moving"]')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  expect(fixture.props!.geometry!.lines.find(line => line.id === "group:e")!.points).toEqual(before);
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const moving = fixture.props!.geometry!.lines.find(line => line.id === "group:e")!.points;
  expect(moving[0]).toBeCloseTo(before[0] + 110); expect(moving[1]).toBeCloseTo(before[1] + 66);
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60 }); await flush();
  expect(fixture.props!.geometry!.lines.find(line => line.id === "group:e")!.points).toEqual(moving);
});

it.each([false, true].flatMap(warm => ["drop", "Escape"].map(ending => ({ warm, ending }))))("U18/U21: 원격 좌표·내용 뒤 $ending 결과는 DOM과 같다 (hover=$warm)", async ({ warm, ending }) => {
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards3, "remote-preview"); await flush();
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    if (gpu && warm) { await act(async () => fixture.props!.onHover("a")); await flush(); }
    const target = gpu && !warm ? board() : host.querySelector<HTMLElement>('[data-id="a"]')!;
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    await show(cards3.map(c => c.id === "a" ? { ...c, x: 900, text: "remote" } : c), "remote-preview"); await flush();
    const position = () => gpu ? fixture.props!.positions!.get("a") : (() => {
      const el = host.querySelector<HTMLElement>('[data-id="a"]')!;
      return { x: parseFloat(el.style.left), y: parseFloat(el.style.top) };
    })();
    expect(position()).toEqual({ x: 110, y: 66 });
    if (gpu) expect(fixture.props!.moveDrawing!.getSnapshot()).not.toBeNull();
    if (ending === "Escape") await key("Escape");
    else await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60 });
    await flush();
    results.push({ saved: onChange.mock.calls, position: position() });
    expect(onChange.mock.calls.at(-1)![0].cards[0].text).toBe("remote");
    if (gpu) expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); onChange.mockClear(); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("U18 3차: 끌기 중 색 키는 materialize한 좌표로 중간 저장하고 DOM처럼 놓기·Undo한다", async () => {
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards3, "key-preview", { groups: [{ id: "g", name: "G", cardIds: ["a", "b"], rect: { x: -24, y: -24, w: 500, h: 200 } }] }); await flush();
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    const target = host.querySelector<HTMLElement>('.scene-group-hd[data-group-id="g"]')!;
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    onChange.mockClear(); fixture.moveWrites.mockClear();
    await key("r"); await flush();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].cards[0]).toMatchObject({ x: 110, y: 66 });
    if (gpu) {
      expect(fixture.moveWrites).toHaveBeenCalledTimes(1);
      expect(fixture.props!.positions!.get("a")).toEqual({ x: 110, y: 66 });
    }
    await bodyEvent(window, "mousemove", { clientX: 100, clientY: 80 }); await flush();
    await bodyEvent(window, "mouseup", { clientX: 100, clientY: 80 }); await flush();
    await key("z", { ctrlKey: true }); await flush();
    results.push(onChange.mock.calls);
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); onChange.mockClear(); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("U18 3차: contentOffset 전체 이동 뒤 저장소 부분 이동은 좌표를 이중 적용하지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "offset-preview"); await flush(); await key("a", { ctrlKey: true });
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  expect(fixture.props!.contentOffset!.getSnapshot()).toEqual({ x: 110, y: 66 });
  expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
  await key("F13"); await flush(); // 좌표를 요구하는 키의 capture 경로, 추가 문서 명령 없음
  expect(fixture.props!.contentOffset!.getSnapshot()).toEqual({ x: 0, y: 0 });
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60 }); await flush();
  await key("Escape"); await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown", { clientX: 85, clientY: 63 });
  await bodyEvent(board(), "mousedown", { clientX: 85, clientY: 63 });
  await bodyEvent(window, "mousemove", { clientX: 135, clientY: 93 }); await flush();
  expect(fixture.props!.moveDrawing!.getSnapshot()).not.toBeNull();
  expect(fixture.props!.contentOffset!.getSnapshot()).toEqual({ x: 0, y: 0 });
  expect(fixture.props!.positions!.get("a")).toEqual({ x: 220, y: 132 });
  await bodyEvent(window, "mouseup", { clientX: 135, clientY: 93 }); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.map((c: SceneCard) => [c.x, c.y])).toEqual([[220, 132], [410, 66], [710, 66]]);
  expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
  await key("z", { ctrlKey: true }); await flush();
  expect(fixture.props!.positions!.get("a")).toEqual({ x: 110, y: 66 });
});

it.each(["drag", "resize"])("U18 4차: 편집 모드 %s 렌더는 예고 acknowledge를 부르지 않는다", async operation => {
  fixture.acknowledge.mockClear();
  await show(cards3, "dom-no-preview"); await flush();
  const target = host.querySelector<HTMLElement>(operation === "drag" ? '[data-id="a"]' : '[data-id="a"] .scene-resize')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  for (const clientX of [50, 70, 90]) { await bodyEvent(window, "mousemove", { clientX, clientY: 80 }); await flush(); }
  await bodyEvent(window, "mouseup", { clientX: 90, clientY: 80 }); await flush();
  expect(onChange).toHaveBeenCalled();
  expect(fixture.acknowledge).not.toHaveBeenCalled();
});

it.each([false, true].flatMap(warm => ["off", "context-lost"].map(failure => ({ warm, failure }))))("U18/U21: GPU 끌기 중 $failure 복귀는 한 번 확정한다 (hover=$warm)", async ({ warm, failure }) => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u18-fallback"); await flush(); await atlasReady();
  if (warm) { await act(async () => fixture.props!.onHover("a")); await flush(); }
  const target = warm ? host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')! : board();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => failure === "off" ? saveGpuBoard(false) : fixture.props!.dispatch({ type: "failure", reason: "context-lost" })); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0][0].cards[0]).toMatchObject({ x: 110, y: 66 });
  expect(host.querySelector<HTMLElement>('[data-id="a"]')!.style.left).toBe("110px");
  await bodyEvent(window, "mousemove", { clientX: 300, clientY: 300 }); await bodyEvent(window, "mouseup"); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it.each(["drop", "Escape", "blur", "zoom-stop"])("U1/U2 차가운 포트 → 차가운 카드 연결(%s): GPU 유지·한 명령·취소", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3.map(card => card.id === "a" ? card : { ...card, kind: "list" })); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "pointerdown", { clientX: 88, clientY: 32.5 });
  await bodyEvent(board(), "mousedown", { clientX: 88, clientY: 32.5 });
  expect(host.querySelector(".scene-transient-edges .temp")).not.toBeNull();
  expect(host.querySelectorAll(".scene-edge-hit")).toHaveLength(0);
  await bodyEvent(window, "mousemove", { clientX: 310, clientY: 30 }); await flush();
  if (ending === "zoom-stop") await act(async () => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 310, clientY: 30, deltaY: -80 })));
  if (ending === "Escape") await key("Escape");
  if (ending === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
  await bodyEvent(window, "mouseup", { clientX: 310, clientY: 30 }); await flush();
  expect(phase()).toBe("gpu"); expect(host.querySelector(".scene-transient-edges .temp")).toBeNull();
  if (ending === "drop" || ending === "zoom-stop") {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].edges).toMatchObject([{ from: "a", to: "c" }]);
  } else expect(onChange).not.toHaveBeenCalled();
});

it.each(["drop", "Escape", "blank", "zoom-stop"])("U1/U2 GPU 선 다시 잇기(%s)는 차가운 카드를 빈 바탕으로 오인하지 않는다", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3.map(card => card.id === "a" ? card : { ...card, kind: "list" }), "rewire-u", { edges: [{ id: "e", from: "a", to: "b" }] }); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "mousemove", { clientX: 120, clientY: 32.5, buttons: 0 });
  expect(host.querySelector<SVGGElement>(".scene-edge-grab")!.style.display).toBe("inline");
  await bodyEvent(board(), "pointerdown", { clientX: 120, clientY: 32.5 });
  await bodyEvent(board(), "mousedown", { clientX: 120, clientY: 32.5 });
  const end = { clientX: ending === "blank" ? 900 : 310, clientY: 30 };
  await bodyEvent(window, "mousemove", end); await flush();
  if (ending === "zoom-stop") await act(async () => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...end, deltaY: -80 })));
  expect(host.querySelector(".scene-transient-edges .temp")).not.toBeNull();
  if (ending === "Escape") await key("Escape");
  await bodyEvent(window, "mouseup", end); await flush();
  expect(phase()).toBe("gpu");
  if (ending === "Escape") expect(onChange).not.toHaveBeenCalled();
  else {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].edges).toMatchObject(ending === "blank" ? [] : [{ from: "a", to: "c" }]);
  }
});

it.each(["drop", "Escape", "blur"])("U1 Y 궤적은 겹친 선 전부를 예고하고 기존 취소 규칙 유지(%s)", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([textCard("a", 0, 0), textCard("b", 600, 0)], "cut-u", { edges: [{ id: "e1", from: "a", to: "b" }, { id: "e2", from: "a", to: "b" }] });
  await flush(); await key("y");
  await bodyEvent(board(), "mousedown", { clientX: 180, clientY: 0 });
  await bodyEvent(window, "mousemove", { clientX: 180, clientY: 60 }); await flush();
  expect(host.querySelector(".scene-cut-stroke")).not.toBeNull();
  expect(fixture.props!.geometry!.lines.every(line => line.color[0] > .9)).toBe(true);
  if (ending === "Escape") await key("Escape");
  if (ending === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
  await bodyEvent(window, "mouseup", { clientX: 180, clientY: 60 }); await flush();
  expect(phase()).toBe("gpu");
  // 기존 가위는 onDiscard가 없어 Esc 후 놓기도 절단한다. blur만 취소하며 U에서 규칙을 바꾸지 않는다.
  if (ending !== "blur") { expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].edges).toEqual([]); }
  else expect(onChange).not.toHaveBeenCalled();
});

it.each(["drop", "Escape"])("U1 A는 GPU를 켠 채 현재 높이로 예고하고 기존 배치 명령 사용(%s)", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush(); await key("a", { ctrlKey: true }); await key("a");
  await bodyEvent(board(), "mousedown", { clientX: 30, clientY: 30 });
  await bodyEvent(window, "mousemove", { clientX: 30, clientY: 180 }); await flush();
  expect(host.querySelectorAll(".scene-align-ghost")).toHaveLength(3);
  if (ending === "Escape") await key("Escape");
  await bodyEvent(window, "mouseup", { clientX: 30, clientY: 180 }); await flush();
  expect(phase()).toBe("gpu"); expect(host.querySelectorAll(".scene-align-ghost")).toHaveLength(0);
  expect(onChange).toHaveBeenCalledTimes(ending === "drop" ? 1 : 0);
});

it.each(["preparing", "probing", null] as const)("U3 unified has no mode UI or backtick transition (%s)", async hold => {
  fixture.hold = hold;
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush();
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  expect(host.querySelector(".scene-gpu-overlay")).toBeNull();
  const token = fixture.props!.token;
  await key("`", { code: "Backquote" }); await flush();
  if (hold === "preparing") {
    // 모든 키 입력은 준비를 잠시 취소한다. 사용자 모드 잠금은 생기지 않는다.
    expect(phase()).toBeNull();
    await act(async () => fixture.props!.dispatch({ type: "idle", idle: true })); await flush();
    expect(phase()).toBe("preparing");
  } else { expect(fixture.props!.token).toBe(token); expect(phase()).toBe(hold ?? "gpu"); }
  expect(refusals()).toEqual([]);
});

it("U3 decode failure recovers automatically after removal; stale scene failures do nothing", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush();
  const report = fixture.props!.onUndrawable!;
  await act(async () => report("b", "old")); expect(phase()).toBe("gpu");
  await act(async () => report("b", "s1")); await flush(); expect(phase()).toBeNull();
  expect(domCards()).toBe(3); expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  await show([cards3[0], cards3[2]]); await flush(); expect(phase()).toBe("gpu");
  await show(cards3, "s2"); await flush();
  await act(async () => report("b", "s1")); await flush(); expect(phase()).toBe("gpu");
});

it.each((["probing", "gpu"] as const).flatMap(from => ["decode", "context-lost", "slow", "off"].map(failure => ({ from, failure }))))("U3 table composition survives $from/$failure with the same DOM", async ({ from, failure }) => {
  fixture.hold = from === "probing" ? "probing" : null;
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "table", kind: "table", x: 100, y: 100 }]); await flush();
  if (from === "gpu") { await act(async () => fixture.props!.onHover("table")); await flush(); }
  await key("a", { ctrlKey: true });
  const cell = host.querySelector<HTMLElement>(".scene-table-cell")!;
  await bodyEvent(cell, "mousedown"); await bodyEvent(window, "mouseup");
  await bodyEvent(cell, "dblclick", { detail: 2 });
  const area = host.querySelector<HTMLTextAreaElement>(".scene-table-edit")!;
  expect(area).not.toBeNull();
  await act(async () => {
    area.focus(); area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "한글");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (from === "probing" && failure !== "slow") {
    await act(async () => fixture.props!.dispatch({ type: "probe", token: fixture.props!.token, medianMs: 1 }));
    await flush(); expect(phase()).toBe("probing");
    expect(host.querySelector(".scene-table-edit")).toBe(area); expect(document.activeElement).toBe(area);
  }
  await act(async () => {
    if (failure === "decode") fixture.props!.onUndrawable!("table", "s1");
    else if (failure === "off") saveGpuBoard(false);
    else if (failure === "context-lost") fixture.props!.dispatch({ type: "failure", reason: "context-lost" });
    else if (from === "probing") fixture.props!.dispatch({ type: "probe", token: fixture.props!.token, medianMs: 13 });
    else for (const now of [1000, 1100, 1200]) fixture.props!.dispatch({ type: "frame", now, ms: 60 });
  }); await flush();
  expect(phase()).toBeNull(); expect(host.querySelector(".scene-table-edit")).toBe(area);
  expect(document.activeElement).toBe(area); expect(area.value).toBe("한글"); expect(onChange).not.toHaveBeenCalled();
  await act(async () => area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards[0].table.cells[0][0]).toBe("한글");
});

it("U3 idle activation preserves a focused table composition even at the swap boundary", async () => {
  fixture.hold = "probing";
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "table", kind: "table", x: 100, y: 100 }]); await flush();
  await key("a", { ctrlKey: true });
  const cell = host.querySelector<HTMLElement>(".scene-table-cell")!;
  await bodyEvent(cell, "mousedown"); await bodyEvent(window, "mouseup"); await bodyEvent(cell, "dblclick", { detail: 2 });
  const area = host.querySelector<HTMLTextAreaElement>(".scene-table-edit")!;
  await act(async () => {
    area.focus(); area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "조합중");
    area.dispatchEvent(new Event("input", { bubbles: true }));
    fixture.props!.dispatch({ type: "probe", token: fixture.props!.token, medianMs: 1 });
  });
  await act(async () => fixture.props!.dispatch({ type: "idle", idle: true }));
  expect(phase()).toBe("probing");
  await act(async () => fixture.props!.dispatch({ type: "activate", token: fixture.props!.token })); await flush();
  expect(phase()).toBe("gpu");
  expect(host.querySelector(".scene-table-edit")).toBe(area); expect(document.activeElement).toBe(area);
  expect(area.value).toBe("조합중"); expect(onChange).not.toHaveBeenCalled();
  await act(async () => area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards[0].table.cells[0][0]).toBe("조합중");
});

it.each(["preparing", "probing"] as const)("U1 %s 중에도 도구 레일·문서 명령은 편집 가능", async hold => {
  fixture.hold = hold;
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush(); expect(phase()).toBe(hold);
  expect(host.querySelector(".scene-tool-rail")).not.toBeNull();
  await key("a", { ctrlKey: true }); await key("Delete"); await flush();
  expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards).toEqual([]); expect(refusals()).toEqual([]);
});

it.each(["n", "ne", "e", "se", "s", "sw", "w", "nw"])("U1 차가운 표 %s 손잡이는 표 전용 크기 조절·저장을 한 번 실행한다", async handle => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "table", kind: "table", x: 100, y: 100 }]); await flush(); await key("a", { ctrlKey: true }); await atlasReady();
  const box = fixture.props!.model.cards.find(card => card.id === "table")!;
  const start = { clientX: (box.x + box.w * (handle.includes("w") ? 0 : handle.includes("e") ? 1 : .5)) / 2,
    clientY: (box.y + box.h * (handle.includes("n") ? 0 : handle.includes("s") ? 1 : .5)) / 2 };
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "pointerdown", start); await bodyEvent(board(), "mousedown", start);
  expect(host.querySelector(".scene-card-table[data-table-preview]")).not.toBeNull();
  const end = { clientX: start.clientX + 44, clientY: start.clientY + 44 };
  await bodyEvent(window, "mousemove", end); await flush(); await bodyEvent(window, "mouseup", end); await flush();
  expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards[0].table).toBeDefined();
  expect(host.querySelector("[data-table-preview]")).toBeNull(); expect(phase()).toBe("gpu");
});

it.each(["group-resize", "resize", "n", "ne", "e", "se", "s", "sw", "w", "nw"])("U2 %s 손잡이: 예고 재구성 0, 줌 뒤 정지 놓기는 DOM의 마지막 좌표 재판정과 같다", async handle => {
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    const cards = handle.includes("resize") ? cards3 : [{ id: "table", kind: "table", x: 100, y: 100 }];
    await show(cards, "u2-handle", { groups: handle === "group-resize" ? [{ id: "g", name: "G", cardIds: ["a"], rect: { x: -40, y: -40, w: 300, h: 300 } }] : [] }); await flush(); await key("a", { ctrlKey: true });
    if (gpu) {
      await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
      if (handle !== "group-resize") { await act(async () => fixture.props!.onHover(handle === "resize" ? "a" : "table")); await flush(); }
    }
    const target = host.querySelector<HTMLElement>(handle === "group-resize" ? '.scene-group-resize' : handle === "resize" ? '.scene-card[data-id="a"] .scene-resize' : `.scene-table-resize.${handle}`)!;
    expect(target).not.toBeNull();
    const start = { clientX: 80, clientY: 60 }, end = { clientX: 160, clientY: 120 };
    await bodyEvent(target, "mousedown", start); await flush();
    fixture.builds.mockClear(); fixture.uploads.mockClear(); onChange.mockClear();
    for (const clientX of [120, 140, 160]) { await bodyEvent(window, "mousemove", { ...end, clientX }); await flush(); }
    if (gpu) { expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled(); }
    await act(async () => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...start, deltaY: -80 })));
    await flush();
    if (!gpu) { await bodyEvent(window, "mousemove", end); await flush(); }
    await bodyEvent(window, "mouseup", end); await flush();
    expect(onChange).toHaveBeenCalledTimes(1); results.push({ cards: onChange.mock.calls[0][0].cards, groups: onChange.mock.calls[0][0].groups });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it.each([false, true])("U1 차가운 표 첫 선택·글쓰기·조합과 잠금 유지(잠금=%s)", async locked => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "table", kind: "table", x: 100, y: 100, locked }]); await flush(); await atlasReady();
  const cell = () => host.querySelector<HTMLElement>('.scene-card[data-id="table"] .scene-table-cell');
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => cell() ?? board() });
  const point = { clientX: 70, clientY: 60 };
  await bodyEvent(board(), "pointerdown", point); await bodyEvent(board(), "mousedown", point);
  await bodyEvent(window, "mouseup", point); await bodyEvent(cell()!, "click", point);
  expect(actionRef.current!.selection().cardIds).toEqual(["table"]);
  await bodyEvent(cell()!, "mousedown", point); await bodyEvent(window, "mouseup", point);
  await bodyEvent(cell()!, "dblclick", { ...point, detail: 2 });
  const area = host.querySelector<HTMLTextAreaElement>(".scene-table-edit");
  if (locked) { expect(area).toBeNull(); expect(onChange).not.toHaveBeenCalled(); return; }
  expect(area).not.toBeNull();
  await act(async () => {
    area!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "한글");
    area!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => fixture.props!.onHover?.(null)); await atlasReady(); await flush();
  expect(host.querySelector(".scene-table-edit")).toBe(area); expect(document.activeElement).toBe(area);
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => area!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  expect(area!.value).toBe("한글");
  await act(async () => area!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards[0].table.cells[0][0]).toBe("한글");
  expect(phase()).toBe("gpu");
});

it.each(["drop", "Escape", "scene"])("U1 지우개 GPU 예고는 재굽기 없이 갱신·복원(%s)", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const stroke = strokeFromPoints("stroke", [100, 100, 300, 100], 2, "#ffffff")!;
  await show([stroke]); await flush(); await atlasReady();
  for (const name of ["그리기", "지우개"]) await bodyEvent(host.querySelector<HTMLElement>(`button[aria-label="${name}"]`)!, "click");
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  await bodyEvent(board(), "mousedown", { clientX: 80, clientY: 30 });
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 70 }); await flush();
  expect(fixture.props!.erasedIds).toEqual(new Set(["stroke"])); expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  if (ending === "Escape") await key("Escape");
  if (ending === "scene") await show([textCard("other", 0, 0)], "other");
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 70 }); await flush();
  expect(fixture.props!.erasedIds?.size ?? 0).toBe(0);
  if (ending === "drop") { expect(onChange).toHaveBeenCalledTimes(1); expect(onChange.mock.calls[0][0].cards).toEqual([]); }
  else expect(onChange).not.toHaveBeenCalled();
});

it.each(["paste", "file", "generation"])("U1 %s 입구는 GPU 유지 상태에서 기존 저장 경로를 한 번 부른다", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const g = { id: "drop-gen", status: "done", assets: [{ url: "/image.png", type: "image" }] };
  fixture.data = { ...fixture.data, genData: { [g.id]: g }, genDataRef: { current: { [g.id]: g } } } as unknown as SceneGenDataApi;
  await show(cards3); await flush();
  const upload = vi.spyOn(api, "uploadReferenceFiles").mockResolvedValue({ saved: [{ project: "P", path: "ref.png", name: "ref.png", type: "image" }], skipped: [] } as never);
  const capture = vi.spyOn(api, "uploadCapture").mockResolvedValue({ project: "P", path: "capture.png", name: "capture.png", type: "image" } as never);
  const png = new File(["fixture"], "ref.png", { type: "image/png" });
  const event = kind === "paste" ? Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { items: [{ type: "image/png", getAsFile: () => png }], files: [png], getData: () => "" },
  }) : Object.assign(new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 400, clientY: 200 }), {
    dataTransfer: kind === "file"
      ? { types: ["Files"], files: [png], items: [{ kind: "file", type: "image/png", getAsFile: () => png }], getData: () => "" }
      : { types: [DRAG_TYPES.generationList], files: [], items: [], getData: (type: string) => type === DRAG_TYPES.generationList ? "drop-gen,drop-gen" : "" },
  });
  await act(async () => { (kind === "paste" ? window : board()).dispatchEvent(event); }); await flush();
  expect(upload).toHaveBeenCalledTimes(kind === "file" ? 1 : 0); expect(capture).toHaveBeenCalledTimes(kind === "paste" ? 1 : 0);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0][0].cards).toHaveLength(4); expect(refusals()).toEqual([]); expect(phase()).toBe("gpu");
});

it("U1 생성 카드의 하단 프롬프트·선택 액션바 연결은 GPU 교체로 끊기거나 재저장되지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const g = { id: "g", prompt: "test prompt", status: "done", assets: [{ url: "/image.png", type: "image" }] };
  fixture.data = { ...fixture.data, genData: { g }, genDataRef: { current: { g } } } as unknown as SceneGenDataApi;
  const binding = vi.fn(), selection = vi.fn();
  await act(async () => root.render(<SceneBoard scene={sceneOf([{ id: "node", kind: "generation", x: 0, y: 0, genId: "g", refs: [] }])}
    onChange={onChange} onBindingChange={binding} onSelectionGens={selection} />));
  await key("a", { ctrlKey: true }); await flush();
  expect(binding).toHaveBeenLastCalledWith({ sceneId: "s1", cardId: "node", refs: [] });
  expect(selection).toHaveBeenLastCalledWith([g], { sceneId: "s1", cardId: "node" });
  binding.mockClear(); selection.mockClear(); onChange.mockClear();
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  expect(phase()).toBe("gpu"); expect(binding).not.toHaveBeenCalled(); expect(selection).not.toHaveBeenCalled(); expect(onChange).not.toHaveBeenCalled();
});

it("U1 차가운 Comfy 입력의 실제 키를 기존 연결 명령으로 저장한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const f = v3Fixture(), target = { ...f.card, x: 600, y: 0, w: 300, h: 300 };
  const textPort = comfyInputPorts(target.comfyCfg, f.metadata).find(port => port.lane === "text" && port.enabled !== false)!;
  expect(textPort).toBeDefined();
  await show([textCard("source", 0, 0), target]); await flush();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "pointerdown", { clientX: 88, clientY: 32.5 }); await bodyEvent(board(), "mousedown", { clientX: 88, clientY: 32.5 });
  const box = fixture.props!.model.cards.find(card => card.id === target.id)!;
  const end = { clientX: (box.x - 24) / 2, clientY: (box.y + box.h / 2 + comfyPortDelta(target, textPort.key, f.metadata)) / 2 };
  await bodyEvent(window, "mousemove", end); await flush(); await bodyEvent(window, "mouseup", end); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0][0].edges).toMatchObject([{ from: "source", to: target.id, comfyInput: textPort.key }]); expect(phase()).toBe("gpu");
});

it.each([false, true].flatMap(unified => ["connect", "rewire"].map(operation => ({ unified, operation }))))(
  "리뷰 1: Comfy DOM 파라미터 창 위 $operation은 기존 대상을 유지(unified=$unified)", async ({ unified, operation }) => {
    const f = v3ImageRefsFixture();
    const target = { ...f.card, x: 600, y: 0, w: 300, h: 300,
      comfyCfg: { ...f.card.comfyCfg, paramExposed: ["3|text"] } };
    localStorage.setItem("mvhub.canvas.unifiedBoard", unified ? "1" : "0");
    await show([textCard("source", 0, 0), { ...textCard("old", 300, 0), kind: "list" }, target], "dialog-wire", {
      edges: operation === "rewire" ? [{ id: "e", from: "source", to: "old" }] : [],
    }); await flush();
    if (unified) {
      await act(async () => saveGpuBoard(true)); await flush();
      await act(async () => fixture.props!.onHover(target.id)); await flush();
    }
    await bodyEvent(host.querySelector<HTMLElement>(`.scene-card[data-id="${target.id}"]`)!, "mousedown");
    await bodyEvent(window, "mouseup"); await flush();
    expect(actionRef.current!.selection().cardIds).toEqual([target.id]);
    await act(async () => host.querySelector<HTMLElement>(".scene-comfynode-gear")!.click());
    const dialog = host.querySelector<HTMLElement>('.scene-card [role="dialog"][aria-label="파라미터"]')!;
    expect(dialog).not.toBeNull();
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dialog });
    if (operation === "connect") {
      if (unified) await act(async () => fixture.props!.onHover("source"));
      await flush();
      await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="source"] .scene-port.out')!, "mousedown", { clientX: 88, clientY: 32.5 });
    } else if (unified) {
      await bodyEvent(board(), "pointerdown", { clientX: 120, clientY: 32.5 });
      await bodyEvent(board(), "mousedown", { clientX: 120, clientY: 32.5 });
    } else await bodyEvent(host.querySelector<HTMLElement>('.scene-edge-hit[data-edge="e"]')!, "mousedown", { clientX: 120, clientY: 32.5 });
    const end = { clientX: 320, clientY: 80 };
    await bodyEvent(window, "mousemove", end); await flush();
    const hint = host.querySelector(".scene-comfy-wire-name")?.textContent;
    await bodyEvent(window, "mouseup", end); await flush();
    expect(notices).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].edges).toMatchObject([{ from: "source", to: target.id, comfyInput: "$text|t1" }]);
    expect(hint).toContain("Text");
    expect(phase()).toBe(unified ? "gpu" : null);
  });

it.each(["connect", "rewire"].flatMap(operation => [".scene-tool-rail", ".scene-minimap-zoom"].map(selector => ({ operation, selector }))))(
  "GPU 카드 위 $selector에는 $operation 연결을 놓지 않는다", async ({ operation, selector }) => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3.map(card => card.id === "a" ? card : { ...card, kind: "list" }), "blocked-wire", {
    edges: operation === "rewire" ? [{ id: "e", from: "a", to: "b" }] : [],
  }); await flush(); await atlasReady();
  const start = { clientX: operation === "connect" ? 88 : 120, clientY: 32.5 };
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "pointerdown", start); await bodyEvent(board(), "mousedown", start);
  const toolbar = host.querySelector<HTMLElement>(selector)!;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => toolbar });
  await bodyEvent(window, "mousemove", { clientX: 310, clientY: 30 });
  await bodyEvent(window, "mouseup", { clientX: 310, clientY: 30 }); await flush();
  expect(onChange).not.toHaveBeenCalled(); expect(phase()).toBe("gpu");
});

it.each([".scene-tool-rail", ".scene-minimap-zoom"])("%s 위에서는 GPU 선 잡기 고리를 숨긴다", async selector => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "ring-cover", { edges: [{ id: "e", from: "a", to: "b" }] }); await flush();
  const at = { clientX: 120, clientY: 32.5, buttons: 0 };
  await bodyEvent(board(), "mousemove", at);
  const ring = host.querySelector<SVGGElement>(".scene-edge-grab")!;
  expect(ring.style.display).toBe("inline");
  await bodyEvent(host.querySelector<HTMLElement>(selector)!, "mousemove", at);
  expect(ring.style.display).toBe("none"); expect(onChange).not.toHaveBeenCalled();
});

it.each([false, true])("리뷰 5-a: A가 자동 높이와 고정 리스트 높이를 함께 사용(unified=%s)", async unified => {
  localStorage.setItem("mvhub.canvas.gpuBoard", unified ? "1" : "0");
  localStorage.setItem("mvhub.canvas.unifiedBoard", unified ? "1" : "0");
  let gpuReads = 0;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".scene-card-input")) {
      if (this.closest(".scene-gpu-measure")) { gpuReads++; return 238; }
      return unified ? 0 : 238; // GPU 쪽은 산 DOM 측정에서 높이를 얻지 못하게 한다.
    }
    if (this.matches(".scene-card-list")) return 196;
    return this.matches(".scene-card") ? 130 : 0;
  });
  await show([{ id: "auto", kind: "input", x: 0, y: 0 }, { ...textCard("list", 300, 0), kind: "list", h: 196 }, textCard("tail", 600, 0)]);
  await flush();
  if (unified) {
    await atlasReady(); await flush();
    expect(gpuReads).toBeGreaterThan(0); expect(domCards()).toBe(0);
    expect(fixture.props!.model.cards.find(card => card.id === "auto")!.h).toBe(238);
  }
  await key("a", { ctrlKey: true }); await key("a");
  const start = unified ? board() : host.querySelector<HTMLElement>('.scene-card[data-id="auto"]')!;
  await bodyEvent(start, "mousedown", { clientX: 20, clientY: 20 });
  await bodyEvent(window, "mousemove", { clientX: 20, clientY: 180 });
  await bodyEvent(window, "mouseup", { clientX: 20, clientY: 180 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange.mock.calls[0][0].cards.map((card: SceneCard) => [card.id, card.y])).toEqual([["auto", 0], ["list", 278], ["tail", 514]]);
});

it.each([undefined, 20, 40, 200])("리뷰 5-b: 묶이지 않은 Comfy 포트는 DOM과 같은 저장 높이 간격(h=%s)", async h => {
  const card: SceneCard = { id: "cf", kind: "comfy", x: 0, y: 0, w: 180, h,
    comfyCfg: { content: '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"hello"}}}',
      params: [{ key: "1|text", label: "text", type: "text" }], paramExposed: ["1|text"] } };
  await show([card]); await flush();
  const dom = [...host.querySelectorAll<HTMLElement>('.scene-card[data-id="cf"] .scene-port.in')];
  expect(dom).toHaveLength(3);
  const box = { x: 100, y: 200, w: 360, h: 500 }, scale = 2;
  const ports = unifiedPorts(card, box, scale, 24, () => { throw new Error("unbound Comfy uses its own lanes"); }).filter(port => port.part === "in");
  expect(ports).toHaveLength(dom.length);
  for (let i = 0; i < dom.length; i++) {
    const delta = dom[i].style.top.match(/([+-])\s*(\d+(?:\.\d+)?)px/)!;
    const dy = (delta[1] === "-" ? -1 : 1) * Number(delta[2]);
    expect(ports[i].y).toBe(box.y + box.h / 2 + dy * scale);
    expect(ports[i].comfyInput).toBe(dom[i].dataset.comfyInput);
    expect(ports[i].role).toBe(dom[i].dataset.role);
  }
});

it("U1 Comfy 안 편집은 GPU 단계에서도 열리고 바깥 카드를 유지한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const f = v3Fixture();
  await show([f.card]); await flush(); await key("a", { ctrlKey: true }); await key("i"); await flush();
  const inside = host.querySelector<HTMLElement>(".comfy-inside"); expect(inside).not.toBeNull();
  const importButton = [...inside!.querySelectorAll("button")].find(button => button.textContent === "ComfyUI Import")!;
  expect(importButton.disabled).toBe(false);
  expect(host.querySelector(`.scene-card[data-id="${f.card.id}"]`)).not.toBeNull();
  expect(refusals()).toEqual([]); expect(onChange).not.toHaveBeenCalled();
});

it("U2 화면 맞춤 애니메이션은 GPU를 유지하고 사용자 모드 설정을 쓰지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  await show(cards3); await flush(); expect(phase()).toBe("gpu");
  await act(async () => actionRef.current!.zoomFit()); await flush();
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  clock.mockReturnValue(1125); await flush();
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  expect(phase()).toBe("gpu");
  const shown = fixture.props!.cameraSource.getSnapshot(), box = fixture.props!.model.cards.find(card => card.id === "b")!;
  const at = { clientX: (box.x + 40) * shown.z + shown.x, clientY: (box.y + 40) * shown.z + shown.y };
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="b"]') ?? board() });
  await bodyEvent(board(), "pointerdown", at); await bodyEvent(board(), "mousedown", at); await bodyEvent(window, "mouseup", at); await flush();
  expect(actionRef.current!.selection().cardIds).toEqual(["b"]);
  expect(host.querySelector<HTMLElement>(".scene-canvas")!.style.transform).toBe(`translate(${shown.x}px, ${shown.y}px) scale(${shown.z})`);
  expect(onChange).not.toHaveBeenCalled();
  expect(localStorage.getItem("mvhub.canvas.gpuBoard")).toBe("1");
  expect(localStorage.getItem("mvhub.canvas.unifiedBoard")).toBe("1");
});

it.each(["body-cold", "body-live", "group", "group-resize", "resize", "n", "ne", "e", "se", "s", "sw", "w", "nw"].flatMap(operation => ["drop", "Escape"].map(ending => ({ operation, ending }))))("U2 measured F glide drag/$operation/$ending matches DOM displacement", async ({ operation, ending }) => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const results: unknown[] = [];
  let at = { clientX: 0, clientY: 0 };
  const table = operation.length <= 2;
  const cards = table ? [{ id: "a", kind: "table", x: 198, y: 198 }] : [textCard("a", 198, 198), textCard("b", 1200, 198)];
  for (const gpu of [true, false]) {
    clock.mockReturnValue(1000);
    localStorage.setItem("mvhub.canvas.gpuBoard", gpu ? "1" : "0"); localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, "fit-drag", { camera: { z: .825, x: 0, y: 0 }, groups: operation.startsWith("group") ? [{ id: "g", name: "G", cardIds: ["a"], rect: { x: 154, y: 154, w: 242, h: 220 } }] : [] }); await flush();
    if (table) await key("a", { ctrlKey: true });
    if (gpu) { await atlasReady(); if (operation !== "body-cold") { await act(async () => fixture.props!.onHover("a")); await flush(); } }
    await act(async () => actionRef.current!.zoomFit());
    clock.mockReturnValue(1016); await flush(); clock.mockReturnValue(1032); await flush();
    if (gpu) {
      const c = fixture.props!.cameraSource.getSnapshot(), box = fixture.props!.model.cards.find(c => c.id === "a")!;
      at = { clientX: (box.x + box.w / 2) * c.z + c.x, clientY: (box.y + box.h / 2) * c.z + c.y };
    }
    const selector = operation === "group" ? '.scene-group-hd' : operation === "group-resize" ? '.scene-group-resize' : operation === "resize" ? '.scene-card[data-id="a"] .scene-resize'
      : table ? `.scene-table-resize.${operation}` : '.scene-card[data-id="a"]';
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector(selector) ?? board() });
    const target = gpu && operation === "body-cold" ? board() : host.querySelector<HTMLElement>(selector)!;
    expect(target).not.toBeNull();
    await bodyEvent(target, "pointerdown", at); await bodyEvent(target, "mousedown", at);
    for (let i = 1; i <= 8; i++) {
      clock.mockReturnValue(1032 + 16 * i); await flush();
      await bodyEvent(window, "mousemove", { clientX: at.clientX + 50 * i / 8, clientY: at.clientY }); await flush();
    }
    if (ending === "Escape") await key("Escape");
    await bodyEvent(window, "mouseup", { clientX: at.clientX + 50, clientY: at.clientY }); await flush();
    const writes = onChange.mock.calls.map(call => call[0]).filter(value => value.cards);
    // 가로로만 끌었으므로 위·아래 손잡이는 표 높이를 바꾸지 않는다.
    expect(writes).toHaveLength(ending === "Escape" || operation === "n" || operation === "s" ? 0 : 1);
    if (!gpu && ending === "drop" && operation.startsWith("body")) {
      expect(writes[0].cards[0].x - cards[0].x).toBe(66); expect(writes[0].cards[0].y - cards[0].y).toBe(0);
    }
    results.push(writes.length ? { cards: writes.at(-1)!.cards, groups: writes.at(-1)!.groups } : { cards, groups: [] });
    if (gpu) { act(() => root.unmount()); root = createRoot(host); onChange.mockClear(); }
  }
  expect(results[0]).toEqual(results[1]);
});

it.each(["marquee", "connect", "rewire", "rewire-mid"].flatMap(operation => ["drop", "Escape"].map(ending => ({ operation, ending }))))("U2 measured F glide $operation/$ending resolves current screen targets like DOM", async ({ operation, ending }) => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const cards = [textCard("a", 198, 198), { ...textCard("b", 800, 198), kind: "list" }, { ...textCard("c", 1200, 198), kind: "list" }];
  const cameras: Array<{ x: number; y: number; z: number }> = [], points: Array<{ clientX: number; clientY: number }> = [], results: unknown[] = [];
  let shown = { x: 0, y: 0, z: .825 };
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    const card = cards.find(c => c.id === this.dataset.id);
    const x = card ? card.x * shown.z + shown.x : 0, y = card ? card.y * shown.z + shown.y : 0;
    const width = card ? card.w * shown.z : this.matches(".scene-board") ? 1000 : 0;
    const height = card ? card.h * shown.z : this.matches(".scene-board") ? 600 : 0;
    return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: noop } as DOMRect;
  });
  for (const gpu of [true, false]) {
    clock.mockReturnValue(1000); shown = { x: 0, y: 0, z: .825 };
    localStorage.setItem("mvhub.canvas.gpuBoard", gpu ? "1" : "0"); localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, "fit-target", { camera: shown, edges: operation.startsWith("rewire") ? [{ id: "e", from: "a", to: "b" }] : [] }); await flush();
    if (gpu) await atlasReady();
    await act(async () => actionRef.current!.zoomFit());
    clock.mockReturnValue(1016); await flush(); clock.mockReturnValue(1032); await flush();
    if (gpu) {
      shown = fixture.props!.cameraSource.getSnapshot(); cameras.push(shown);
      const x = operation === "connect" ? 198 + 152 + 24 : operation === "rewire-mid" ? (198 + 152 + 24 + 800 - 24) / 2 : 800 - 24 - 12;
      points.push(operation === "marquee" ? { clientX: 0, clientY: 0 } : { clientX: x * shown.z + shown.x, clientY: 263 * shown.z + shown.y });
    } else shown = cameras[0];
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => gpu ? board() : host.querySelector('.scene-card[data-id="c"]') });
    const target = gpu || operation === "marquee" ? board() : host.querySelector<HTMLElement>(operation === "connect" ? '.scene-card[data-id="a"] .scene-port.out' : '.scene-edge-hit[data-edge="e"]')!;
    expect(target).not.toBeNull();
    await bodyEvent(target, "pointerdown", points[0]); await bodyEvent(target, "mousedown", points[0]);
    for (let i = 1; i <= 8; i++) {
      clock.mockReturnValue(1032 + i * 16); await flush();
      if (gpu) {
        shown = fixture.props!.cameraSource.getSnapshot(); cameras.push(shown);
        points.push(operation === "marquee" ? { clientX: (800 + 152 + 12) * shown.z + shown.x, clientY: (198 + 130 + 12) * shown.z + shown.y }
          : { clientX: (1200 + 60) * shown.z + shown.x, clientY: 263 * shown.z + shown.y });
      } else shown = cameras[i]; // jsdom에는 CSS 보간이 없어 같은 화면 사각형을 공급한다.
      await bodyEvent(window, "mousemove", points[i]); await flush();
    }
    if (ending === "Escape") await key("Escape");
    await bodyEvent(window, "mouseup", points[8]); await flush();
    if (operation === "marquee") {
      results.push(actionRef.current!.selection().cardIds);
      expect(onChange).not.toHaveBeenCalled();
    } else {
      expect(onChange).toHaveBeenCalledTimes(ending === "Escape" ? 0 : 1);
      results.push(onChange.mock.calls.at(-1)?.[0].edges.map(({ from, to, role }: { from: string; to: string; role?: string }) => ({ from, to, role })));
      if (ending === "drop" && operation !== "rewire-mid") expect(results.at(-1)).toEqual([{ from: "a", to: "c", role: undefined }]);
    }
    if (gpu) { act(() => root.unmount()); root = createRoot(host); onChange.mockClear(); }
  }
  expect(results[0]).toEqual(results[1]);
  if (operation === "marquee" && ending === "drop") expect(results[0]).toEqual(["a", "b"]);
});

it("U2 measured cold table handle includes start and queued measurements in zero builds", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "a", kind: "table", x: 100, y: 100 }]); await flush(); await key("a", { ctrlKey: true }); await atlasReady();
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  const box = fixture.props!.model.cards.find(c => c.id === "a")!;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".scene-tablenode") ? box.h : this.matches(".scene-card") ? 130 : 0;
  });
  const at = { clientX: (box.x + box.w) / 2, clientY: (box.y + box.h / 2) / 2 };
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  await bodyEvent(board(), "pointerdown", at); await bodyEvent(board(), "mousedown", at); await flush();
  expect(host.querySelector('[data-table-preview]')).not.toBeNull();
  for (let i = 1; i <= 10; i++) { await bodyEvent(window, "mousemove", { clientX: at.clientX + i * 5, clientY: at.clientY }); await flush(); }
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  await bodyEvent(window, "mouseup", { clientX: at.clientX + 50, clientY: at.clientY });
});

it("U2 크기 조절 예고는 모습 생성·전체 업로드 없이 산 카드에서 진행한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const handle = host.querySelector<HTMLElement>('.scene-card[data-id="a"] .scene-resize')!;
  await bodyEvent(handle, "mousedown"); await flush();
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  for (const clientX of [80, 100, 130]) { await bodyEvent(window, "mousemove", { clientX, clientY: 80 }); await flush(); }
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  await bodyEvent(window, "mouseup", { clientX: 130, clientY: 80 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it.each(["drop", "Escape", "blur"])("U2 스포트라이트 그룹 이동/%s은 변환된 포트·선을 함께 옮기며 재구성하지 않는다", async ending => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  fixture.data = { ...fixture.data, genData: { highlight: { id: "highlight", prompt: "", status: "done", is_final: true, is_mine: true, assets: [] } } } as unknown as SceneGenDataApi;
  const cards = [{ ...textCard("a", 0, 0), kind: "generation", genId: "highlight" }, textCard("b", 600, 0)];
  await act(async () => root.render(<SceneBoard scene={{ ...sceneOf(cards), groups: [{ id: "g", name: "G", cardIds: ["a"] }], edges: [{ id: "e", from: "a", to: "b" }] } as Scene} finalOnly onChange={onChange} actionRef={actionRef as never} />));
  await flush(); await atlasReady(); expect(phase()).toBe("gpu");
  const source = fixture.props!.model.cards.find(c => c.id === "a")!;
  expect(fixture.props!.geometry!.lines[0].points[0]).toBeCloseTo(source.x + source.w + 24 * 1.35);
  expect(fixture.props!.geometry!.lines[0].points[1]).toBeCloseTo(source.y + source.h / 2);
  const assertDots = () => {
    const { lines, dots } = fixture.props!.geometry!;
    const points = lines[0].points;
    expect(dots).toHaveLength(2);
    expect(dots[0].x).toBeCloseTo(points[0]); expect(dots[0].y).toBeCloseTo(points[1]);
    expect(dots[1].x).toBeCloseTo(points.at(-2)!); expect(dots[1].y).toBeCloseTo(points.at(-1)!);
  };
  assertDots();
  const target = host.querySelector<HTMLElement>(".scene-group-hd")!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  for (const clientX of [60, 80, 100]) { await bodyEvent(window, "mousemove", { clientX, clientY: 60 }); await flush(); }
  assertDots();
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  if (ending === "Escape") await key("Escape");
  else if (ending === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
  else await bodyEvent(window, "mouseup", { clientX: 100, clientY: 60 });
  await flush();
  if (ending === "Escape") {
    expect(onChange).not.toHaveBeenCalled();
    expect(fixture.props!.positions!.get("a")!.x).toBe(source.x);
  } else {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].cards.find((card: SceneCard) => card.id === "a").x).toBe(132);
  }
});

it("U2 Y 예고는 모습 생성·전체 업로드 없이 선만 바꾼다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([textCard("a", 0, 0), textCard("b", 600, 0)], "u2-cut", { edges: [{ id: "e", from: "a", to: "b" }] }); await flush(); await atlasReady();
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  await key("y"); await bodyEvent(board(), "mousedown", { clientX: 180, clientY: 0 });
  await bodyEvent(window, "mousemove", { clientX: 180, clientY: 60 }); await flush();
  expect(fixture.props!.geometry!.lines[0].color[0]).toBeGreaterThan(.9);
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
});

it.each(["drop", "Escape", "blur", "rebase"])("U2 전체 이동/%s은 격자를 두고 내용 층 하나만 민다", async ending => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = Array.from({ length: 50 }, (_, i) => textCard(`m${i}`, i * 300, 0));
  await show(cards); await flush(); await key("a", { ctrlKey: true });
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => board() });
  const grid = host.querySelector<HTMLElement>(".scene-grid")?.style.transform;
  expect(actionRef.current!.selection().cardIds).toHaveLength(50);
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  await bodyEvent(window, "mousemove", { clientX: 85, clientY: 85 }); await flush();
  expect(host.querySelector<HTMLElement>(".scene-canvas")!.style.translate).not.toBe("");
  expect(host.querySelector<HTMLElement>(".scene-grid")?.style.transform).toBe(grid);
  expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled();
  if (ending === "rebase") {
    await show(cards, "s1", { name: "밖에서 바뀐 이름" }); await flush();
    expect(fixture.props!.contentOffset!.getSnapshot()).toEqual({ x: 110, y: 110 });
  }
  if (ending === "Escape") await key("Escape");
  else if (ending === "blur") await act(async () => window.dispatchEvent(new Event("blur")));
  else await bodyEvent(window, "mouseup", { clientX: 85, clientY: 85 });
  await flush();
  expect(host.querySelector<HTMLElement>(".scene-canvas")!.style.translate).toBe("");
  expect(fixture.props!.contentOffset!.getSnapshot()).toEqual({ x: 0, y: 0 });
  if (ending === "Escape") expect(onChange).not.toHaveBeenCalled();
  else {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].cards.map((card: SceneCard) => card.x)).toEqual(cards.map(card => card.x + 110));
  }
});

it.each(["Escape", "blur", "resize-blur", "body-wheel", "group-wheel", "body-stop", "group-stop"])("리뷰 입력 %s는 편집 모드와 좌표·선택·저장이 같다", async ending => {
  const many = ending.startsWith("body-"), stopped = ending.endsWith("stop"), group = ending.startsWith("group-");
  const cards = [textCard("a", 0, 0), textCard("b", 300, 0), ...(many ? Array.from({ length: 48 }, (_, i) => textCard(`m${i}`, 600 + i * 200, 0)) : []), textCard("still", 12000, 0)];
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, `review-${ending}`, { groups: [{ id: "g", name: "G", cardIds: ["a", "b"] }], edges: [{ id: "e", from: "a", to: "still" }] }); await flush();
    if (!group) {
      await key("a", { ctrlKey: true });
      await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="still"]')!, "mousedown", { ctrlKey: true }); await bodyEvent(window, "mouseup");
    }
    if (gpu) {
      await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
      if (!ending.endsWith("wheel") && !stopped) { await act(async () => fixture.props!.onHover("a")); await flush(); }
    }
    const target = group ? host.querySelector<HTMLElement>(".scene-group-hd")!
      : ending === "resize-blur" ? host.querySelector<HTMLElement>('.scene-card[data-id="a"] .scene-resize')!
        : gpu && many ? board() : host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!;
    expect(target).not.toBeNull(); onChange.mockClear();
    await bodyEvent(target, "pointerdown");
    await bodyEvent(target.isConnected ? target : board(), "mousedown"); // GPU 전환으로 내려간 DOM에 다음 사건을 보내지 않는다.
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    if (ending === "Escape") await key("Escape");
    else if (ending.endsWith("blur")) await act(async () => window.dispatchEvent(new Event("blur")));
    else {
      await act(async () => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: stopped ? 0 : 80, clientY: stopped ? 0 : 60, deltaY: -80 })));
      await flush();
      const at = stopped ? { clientX: 80, clientY: 60 } : { clientX: 110, clientY: 75 };
      if (!stopped || !gpu) { await bodyEvent(window, "mousemove", at); await flush(); }
      await bodyEvent(window, "mouseup", at);
    }
    await flush();
    const selection = actionRef.current!.selection();
    results.push({ saved: onChange.mock.calls, cards: selection.cardIds, groups: selection.groupIds });
    if (ending === "Escape") expect(selection.cardIds).toEqual(["a", "b"]);
    else expect(onChange).toHaveBeenCalledTimes(1);
    if (gpu && many) expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("기하 범위 선택 중 GPU가 꺼졌다 켜져도 옛 미리보기와 hover 금지가 남지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush(); await atlasReady();
  await bodyEvent(board(), "mousedown", { clientX: -20, clientY: -20 });
  await bodyEvent(window, "mousemove", { clientX: 100, clientY: 100 }); await flush();
  expect(fixture.preview.mock.calls.at(-1)?.[0]?.size).toBeGreaterThan(0);
  await act(async () => fixture.props!.dispatch({ type: "user-mode", mode: "dom" })); await flush();
  await bodyEvent(window, "mouseup", { clientX: 100, clientY: 100 }); await flush();
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  expect(fixture.preview.mock.calls.at(-1)?.[0]).toBeNull();
  await act(async () => fixture.props!.onHover("a")); await flush();
  expect(host.querySelector('.scene-card[data-id="a"]')).not.toBeNull();
});

it("표식 끈 DOM 판은 GPU 모습용 연결선 직렬화를 하지 않는다", async () => {
  const edges = [{ id: "gpu-cost-edge", from: "a", to: "b" }];
  await show(cards3, "dom-cost", { edges }); await flush();
  const stringify = vi.spyOn(JSON, "stringify");
  await show(cards3, "dom-cost", { edges }); await flush();
  expect(stringify.mock.calls.filter(([value]) => Array.isArray(value) && value.some(edge => edge?.id === "gpu-cost-edge"))).toHaveLength(0);
});

it.each(["native", "body", "group"])("저장 목록을 돌려주는 부모: %s 이동·놓기·되돌리기는 순수 위치로 갱신한다", async route => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [textCard("a", 0, 0), textCard("b", 300, 0), ...(route === "body" ? Array.from({ length: 48 }, (_, i) => textCard(`extra${i}`, 600 + i * 200, 0)) : []), textCard("still", 12000, 0)];
  const initial: Scene = { ...sceneOf(cards, `saved-${route}`), edges: [{ id: "e", from: "a", to: "still" }], groups: [{ id: "g", name: "G", cardIds: ["a", "b"] }] };
  function Parent() {
    const [pages, setPages] = useState([initial]);
    return <SceneBoard scene={pages[0]} pageScenes={pages} actionRef={actionRef as never} onRenderCards={async () => {}} onChange={snapshot => {
      onChange(snapshot);
      // 저장 본문은 JSON 문자열 그대로 돌아온다(sceneNotebook.rowScene/sceneStore.fullView).
      // App의 generateCards도 부모가 그려질 때 새 함수다. GPU는 함수 존재만 읽는다.
      setPages(previous => [{ ...previous[0], ...JSON.parse(JSON.stringify(snapshot)) }]);
    }} />;
  }
  await act(async () => root.render(<Parent />)); await flush();
  if (route === "body") {
    await key("a", { ctrlKey: true });
    await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="still"]')!, "mousedown", { ctrlKey: true });
    await bodyEvent(window, "mouseup");
    expect(actionRef.current!.selection().cardIds).toHaveLength(50);
  } else if (route === "native") {
    await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="a"]')!, "mousedown"); await bodyEvent(window, "mouseup");
  }
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  if (route === "native") { await act(async () => fixture.props!.onHover("a")); await flush(); }
  const target = route === "group" ? host.querySelector<HTMLElement>(".scene-group-hd")! : route === "native" ? host.querySelector<HTMLElement>('.scene-card[data-id="a"]')! : board();
  expect(target).not.toBeNull();
  // Keep coverage of the native fallback: an unready picture must retain its DOM.
  if (route === "native") await act(async () => fixture.props!.onAtlasFrame?.(fixture.props!.sceneId, fixture.props!.model, () => false));
  fixture.builds.mockClear(); fixture.uploads.mockClear(); onChange.mockClear();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  expect(fixture.builds).toHaveBeenCalledTimes(0); expect(fixture.uploads).toHaveBeenCalledTimes(0);
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  if (route === "group") {
    expect(host.querySelector(".scene-group.selected")).not.toBeNull();
    expect(fixture.preview).toHaveBeenLastCalledWith(null, new Set(["g"]), []);
  }
  const movingBuilds = fixture.builds.mock.calls.length, movingUploads = fixture.uploads.mock.calls.length;
  fixture.builds.mockClear(); fixture.uploads.mockClear();
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(route === "body" ? 1 : 0);
  expect(fixture.props!.positions!.get("a")).toEqual({ x: 110, y: 66 });
  expect({ movingBuilds, movingUploads, dropBuilds: fixture.builds.mock.calls.length, dropUploads: fixture.uploads.mock.calls.length })
    .toEqual({ movingBuilds: 0, movingUploads: 0, dropBuilds: 0, dropUploads: 0 });
  for (let i = 0; i < 10; i++) {
    fixture.builds.mockClear(); fixture.uploads.mockClear();
    await key("z", { ctrlKey: true }); await flush();
    expect(fixture.props!.positions!.get("a")).toEqual({ x: 0, y: 0 });
    // 선택을 비워도 전체 모델은 다시 만들지 않고 바뀐 카드만 고친다.
    const expected = i === 0 && route !== "group" ? 1 : 0;
    expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).toHaveBeenCalledTimes(expected);
    fixture.builds.mockClear(); fixture.uploads.mockClear();
    await key("z", { ctrlKey: true, shiftKey: true }); await flush();
    expect(fixture.builds).toHaveBeenCalledTimes(0); expect(fixture.uploads).toHaveBeenCalledTimes(0);
    if (route === "native") expect(fixture.props!.positions!.get("a")).toEqual({ x: 110, y: 66 });
  }
});

it("Page 그림은 저장 배열의 복사·현재 카드 이동을 무시하고 자식 이름·미리보기·개수·삭제는 갱신한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  let pages: Scene[] = [
    sceneOf([{ ...textCard("page", 0, 0), kind: "page", pageId: "child" }], "parent"),
    { ...sceneOf([textCard("c1", 0, 0), textCard("c2", 300, 0)], "child"), pageOf: { parentId: "parent" } },
  ];
  const render = async () => { await act(async () => root.render(<SceneBoard scene={pages[0]} pageScenes={pages} onChange={onChange} />)); await flush(); };
  const picture = () => fixture.props!.model.requests.find(request => request.id === "page")!.key;
  await render();
  const initial = picture();
  fixture.builds.mockClear();
  pages = structuredClone(pages); await render();
  pages = [{ ...pages[0], cards: pages[0].cards.map(card => ({ ...card, x: 44, y: 66 })) }, pages[1]]; await render();
  expect(fixture.builds).toHaveBeenCalledTimes(0); expect(picture()).toBe(initial);
  expect(fixture.props!.positions!.get("page")).toEqual({ x: 44, y: 66 });
  for (const change of ["name", "preview", "node", "generation", "child", "delete"]) {
    const before = picture(); fixture.builds.mockClear();
    if (change === "child") pages = [...pages, { ...sceneOf([], "grandchild"), pageOf: { parentId: "child" } }];
    else if (change === "delete") pages = [pages[0]];
    else pages = [pages[0], { ...pages[1], ...(change === "name" ? { name: "새 이름" } : {
      cards: change === "preview" ? pages[1].cards.map((card, i) => i ? { ...card, x: 600 } : card)
        : change === "node" ? [...pages[1].cards, textCard("c3", 0, 200) as SceneCard]
          : pages[1].cards.map((card, i) => i ? card : { ...card, kind: "generation" as const }),
    }) }];
    await render(); expect(fixture.builds).toHaveBeenCalledTimes(1); expect(picture()).not.toBe(before);
  }
});

it("숨긴 카드 우회선과 겹친 끝점의 합침·분리는 현재 기하로 갱신하며 모습을 재구성하지 않는다", async () => {
  const original = [textCard("a", 0, 0), textCard("b", 0, 0), { ...textCard("hidden", 300, 100), kind: "generation", genId: "disabled" }, textCard("end", 900, 0)];
  const edges = [{ id: "a", from: "a", to: "hidden" }, { id: "b", from: "b", to: "hidden" }, { id: "h", from: "hidden", to: "end" }];
  fixture.data.disabledIds = new Set(["disabled"]);
  const results: unknown[][] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.gpuBoard", gpu ? "1" : "0"); localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    const shapes: unknown[] = [];
    for (const dx of [0, 200, 0]) {
      const cards = original.map(c => c.id === "a" ? { ...c, x: dx } : c);
      await act(async () => root.render(<SceneBoard scene={{ ...sceneOf(cards), edges }} grayOn onChange={onChange} actionRef={actionRef as never} />));
      await flush();
      const lines = gpu ? fixture.props!.geometry!.lines : buildGpuConnections({ curveTolerance: .5, lines: [...host.querySelectorAll<SVGPathElement>("path.scene-edge:not(.scene-edge-hit)")].map(el => ({ d: el.getAttribute("d")!, cls: el.getAttribute("class")! })), dots: [] }).lines;
      expect(lines.length).toBeGreaterThan(0); expect(lines.every(line => line.dash === 2)).toBe(true);
      shapes.push(lines.map(line => ({ ...line, id: undefined })));
      if (dx === 0 && shapes.length === 1) fixture.builds.mockClear();
      else if (gpu) expect(fixture.builds).not.toHaveBeenCalled();
    }
    results.push(shapes);
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("같은 끝점 두 개는 한 점이며 하나만 이동하면 분리되고 복귀하면 다시 합친다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [textCard("a", 0, 0), textCard("b", 0, 0), textCard("end", 900, 0)];
  const edges = [{ id: "a", from: "a", to: "end" }, { id: "b", from: "b", to: "end" }];
  const sizes: number[] = [];
  for (const x of [0, 200, 0]) {
    await show(cards.map(c => c.id === "a" ? { ...c, x } : c), "dots", { edges }); await flush();
    sizes.push(fixture.props!.geometry!.dots.length);
    if (sizes.length === 1) fixture.builds.mockClear(); else expect(fixture.builds).not.toHaveBeenCalled();
  }
  expect(sizes).toEqual([2, 3, 2]);
});

it.each([false, true])("고른 접힌 그룹 멤버는 준비 검사에서 제외해도 실제 끌기는 함께 옮긴다(수동=%s)", async manual => {
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 9 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200)),
    textCard("hidden1", 1800, 0), textCard("hidden2", 2100, 100), textCard("still", 4000, 0)];
  const extra = { groups: [{ id: "fold", name: "Fold", collapsed: true, cardIds: ["hidden1", "hidden2"],
    ...(manual ? { rect: { x: 1700, y: -50, w: 700, h: 350 } } : {}) }],
    edges: [{ id: "a", from: "back", to: "hidden1" }, { id: "b", from: "hidden2", to: "still" }] };
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, "folded-move", extra); await flush(); await key("a", { ctrlKey: true });
    await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="still"]')!, "mousedown", { ctrlKey: true });
    await bodyEvent(window, "mouseup", { ctrlKey: true });
    if (gpu) {
      await act(async () => saveGpuBoard(true)); await flush();
      await act(async () => fixture.props!.onAtlasFrame!("folded-move", fixture.props!.model, id => !id.startsWith("hidden")));
    }
    fixture.builds.mockClear(); onChange.mockClear();
    const target = gpu ? board() : host.querySelector<HTMLElement>('.scene-card[data-id="back"]')!;
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    if (gpu) { expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled(); }
    const group = gpu ? fixture.props!.geometry!.groups.get("fold") : (() => {
      const el = host.querySelector<HTMLElement>('.scene-group[data-group-id="fold"]')!;
      return { x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) };
    })();
    const lines = gpu ? fixture.props!.geometry!.lines : buildGpuConnections({ curveTolerance: .5, lines: [...host.querySelectorAll<SVGPathElement>("path.scene-edge:not(.scene-edge-hit)")].map(el => ({ d: el.getAttribute("d")!, cls: el.getAttribute("class")! })), dots: [] }).lines;
    await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
    results.push({ saved: onChange.mock.calls, group, lines: lines.map(line => ({ ...line, id: undefined })) });
    expect(onChange.mock.calls.at(-1)![0].cards.find((c: SceneCard) => c.id === "hidden1").x).toBe(1910);
    if (gpu) { expect(fixture.builds).not.toHaveBeenCalled(); expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1); }
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it.each([1, 2, 8, 50].flatMap(count => ["drop", "Escape", "blur", "pointercancel", "next"].map(ending => [count, ending] as const)))("연결선·자동 그룹이 있는 판의 %i ID 이동/%s는 DOM과 같고 단계별 재구성·색인 생성 0", async (count, ending) => {
  const moving = Array.from({ length: count }, (_, i) => ({ ...textCard(`move${i}`, i % 10 * 300, Math.floor(i / 10) * 200),
    ...(count === 1 ? { w: 1200, h: 1000 } : {}) }));
  const cards = [...moving, textCard("still", 3400, 0), ...(count === 1 ? Array.from({ length: 9 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200)) : [])];
  const edges = moving.map((card, i) => ({ id: `edge${i}`, from: card.id, to: i + 1 < count ? moving[i + 1].id : "still" }));
  const groups = [{ id: "g", name: "G", cardIds: count === 1 ? ["move0", "still"] : moving.slice(0, 10).map(c => c.id) }];
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await act(async () => root.render(<SceneBoard scene={{ ...sceneOf(cards, "connected"), edges, groups } as Scene} onChange={onChange} actionRef={actionRef as never} />));
    await flush();
    if (count > 1) {
      await key("a", { ctrlKey: true });
      await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="still"]')!, "mousedown", { ctrlKey: true });
      await bodyEvent(window, "mouseup", { ctrlKey: true });
      expect(new Set(actionRef.current!.selection().cardIds)).toEqual(new Set(moving.map(c => c.id)));
    }
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    const model = fixture.props?.model;
    const target = gpu ? board() : host.querySelector<HTMLElement>('.scene-card[data-id="move0"]')!;
    onChange.mockClear(); fixture.builds.mockClear(); vi.mocked(buildHitIndex).mockClear();
    const noRebuild = () => {
      if (!gpu) return;
      expect(domCards()).toBe(0); expect(fixture.props!.model).toBe(model);
      expect(fixture.builds).not.toHaveBeenCalled(); expect(buildHitIndex).not.toHaveBeenCalled();
    };
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush(); noRebuild();
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush(); noRebuild();
    const shape = gpu ? fixture.props!.geometry! : {
      groups: new Map([...host.querySelectorAll<HTMLElement>(".scene-group[data-group-id]")].map(el => [el.dataset.groupId!, {
        x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) }])),
      ...buildGpuConnections({ curveTolerance: .5, lines: [...host.querySelectorAll<SVGPathElement>("path.scene-edge:not(.scene-edge-hit)")].map(el => ({ d: el.getAttribute("d")!, cls: el.getAttribute("class")! })), dots: [] }),
    };
    if (ending === "next") {
      await bodyEvent(target, "pointerdown", { clientX: 80, clientY: 60 });
      await bodyEvent(target, "mousedown", { clientX: 80, clientY: 60 });
      await bodyEvent(window, "mousemove", { clientX: 100, clientY: 80 });
    }
    if (ending === "Escape" || (!gpu && ending === "pointercancel")) await key("Escape");
    else if (ending === "blur" || ending === "pointercancel") await act(async () => window.dispatchEvent(new Event(ending)));
    else await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 });
    await flush(); noRebuild();
    results.push({ saved: onChange.mock.calls, selected: actionRef.current!.selection().cardIds, groups: shape.groups, lines: shape.lines.map(line => ({ ...line, id: undefined })) });
    if (gpu) {
      expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: ending === "next" ? 2 : 1, forwarded: 0, duplicates: 0 });
      expect(fixture.props!.positions!.get("still")).toEqual({ x: 3400, y: 0 });
    }
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it("큰 더미 뒤 카드 GPU 끌기: 시작·이동·놓기에 장면 재구성/DOM 승격 0, 앞 카드는 그대로", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const pile = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 },
    ...Array.from({ length: 58 }, (_, i) => textCard(`front${i}`, 200 + i % 7 * 120, 200 + Math.floor(i / 7) * 80))];
  await show(pile, "gpu-body-pile"); await flush(); await atlasReady();
  const initial = fixture.props!.model;
  fixture.builds.mockClear(); onChange.mockClear();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown"); await flush();
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 1, geometry: 1, forwarded: 0, duplicates: 0 });
  expect(domCards()).toBe(0); expect(fixture.builds).toHaveBeenCalledTimes(0);
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  expect(domCards()).toBe(0); expect(fixture.builds).toHaveBeenCalledTimes(0);
  expect(fixture.props!.model).toBe(initial);
  expect(fixture.props!.positions!.get("back")).toEqual({ x: 110, y: 66 });
  expect(fixture.props!.positions!.get("front0")).toEqual({ x: 200, y: 200 });
  await bodyEvent(board(), "pointerup", { clientX: 80, clientY: 60, buttons: 0 });
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(domCards()).toBe(0); expect(fixture.builds).toHaveBeenCalledTimes(0);
  expect(fixture.props!.positions!.get("back")).toEqual({ x: 110, y: 66 });
  expect(onChange).toHaveBeenCalledTimes(1);
  await key("z", { ctrlKey: true }); await flush();
  expect(fixture.props!.positions!.get("back")).toEqual({ x: 0, y: 0 });
  await key("z", { ctrlKey: true, shiftKey: true }); await flush();
  expect(fixture.props!.positions!.get("back")).toEqual({ x: 110, y: 66 });
});

it.each(["content", "lock", "delete"])("연결된 GPU 끌기 중 외부 %s는 모습 한 번 갱신하고 옛 그림을 고정하지 않는다", async change => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 9 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200)), textCard("still", 3000, 0)];
  const extra = { groups: [{ id: "g", name: "G", cardIds: ["back", "still"] }], edges: [{ id: "edge", from: "back", to: "still" }] };
  await show(cards, "external-wires", extra); await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const old = fixture.props!.model;
  fixture.builds.mockClear();
  await show(change === "delete" ? cards.filter(card => card.id !== "front0") : change === "content" ? cards.map(card => card.id === "back" ? { ...card, text: "외부 변경" } : card) : cards,
    "external-wires", change === "lock" ? { ...extra, groups: [{ ...extra.groups[0], locked: true }] } : extra);
  await flush();
  expect(fixture.builds).toHaveBeenCalledTimes(change === "content" ? 0 : 1); expect(fixture.props!.model).not.toBe(old);
  if (change === "content") expect(fixture.props!.model.requests.find(r => r.id === "back")!.key).not.toBe(old.requests.find(r => r.id === "back")!.key);
  if (change === "delete") expect(fixture.props!.model.cards.some(c => c.id === "front0")).toBe(false);
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
});

it.each([
  ...[2, 8, 50].map(count => ({ count, kind: "text" as SceneCard["kind"] })),
  ...(["memo", "stroke", "table", "view", "page", "render", "input", "output", "comfy"] as const).map(kind => ({ count: 2, kind })),
])("U17 미리 고른 $count장/$kind와 정지 카드: DOM과 GPU의 좌표·선택·저장·Undo/Redo가 같다", async ({ count, kind }) => {
  const cards = [...Array.from({ length: count }, (_, i) => textCard(`move${i}`, i % 10 * 300, Math.floor(i / 10) * 200)), textCard("still", 3400, 0)];
  cards[1] = kind === "stroke" ? strokeFromPoints("move1", [300, 0, 370, 50], 6, "#ffffff")! : { ...cards[1], kind };
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, `fifty-${gpu}`); await flush(); await key("a", { ctrlKey: true });
    const still = host.querySelector<HTMLElement>('[data-id="still"].scene-card')!;
    await bodyEvent(still, "mousedown", { ctrlKey: true }); await bodyEvent(window, "mouseup", { ctrlKey: true });
    expect(actionRef.current!.selection().cardIds).toHaveLength(count);
    if (gpu) {
      await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
      await act(async () => fixture.props!.onHover("move0")); await flush();
      expect(domCards()).toBe(1);
      expect(fixture.props!.model.cards.some(card => card.id === "move1")).toBe(true);
    }
    onChange.mockClear(); fixture.builds.mockClear();
    const target = host.querySelector<HTMLElement>('[data-id="move0"].scene-card')!;
    await bodyEvent(target, "pointerdown"); await bodyEvent(target.isConnected ? target : board(), "mousedown"); await flush();
    if (gpu) {
      expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
      expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled();
    }
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    if (gpu) {
      expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled();
      expect(fixture.props!.positions!.get("still")).toEqual({ x: 3400, y: 0 });
    }
    await bodyEvent(board(), "pointerup", { clientX: 80, clientY: 60, buttons: 0 });
    await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
    expect(onChange).toHaveBeenCalledTimes(1);
    if (gpu) { expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled(); }
    const moved = onChange.mock.calls.at(-1)![0], selected = actionRef.current!.selection().cardIds;
    expect(moved.cards.find((c: { id: string }) => c.id === "still")).toMatchObject({ x: 3400, y: 0 });
    expect(moved.cards[0]).toMatchObject({ x: 110, y: 66 });
    const clickTarget = gpu ? board() : host.querySelector<HTMLElement>('[data-id="move0"].scene-card')!;
    await bodyEvent(clickTarget, "pointerdown", { clientX: 80, clientY: 60, ctrlKey: true });
    await bodyEvent(clickTarget, "mousedown", { clientX: 80, clientY: 60, ctrlKey: true });
    await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, ctrlKey: true, buttons: 0 }); await flush();
    const toggled = actionRef.current!.selection().cardIds;
    expect(toggled).toHaveLength(count - 1); expect(onChange).toHaveBeenCalledTimes(1);
    await key("z", { ctrlKey: true }); await flush(); const undo = onChange.mock.calls.at(-1)![0];
    await key("z", { ctrlKey: true, shiftKey: true }); await flush(); const redo = onChange.mock.calls.at(-1)![0];
    expect(onChange).toHaveBeenCalledTimes(3);
    results.push({ moved, selected, undo, redo, toggled });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it.each(["drop", "Escape", "blur", "pointercancel", "next"])("U17 2차 메모를 잡은 혼합 8장/%s: 범위 선택 뒤 누름부터 새 DOM 0, 그림·저장·Undo/Redo는 DOM과 같다", async ending => {
  const moving = ["memo", "text", "list", "set", "table", "stroke", "reference", "comfy"].map((kind, i) =>
    kind === "stroke" ? strokeFromPoints(`m${i}`, [i * 300, 0, i * 300 + 70, 50], 6, "#ffffff")!
      : { ...textCard(`m${i}`, i * 300, 0), kind });
  const cards = [...moving, ...Array.from({ length: 6 }, (_, i) => textCard(`near${i}`, 300 + i * 12, 180))];
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    const x = parseFloat(this.style.left) * .5 || 0, y = parseFloat(this.style.top) * .5 || 0;
    const w = this.matches(".scene-board") ? 1000 : (parseFloat(this.style.width) || 152) * .5;
    const h = this.matches(".scene-board") ? 600 : (parseFloat(this.style.height) || 130) * .5;
    return { x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, toJSON: noop } as DOMRect;
  });
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards, "u17-memo", { edges: [{ id: "e", from: "m1", to: "m2" }],
      groups: [{ id: "g", name: "G", cardIds: ["m1", "m2"] }] }); await flush();
    if (gpu) { await act(async () => saveGpuBoard(true)); await flush(); await atlasReady(); }
    await bodyEvent(board(), "mousedown", { clientX: -10, clientY: -10 });
    await bodyEvent(window, "mousemove", { clientX: 1200, clientY: 70 });
    await bodyEvent(window, "mouseup", { clientX: 1200, clientY: 70, buttons: 0 }); await flush();
    expect(new Set(actionRef.current!.selection().cardIds)).toEqual(new Set(moving.map(card => card.id)));
    if (gpu) { await atlasReady(); await act(async () => fixture.props!.onHover("m0")); await flush(); expect(domCards()).toBe(1); }
    const target = host.querySelector<HTMLElement>('[data-id="m0"] .scene-memonode-text')!;
    const added: string[] = [];
    const observer = new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
      if (!(node instanceof Element)) return;
      for (const card of [node, ...node.querySelectorAll(".scene-card")]) if (card.matches(".scene-card")) added.push(card.getAttribute("data-id")!);
    })));
    observer.observe(board(), { childList: true, subtree: true });
    onChange.mockClear(); fixture.builds.mockClear(); fixture.uploads.mockClear();
    await bodyEvent(target, "pointerdown");
    await bodyEvent(target.isConnected ? target : board(), "mousedown"); await flush();
    if (gpu) { expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1); expect(domCards()).toBe(0); }
    fixture.moveWrites.mockClear(); fixture.groupMoveWrites.mockClear();
    let settledRenders = 0;
    for (let step = 1; step <= 30; step++) {
      await bodyEvent(window, "mousemove", { clientX: 30 + Math.max(2, step) * 2, clientY: 30 + Math.max(2, step) }); await flush();
      if (gpu) { expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled(); expect(fixture.uploads).not.toHaveBeenCalled(); }
      if (gpu) {
        expect(fixture.moveWrites).not.toHaveBeenCalled(); expect(fixture.groupMoveWrites).not.toHaveBeenCalled();
        if (step === 1) settledRenders = fixture.renders; else expect(fixture.renders).toBe(settledRenders);
      }
      expect(onChange).not.toHaveBeenCalled();
    }
    const lines = gpu ? fixture.props!.geometry!.lines : buildGpuConnections({ curveTolerance: .5,
      lines: [...host.querySelectorAll<SVGPathElement>("path.scene-edge:not(.scene-edge-hit)")].map(el => ({ d: el.getAttribute("d")!, cls: el.getAttribute("class")! })), dots: [] }).lines;
    const groups = gpu ? fixture.props!.geometry!.groups : new Map([...host.querySelectorAll<HTMLElement>(".scene-group[data-group-id]")].map(el => [el.dataset.groupId!, {
      x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: parseFloat(el.style.width), h: parseFloat(el.style.height) }]));
    if (ending === "next") {
      const next = gpu ? board() : host.querySelector<HTMLElement>('[data-id="m0"] .scene-memonode-text')!;
      await bodyEvent(next, "pointerdown", { clientX: 90, clientY: 60 });
      await bodyEvent(next.isConnected ? next : board(), "mousedown", { clientX: 90, clientY: 60 });
    }
    if (ending === "Escape" || (!gpu && ending === "pointercancel")) await key("Escape");
    else if (ending === "blur" || ending === "pointercancel") await act(async () => window.dispatchEvent(new Event(ending)));
    else { await bodyEvent(board(), "pointerup", { clientX: 90, clientY: 60, buttons: 0 }); await bodyEvent(window, "mouseup", { clientX: 90, clientY: 60, buttons: 0 }); }
    await flush();
    observer.disconnect();
    if (gpu) { expect(domCards()).toBe(0); expect(added).toEqual([]); }
    expect(onChange).toHaveBeenCalledTimes(["drop", "blur", "next"].includes(ending) ? 1 : 0);
    const moved = onChange.mock.calls.at(-1)?.[0], selected = actionRef.current!.selection();
    if (["drop", "blur", "next"].includes(ending)) {
      expect(moved.cards[0]).toMatchObject({ x: 110, y: 66 });
      expect(moved.cards.filter((card: SceneCard) => card.id.startsWith("near"))).toEqual(cards.slice(8));
      await key("z", { ctrlKey: true }); await flush();
      expect(onChange.mock.calls.at(-1)![0].cards).toEqual(cards);
      await key("z", { ctrlKey: true, shiftKey: true }); await flush();
      expect(onChange.mock.calls.at(-1)![0]).toEqual(moved);
    }
    results.push({ saved: onChange.mock.calls, selected, groups, lines: lines.map(line => ({ ...line, id: undefined })) });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
});

it.each(["single", "unselected", "locked", "resize", "editing", "double"])("U17 2차 메모 %s 입력 경계와 두 번 누르기 보존", async route => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ ...textCard("memo", 0, 0), kind: "memo", ...(route === "locked" ? { locked: true } : {}) }, textCard("a", 300, 0), textCard("b", 600, 0)]); await flush();
  if (route === "single") { await bodyEvent(host.querySelector<HTMLElement>('[data-id="memo"] .scene-memonode-text')!, "mousedown"); await bodyEvent(window, "mouseup"); }
  else {
    await key("a", { ctrlKey: true });
    if (route === "unselected") { await bodyEvent(host.querySelector<HTMLElement>('[data-id="memo"]')!, "mousedown", { ctrlKey: true }); await bodyEvent(window, "mouseup", { ctrlKey: true }); }
  }
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("memo")); await flush();
  const body = () => host.querySelector<HTMLElement>('[data-id="memo"] .scene-memonode-text')!;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => body() ?? board() });
  if (route === "editing") { await bodyEvent(body(), "dblclick", { detail: 2 }); await flush(); }
  const target = route === "resize" ? host.querySelector<HTMLElement>('[data-id="memo"] .scene-resize')!
    : route === "editing" ? host.querySelector<HTMLElement>(".scene-memonode-edit")! : body();
  expect(target).not.toBeNull();
  await bodyEvent(target, "pointerdown"); await bodyEvent(target.isConnected ? target : board(), "mousedown");
  expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(route === "double" ? 1 : 0);
  if (route !== "double") expect(target.isConnected).toBe(true);
  if (route === "double") {
    // 브라우저의 mouseup/click/dblclick은 releaseTimer보다 먼저 같은 작업에서 전달된다.
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 30 }));
      board().dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 30, clientY: 30, detail: 1 }));
    });
    await bodyEvent(board(), "pointerdown", { detail: 2 }); await bodyEvent(board(), "mousedown", { detail: 2 });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 30 }));
      for (const type of ["click", "dblclick"]) board().dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 30, clientY: 30, detail: 2 }));
    }); await flush();
    expect(host.querySelector(".scene-memonode-edit")).not.toBeNull();
  } else { await bodyEvent(board(), "pointerup", { buttons: 0 }); await bodyEvent(window, "mouseup", { buttons: 0 }); }
  expect(onChange).not.toHaveBeenCalled();
});

it("GPU 끌기 도중 내용·크기·삭제는 모습에 반영하고 씬 전환 뒤 누름을 남기지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 10 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200))];
  await show(cards, "body-external"); await flush(); await atlasReady();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const previous = fixture.props!.model;
  const changed = cards.slice(0, -1).map(c => c.id === "back" ? { ...c, w: 1300, text: "밖에서 바뀐 글" } : c);
  await show(changed, "body-external"); await flush();
  expect(fixture.props!.model).not.toBe(previous);
  expect(fixture.props!.model.cards).toHaveLength(10);
  expect(fixture.props!.model.cards.find(c => c.id === "back")!.w).toBe(1300);
  expect(fixture.props!.model.requests.find(c => c.id === "back")!.key).not.toBe(previous.requests.find(c => c.id === "back")!.key);
  expect(fixture.props!.positions!.get("back")).toEqual({ x: 110, y: 66 });
  await show([textCard("next", 0, 0)], "body-next"); await flush();
  expect(fixture.props!.bodyMoving?.()).toBe(false);
  expect(fixture.props!.positions!.get("next")).toEqual({ x: 0, y: 0 });
  await bodyEvent(window, "mousemove", { clientX: 180, clientY: 60 }); await bodyEvent(window, "mouseup"); await flush();
  expect(fixture.props!.positions!.get("next")).toEqual({ x: 0, y: 0 });
});

it("다음 GPU 누름은 이동한 좌표를 읽고 놓치고 남은 앞 끌기를 한 번 확정한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 10 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200))];
  await show(cards, "body-next-press"); await flush(); await atlasReady(); onChange.mockClear();
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  await bodyEvent(window, "mousemove", { clientX: -70, clientY: 30 }); await flush();
  expect(fixture.props!.positions!.get("back")!.x).toBe(-198);
  // 옛 상자 밖, 옮겨진 몸통 안에서 손을 떼지 않은 채 다음 누름.
  await bodyEvent(board(), "pointerdown", { clientX: -40, clientY: 30 });
  await bodyEvent(board(), "mousedown", { clientX: -40, clientY: 30 }); await flush();
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 2, geometry: 2, duplicates: 0 });
  expect(onChange).toHaveBeenCalledTimes(1); expect(domCards()).toBe(0);
  await bodyEvent(window, "mousemove", { clientX: -20, clientY: 30 }); await flush();
  await bodyEvent(window, "mouseup", { clientX: -20, clientY: 30, buttons: 0 }); await flush();
  expect(fixture.props!.positions!.get("back")!.x).toBe(-154);
  expect(onChange).toHaveBeenCalledTimes(2);
});

it.each(["Escape", "blur", "pointercancel", "click"])("큰 뒤 카드 %s 결과는 DOM 기준과 같다", async ending => {
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 10 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200))];
  const results: unknown[] = [];
  for (const gpu of [false, true]) {
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    if (gpu) localStorage.setItem("mvhub.canvas.gpuBoard", "1");
    await show(cards, `ending-${ending}-${gpu}`); await flush(); if (gpu) await atlasReady();
    onChange.mockClear(); fixture.builds.mockClear();
    const target = gpu ? board() : host.querySelector<HTMLElement>('[data-id="back"].scene-card')!;
    await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
    await bodyEvent(window, "mousemove", { clientX: ending === "click" ? 32 : 80, clientY: 30 }); await flush();
    if (ending === "Escape") await key("Escape");
    else if (ending === "pointercancel") {
      if (gpu) await bodyEvent(window, "pointercancel"); else await key("Escape"); // DOM의 명시적 버리기 기준
    } else if (ending === "blur") await act(async () => { window.dispatchEvent(new Event("blur")); });
    else await bodyEvent(window, "mouseup", { clientX: 32, clientY: 30, buttons: 0 });
    await flush();
    if (ending === "click") expect(onChange).not.toHaveBeenCalled();
    if (gpu && ending !== "click") { expect(domCards()).toBe(0); expect(fixture.builds).not.toHaveBeenCalled(); }
    results.push({ saved: onChange.mock.calls.map(call => call[0]), selected: actionRef.current!.selection().cardIds });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); }
  }
  expect(results[1]).toEqual(results[0]);
  });

it("GPU 지원 메모도 큰 묶음 몸통 끌기는 기존 DOM 경로에 남긴다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ ...textCard("memo", 0, 0), kind: "memo", w: 1200 },
    ...Array.from({ length: 9 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 0))]);
  await flush(); await atlasReady();
  expect(phase()).toBe("gpu"); expect(domCards()).toBe(0);
  expect(fixture.props!.positions!.get("memo")).toEqual({ x: 0, y: 0 });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="memo"]') ?? board() });
  await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
  expect(domCards()).toBeGreaterThan(8);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ gpuBody: 0, geometry: 1, forwarded: 0, duplicates: 0 });
  await bodyEvent(window, "mouseup", { buttons: 0 });
  expect(onChange).not.toHaveBeenCalled();
});

it("G0 첫 누름은 선의 빈 몸통을 통과해 뒤 글 카드를 고른다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([textCard("back", 0, 0), { ...textCard("stroke", 0, 0), kind: "stroke",
    stroke: { points: [1, 1, 100, 50], width: 2 } }]); await flush();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="back"]') ?? board() });
  await bodyEvent(board(), "pointerdown", { clientX: 20, clientY: 45 });
  await bodyEvent(board(), "mousedown", { clientX: 20, clientY: 45 });
  await bodyEvent(window, "mouseup", { buttons: 0 });
  expect(actionRef.current!.selection().cardIds).toEqual(["back"]);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ geometry: 1, duplicates: 0 });
});

it.each(["memo", "stroke"] as const)("K1 %s는 hover에도 GPU 그림을 유지하고 투명 덧판만 올린다", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show([{ ...textCard("k1", 0, 0), kind,
    ...(kind === "stroke" ? { stroke: { points: [1, 1, 100, 50], width: 2 as const } } : {}) }]);
  await flush();
  expect(phase()).toBe("gpu");
  expect(fixture.props?.model.undrawable).toEqual([]);
  await act(async () => fixture.props?.onHover("k1"));
  expect(host.querySelector<HTMLElement>(".scene-gpu-overlay")?.style.background).toBe("transparent");
  expect(fixture.props?.hiddenId).toBeNull();
  expect(fixture.props?.model.cards[0].hidden).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
});

it("Comfy hover는 GPU 그림을 남기고 투명 덧판 더블클릭은 기존 안쪽 보기를 연다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const card = { ...textCard("cf", 0, 0), kind: "comfy", comfyCfg: { content: "{}" } };
  await show([card]); await flush();
  expect(phase()).toBe("gpu");
  await act(async () => fixture.props?.onHover("cf"));
  const overlay = host.querySelector<HTMLElement>(".scene-gpu-overlay")!;
  expect(overlay.style.background).toBe("transparent");
  expect(fixture.props?.hiddenId).toBeNull();
  expect(overlay.querySelector(".scene-comfynode-body")).toBeNull();
  await act(async () => overlay.querySelector("div")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(host.querySelector(".comfy-inside")).not.toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("실제 Comfy 실행이 끝나면 GPU로 복귀하고 최신 결과의 모습 열쇠를 쓴다", async () => {
  const { setComfyRunning, comfyRunningScope } = await import("../src/lib/sceneComfyRunningStore");
  const { getAccountNamespace } = await import("../src/lib/accountScope");
  const scope = comfyRunningScope(getAccountNamespace(), "s1");
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const cf = { ...textCard("cf", 0, 0), kind: "comfy", genId: "g", comfyCfg: { content: "{}", status: "done" } };
  const gen = { id: "g", status: "done", is_mine: true, prompt: "result", tags: [], created_at: "2026-12-11", assets: [{ type: "image", file_path: "/first.png" }] };
  fixture.data = { ...fixture.data, genData: { g: gen } } as unknown as SceneGenDataApi;
  try {
    await show([cf]); await flush();
    expect(phase()).toBe("gpu");
    const oldKey = fixture.props!.model.requests.find(r => r.id === "cf")!.key;
    await act(async () => setComfyRunning(["cf"], true, scope)); await flush();
    expect(phase()).toBeNull();
    expect(host.querySelector(".scene-comfynode-loading-logo")).not.toBeNull();
    fixture.data = { ...fixture.data, genData: { g: { ...gen, assets: [{ type: "image", file_path: "/new.png" }] } } } as unknown as SceneGenDataApi;
    await act(async () => setComfyRunning(["cf"], false, scope)); await flush();
    expect(phase()).toBe("gpu");
    expect(fixture.props!.model.requests.find(r => r.id === "cf")!.key).not.toBe(oldKey);
  } finally { await act(async () => setComfyRunning(["cf"], false, scope)); }
});

it.each([[false, false], [true, false], [true, true]])("Comfy 유지 이유: 시작 전에는 DOM, 시작 뒤에는 겹칠 때만 취소(늦음=%s, 겹침=%s)", async (late, overlap) => {
  const { setComfyRunning, comfyRunningScope } = await import("../src/lib/sceneComfyRunningStore");
  const { getAccountNamespace } = await import("../src/lib/accountScope");
  const scope = comfyRunningScope(getAccountNamespace(), "s1");
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [{ ...textCard("back", 0, 0), w: 1200, h: 1000 }, ...Array.from({ length: 10 }, (_, i) => textCard(`front${i}`, 200 + i * 20, 200)),
    { ...textCard("cf", overlap ? 900 : 1600, 0), kind: "comfy", comfyCfg: { content: "{}", status: "done" } }];
  try {
    await show(cards); await flush(); await atlasReady();
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="back"]') ?? board() });
    if (!late) { await act(async () => setComfyRunning(["cf"], true, scope)); await flush(); await atlasReady(); }
    await bodyEvent(board(), "pointerdown"); await bodyEvent(board(), "mousedown");
    await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
    expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(late ? 1 : 0);
    if (late) { await act(async () => setComfyRunning(["cf"], true, scope)); await flush(); }
    expect(fixture.props!.bodyMoving?.()).toBe(late && !overlap);
    const before = fixture.props!.positions!.get("back");
    if (late) expect(before).toEqual(overlap ? { x: 0, y: 0 } : { x: 110, y: 66 });
    await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
    expect(fixture.props!.positions!.get("back")).toEqual(before);
    expect(host.querySelector('.scene-card[data-id="cf"]')).not.toBeNull();
    expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
  } finally { await act(async () => setComfyRunning(["cf"], false, scope)); }
});

it("새 등록 종류 hover는 투명 덧판만 올리고 GPU 그림을 숨기지 않는다", async () => {
  const off = registerBoardKind(defineBoardKind({ kind: probeKind, build: () => ({}), draw: () => {}, sources: () => [], appearance: () => "fake", rules: () => ({ ports: [] }) }));
  try {
    localStorage.setItem("mvhub.canvas.gpuBoard", "1");
    await show([{ ...textCard("m", 0, 0), kind: probeKind }]);
    await flush();
    expect(phase()).toBe("gpu");
    await act(async () => fixture.props?.onHover("m"));
    const overlay = host.querySelector<HTMLElement>(".scene-gpu-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay?.style.background).toBe("transparent");
    expect(fixture.props?.hiddenId).toBeNull();
  } finally { off(); }
});

it("표는 GPU로 들어가고 hover에도 그림을 유지하며 측정으로 저장하지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show([{ id: "table", kind: "table", x: 0, y: 0,
    table: { cols: [100, 100], rows: [36, 36], cells: [["첫 행", ""], ["내용", "끝"]] } }]);
  await flush();
  expect(phase()).toBe("gpu");
  expect(fixture.props?.model.undrawable).toEqual([]);
  expect(fixture.props?.model.requests.some(item => item.id === "table")).toBe(true);
  await act(async () => fixture.props?.onHover("table"));
  expect(host.querySelector<HTMLElement>(".scene-gpu-overlay")?.style.background).toBe("transparent");
  expect(fixture.props?.hiddenId).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it.each(["render", "input", "output"])("%s hover는 GPU 그림을 남기고 저장하지 않는다", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show([{ ...textCard("k4", 0, 0), kind }]);
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => fixture.props?.onHover("k4"));
  expect(host.querySelector<HTMLElement>(".scene-gpu-overlay")?.style.background).toBe("transparent");
  expect(fixture.props?.hiddenId).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it.each(["view", "page"] as const)("K3 %s hover는 투명 덧판을 올리고 GPU 그림을 유지한다", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show([{ ...textCard("k3", 0, 0), kind }]);
  await flush();
  expect(phase()).toBe("gpu");
  expect(fixture.props?.model.undrawable).toEqual([]);
  await act(async () => fixture.props?.onHover("k3"));
  expect(host.querySelector<HTMLElement>(".scene-gpu-overlay")?.style.background).toBe("transparent");
  expect(fixture.props?.hiddenId).toBeNull();
});

it("가짜 종류의 일시 DOM이 끝나면 모드 단추 없이 복귀하고 새 안내는 띄우지 않는다", async () => {
  let running = false;
  const off = registerBoardKind(defineBoardKind({ kind: probeKind, build: () => ({}), draw: () => {}, sources: () => [], appearance: () => "fake", rules: () => ({}), requiresDom: () => running }));
  const cards = [{ ...textCard("m", 0, 0), kind: probeKind }];
  try {
    localStorage.setItem("mvhub.canvas.gpuBoard", "1");
    await show(cards); await flush();
    expect(phase()).toBe("gpu");
    running = true;
    await show(cards); await flush();
    expect(phase()).toBeNull();
    expect(domCards()).toBe(1);
    running = false;
    await show(cards); await flush();
    expect(phase()).toBe("gpu");
    expect(notices).toEqual([]);
  } finally { off(); }
});

it.each([false, true])("등록 측정의 행 높이가 그리기 문맥으로 돌아오고 내용·씬이 바뀌면 다시 잰다(unified=%s)", async unified => {
  const seen: Array<readonly number[] | undefined> = [];
  const read = vi.fn((text: string) => ({ rowHeights: [text.length, 100] }));
  const off = registerBoardKind(defineBoardKind({
    kind: probeKind, build: (card, _box, context) => {
      const rows = context.measurement?.(card)?.extra?.rowHeights;
      seen.push(rows);
      return { rows };
    }, draw: () => {}, sources: () => [], appearance: data => data.rows ?? null, rules: () => ({}), measurement: card => card.text ?? "",
  }));
  const unmeasure = registerGpuMeasure({ kind: probeKind, create: card => ({ className: "scene-card-memo", node: <div />, readExtra: () => read(card.text ?? "") }) });
  try {
    localStorage.setItem("mvhub.canvas.unifiedBoard", unified ? "1" : "0");
    localStorage.setItem("mvhub.canvas.gpuBoard", "1");
    const memo = { ...textCard("m", 0, 0), kind: probeKind, text: "one" };
    await show([memo]);
    expect(phase()).toBe("preparing");
    expect(fixture.models).toEqual([]); // 임시 배치를 GPU 본체에 넘기지 않는다.
    await flush();
    expect(seen.at(-1)).toEqual([3, 100]);
    const before = read.mock.calls.length;
    await show([{ ...memo, x: 200 }]); await flush();
    expect(read).toHaveBeenCalledTimes(before);
    await show([{ ...memo, text: "second" }]); await flush();
    expect(seen.at(-1)).toEqual([6, 100]);
    expect(read.mock.calls.length).toBeGreaterThan(before);
    const oldSceneReads = read.mock.calls.length;
    await show([{ ...memo, text: "second" }], "s2"); await flush();
    expect(read.mock.calls.length).toBeGreaterThan(oldSceneReads);
    expect(seen.at(-1)).toEqual([6, 100]);
    expect(onChange).not.toHaveBeenCalled();
  } finally { unmeasure(); off(); }
});

it("View 문맥은 원래 연결의 글을 공급하고 투명 덧판에서도 더블클릭으로 연다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const scene: Scene = { ...(sceneOf([textCard("source", 300, 0), { ...textCard("view", 0, 0), kind: "view" }]) as Scene),
    edges: [{ id: "e", from: "source", to: "view" }] };
  await act(async () => root.render(<SceneBoard scene={scene} onChange={onChange} />)); await flush();
  const painted = recorder();
  fixture.props!.model.requests.find(request => request.id === "view")!.draw(painted.g as CanvasRenderingContext2D, () => null);
  expect(painted.texts()).toContain("source");
  await act(async () => fixture.props?.onHover("view"));
  expect(fixture.props?.hiddenId).toBeNull();
  const overlay = host.querySelector<HTMLElement>(".scene-gpu-overlay")!;
  await act(async () => overlay.firstElementChild!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(document.body.querySelector(".scene-textview-block")?.textContent).toBe("source");
  expect(onChange).not.toHaveBeenCalled();
});

it("표식이 꺼져 있으면(기본) GPU 칸·모드 단추·data-gpu 가 없고 DOM 판 그대로", async () => {
  await show(cards3);
  await flush();
  expect(host.querySelector(".scene-gpu-board")).toBeNull();
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  expect(phase()).toBeNull();
  expect(domCards()).toBe(3);
  expect(fixture.models).toEqual([]);
  expect(host.querySelector(".scene-tool-rail")).not.toBeNull();
});

it("표식 켬 — 준비·검사를 거쳐 보기 모드(gpu)가 되면 DOM 카드를 내리고 GPU 판이 그린다, ` 키로 편집 모드로 돌아온다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(phase()).toBe("gpu");
  expect(domCards()).toBe(0);
  expect(host.querySelector(".scene-tool-rail")).toBeNull();
  expect(host.querySelector(".scene-gpu-board")?.getAttribute("data-cards")).toBe("3");
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toContain("보기 모드");
  await key("`");
  await flush();
  expect(phase()).toBeNull(); // dom 이면 data-gpu 를 내린다
  expect(domCards()).toBe(3);
  expect(host.querySelector(".scene-tool-rail")).not.toBeNull();
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toBe("편집 모드");
  await key("`");
  await flush();
  expect(phase()).toBe("gpu");
});

it("설정 ▸ 화면 '캔버스 보기 모드' ON/OFF — 열린 캔버스가 바로 따른다(끄면 보기 모드 중이어도 DOM 카드로)", async () => {
  await show(cards3);
  await flush();
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  await act(async () => saveGpuBoard(true));
  await flush();
  expect(phase()).toBe("gpu");
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toContain("보기 모드");
  await act(async () => saveGpuBoard(false));
  await flush();
  expect(localStorage.getItem("mvhub.canvas.gpuBoard")).toBe("0");
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  expect(phase()).toBeNull();
  expect(domCards()).toBe(3);
});

it("설정 ▸ 화면 'GPU 모드' ON/OFF — 열린 캔버스가 바로 하나의 판으로, 끄면 DOM 카드로(옛 보기 모드 단추 없음)", async () => {
  await show(cards3);
  await flush();
  expect(localStorage.getItem("mvhub.canvas.unifiedBoard")).toBeNull();
  await act(async () => saveGpuMode(true));
  await flush(); await atlasReady();
  expect(phase()).toBe("gpu");
  expect(domCards()).toBe(0);
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  await act(async () => saveGpuMode(false));
  await flush();
  expect(localStorage.getItem("mvhub.canvas.gpuBoard")).toBe("0");
  expect(localStorage.getItem("mvhub.canvas.unifiedBoard")).toBe("1");
  expect(phase()).toBeNull();
  expect(domCards()).toBe(3);
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
});

it("GPU 모드 기본 ON(Jay 12-14) — 표식 없는 PC 는 하나의 판으로 열리고, OFF 는 '0' 으로 기억해 기존 방식", async () => {
  setGpuModeDefaultForTest(true);
  await show(cards3);
  await flush(); await atlasReady();
  expect(localStorage.getItem("mvhub.canvas.gpuBoard")).toBeNull();
  expect(phase()).toBe("gpu");
  expect(domCards()).toBe(0);
  expect(host.querySelector(".scene-gpu-mode")).toBeNull();
  await act(async () => saveGpuMode(false));
  await flush();
  expect(localStorage.getItem("mvhub.canvas.gpuBoard")).toBe("0");
  expect(phase()).toBeNull();
  expect(domCards()).toBe(3);
});

it("GPU 보기에서도 같은 이름표(줌 50% = 화면 0.75배)·잠금 표식을 쓰고 개수 칩·편집은 없다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const value = { ...(sceneOf(cards3) as object), groups: [{ id: "G", name: "잠긴 이름", cardIds: ["a"], locked: true }] };
  await act(async () => root.render(<SceneBoard scene={value as never} onChange={onChange} />)); await flush();
  expect(phase()).toBe("gpu");
  const label = host.querySelector<HTMLElement>(".scene-group-hd")!;
  expect(label.textContent).toBe("잠긴 이름"); expect(label.querySelector("svg")).not.toBeNull();
  expect(label.style.transform).toBe("scale(1.5)"); expect(host.querySelector(".scene-group-count")).toBeNull(); // 12-01 화면 배율 0.75~1.5 로 묶음 · 12-11 틀 안쪽(위로 안 띄움)
  await act(async () => label.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  expect(host.querySelector(".scene-group-name-input")).toBeNull(); expect(onChange).not.toHaveBeenCalled();
});

it("켤 때 검사가 느리면(중앙값 > 12ms) 그 세션은 잠기고 DOM 그대로 — 단추로도 못 켠다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.probe = 40;
  await show(cards3);
  await flush();
  expect(phase()).toBeNull();
  expect(domCards()).toBe(3);
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toContain("GPU 못 씀");
  await key("`");
  await flush();
  expect(phase()).toBeNull();
});

it("잠금은 보드가 다시 올라와도(탭을 떠났다 옴) 이어진다 — 느린 PC 에서 다시 검사하지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.probe = 40;
  await show(cards3);
  await flush();
  expect(fixture.mounts).toBe(1);
  await act(async () => { root.render(<div />); });
  await show(cards3);
  await flush();
  expect(phase()).toBeNull();
  expect(fixture.mounts).toBe(1); // 준비(GPU 판)를 다시 만들지 않는다
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toContain("GPU 못 씀");
});

it("보기 모드에서 사용자 변경은 입력 진입점·세션 실행점 모두 거절 — 문서 쓰기 0, 안내 한 번", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(phase()).toBe("gpu");
  onChange.mockClear();
  // 단축키 — 되돌리기·다시하기·전체 선택·묶기·노드 선택기·지우기
  for (const [k, o] of [["z", { ctrlKey: true }], ["z", { ctrlKey: true, shiftKey: true }], ["a", { ctrlKey: true }], ["g", { ctrlKey: true }], ["Tab", {}], ["Delete", {}]] as const)
    await key(k, o);
  expect(host.querySelector(".scene-nodepick")).toBeNull();
  // 보드 누름(왼쪽) — 고르기·범위 선택을 시작하지 않는다
  await act(async () => { board().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 50, clientY: 50 })); });
  // 부모 명령 — 지우기·편집 명령은 입구와 실행점에서 거절
  await act(async () => { actionRef.current!.deleteSelected(); });
  let committed = true;
  await act(async () => { committed = actionRef.current!.commitDocument({ type: "createNode", id: "n1", kind: "text", position: { x: 0, y: 0 } } as never); });
  expect(committed).toBe(false);
  await flush();
  expect(onChange).not.toHaveBeenCalled();
  expect(refusals()).toHaveLength(1); // 거절이 여럿이어도 안내는 겹치지 않게 한 번
});

it("보기 모드에서도 허용 목록(참조 동기화·실행 결과 표시)은 거절하지 않고, 화면 이동 뒤 카메라는 저장된다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const onCameraChange = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => { root.render(<SceneBoard scene={sceneOf(cards3)} onChange={onChange} actionRef={actionRef as never} onCameraChange={onCameraChange} />); });
    await flush();
    expect(phase()).toBe("gpu");
    await act(async () => {
      actionRef.current!.commitDocument({ type: "synchronizeReferences" } as never);
      actionRef.current!.commitDocument({ type: "showComfyRunning", runs: [] } as never);
    });
    expect(refusals()).toEqual([]);
    await act(async () => { board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 500, clientY: 300 })); });
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(onCameraChange).toHaveBeenCalled();
    expect(phase()).toBe("gpu");
  } finally {
    vi.useRealTimers();
  }
});

it("덧판이 뜨기 전 첫 휠 — 글 카드 위면 그 자리에서 덧판을 바로 붙인다(속이 넘치면 그 속을 굴림 — jsdom 은 배치가 없어 붙는 것만 본다)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(host.querySelector(".scene-gpu-overlay")).toBeNull();
  // jsdom 에는 elementFromPoint 가 없다 — 붙은 덧판을 돌려준다(넘치지 않는 속이라 굴리지 않고 줌으로 간다)
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector(".scene-gpu-overlay") });
  try {
    await act(async () => { board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 20, clientY: 20 })); });
    expect(host.querySelector(".scene-gpu-overlay")).not.toBeNull();
  } finally {
    delete (document as unknown as Record<string, unknown>).elementFromPoint;
  }
});

it("가려진 레퍼런스 카드도 두 번 누르면 크게 보기 창으로 읽는다(덧판은 안 띄움)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const onPreview = vi.fn();
  const ref = { id: "r", kind: "reference", x: 0, y: 0, w: 260, h: 195, refs: [{ type: "image", file_path: "/media/a.png", name: "a" }] };
  const front = textCard("t", 100, 50); // 뒤 레퍼런스의 일부를 가린다
  await act(async () => { root.render(<SceneBoard scene={sceneOf([ref, front])} onChange={onChange} actionRef={actionRef as never} onPreview={onPreview} />); });
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { board().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 10, clientY: 10 })); });
  expect(onPreview).toHaveBeenCalledTimes(1);
  expect(onPreview.mock.calls[0][0]).toMatchObject({ type: "image" });
  expect(host.querySelector(".scene-gpu-overlay")).toBeNull();
});

it("표식 끔 — 카메라 변화(휠 3번)·씬 전환 뒤 SceneBoard 렌더 수가 변경 전과 같다(dev 06a41a76 사본에서 같은 조작 = 휠 뒤 3·전환까지 9, 11-11 측정)", async () => {
  let commits = 0;
  const view = (id: string) => <Profiler id="sb" onRender={() => { commits++; }}><SceneBoard scene={sceneOf(cards3, id)} onChange={onChange} /></Profiler>;
  await act(async () => { root.render(view("s1")); });
  await flush();
  commits = 0;
  for (let i = 0; i < 3; i++) await act(async () => { board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 10, clientY: 10 })); });
  await flush();
  const wheel = commits;
  await act(async () => { root.render(view("s2")); });
  await flush();
  expect({ wheel, total: commits }).toEqual({ wheel: 3, total: 9 });
});

it("보기 모드에서 붙여넣기·끌어 놓기·문맥 메뉴는 입구에서 거절 — 서버에 올리지 않는다(fetch 0)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(phase()).toBe("gpu");
  vi.mocked(fetch).mockClear(); // 띄울 때의 열람 기록 조회는 빼고 센다
  const png = new File(["x"], "a.png", { type: "image/png" });
  const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { items: [{ type: "image/png", getAsFile: () => png }], files: [png], getData: () => "" },
  });
  await act(async () => { window.dispatchEvent(paste); });
  expect(paste.defaultPrevented).toBe(true);
  const drop = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
    dataTransfer: { types: ["Files"], files: [png], items: [{ kind: "file", type: "image/png", getAsFile: () => png }], getData: () => "" },
  });
  await act(async () => { board().dispatchEvent(drop); });
  expect(drop.defaultPrevented).toBe(true);
  const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
  await act(async () => { board().dispatchEvent(menu); });
  expect(menu.defaultPrevented).toBe(true);
  await flush();
  expect(fetch).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("보기 모드");
});

it("검사(probing) 중엔 DOM 판이 그대로 보이고, 카드 누름은 캡처에서 막혀 카드에 닿지 않는다(고르기 0)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "probing";
  await show(cards3);
  await flush();
  expect(phase()).toBe("probing");
  expect(domCards()).toBe(3); // 검사가 끝나야 바꾼다(계약 transition)
  expect(host.querySelector(".scene-tool-rail")).toBeNull();
  const card = host.querySelector<HTMLElement>('.scene-card[data-id="b"]') ?? host.querySelectorAll<HTMLElement>(".scene-card")[1];
  await act(async () => {
    card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 320, clientY: 20 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 320, clientY: 20 }));
  });
  await flush();
  expect(host.querySelectorAll(".scene-card.sel")).toHaveLength(0);
  expect(onChange).not.toHaveBeenCalled();
});

it("준비를 취소한 뒤 편집이 이어지는 동안은 다시 준비하지 않는다 — 마지막 입력 뒤 1초 조용해야 처음부터(새 GPU 판 1번)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "preparing";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await show(cards3);
    await flush();
    expect(phase()).toBe("preparing");
    expect(fixture.mounts).toBe(1);
    const press = () => act(async () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await press(); // 준비 취소
    expect(phase()).toBeNull();
    for (let i = 0; i < 3; i++) {
      await act(async () => { vi.advanceTimersByTime(900); });
      await press(); // 편집이 이어진다 — 기다림을 늘인다
      expect(phase()).toBeNull();
    }
    await act(async () => { vi.advanceTimersByTime(1100); });
    expect(phase()).toBe("preparing");
    expect(fixture.mounts).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("보기 모드에서 리스트를 두 번 누르면 모은 항목을 읽기 창으로 연다(글 리스트 = 글 보기 창) — 카드 안 펼치기(편집)는 하지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const list = { id: "L", kind: "list", x: 0, y: 300, w: 260, h: 200 };
  const scene = { ...(sceneOf([textCard("a", 0, 0), textCard("b", 300, 0), list]) as object), edges: [{ id: "e1", from: "a", to: "L" }, { id: "e2", from: "b", to: "L" }] };
  await act(async () => { root.render(<SceneBoard scene={scene as never} onChange={onChange} actionRef={actionRef as never} />); });
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { board().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 175 })); });
  expect(host.querySelector(".scene-modelmodal-backdrop")).not.toBeNull();
  expect(host.querySelector("[data-list-expanded]")).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("검사(probing) 중 DOM 리스트를 두 번 눌러도 카드 안 펼치기(순서 바꾸기 편집)가 열리지 않고, 줄 누름도 순서 바꾸기를 시작하지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "probing";
  const list = { id: "L", kind: "list", x: 0, y: 300, w: 260, h: 200 };
  const scene = { ...(sceneOf([textCard("a", 0, 0), textCard("b", 300, 0), list]) as object), edges: [{ id: "e1", from: "a", to: "L" }, { id: "e2", from: "b", to: "L" }] };
  await act(async () => { root.render(<SceneBoard scene={scene as never} onChange={onChange} actionRef={actionRef as never} />); });
  await flush();
  expect(phase()).toBe("probing");
  const listEl = [...host.querySelectorAll<HTMLElement>(".scene-card")].find((el) => el.querySelector(".scene-listnode"))!;
  expect(listEl).toBeTruthy();
  await act(async () => {
    listEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 175 }));
  });
  await flush();
  expect(host.querySelector("[data-list-expanded]")).toBeNull();
  const row = listEl.querySelector<HTMLElement>("[data-reid]");
  if (row) await act(async () => { row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await flush();
  expect(onChange).not.toHaveBeenCalled();
});

it("검사(probing) 중 보이는 DOM 카드의 단추 클릭(Generate)은 실행되지 않는다 — 누름만 막고 click 이 지나가 유료 생성이 걸리던 틈(리뷰 2차)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "preparing";
  const onGenerateCard = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const gen = { id: "g", kind: "generation", x: 0, y: 0, w: 260, h: 260 };
    await act(async () => { root.render(<SceneBoard scene={sceneOf([gen])} onChange={onChange} actionRef={actionRef as never} onGenerateCard={onGenerateCard as never} />); });
    await flush();
    // 편집 단계(준비 취소)에서 카드를 고른다
    const cardEl = host.querySelector<HTMLElement>(".scene-card")!;
    await act(async () => {
      cardEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    });
    await flush();
    const button = () => [...host.querySelectorAll<HTMLElement>("button")].find((b) => /Generate/.test(b.textContent || ""));
    expect(button()).toBeTruthy(); // 이 카드만 고르면 Generate 막대
    // 조용히 1초 → 준비 → 검사에서 멈춤
    fixture.hold = "probing";
    await act(async () => { vi.advanceTimersByTime(1100); });
    await flush();
    expect(phase()).toBe("probing");
    const b = button();
    expect(b).toBeTruthy(); // DOM 판이 그대로 보인다
    await act(async () => {
      b!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      b!.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    });
    await flush();
    expect(onGenerateCard).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("검사(probing) 중 DOM 카드의 문맥 메뉴는 캡처에서 막혀 카드 처리기에 닿지 않는다(안내 한 번)", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  fixture.hold = "probing";
  await show(cards3);
  await flush();
  expect(phase()).toBe("probing");
  const cardEl = host.querySelector<HTMLElement>(".scene-card")!;
  const reached = vi.fn();
  cardEl.addEventListener("contextmenu", reached);
  const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
  await act(async () => { cardEl.dispatchEvent(ev); });
  expect(ev.defaultPrevented).toBe(true);
  expect(reached).not.toHaveBeenCalled();
  expect(refusals()).toHaveLength(1);
});

it("미지원 노드를 지운 씬은 모드 단추로 다시 켤 수 있다 — 지금도 있으면 까닭만 알린다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const unsupported = { id: "cf", kind: probeKind, x: 0, y: 300, w: 200, h: 200 };
  await show([...cards3, unsupported]);
  await flush();
  expect(phase()).toBeNull();
  const button = () => host.querySelector<HTMLButtonElement>(".scene-gpu-mode")!;
  await act(async () => { button().click(); });
  await flush();
  expect(phase()).toBeNull();
  expect(notices.some((n) => n.includes("못 그리는 노드"))).toBe(true);
  await show(cards3); // 같은 씬에서 미지원 노드를 지웠다(씬 막음 기록만 남음)
  await flush();
  expect(phase()).toBeNull();
  await act(async () => { button().click(); });
  await flush();
  expect(phase()).toBe("gpu");
});

it("리스트 읽기 창의 항목은 그림과 같은 해석 — genId 없이 변형(genIds)만 있는 생성 카드도 결과물로 연다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  const g1 = { id: "g1", status: "done", prompt: "p", assets: [{ id: "a1", generation_id: "g1", type: "image", file_path: "/media/g1.png", thumbnail_path: null }] };
  fixture.data = { ...fixture.data, genData: { g1 }, genDataRef: { current: { g1 } } } as unknown as SceneGenDataApi;
  const onPreview = vi.fn();
  const gen = { id: "G", kind: "generation", x: 0, y: 0, w: 260, h: 260, genIds: ["g1"] };
  const list = { id: "L", kind: "list", x: 0, y: 400, w: 260, h: 200 };
  const scene = { ...(sceneOf([gen, list]) as object), edges: [{ id: "e1", from: "G", to: "L" }] };
  await act(async () => { root.render(<SceneBoard scene={scene as never} onChange={onChange} actionRef={actionRef as never} onPreview={onPreview} />); });
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { board().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 250 })); });
  expect(onPreview).toHaveBeenCalledTimes(1);
  expect(onPreview.mock.calls[0][0]).toMatchObject({ url: "/media/g1.png", genId: "g1" });
});

it("GPU 판이 그림을 그릴 수 없다고 알린 카드가 있으면 DOM 판으로 — 다른 씬의 늦은 알림은 무시, 모드 단추는 기록을 지우고 다시 검사한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { fixture.props!.onUndrawable!("b", "s2"); }); // 씬을 바꾸는 틈의 옛 씬 알림
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { fixture.props!.onUndrawable!("b", "s1"); });
  await flush();
  expect(phase()).toBeNull();
  const button = () => host.querySelector<HTMLButtonElement>(".scene-gpu-mode")!;
  // 카드 객체는 그대로(그림 자료만 바뀐 경우와 같다) — 단추로 다시 켜면 처음부터 검사해 GPU 판으로
  await act(async () => { button().click(); });
  await flush();
  expect(phase()).toBe("gpu");
  await act(async () => { fixture.props!.onUndrawable!("b", "s1"); }); // 그림이 그대로면 판이 또 알린다 → DOM
  await flush();
  expect(phase()).toBeNull();
  await show([cards3[0], cards3[2]]); // 그 카드를 지웠다
  await flush();
  await act(async () => { button().click(); });
  await flush();
  expect(phase()).toBe("gpu");
});

it("보기 모드에서 결과 되찾기(recoverCardGeneration)는 사용자 명령이라 거절한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  let ok = true;
  await act(async () => { ok = actionRef.current!.commitDocument({ type: "recoverCardGeneration", cardId: "a", generationId: "g1", createdAtById: {} } as never); });
  expect(ok).toBe(false);
  await flush();
  expect(onChange).not.toHaveBeenCalled();
});

it("보기 모드에서도 씬 수신(다른 창·비동기 결과)은 반영된다 — GPU 판의 그릴 모델이 따라온다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  expect(phase()).toBe("gpu");
  await show([...cards3, textCard("d", 900, 0)]);
  await flush();
  expect(host.querySelector(".scene-gpu-board")?.getAttribute("data-cards")).toBe("4");
  expect(phase()).toBe("gpu");
});

it("보기 모드에서 Esc·F(화면 맞춤)는 받는다 — 화면 맞춤은 카메라를 옮긴다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show(cards3);
  await flush();
  const before = host.querySelector<HTMLElement>(".scene-canvas")!.style.transform;
  await key("f");
  await flush();
  expect(host.querySelector<HTMLElement>(".scene-canvas")!.style.transform).not.toBe(before);
  expect(phase()).toBe("gpu");
});

it("카메라 출처 — 휠·화면 맞춤·한 단계 확대가 모두 알리고(화면 맞춤은 미끄러짐 시간과 함께), 받은 카메라 == 화면 transform", async () => {
  const { useSceneViewport } = await import("../src/lib/useSceneViewport");
  const calls: number[] = [];
  let api: ReturnType<typeof useSceneViewport> | null = null;
  function Harness() {
    const v = useSceneViewport({ sceneId: "s", camera: { z: 1, x: 0, y: 0 }, cullingEnabled: true });
    api = v;
    useEffect(() => v.cameraSource.subscribe((ms) => calls.push(ms)), [v.cameraSource]);
    return <div className="scene-board" ref={v.scrollRef}><div className="scene-canvas" ref={v.canvasRef} /></div>;
  }
  await act(async () => { root.render(<Harness />); });
  calls.length = 0;
  // 카메라가 그대로인 다시 그리기는 알리지 않는다 — 받는 쪽이 '조작 중'으로 셌다(11-11 리뷰)
  await act(async () => { root.render(<Harness />); });
  expect(calls).toEqual([]);
  await act(async () => { host.querySelector(".scene-board")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100, clientX: 10, clientY: 10 })); });
  expect(calls.at(-1)).toBe(0);
  const cam = api!.cameraSource.getSnapshot();
  expect(host.querySelector<HTMLElement>(".scene-canvas")!.style.transform).toBe(`translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`);
  await act(async () => { api!.frameRects([{ x: 0, y: 0, w: 100, h: 100 }], 1); });
  expect(calls).toContain(250);
  const n = calls.length;
  await act(async () => { api!.stepZoom(1); });
  expect(calls.length).toBeGreaterThan(n);
});

it.each([probeKind, "another-probe-kind" as SceneCard["kind"]])("미지원 노드 %s가 있는 씬은 보기 모드에 들어가지 않는다 — 단추에 까닭", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1");
  await show([...cards3, { id: "cf", kind, x: 0, y: 300, w: 200, h: 200 }]);
  await flush();
  expect(phase()).toBeNull();
  expect(host.querySelector(".scene-gpu-mode")?.textContent).toContain("미지원");
});


it("G0 표식만 켜고 GPU 표식은 끄면 기존 DOM 판 그대로", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush();
  expect(domCards()).toBe(3); expect(fixture.mounts).toBe(0);
  expect(window.__mvhubUnifiedProbe).toBeUndefined();
});

it("G0 산 카드와 숨김 집합을 함께 올리고 최신 굽기 확인 뒤에만 내린다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush(); expect(phase()).toBe("gpu"); expect(domCards()).toBe(0);
  await act(async () => fixture.props!.onHover("a")); await flush();
  expect(domCards()).toBe(1); expect([...fixture.props!.hiddenIds!]).toEqual(["a"]);
  expect(host.querySelector(".scene-card[data-id=a] .scene-resize")).not.toBeNull(); // 읽기 덧판에는 없는 편집 콜백
  await act(async () => fixture.props!.onHover(null)); await flush(); expect(domCards()).toBe(1);
  await act(async () => fixture.props!.onAtlasFrame!("s1", fixture.props!.model, () => true));
  expect(domCards()).toBe(0); expect(fixture.props!.hiddenIds!.size).toBe(0);
});

it("G0 첫 포인터 누름에 실제 글 카드가 붙고 이동을 한 번 시작한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3); await flush();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host.querySelector('.scene-card[data-id="a"]') ?? board() });
  const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1 });
  Object.defineProperty(down, "pointerId", { value: 7 });
  await act(async () => { board().dispatchEvent(down); });
  expect(domCards()).toBe(1);
  await act(async () => { board().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1 })); });
  expect(window.__mvhubUnifiedProbe).toMatchObject({ geometry: 1, duplicates: 0 });
  await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
  expect(host.querySelector('.scene-card[data-id="a"]')?.classList.contains("sel")).toBe(true);
  expect(refusals()).toEqual([]);
});

it("G0 표는 GPU로 그리며 hover로 올린 실제 DOM에서 첫 선택·칸 편집을 유지한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "table", kind: "table", x: 0, y: 0, w: 400, h: 300 }, textCard("a", 800, 0)]); await flush();
  expect(domCards()).toBe(0); expect(fixture.props!.model.cards.some(card => card.id === "table")).toBe(true);
  await act(async () => fixture.props!.onHover("table")); await flush();
  expect(phase()).toBe("gpu"); expect(host.querySelector('.scene-card-table')).not.toBeNull();
  expect(host.querySelector('.scene-card-table textarea, .scene-card-table .scene-table-cell')).not.toBeNull();
  expect(host.querySelector('.scene-card[data-id="a"]')).toBeNull();
  const cell = () => host.querySelector<HTMLElement>('.scene-table-cell')!;
  const pressCell = async () => {
    const down = new MouseEvent("pointerdown", { bubbles: true, button: 0, buttons: 1 });
    Object.defineProperty(down, "pointerId", { value: 9 });
    await act(async () => { cell().dispatchEvent(down); cell().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); });
    await act(async () => { cell().dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 })); });
  };
  await pressCell(); expect(cell().classList.contains("chosen")).toBe(false); // 첫 누름은 표만 선택
  await pressCell(); expect(cell().classList.contains("chosen")).toBe(true);
  await act(async () => { cell().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })); });
  expect(host.querySelector(".scene-table-edit")).not.toBeNull();
  expect(window.__mvhubUnifiedProbe?.duplicates).toBe(0);
});

it("G0 실제 생성 카드의 전달된 Generate 명령은 모의 생성 콜백을 한 번만 부른다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const onGenerateCard = vi.fn();
  const gen = { id: "g", kind: "generation", x: 0, y: 0, w: 260, h: 260 };
  await act(async () => root.render(<SceneBoard scene={sceneOf([gen])} onChange={onChange} onGenerateCard={onGenerateCard as never} />));
  await flush(); await key("a", { ctrlKey: true });
  const button = () => host.querySelector<HTMLElement>(".scene-cardgen-go")!;
  // jsdom은 배치가 없으므로 카드 내부의 실제 표적만 공급한다. 좌표 판정은 브라우저 실측으로 확인한다.
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => button() ?? board() });
  const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1 });
  Object.defineProperty(down, "pointerId", { value: 7 });
  await act(async () => { board().dispatchEvent(down); });
  expect(button()).not.toBeNull();
  await act(async () => {
    board().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0, buttons: 1 }));
    button().dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 30, clientY: 30 }));
    board().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: 30, clientY: 30 }));
  });
  expect(onGenerateCard).toHaveBeenCalledTimes(1);
  expect(window.__mvhubUnifiedProbe).toMatchObject({ forwarded: 1, duplicates: 0 });
  expect(refusals()).toEqual([]);
});


it("G0 400장 쓸기는 SceneBoard 렌더와 buildGpuScene(내부 appearanceKey 포함)을 다시 부르지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); saveGpuBoard(true);
  const cards = Array.from({ length: 400 }, (_, i) => ({ ...textCard(`cost-${i}`, (i % 20) * 260, Math.floor(i / 20) * 200), w: i % 3 === 2 ? 220 : 200, h: i % 3 === 2 ? 160 : 120, kind: i % 3 === 2 ? "list" : "text" }));
  await show(cards); await flush(); expect(phase()).toBe("gpu");
  await act(async () => fixture.props!.onAtlasFrame!("s1", fixture.props!.model, () => true));
  const renders = fixture.renders, builds = fixture.builds.mock.calls.length;
  const model = fixture.props!.model;
  for (let i = 0; i < 30; i++) {
    await act(async () => fixture.props!.onHover(`cost-${i}`)); await flush();
    expect(domCards()).toBe(1);
    expect(fixture.props!.hiddenIds).toEqual(new Set([`cost-${i}`]));
  }
  expect(fixture.renders - renders).toBe(0);
  expect(fixture.builds.mock.calls.length - builds).toBe(0);
  expect(fixture.props!.model).toBe(model);
  await act(async () => fixture.props!.onHover(null)); await flush(); expect(domCards()).toBe(0);
});


it("3차 실제 판의 40장 겹침도 지나감에 붙이기·부모 렌더·모델 재생성 0", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); saveGpuBoard(true);
  const cards = [{ ...textCard("back", 0, 0), w: 1000, h: 1000 },
    ...Array.from({ length: 40 }, (_, i) => ({ ...textCard(`pile-${i}`, 100 + i % 8 * 100, 100 + Math.floor(i / 8) * 100), w: 80, h: 80 }))];
  await show(cards); await flush();
  await act(async () => fixture.props!.onAtlasFrame!("s1", fixture.props!.model, () => true));
  const renders = fixture.renders, builds = fixture.builds.mock.calls.length;
  for (let i = 0; i < 5; i++) {
    await act(async () => fixture.props!.onHover("back")); await flush(); expect(domCards()).toBe(0);
    await act(async () => fixture.props!.onHover(null)); await flush();
  }
  expect(fixture.renders - renders).toBe(0); expect(fixture.builds.mock.calls.length - builds).toBe(0);
  expect(fixture.props!.unifiedStore!.getSnapshot().size).toBe(0);
});

it("U13 a table-only commit reuses graph maps and forwards one-card GPU work", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards: SceneCard[] = [
    { ...textCard("t", 0, 0), kind: "table", table: { rows: [36], cols: [100], cells: [["before"]] } },
    { ...textCard("s", 300, 0), kind: "set", setCfg: {} },
    { ...textCard("c", 600, 0), kind: "comfy", comfyCfg: { content: "{}", paramValues: {} } },
  ];
  const edges = [{ id: "sc", from: "s", to: "c", role: "set" as const }];
  await show(cards, "u13-table", { edges }); await flush(); await atlasReady();
  const graph = vi.mocked(buildEdgeGeometry).mock.calls.at(-1)![0], original = fixture.props!.model;
  fixture.builds.mockClear(); vi.mocked(parseComfyWorkflow).mockClear(); vi.mocked(buildBoardItem).mockClear();
  vi.mocked(buildEdgeGeometry).mockClear(); vi.mocked(flattenPath).mockClear();
  const changed = cards.map(card => card.id === "t" ? { ...card, table: { ...card.table!, cells: [["after"]] } } : card);
  await show(changed, "u13-table", { edges }); await flush();
  expect(buildEdgeGeometry).not.toHaveBeenCalled(); expect(flattenPath).not.toHaveBeenCalled();
  expect(fixture.builds).not.toHaveBeenCalled(); expect(parseComfyWorkflow).not.toHaveBeenCalled();
  expect(new Set(vi.mocked(buildBoardItem).mock.calls.map(([card]) => card.id))).toEqual(new Set(["t"]));
  expect(gpuScenePatch(fixture.props!.model)?.cards.map(card => card.id)).toEqual(["t"]);
  expect(fixture.props!.model.cards.find(card => card.id === "c")).toBe(original.cards.find(card => card.id === "c"));
  // A real graph content change must still invalidate the maps.
  await show(changed.map(card => card.id === "s" ? { ...card, setCfg: { folder: "synthetic" } } : card), "u13-table", { edges }); await flush();
  expect(vi.mocked(buildEdgeGeometry).mock.calls.at(-1)![0].inEdges).not.toBe(graph.inEdges);
});

it.each([false, true])("U18-5 real table typing preserves graph work and saved Undo/Redo (%s)", async unified => {
  if (unified) { localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); }
  // jsdom has no layout: the live table and hidden measurement must report the same 36px row.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches('.scene-card-table, .scene-tablenode') ? 36 : this.matches('.scene-card') ? 130 : 0;
  });
  const cards: SceneCard[] = [
    { ...textCard("t", 0, 0), kind: "table", table: { rows: [36], cols: [100], cells: [[""]] } },
    { ...textCard("s", 300, 0), kind: "set", setCfg: {} },
    { ...textCard("c", 600, 0), kind: "comfy", comfyCfg: { content: "{}", paramValues: {} } },
  ];
  const edges = [{ id: "sc", from: "s", to: "c", role: "set" as const }];
  await show(cards, "u18-5-table", { edges }); await flush();
  if (unified) { await atlasReady(); await act(async () => fixture.props!.onHover("t")); await flush(); }
  const cell = host.querySelector<HTMLElement>('.scene-card[data-id="t"] .scene-table-cell')!;
  await bodyEvent(cell, "dblclick", { detail: 2 }); await flush();
  const area = host.querySelector<HTMLTextAreaElement>(".scene-table-edit")!;
  expect(area).not.toBeNull();
  const renders: number[] = [];
  for (const text of ["가", "가나", "가나다"]) {
    vi.mocked(buildEdgeGeometry).mockClear(); vi.mocked(flattenPath).mockClear();
    vi.mocked(driveTextParams).mockClear(); vi.mocked(buildBoardItem).mockClear();
    const before = fixture.renders;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(); renders.push(fixture.renders - before);
    expect(area.value).toBe(text);
    expect(driveTextParams).not.toHaveBeenCalled();
    if (unified) {
      expect(buildEdgeGeometry).not.toHaveBeenCalled(); expect(flattenPath).not.toHaveBeenCalled();
      expect(vi.mocked(buildBoardItem).mock.calls.every(([card]) => card.id === "t")).toBe(true);
    }
  }
  // State commit plus GPU measurement completion; no extra size-invalidating render cascade.
  expect(renders.every(count => count > 0 && count <= (unified ? 3 : 2))).toBe(true);
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await act(async () => area.blur()); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "t").table.cells[0][0]).toBe("가나다");
  await key("z", { ctrlKey: true }); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "t").table.cells[0][0]).toBe("");
  await key("z", { ctrlKey: true, shiftKey: true }); await flush();
  expect(onChange.mock.calls.at(-1)![0].cards.find((card: SceneCard) => card.id === "t").table.cells[0][0]).toBe("가나다");
});

it("U18-5 changed table measurement still updates GPU height, legacy edge and group geometry", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  let height = 36;
  const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const box = rect.call(this);
    return this.matches(".scene-table-row") ? { ...box, height, bottom: height } : box;
  });
  const cards: SceneCard[] = [
    { ...textCard("t", 0, 0), kind: "table", table: { rows: [36], cols: [100], cells: [["before"]] } },
    textCard("b", 600, 0),
  ];
  // Existing documents may contain a legacy table edge; keep its geometry too.
  const edges = [{ id: "tb", from: "t", to: "b" }], groups = [{ id: "g", name: "group", cardIds: ["t"] }];
  await show(cards, "u18-5-size", { edges, groups }); await flush(); await atlasReady();
  const before = vi.mocked(buildEdgeGeometry).mock.results.at(-1)!.value;
  const groupHeight = fixture.props!.geometry!.groups.get("g")!.h;
  height = 96;
  await show(cards.map(card => card.id === "t" ? { ...card, table: { ...card.table!, cells: [["wrapped"]] } } : card), "u18-5-size", { edges, groups }); await flush();
  const after = vi.mocked(buildEdgeGeometry).mock.results.at(-1)!.value;
  expect(after.edges[0].y1 - before.edges[0].y1).toBe(30);
  expect(fixture.props!.model.cards.find(card => card.id === "t")!.h).toBe(96);
  expect(fixture.props!.geometry!.groups.get("g")!.h - groupHeight).toBe(60);
  expect(onChange).not.toHaveBeenCalled();
});

it.each([false, true])("U14 content-only commits preserve minimap geometry in both boards (%s)", async unified => {
  if (unified) { localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1"); }
  const minimap = vi.spyOn(minimapModule, "SceneMinimap");
  const cards: SceneCard[] = [
    { ...textCard("t", 0, 0), kind: "table", table: { rows: [36], cols: [100], cells: [["before"]] } },
    textCard("text", 400, 0),
  ];
  const groups = [{ id: "g", name: "synthetic", cardIds: ["t", "text"] }];
  await show(cards, "u14", { groups }); await flush();
  if (unified) { await atlasReady(); await flush(); }
  const before = minimap.mock.calls.at(-1)![0];
  await show(cards, "u14", { groups }); await flush();
  expect(minimap.mock.calls.at(-1)![0].boxes).toBe(before.boxes);
  const next = cards.map(c => c.id === "t" ? { ...c, table: { ...c.table!, cells: [["new"]] } } : c);
  await show(next, "u14", { groups }); await flush();
  const after = minimap.mock.calls.at(-1)![0];
  expect(after.boxes).toBe(before.boxes); expect(after.groups).toBe(before.groups); expect(after.bounds).toBe(before.bounds);
  const resize = next.map(c => c.id === "t" ? { ...c, table: { ...c.table!, cols: [240] } } : c);
  await show(resize, "u14", { groups }); await flush();
  const resized = minimap.mock.calls.at(-1)![0];
  expect(resized.boxes[0].w).toBeGreaterThan(after.boxes[0].w);
  expect(resized.boxes[1]).toBe(after.boxes[1]);
});


it.each(["drop", "Escape", "middle-Escape"])("U21: hovered single-card 30 moves, %s and Undo/Redo match DOM", async ending => {
  const results: unknown[] = [];
  let clock = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  for (const gpu of [false, true]) {
    clock = 1000;
    localStorage.setItem("mvhub.canvas.unifiedBoard", gpu ? "1" : "0");
    await show(cards3, "u21-warm", {
      edges: [{ id: "ab", from: "a", to: "b" }], groups: [{ id: "g", name: "g", cardIds: ["a", "b"] }],
    }); await flush();
    if (gpu) {
      await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
      await act(async () => fixture.props!.onHover("a")); await flush();
    }
    const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
    expect(target).not.toBeNull();
    await bodyEvent(target, "pointerdown"); await flush(); expect(target.isConnected).toBe(true);
    onChange.mockClear(); fixture.moveWrites.mockClear();
    await bodyEvent(target, "mousedown"); await flush();
    if (gpu) {
      expect(target.isConnected).toBe(true); expect(window.__mvhubUnifiedProbe?.gpuBody).toBe(1);
      expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
      await bodyEvent(window, "mousemove", { clientX: 32, clientY: 31 }); await flush();
      expect(target.isConnected).toBe(true); expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
    }
    let renders = 0;
    for (let step = 1; step <= 30; step++) {
      clock += 16; // 같은 입력 속도로 그룹 이탈을 비교한다. 시험 실행 시간이 속도가 되면 안 된다.
      await bodyEvent(window, "mousemove", { clientX: 30 + step * 4, clientY: 30 + step * 2 }); await flush();
      expect(onChange).not.toHaveBeenCalled();
      if (gpu) {
        expect(target.isConnected).toBe(false);
        expect(fixture.moveWrites).not.toHaveBeenCalled();
        if (step === 1) renders = fixture.renders; else expect(fixture.renders).toBe(renders);
      }
    }
    if (ending === "middle-Escape") {
      await key("F13"); await flush(); // Materialize the displayed position before an intervening edit.
      await act(async () => { actionRef.current!.commitDocument({ type: "setNodeColor", cardId: "a", color: "red" } as never); });
      await flush(); expect(onChange).toHaveBeenCalledTimes(1);
    }
    const lastDisplay = gpu ? fixture.props!.moveDrawing!.getSnapshot() : null;
    fixture.moveReads.mockClear();
    if (ending !== "drop") await key("Escape");
    else await bodyEvent(window, "mouseup", { clientX: 150, clientY: 90, buttons: 0 });
    await flush();
    if (gpu && ending === "drop") {
      expect(fixture.moveReads).toHaveBeenCalled();
      expect(fixture.moveReads.mock.calls.every(([display]) => display === lastDisplay)).toBe(true);
    }
    if (ending === "drop") { expect(onChange).toHaveBeenCalledTimes(1); if (gpu) expect(fixture.moveWrites).toHaveBeenCalledTimes(1); }
    const saved = [...onChange.mock.calls];
    const selected = actionRef.current!.selection();
    await key("z", { ctrlKey: true }); await flush();
    const undone = onChange.mock.calls.at(-1)?.[0];
    await key("z", { ctrlKey: true, shiftKey: true }); await flush();
    results.push({ saved, selected, undone, redone: onChange.mock.calls.at(-1)?.[0] });
    if (!gpu) { act(() => root.unmount()); root = createRoot(host); onChange.mockClear(); }
  }
  expect(results[1]).toEqual(results[0]);
});

it.each(["lock", "remote", "composition", "off", "scene"])("U21b: %s before the first movement preserves the held contract", async change => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u21b-arm"); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown"); await flush();
  expect(target.isConnected).toBe(true); expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
  if (change === "lock") await show(cards3, "u21b-arm", { groups: [{ id: "lock", name: "locked", cardIds: ["a"], locked: true }] });
  if (change === "remote") await show(cards3.map(card => card.id === "a" ? { ...card, text: "remote" } : card), "u21b-arm");
  if (change === "composition") await act(async () => target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  if (change === "off") await act(async () => saveGpuBoard(false));
  if (change === "scene") await show([textCard("next", 900, 0)], "next");
  await flush();
  if (change === "remote") await atlasReady();
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  if (change === "remote") {
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].cards[0]).toMatchObject({ text: "remote", x: 110, y: 66 });
  } else expect(onChange).not.toHaveBeenCalled();
  if (change === "composition") expect(target.isConnected).toBe(true);
});

it.each(["content", "size", "edge", "group", "position"])("U21b: projection reuse rejects a concurrent %s change", async change => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const edge = { id: "ab", from: "a", to: "b" };
  await show(cards3, "u21b-geometry", { edges: [edge] }); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const previous = fixture.props!.moveDrawing!.getSnapshot()!;
  const cards = cards3.map(card => card.id !== "b" ? card : { ...card,
    ...(change === "content" ? { text: "new content" } : change === "size" ? { w: 400 } : change === "position" ? { x: 800 } : {}) });
  await show(cards, "u21b-geometry", {
    edges: change === "edge" ? [{ ...edge, to: "c" }] : [edge],
    groups: change === "group" ? [{ id: "new", name: "new", cardIds: ["b", "c"] }] : [],
  }); await flush();
  const next = fixture.props!.moveDrawing!.getSnapshot()!;
  expect(next).not.toBeNull(); expect(next).not.toBe(previous);
  if (change === "group") expect(next.geometry.groups.has("new")).toBe(true);
  if (change === "position") expect(next.positions.get("b")!.x).toBe(800);
  if (change === "size") expect(next.boxes.find(box => box.id === "b")!.w).not.toBe(previous.boxes.find(box => box.id === "b")!.w);
  if (change === "edge") expect(next.lines).not.toEqual(previous.lines);
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("U21c: claiming hovered text reuses the start rectangle without rendering or publishing", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u21c-press"); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  const renders = fixture.renders, notified = vi.fn();
  const off = fixture.props!.moveDrawing!.subscribe(notified);
  await bodyEvent(target, "pointerdown");
  expect(fixture.renders).toBe(renders); expect(notified).not.toHaveBeenCalled();
  const read = vi.spyOn(board(), "getBoundingClientRect");
  read.mockClear();
  await bodyEvent(target, "mousedown"); await flush();
  expect(fixture.renders).toBe(renders); expect(notified).not.toHaveBeenCalled();
  // One hit check and one rectangle shared by the gesture origin and viewport cache.
  expect(read).toHaveBeenCalledTimes(2);
  read.mockClear();
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  expect(read).toHaveBeenCalledTimes(1); // Existing first-move protection check; no deferred duplicate read.
  expect(fixture.props!.positions!.get("a")).toEqual({ x: 110, y: 66 });
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1); off();
});

it("U21d: first movement batches DOM handoff and reuses the projection across a state render", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const extra = { edges: [{ id: "ab", from: "a", to: "b" }], groups: [] };
  await show(cards3, "u21d-first", extra); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  vi.mocked(buildEdgeGeometry).mockClear();
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 });
  await act(async () => {
    const due = [...frames.values()]; frames.clear(); due.forEach(callback => callback(0));
    // GPU masking and DOM removal commit together, without a nested synchronous React commit.
    expect.soft(target.isConnected).toBe(true);
  });
  await flush(); expect(target.isConnected).toBe(false);
  expect(vi.mocked(buildEdgeGeometry).mock.calls.filter(([input]) => input.cardsById.get("a")?.x === 110)).toHaveLength(1);
  const display = fixture.props!.moveDrawing!.getSnapshot()!;
  await show(cards3, "u21d-first", extra); await flush();
  expect(fixture.props!.moveDrawing!.getSnapshot()).toBe(display);
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(onChange).toHaveBeenCalledTimes(1);
});


it.each([false, true])("U21f: drop reuses the last positions and boxes without another full projection (return=%s)", async returning => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u21f-drop"); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 100, clientY: 80 }); await flush();
  if (returning) { await bodyEvent(window, "mousemove", { clientX: 30, clientY: 30 }); await flush(); }
  const display = fixture.props!.moveDrawing!.getSnapshot()!, boxes = fixture.moveBoxes!.getSnapshot();
  onChange.mockClear();
  await bodyEvent(window, "mouseup", { clientX: returning ? 30 : 100, clientY: returning ? 30 : 80, buttons: 0 }); await flush();
  expect(fixture.props!.moveDrawing!.getSnapshot()).toBeNull();
  expect(fixture.props!.positions).toBe(display.positions);
  expect(fixture.boxes).toBe(boxes);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(fixture.props!.positions!.get("a")!.x).toBe(onChange.mock.calls[0][0].cards[0].x);
});


it("U21f: an unchanged received array during drag does not materialize or double the preview offset", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(cards3, "u21f-active"); await flush(); await atlasReady();
  await act(async () => fixture.props!.onHover("a")); await flush();
  const target = host.querySelector<HTMLElement>('[data-id="a"] .scene-textview-inline')!;
  await bodyEvent(target, "pointerdown"); await bodyEvent(target, "mousedown");
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const first = fixture.props!.moveDrawing!.getSnapshot()!.positions.get("a")!;
  await show([...cards3], "u21f-active"); await flush();
  expect(fixture.props!.moveDrawing!.getSnapshot()!.positions.get("a")).toEqual(first);
  await bodyEvent(window, "mousemove", { clientX: 80, clientY: 60 }); await flush();
  const last = fixture.props!.moveDrawing!.getSnapshot()!.positions.get("a")!;
  expect(last).toEqual(first);
  expect(onChange).not.toHaveBeenCalled();
  await bodyEvent(window, "mouseup", { clientX: 80, clientY: 60, buttons: 0 }); await flush();
  expect(fixture.props!.positions!.get("a")).toEqual(last);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("400장 판의 반복 위치 검색은 포트를 다시 만들지 않는다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show(Array.from({ length: 400 }, (_, i) => textCard("c" + i, i * 300, 0))); await flush(); await atlasReady();
  vi.mocked(unifiedPorts).mockClear();
  for (let i = 0; i < 20; i++) {
    expect(fixture.hit!(88, 32.5)).toMatchObject({ id: "c0", part: "out" });
    expect(fixture.hit!(30, 30)).toMatchObject({ id: "c0", part: "card" });
  }
  expect(vi.mocked(unifiedPorts).mock.calls.length).toBe(0);
});

// Jay 2026-12-18: GPU 판의 SET 카드는 읽기 그림이라 폴더 끌어 놓기가 안 들어갔다 — 판이 손가락 아래 SET 에 넣는다.
it.each([DRAG_TYPES.folder, DRAG_TYPES.assetFolder])("GPU 판에서 폴더(%s)를 SET 위에 놓으면 그 SET 에 들어가고, 다른 곳은 받지 않는다", async type => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await show([{ id: "set", kind: "set", x: 0, y: 0, w: 152, h: 130, setCfg: {} }, textCard("t", 300, 0),
    { id: "set2", kind: "set", x: 600, y: 0, w: 152, h: 130, setCfg: {} }], "gpu-set-drop"); await flush(); await atlasReady();
  expect(phase()).toBe("gpu");
  expect(host.querySelector('.scene-card[data-id="set"] .scene-setnode-folder')).toBeNull(); // 편집 형태가 아니라 GPU 그림
  expect(fixture.hit!(30, 30)?.id).toBe("set"); expect(fixture.hit!(180, 30)?.id).toBe("t");
  expect(fixture.hit!(330, 30)?.id).toBe("set2"); expect(fixture.hit!(900, 500)).toBeNull();
  const folder = { projectId: "p1", projectName: "Proj", path: "shots/a" };
  const drag = async (name: string, clientX: number, clientY: number) => {
    const dataTransfer = { types: [type], files: [], items: [], dropEffect: "", getData: (t: string) => t === type ? encodeSceneFolderDrag(folder) : "" };
    const event = Object.assign(new MouseEvent(name, { bubbles: true, cancelable: true, clientX, clientY }), { dataTransfer });
    await act(async () => { board().dispatchEvent(event); });
    return { prevented: event.defaultPrevented, effect: dataTransfer.dropEffect };
  };
  // SET 아닌 카드·빈 곳: 받지 않고 저장도 없다
  expect(await drag("dragover", 180, 30)).toEqual({ prevented: true, effect: "none" });
  await drag("drop", 180, 30); await drag("drop", 900, 500); await flush();
  expect(onChange).not.toHaveBeenCalled();
  // SET 위: 받는 커서, 놓으면 SET 폴더 저장
  expect(await drag("dragover", 30, 30)).toEqual({ prevented: true, effect: "copy" });
  await drag("drop", 30, 30); await flush();
  expect(onChange).toHaveBeenCalled();
  const saved = onChange.mock.calls.at(-1)![0].cards as SceneCard[];
  expect(saved.find(card => card.id === "set")?.setCfg?.folder).toEqual(folder);
  expect(saved.find(card => card.id === "set2")?.setCfg?.folder).toBeUndefined(); // 손가락 아래 SET 하나만
  expect(saved.find(card => card.id === "t")).not.toHaveProperty("setCfg");
  await drag("drop", 330, 30); await flush(); // 두 번째 SET 위 — 늘 첫 SET 을 고르는 구현이면 여기서 틀린다
  expect((onChange.mock.calls.at(-1)![0].cards as SceneCard[]).find(card => card.id === "set2")?.setCfg?.folder).toEqual(folder);
});

const listGeneration = (id: string) => ({
  id, prompt: id, status: "done", assets: [1, 2].map(n => ({ type: "image", file_path: "/media/" + id + n + ".png" })),
});

it("리스트 @ 버튼 한 번으로 프롬프트에 고른 파일을 리스트 순서대로 넣는다", async () => {
  const data = { a: listGeneration("a"), b: listGeneration("b") };
  fixture.data = { ...fixture.data, genData: data, genDataRef: { current: data } } as unknown as SceneGenDataApi;
  vi.spyOn(api, "getGeneration").mockImplementation(async id => listGeneration(id) as never);
  const prompt = await mountPrompt({ expanded: false });
  const received = vi.fn();
  window.addEventListener("ch:add-reference", received);
  try {
    await show([
      { id: "A", kind: "generation", genId: "a", x: 0, y: 0 },
      { id: "B", kind: "generation", genId: "b", x: 0, y: 300, selected_output: { generation_id: "b", file_path: "/media/b2.png" } },
      { id: "L", kind: "list", x: 400, y: 0 },
    ], "batch", { edges: [{ id: "a", from: "A", to: "L", order: 2 }, { id: "b", from: "B", to: "L", order: 1 }] });
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="모든 생성물을 레퍼런스로 사용"]')!.click());
    await settle();
    const refs = [...prompt.container.querySelectorAll<HTMLElement>(".inline-ref")].map(el => JSON.parse(el.dataset.ref!).file_path);
    expect.soft(refs).toEqual(["/media/b2.png", "/media/a1.png"]);
    expect(received).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("ch:add-reference", received);
    prompt.dispose();
  }
});

it("대표 결과 삭제만으로 선택 카드·생성 입력·텍스트·View와 GPU가 남은 한 장으로 바뀐다", async () => {
  const data = { first: listGeneration("first"), next: listGeneration("next") };
  fixture.data = { ...fixture.data, genData: data, genDataRef: { current: data } } as unknown as SceneGenDataApi;
  const binding = vi.fn();
  const scene: Scene = { ...(sceneOf([
    { id: "G", kind: "generation", genId: "first", genIds: ["first", "next"], x: 0, y: 0 },
    { id: "L", kind: "list", listSplit: ["G"], listHidden: ["next"], x: 300, y: 0 },
    { id: "out", kind: "generation", refs: [], x: 600, y: 0 },
    { id: "other", kind: "generation", refs: [], x: 600, y: 300 },
    { id: "view", kind: "view", x: 900, y: 0 },
    { ...textCard("text", 900, 300), text: "@image1" },
  ]) as Scene), edges: [{ id: "in", from: "G", to: "L" }, ...["out", "other", "view", "text"].map(to => ({ id: to, from: "L", to }))] };
  const render = async () => {
    await act(async () => root.render(<SceneBoard scene={scene} onChange={onChange} onBindingChange={binding} />));
    await flush();
  };
  await render();
  await bodyEvent(host.querySelector<HTMLElement>('.scene-card[data-id="out"]')!, "mousedown");
  await bodyEvent(window, "mouseup"); await flush();
  expect(binding.mock.calls.at(-1)?.[0]?.refs[0].file_path).toBe("/media/first1.png");
  // 조회 자료는 유지하고 삭제 집합과 명령용 미러만 바꿔 의존성 누락을 잡는다.
  const missingIds = new Set(["first"]);
  fixture.data.genDataRef.current = { ...fixture.data.genData, [missingGenerationIds]: missingIds };
  fixture.data = { ...fixture.data, missingIds };
  await render();
  expect.soft(binding.mock.calls.at(-1)?.[0]?.refs[0].file_path).toBe("/media/next1.png");
  const saved = onChange.mock.calls.at(-1)![0].cards as SceneCard[];
  const byId = new Map(saved.map(c => [c.id, c]));
  for (const id of ["out", "other"]) {
    const input = collectSceneGenerationCardInput(id, byId, resolvePortEdges(byId, scene.edges!));
    expect.soft(input?.refs.map(ref => ref.file_path)).toEqual(["/media/next1.png"]);
  }
  for (const selector of [".scene-inlinetok img", ".scene-viewseq img"])
    expect.soft(host.querySelector(selector)?.getAttribute("src")).toContain("next1");
  await act(async () => saveGpuBoard(true)); await flush(); await atlasReady();
  for (const id of ["view", "text", "L"]) {
    const sources = fixture.props!.model.requests.find(r => r.id === id)!.sources.join();
    expect.soft(sources).toContain("next1");
    expect.soft(sources).not.toContain("first1");
  }
  await act(async () => fixture.props!.onHover("text"));
  expect(host.querySelector(".scene-gpu-overlay .scene-inlinetok img")?.getAttribute("src")).toContain("next1");
});

it.each(["text", "generation"])("좌표만 역전하면 GPU View의 첫 입력을 바꾼다 %s", async kind => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const ids = ["first", "second"];
  const data = Object.fromEntries(ids.map(id => [id, { id, prompt: id, status: "done", assets: [{ type: "image", file_path: "/media/" + id + ".png" }] }]));
  fixture.data = { ...fixture.data, genData: data, genDataRef: { current: data } } as unknown as SceneGenDataApi;
  const cards = [...ids.map((id, i) => ({ ...textCard(id, 0, i * 300), kind, ...(kind === "generation" ? { genId: id } : {}) })), { ...textCard("view", 600, 0), kind: "view" }];
  const edges = ids.map(from => ({ id: from, from, to: "view" }));
  const display = () => {
    const request = fixture.props!.model.requests.find(r => r.id === "view")!;
    if (kind === "generation") return request.sources.join();
    const painted = recorder();
    request.draw(painted.g as CanvasRenderingContext2D, () => null);
    return painted.texts().join(" ");
  };
  await show(cards, "order", { edges }); await flush(); await atlasReady();
  expect(display()).toContain("first");
  fixture.builds.mockClear(); vi.mocked(buildBoardItem).mockClear();
  const move = async (y: number) => {
    await show(cards.map(c => c.id === "first" ? { ...c, y } : c), "order", { edges }); await flush();
  };
  await move(30);
  expect(buildBoardItem).not.toHaveBeenCalled();
  await move(500);
  expect(fixture.builds).not.toHaveBeenCalled();
  if (kind === "generation") expect(display()).toContain("second");
  else expect(display()).toMatch(/second.*first/);
});

it("길이 미지원 오류는 View에서 저장을 막고 지원 응답만 저장한다", async () => {
  const g = { id: "g", status: "done", prompt: "g", assets: [{ type: "image", file_path: "/media/g.png" }] };
  fixture.data = { ...fixture.data, genData: { g }, genDataRef: { current: { g } } } as unknown as SceneGenDataApi;
  const merge = vi.spyOn(api, "mergeVideos")
    .mockRejectedValueOnce(Object.assign(new Error(), { name: "MergeTimingUnsupportedError" }))
    .mockResolvedValueOnce(new Blob(["ok"]));
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(noop);
  const create = vi.fn(() => "blob:merged");
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = noop; });
  await show([{ id: "a", kind: "generation", genId: "g", x: 0, y: 0, refs: [] },
    { id: "v", kind: "view", x: 300, y: 0, viewTiming: { total: 5 } }], "merge", { edges: [{ id: "e", from: "a", to: "v" }] });
  await flush();
  await act(async () => host.querySelector<HTMLButtonElement>(".scene-view-play")!.click());
  const download = () => act(async () => host.querySelector<HTMLButtonElement>(".vtl-dl")!.click());
  await download();
  expect(merge).toHaveBeenCalledWith(["/media/g.png"], "timeline", { durs: [3], total: 5, loop: false });
  expect(notices.join()).toContain("업데이트");
  expect(create).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
  await download();
  expect(create).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledTimes(1);
});

const referenceCard = (id: string) => ({ ...textCard(id, 0, 0), kind: "reference",
  refs: [{ type: "image", file_path: "/media/" + id + ".png", name: id }] });

it("Masonry 비율이 여러 프레임에 걸쳐 도착해도 같은 준비 차례에 GPU 판을 유지한다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  fixture.hold = "preparing"; fixture.holdMeasurements = true;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(0);
  const cards = [referenceCard("ratioA"), referenceCard("ratioB")];
  await act(async () => root.render(<SceneBoard scene={sceneOf(cards, "ratios")} cardShape="masonry" onChange={onChange} />));
  await flush();
  expect(fixture.mounts).toBe(0);
  const finish = async (h: number) => {
    const m = fixture.measurement!;
    expect(m.items.length).toBeGreaterThan(0);
    await act(async () => m.onMeasured(m.sceneId, m.items.map(i => ({ id: i.id, sig: i.sig, h, w: 152 })), true));
    await flush();
  };
  await finish(130);
  expect(fixture.mounts).toBe(1);
  const token = fixture.props!.token;
  for (const [index, card] of cards.entries()) {
    await act(async () => fixture.props!.onImageSize!(card.id, { w: 300, h: 150 + index * 40 }));
    await flush();
    expect(fixture.unmounts).toBe(0);
    expect(fixture.props!.measurementsPending).toBe(true);
    await finish(200 + index);
    expect(fixture.props!.model.cards.find(c => c.id === card.id)?.h).toBe(200 + index);
    expect(fixture.props!.token).toBe(token);
    expect(fixture.props!.measurementsPending).toBe(false);
  }
  expect(fixture.mounts).toBe(1);
  fixture.hold = "probing";
  await act(async () => fixture.props!.dispatch({ type: "prepared", token }));
  expect(fixture.props!.phase).toBe("probing");
  await act(async () => fixture.props!.dispatch({ type: "failure", reason: "memory" }));
  await flush();
  expect(fixture.unmounts).toBe(1);
});

it.each(["캔버스를 오가도", "카드를 지웠다 되돌려도"])("%s 레퍼런스·제목 카드는 잰 크기를 되찾는다(기본 높이로 남지 않는다)", async path => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const size = (h: number, head: number) => function (this: HTMLElement) {
    return this.matches(".scene-card-head") ? head : this.matches(".scene-card") ? h : 0;
  };
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(size(67, 41));
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(size(152, 93));
  const many = referenceCard("many");
  const cards = [referenceCard("one"), { ...many, x: 300, refs: [...many.refs, ...many.refs] },
    { ...referenceCard("video"), x: 600, refs: [{ type: "video", file_path: "/media/v.mp4", name: "v" }] },
    { id: "title", kind: "head", x: 900, y: 0, text: "제목" }];
  const other = [textCard("other", 0, 0)];
  const sizes = () => Object.fromEntries(fixture.props!.model.cards.map(c => [c.id, [c.w, c.h]]));
  await show(cards, "a"); await flush();
  expect(phase()).toBe("gpu");
  const first = sizes();
  expect(first).toMatchObject({ one: [152, 67], many: [152, 67], video: [152, 67], title: [93, 41] });
  if (path === "캔버스를 오가도") await show(other, "b");
  else await show(other, "a");
  await flush();
  await show(cards, "a"); await flush();
  expect(sizes()).toEqual(first);
});

it("그림 크기 알림은 최신 카드만 직접 찾아 삭제·교체·이전 캔버스 알림을 버린다", async () => {
  localStorage.setItem("mvhub.canvas.gpuBoard", "1"); localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  fixture.hold = "preparing";
  const cards = Array.from({ length: 150 }, (_, i) => textCard("card" + i, i * 180, 0));
  const ref = referenceCard("late-ratio");
  const render = async (items: object[], scene: string) => {
    await act(async () => root.render(<SceneBoard scene={sceneOf(items, scene)} cardShape="masonry" onChange={onChange} />));
    await flush();
  };
  await render([...cards, ref], "old");
  const notify = fixture.props!.onImageSize!;
  const find = vi.spyOn(Array.prototype, "find");
  for (const card of cards) notify(card.id, { w: 300, h: 100 });
  const calls = find.mock.calls.length;
  find.mockRestore();
  expect(calls).toBe(0);
  await render(cards, "old");
  const ignore = async () => {
    const count = fixture.renders;
    await act(async () => notify(ref.id, { w: 510, h: 250 }));
    await flush();
    expect(fixture.renders).toBe(count);
  };
  await ignore();
  await render([{ ...ref, refs: [...ref.refs, ...ref.refs] }], "old"); await ignore();
  await render([ref], "new"); await ignore();
});
