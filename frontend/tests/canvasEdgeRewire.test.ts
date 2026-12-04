// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import type { Scene, SceneCard, SceneEdge } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));

// 연결선 다시 잇기(Jay 2026-12-04) — 옛 선 빼기 + connectCards 규칙을 한 명령(되돌리기 한 번)으로.
const gen = (id: string): SceneCard => ({ id, kind: "generation", x: 0, y: 0, status: "empty", refs: [], genId: null } as SceneCard);
const card = (id: string, kind: SceneCard["kind"]): SceneCard => ({ id, kind, x: 0, y: 0, ...(kind === "text" ? { text: "" } : {}) } as SceneCard);
const cards = [gen("g1"), gen("g2"), card("t", "text"), card("L1", "list"), card("L2", "list"), card("R", "render")];
const run = (edges: SceneEdge[], command: { edgeId: string; from: string; to: string }) =>
  applyCanvasEdit({ cards, edges, groups: [] }, { type: "reconnectEdge", ...command }, {});
const pairs = (edges: SceneEdge[]) => edges.map(edge => `${edge.from}>${edge.to}`);

describe("reconnectEdge", () => {
  it("받는 쪽 끝을 다른 노드로 옮기면 옛 선이 빠지고 새 선 하나가 생긴다", () => {
    const edit = run([{ id: "e1", from: "g1", to: "L1" }], { edgeId: "e1", from: "g1", to: "L2" })!;
    expect(edit.policy).toBe("user");
    expect(pairs(edit.snapshot.edges)).toEqual(["g1>L2"]);
    expect(edit.snapshot.edges[0].id).not.toBe("e1");
  });
  it("보내는 쪽 끝을 옮기면 받는 쪽은 그대로 두고 보내는 노드만 바뀐다", () => {
    const edit = run([{ id: "e1", from: "g1", to: "L1" }], { edgeId: "e1", from: "g2", to: "L1" })!;
    expect(pairs(edit.snapshot.edges)).toEqual(["g2>L1"]);
  });
  it("이을 수 없는 노드면 아무것도 바꾸지 않는다(선이 사라지지 않음)", () => {
    expect(run([{ id: "e1", from: "t", to: "L1" }], { edgeId: "e1", from: "t", to: "R" })).toBeNull();
  });
  it("같은 두 노드 사이 선이 이미 있으면 옮긴 선은 그 선과 합쳐진다", () => {
    const edit = run([{ id: "e1", from: "g1", to: "L1" }, { id: "e2", from: "g1", to: "L2" }], { edgeId: "e1", from: "g1", to: "L2" })!;
    expect(edit.snapshot.edges.map(edge => edge.id)).toEqual(["e2"]);
  });
  it("제자리에 놓거나 없는 선이면 아무 일 없음", () => {
    const edges = [{ id: "e1", from: "g1", to: "L1" }];
    expect(run(edges, { edgeId: "e1", from: "g1", to: "L1" })).toBeNull();
    expect(run(edges, { edgeId: "nope", from: "g1", to: "L2" })).toBeNull();
  });
  it("리스트로 옮긴 선은 그 리스트의 끝 순서로 들어간다(새로 이을 때와 같음)", () => {
    const edit = run([{ id: "e3", from: "t", to: "L2" }, { id: "e1", from: "g1", to: "L1" }, { id: "e2", from: "g2", to: "L1" }],
      { edgeId: "e3", from: "t", to: "L1" })!;
    expect(pairs(edit.snapshot.edges.filter(edge => edge.to === "L1"))).toEqual(["g1>L1", "g2>L1", "t>L1"]);
  });
});

// 화면 — 캔버스 보드에서 선을 잡아 끄는 흐름(확대 100%·이동 0 이라 화면 좌표 = 캔버스 좌표).
describe("캔버스 연결선 잡아 옮기기", () => {
  let host: HTMLDivElement, root: Root, frames: FrameRequestCallback[];
  const changed = vi.fn();
  const board: Scene = { id: "rw", name: "캔버스", created_at: 1, groups: [],
    cards: [{ id: "g1", kind: "generation", x: 100, y: 120 }, { id: "g2", kind: "generation", x: 100, y: 420 },
      { id: "L1", kind: "list", x: 600, y: 120 }, { id: "L2", kind: "list", x: 600, y: 420 }],
    edges: [{ id: "e1", from: "g1", to: "L1" }] };
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("격리 시험 네트워크 금지"))));
    vi.stubGlobal("WebSocket", class { constructor() { throw new Error("격리 시험 소켓 금지"); } });
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => {}; });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const positioned = this.matches(".scene-card");
      const x = positioned ? parseFloat(this.style.left) || 0 : 0, y = positioned ? parseFloat(this.style.top) || 0 : 0;
      const width = positioned ? parseFloat(this.style.width) || 180 : 1000, height = positioned ? parseFloat(this.style.height) || 150 : 700;
      return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) };
    });
    localStorage.clear(); sessionStorage.clear(); changed.mockClear();
    fixture.data = { genData: {}, genDataRef: { current: {} }, setGenData: () => {}, missingIds: new Set(), disabledIds: new Set(), refParents: {},
      colors: { begin: () => null, end: () => {}, currentIds: () => [] } } as unknown as SceneGenDataApi;
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const show = () => act(async () => { root.render(createElement(SceneBoard, { scene: board, onChange: changed, onGenerateCard: vi.fn() })); });
  const q = (selector: string) => host.querySelector<HTMLElement>(selector);
  const fire = (el: EventTarget, type: string, x: number, y: number) => act(async () => {
    el.dispatchEvent(new MouseEvent(type, { button: 0, buttons: type === "mousemove" ? 1 : 0, bubbles: true, cancelable: true, clientX: x, clientY: y }));
    frames.splice(0).forEach(callback => callback(0));
  });
  const dropOn = async (target: Element | null, x: number, y: number) => {
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
    try { await fire(window, "mouseup", x, y); } finally { delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint; }
  };
  // 선의 두 끝 = 잡기 선 d 의 첫 점(보내는 쪽)·끝 점(받는 쪽)
  const ends = () => {
    const n = q('.scene-edge-hit[data-edge="e1"]')!.getAttribute("d")!.match(/-?\d+(\.\d+)?/g)!.map(Number);
    return { x1: n[0], y1: n[1], x2: n[n.length - 2], y2: n[n.length - 1] };
  };
  const latest = () => changed.mock.calls.at(-1)?.[0] as CanvasSnapshot;

  it("끌지 않고 누르면 아무 일 없음(예전의 '클릭 = 끊기' 없음)", async () => {
    await show(); const { x2, y2 } = ends(), hit = q('.scene-edge-hit[data-edge="e1"]')!;
    await fire(hit, "mousedown", x2 - 20, y2); await fire(window, "mouseup", x2 - 20, y2); await fire(hit, "click", x2 - 20, y2);
    expect(changed).not.toHaveBeenCalled();
    expect(q('.scene-edge-hit[data-edge="e1"]')).not.toBeNull();
  });
  it("받는 쪽 가까이 잡아 끌면 받는 쪽이 떨어져 놓은 카드로 옮겨진다", async () => {
    await show(); const { x2, y2 } = ends();
    await fire(q('.scene-edge-hit[data-edge="e1"]')!, "mousedown", x2 - 20, y2);
    await fire(window, "mousemove", x2 - 20, y2 + 120);
    expect(q(".scene-edge.temp")).not.toBeNull();
    expect(q(".scene-edge.rw-ghost")).not.toBeNull();
    expect(q(".scene-board")!.classList.contains("wiring")).toBe(true);
    expect(q(".scene-board")!.classList.contains("wiring-src")).toBe(false);
    await dropOn(q('.scene-card[data-id="L2"]'), x2 - 20, y2 + 300);
    expect(pairs(latest().edges)).toEqual(["g1>L2"]);
    expect(q(".scene-edge.temp")).toBeNull();
  });
  it("보내는 쪽 가까이 잡아 끌면 보내는 쪽이 떨어지고 출력점을 빛낸다", async () => {
    await show(); const { x1, y1 } = ends();
    await fire(q('.scene-edge-hit[data-edge="e1"]')!, "mousedown", x1 + 20, y1);
    await fire(window, "mousemove", x1 + 20, y1 + 120);
    expect(q(".scene-board")!.classList.contains("wiring-src")).toBe(true);
    await dropOn(q('.scene-card[data-id="g2"]'), x1, y1 + 300);
    expect(pairs(latest().edges)).toEqual(["g2>L1"]);
  });
  it("빈 곳에 놓으면 끊기고, Esc 는 선을 그대로 둔다", async () => {
    await show(); const { x2, y2 } = ends();
    await fire(q('.scene-edge-hit[data-edge="e1"]')!, "mousedown", x2 - 20, y2);
    await fire(window, "mousemove", x2 - 60, y2 + 200);
    await act(async () => { q(".scene-board")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(q(".scene-edge.temp")).toBeNull();
    await dropOn(null, x2 - 60, y2 + 200);
    expect(changed).not.toHaveBeenCalled();
    await fire(q('.scene-edge-hit[data-edge="e1"]')!, "mousedown", x2 - 20, y2);
    await fire(window, "mousemove", x2 - 60, y2 + 200);
    await dropOn(q(".scene-board"), x2 - 60, y2 + 200);
    expect(latest().edges).toEqual([]);
  });
});
