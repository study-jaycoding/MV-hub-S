// @vitest-environment jsdom
import { act, useRef, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { ComfyParseResult } from "../src/lib/comfyApi";
import { button, click, createRenderRoot, installPromptBoundaryMocks, settle } from "./seedanceRenderHarness";

type BoardProps = ComponentProps<typeof import("../src/components/scene/SceneBoard").SceneBoard>;
const content = JSON.stringify({
  "1": { class_type: "Source", _meta: { title: "그림 원본" }, inputs: { seed: 7 } },
  "2": { class_type: "Sink", inputs: { image: ["1", 0] } },
});
const card: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0,
  comfyCfg: { name: "그림 워크플로", content, paramExposed: ["1|seed"] } };
const initial: Scene = { id: "inside-scene", name: "안쪽 시험", created_at: 1, cards: [card], edges: [] };
const result = (name: string): ComfyParseResult => ({ slots: { image_slots: [], video_slots: [], unknown_video_like: [], node_count: 2, params: [] },
  candidates: [], node_count: 2, node_metadata: { Source: { input_types: { seed: "INT" }, api_node: true,
    outputs: [{ index: 0, name, type: "IMAGE" }] } } });
let view: ReturnType<typeof createRenderRoot>;
let parses: { promise: Promise<ComfyParseResult>; resolve: (result: ComfyParseResult) => void; reject: (error: Error) => void }[];
let saved: ReturnType<typeof vi.fn<BoardProps["onChange"]>>;
let changeScene: (next: Scene) => void;
let actions: NonNullable<BoardProps["actionRef"]>;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  const boundary = installPromptBoundaryMocks();
  boundary.fetch.mockImplementation((...args: unknown[]) => {
    const [url, options] = args as [string, RequestInit | undefined];
    if (url.startsWith("/api/generation-views") && !options?.method)
      return Promise.resolve(new Response(JSON.stringify({ card: {}, last_card_id: null }))) as never;
    return Promise.reject(new Error(`예상 밖 HTTP 요청: ${url}`));
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  const { comfyApi } = await import("../src/lib/comfyApi");
  parses = [];
  vi.spyOn(comfyApi, "parse").mockImplementation(() => {
    let resolve!: (result: ComfyParseResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<ComfyParseResult>((done, fail) => { resolve = done; reject = fail; });
    const request = { promise, resolve, reject };
    parses.push(request);
    return request.promise;
  });
  saved = vi.fn<BoardProps["onChange"]>();
  view = createRenderRoot();
});
afterEach(() => {
  view?.dispose();
  vi.restoreAllMocks();
  delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
  vi.unstubAllGlobals();
});

async function mount(scene = initial) {
  const { SceneBoard } = await import("../src/components/scene/SceneBoard");
  function Host() {
    const [current, setCurrent] = useState(scene);
    changeScene = setCurrent;
    const actionRef = useRef(null as unknown as NonNullable<BoardProps["actionRef"]>["current"]);
    actions = actionRef;
    return <SceneBoard scene={current} onChange={saved} actionRef={actionRef} />;
  }
  act(() => view.root.render(<Host />));
  await settle();
  saved.mockClear();
}
const inside = () => view.container.querySelector(".comfy-inside");
const enter = () => click(button(view.container, "안으로"));
function key(key: string, extra: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...extra })); });
}

it("카드 더블클릭과 안으로 버튼으로 들어가고 U·밖으로·경로로 나와도 보드·카메라와 저장은 그대로다", async () => {
  await mount();
  const board = view.container.querySelector(".scene-board");
  const canvas = view.container.querySelector<HTMLElement>(".scene-canvas")!;
  const camera = canvas.style.transform;
  const outerCard = view.container.querySelector('.scene-card[data-id="comfy"]')!;
  act(() => { outerCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(inside()).not.toBeNull();
  expect(inside()?.textContent).toContain("캔버스 · 안쪽 시험");
  expect(inside()?.querySelectorAll(".comfy-inside-node")).toHaveLength(2);
  expect(view.container.querySelector(".scene-board")).toBe(board);
  const wire = inside()!.querySelector("path")!;
  expect(wire.getAttribute("stroke")).toBe("var(--muted)");
  expect(wire.getAttribute("data-output-type")).toBe("unknown");
  expect(inside()?.textContent).toContain("출력 1");
  expect(inside()?.querySelector(".comfy-inside-input.exposed")?.textContent).toContain("seed");
  key("Delete");
  expect(view.container.querySelector('.scene-card[data-id="comfy"]')).toBe(outerCard);
  key("u");
  expect(inside()).toBeNull();
  enter();
  click(button(inside()!, "↑ 밖으로"));
  expect(inside()).toBeNull();
  enter();
  click(button(inside()!, "캔버스 · 안쪽 시험"));
  expect(inside()).toBeNull();
  expect(view.container.querySelector(".scene-board")).toBe(board);
  expect(canvas.style.transform).toBe(camera);
  act(() => actions.current?.flushPending());
  expect(saved).not.toHaveBeenCalled();
  const { loadSceneHistory } = await import("../src/lib/sceneUndoStore");
  expect(loadSceneHistory(initial.id)?.undo ?? []).toHaveLength(0);
});

it("글 입력·IME 조합·다른 모달 중 U는 무시한다", async () => {
  await mount();
  enter();
  const input = document.createElement("textarea");
  inside()!.append(input);
  act(() => input.focus());
  key("u", {}, input);
  expect(inside()).not.toBeNull();
  act(() => input.blur());
  input.remove();
  key("u", { isComposing: true });
  expect(inside()).not.toBeNull();
  key("u", { keyCode: 229 });
  expect(inside()).not.toBeNull();
  const { openLayer, closeLayer, nextLayerSeq } = await import("../src/lib/keyGate");
  const modal = {};
  openLayer(modal, nextLayerSeq());
  key("u");
  expect(inside()).not.toBeNull();
  closeLayer(modal);
  key("U");
  expect(inside()).toBeNull();
});

it("메타 응답은 같은 씬·카드·내용·순번일 때만 반영하고 조회 실패에도 그래프는 남는다", async () => {
  await mount();
  enter();
  expect(parses).toHaveLength(1);
  key("u");
  enter();
  expect(parses).toHaveLength(2);
  await act(async () => { parses[1].resolve(result("최신 출력")); });
  expect(inside()?.textContent).toContain("최신 출력");
  await act(async () => { parses[0].resolve(result("이전 출력")); });
  expect(inside()?.textContent).not.toContain("이전 출력");
  expect(inside()?.querySelector("path")?.getAttribute("data-output-type")).toBe("IMAGE");
  const next = { ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, content: content.replace('"seed":7', '"seed":8') } }] };
  act(() => changeScene(next));
  await settle();
  expect(inside()?.textContent).not.toContain("최신 출력");
  expect(inside()?.textContent).toContain("출력 1");
  expect(parses).toHaveLength(3);
  await act(async () => { parses[2].resolve(result("새 내용")); });
  expect(inside()?.textContent).toContain("새 내용");
  key("u");
  enter();
  await act(async () => { parses[3].reject(new Error("ComfyUI 꺼짐")); });
  expect(inside()?.querySelectorAll(".comfy-inside-node")).toHaveLength(2);
  expect(inside()?.textContent).toContain("출력 1");
});

it("씬 전환·카드 삭제는 안쪽을 닫고 그 뒤 옛 메타는 새 화면에 나오지 않는다", async () => {
  await mount();
  enter();
  act(() => changeScene({ ...initial, id: "other", name: "다른 씬" }));
  await settle();
  expect(inside()).toBeNull();
  enter();
  await act(async () => { parses[0].resolve(result("떠난 씬")); });
  expect(inside()?.textContent).not.toContain("떠난 씬");
  act(() => changeScene({ ...initial, id: "other", cards: [] }));
  await settle();
  expect(inside()).toBeNull();
});

it("열린 채 내용이 바뀌면 늦은 이전 내용 메타는 버린다", async () => {
  await mount();
  enter();
  act(() => changeScene({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg,
    content: content.replace('"seed":7', '"seed":8') } }] }));
  await settle();
  expect(parses).toHaveLength(2);
  await act(async () => { parses[1].resolve(result("새 내용 출력")); });
  await act(async () => { parses[0].resolve(result("옛 내용 출력")); });
  expect(inside()?.textContent).toContain("새 내용 출력");
  expect(inside()?.textContent).not.toContain("옛 내용 출력");
});

it("다른 카드에 들어가면 같은 워크플로여도 앞 카드 메타는 버린다", async () => {
  await mount({ ...initial, cards: [card, { ...card, id: "second", x: 350 }] });
  click(view.container.querySelector('[data-id="comfy"] [data-comfy-enter]')!);
  key("u");
  click(view.container.querySelector('[data-id="second"] [data-comfy-enter]')!);
  await act(async () => { parses[1].resolve(result("두 번째 카드")); });
  await act(async () => { parses[0].resolve(result("앞 카드")); });
  expect(inside()?.textContent).toContain("두 번째 카드");
  expect(inside()?.textContent).not.toContain("앞 카드");
});
