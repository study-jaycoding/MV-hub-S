// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { withCanvasReferences } from "../src/features/canvas/references";
import { collectListInputs } from "../src/lib/sceneEdges";
import type { Scene, SceneCard, SceneEdge } from "../src/lib/scenes";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import type { Generation } from "../src/types";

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

// 보내는 쪽만 바꾸면 그 연결이 있던 자리(List 파란 번호)를 그대로 — 들어온 이미지만 바뀐다(Jay 2026-12-04).
const ref = (id: string): SceneCard => ({ id, kind: "reference", x: 0, y: 0, refs: [{ file_path: `${id}.png`, type: "image", name: id }] } as SceneCard);
const listItems = (snapshot: CanvasSnapshot, listId = "L") => {
  const byId = new Map(snapshot.cards.map(item => [item.id, item]));
  const inputs = collectListInputs(listId, byId, snapshot.edges);
  return inputs.kind === "reference" ? inputs.referenceCardIds : inputs.generationCardIds;
};
const intoList = (from: string[]): SceneEdge[] => from.map((id, order) => ({ id: `e${order + 1}`, from: id, to: "L", order }));

describe("보내는 쪽 바꾸기 = 옛 자리 그대로", () => {
  it("생성물 List: 2번 자리 선을 다른 카드로 옮기면 새 카드가 2번, 1·3번 그대로", () => {
    const snapshot = { cards: [gen("g1"), gen("g2"), gen("g3"), gen("g4"), card("L", "list")], edges: intoList(["g1", "g2", "g3"]), groups: [] };
    expect(listItems(snapshot)).toEqual(["g1", "g2", "g3"]);
    const edit = applyCanvasEdit(snapshot, { type: "reconnectEdge", edgeId: "e2", from: "g4", to: "L" }, {})!;
    expect(listItems(edit.snapshot)).toEqual(["g1", "g4", "g3"]);
  });
  it("손으로 순서를 바꾼 레퍼런스 List(listOrder)도 옮긴 자리에 새 카드가 들어간다", () => {
    const list = { ...card("L", "list"), listOrder: ["r3", "r1", "r2"] } as SceneCard;
    const snapshot = { cards: [ref("r1"), ref("r2"), ref("r3"), ref("r4"), list], edges: intoList(["r1", "r2", "r3"]), groups: [] };
    expect(listItems(snapshot)).toEqual(["r3", "r1", "r2"]);
    const edit = applyCanvasEdit(snapshot, { type: "reconnectEdge", edgeId: "e1", from: "r4", to: "L" }, {})!;
    expect(listItems(edit.snapshot)).toEqual(["r3", "r4", "r2"]);
  });
  it("List 를 받는 생성 카드의 @image 순서도 같은 자리에서 바뀐다", () => {
    const edges = [...intoList(["r1", "r2", "r3"]), { id: "eG", from: "L", to: "G" }];
    const snapshot = { cards: withCanvasReferences([ref("r1"), ref("r2"), ref("r3"), ref("r4"), card("L", "list"), gen("G")], edges, {}), edges, groups: [] };
    const files = (value: CanvasSnapshot) => value.cards.find(item => item.id === "G")!.refs!.map(item => item.file_path);
    expect(files(snapshot)).toEqual(["r1.png", "r2.png", "r3.png"]);
    const edit = applyCanvasEdit(snapshot, { type: "reconnectEdge", edgeId: "e2", from: "r4", to: "L" }, {})!;
    expect(listItems(edit.snapshot)).toEqual(["r1", "r4", "r3"]);
    expect(files(edit.snapshot)).toEqual(["r1.png", "r4.png", "r3.png"]);
  });
  // 묶음 리뷰 8 A1 — 바꾼 순간엔 새 카드에 결과가 없어 자리 바꾸기를 못 한다. 결과가 나중에 와도(지연 맞추기) List 자리로 들어가야 한다
  it("결과 없는 카드로 바꾼 뒤 결과가 나중에 와도 @image 는 List 자리", () => {
    const made = (id: string) => ({ id, assets: [{ type: "image", file_path: `${id}.png` }] }) as unknown as Generation;
    const done = (id: string): SceneCard => ({ ...gen(id), genId: `x${id}`, status: "done" } as SceneCard);
    const generations: Record<string, Generation> = { xg1: made("xg1"), xg2: made("xg2"), xg3: made("xg3") };
    const edges = [...intoList(["g1", "g2", "g3"]), { id: "eG", from: "L", to: "G" }];
    const snapshot = { cards: withCanvasReferences([done("g1"), done("g2"), done("g3"), gen("g4"), card("L", "list"), gen("G")], edges, generations), edges, groups: [] };
    const files = (value: CanvasSnapshot) => value.cards.find(item => item.id === "G")!.refs!.map(item => item.file_path);
    expect(files(snapshot)).toEqual(["xg1.png", "xg2.png", "xg3.png"]);
    const moved = applyCanvasEdit(snapshot, { type: "reconnectEdge", edgeId: "e2", from: "g4", to: "L" }, generations)!.snapshot;
    expect(listItems(moved)).toEqual(["g1", "g4", "g3"]);
    expect(files(moved)).toEqual(["xg1.png", "xg3.png"]);
    const later = { ...moved, cards: moved.cards.map(item => item.id === "g4" ? done("g4") : item) };
    const synced = applyCanvasEdit(later, { type: "synchronizeReferences" }, { ...generations, xg4: made("xg4") })!.snapshot;
    expect(files(synced)).toEqual(["xg1.png", "xg4.png", "xg3.png"]);
  });
  // 묶음 리뷰 8 A2 — 손 순서는 받는 List(L1) 말고 그 List 를 받는 아래 단계 List(L2)에도 있다
  it("아래 단계 List(L1 → L2)의 손 순서도 옮긴 자리에 새 카드가 들어간다", () => {
    const L2 = { ...card("L2", "list"), listOrder: ["r3", "r1", "r2"] } as SceneCard;
    const edges = [...intoList(["r1", "r2", "r3"]).map(edge => ({ ...edge, to: "L1" })), { id: "eL", from: "L1", to: "L2" }, { id: "eG", from: "L2", to: "G" }];
    const snapshot = { cards: withCanvasReferences([ref("r1"), ref("r2"), ref("r3"), ref("r4"), card("L1", "list"), L2, gen("G")], edges, {}), edges, groups: [] };
    const files = (value: CanvasSnapshot) => value.cards.find(item => item.id === "G")!.refs!.map(item => item.file_path);
    expect(listItems(snapshot, "L2")).toEqual(["r3", "r1", "r2"]);
    expect(files(snapshot)).toEqual(["r3.png", "r1.png", "r2.png"]);
    const edit = applyCanvasEdit(snapshot, { type: "reconnectEdge", edgeId: "e1", from: "r4", to: "L1" }, {})!;
    expect(listItems(edit.snapshot, "L1")).toEqual(["r4", "r2", "r3"]);
    expect(listItems(edit.snapshot, "L2")).toEqual(["r3", "r4", "r2"]);
    expect(files(edit.snapshot)).toEqual(["r3.png", "r4.png", "r2.png"]);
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
  const show = (scene = board) => act(async () => { root.render(createElement(SceneBoard, { scene, onChange: changed, onGenerateCard: vi.fn() })); });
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
  const ends = (id = "e1") => {
    const n = q(`.scene-edge-hit[data-edge="${id}"]`)!.getAttribute("d")!.match(/-?\d+(\.\d+)?/g)!.map(Number);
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
  // 묶음 리뷰 8 A3 — '빈 곳' = 판 바탕. 접힌 그룹 막대·단추 위에 놓으면 아무 일 없음, 판(.scene-canvas) 위는 끊기
  it("접힌 그룹 막대·단추 위에 놓으면 선은 그대로, 판 바탕에 놓으면 끊긴다", async () => {
    await show({ ...board, groups: [{ id: "gB", name: "묶음", cardIds: ["g2"], collapsed: true }] });
    const { x2, y2 } = ends(), grab = async () => {
      await fire(q('.scene-edge-hit[data-edge="e1"]')!, "mousedown", x2 - 20, y2);
      await fire(window, "mousemove", x2 - 60, y2 + 200);
    };
    expect(q(".scene-group.collapsed")).not.toBeNull();
    await grab(); await dropOn(q(".scene-group.collapsed"), x2 - 60, y2 + 200);
    await grab(); await dropOn(q(".scene-group-folded"), x2 - 60, y2 + 200);
    const button = document.createElement("button"); q(".scene-canvas")!.append(button);
    await grab(); await dropOn(button, x2 - 60, y2 + 200);
    expect(changed).not.toHaveBeenCalled();
    await grab(); await dropOn(q(".scene-canvas"), x2 - 60, y2 + 200);
    expect(latest().edges).toEqual([]);
  });
  it("2번 자리 선의 보내는 쪽을 다른 카드에 놓으면 그 카드가 2번, Ctrl+Z 한 번 = 원래 순서", async () => {
    const at = (id: string, y: number): SceneCard => ({ id, kind: "generation", x: 100, y } as SceneCard);
    await show({ ...board, cards: [at("g1", 120), at("g2", 420), at("g3", 720), at("g4", 1020), { id: "L", kind: "list", x: 600, y: 420 }],
      edges: intoList(["g1", "g2", "g3"]) });
    const { x1, y1 } = ends("e2");
    await fire(q('.scene-edge-hit[data-edge="e2"]')!, "mousedown", x1 + 20, y1);
    await fire(window, "mousemove", x1 + 20, y1 + 120);
    await dropOn(q('.scene-card[data-id="g4"]'), x1, y1 + 600);
    expect(listItems(latest())).toEqual(["g1", "g4", "g3"]);
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true })); });
    expect(listItems(latest())).toEqual(["g1", "g2", "g3"]);
    expect(latest().edges.map(edge => edge.id)).toEqual(["e1", "e2", "e3"]);
  });
  // 점을 누르면 새 연결선(Jay 2026-12-04) — 점 자리를 선 잡기 영역이 덮어 선 옮기기만 되던 것. 눌림 판정은 CSS(아래 시험)라
  //  jsdom 은 출력점 누름의 동작만 본다. 실제 크롬 판정은 기록 「덧붙임 2」.
  it("선이 닿은 출력점을 눌러 끌면 새 연결선이 더해지고 옛 선은 그대로", async () => {
    await show(); const g1 = q('.scene-card[data-id="g1"]')!, { x1, y1 } = ends();
    expect(g1.dataset.linked?.split(" ")).toContain("out");
    await fire(g1.querySelector(".scene-port.out")!, "mousedown", x1, y1);
    await fire(window, "mousemove", x1 + 100, y1 + 200);
    expect(q(".scene-edge.rw-ghost")).toBeNull();
    await dropOn(q('.scene-card[data-id="L2"]'), x1 + 400, y1 + 300);
    expect(pairs(latest().edges)).toEqual(["g1>L1", "g1>L2"]);
  });
  it("선이 닿은 출력점은 카드에 올리지 않아도 눌린다 — 선 없는 출력점·가위 모드는 그대로(scene.css)", () => {
    const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8");
    expect(css).toContain('.scene-board:not(.cutting) .scene-card[data-linked~="out"] .scene-port.out { pointer-events: auto; }');
  });
});
