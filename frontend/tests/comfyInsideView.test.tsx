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
let screen: NonNullable<BoardProps["screenRef"]>;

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
    const screenRef = useRef(null as NonNullable<BoardProps["screenRef"]>["current"]);
    screen = screenRef;
    return <SceneBoard scene={current} onChange={saved} actionRef={actionRef} screenRef={screenRef} />;
  }
  act(() => view.root.render(<Host />));
  await settle();
  saved.mockClear();
}
const inside = () => view.container.querySelector(".comfy-inside");
const enter = () => click(button(view.container, "IN"));
function key(key: string, extra: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...extra })); });
}

it("조절 칸은 카드 안엔 한 줄 · 올리면 카드 밑에 잠깐 뜨고 · 누르면 고정 · ✕·Esc 로 닫힌다(Jay 11-26)", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, paramValues: { "1|seed": 7 },
    params: [{ key: "1|seed", label: "seed", type: "number" }] } }] });
  const outer = view.container.querySelector<HTMLElement>('.scene-card[data-id="comfy"] .scene-comfynode')!;
  const pop = () => view.container.querySelector<HTMLElement>(".scene-comfynode-pop");
  const wait = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  const hover = (target: Element, on: boolean) => act(() => {
    target.dispatchEvent(new MouseEvent(on ? "mouseover" : "mouseout", { bubbles: true, relatedTarget: document.body }));
  });
  expect(outer.querySelector(".scene-comfynode-param")).toBeNull(); // 카드 안엔 칸 줄이 없다
  expect(outer.querySelector(".scene-comfynode-paramchip")?.textContent).toContain("조절 칸 1");
  hover(outer, true); await wait(220);
  expect(pop()).not.toBeNull();
  expect(pop()!.classList.contains("pinned")).toBe(false);
  hover(outer, false); await wait(380);
  expect(pop()).toBeNull(); // 벗어나면 닫힌다
  hover(outer, true); await wait(220);
  const number = pop()!.querySelector<HTMLInputElement>('input[type="number"]')!;
  act(() => number.focus());
  hover(outer, false); await wait(380);
  expect(pop()).not.toBeNull(); // 창 안에 초점이 있으면 안 닫힌다
  act(() => number.blur());
  click(outer.querySelector(".scene-comfynode-paramchip")!);
  expect(pop()!.classList.contains("pinned")).toBe(true);
  hover(outer, false); await wait(380);
  expect(pop()).not.toBeNull(); // 고정은 벗어나도 남는다
  act(() => { pop()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(pop()).toBeNull();
  click(outer.querySelector(".scene-comfynode-paramchip")!);
  click(pop()!.querySelector('[aria-label="조절 칸 닫기"]')!);
  expect(pop()).toBeNull();
  act(() => actions.current?.flushPending());
  expect(saved).not.toHaveBeenCalled(); // 열고 닫기만으로 저장되지 않는다
});

it("카드 머리 단추는 IN·P·API·↻ 순서다(Jay 11-26)", async () => {
  await mount();
  const head = view.container.querySelector('.scene-card[data-id="comfy"] .scene-comfynode-actions')!;
  expect([...head.querySelectorAll("button")].map((item) => item.textContent?.trim())).toEqual(["IN", "P", "API", "↻"]);
});

it("Comfy 카드 한 장을 고르고 I 를 누르면 들어가고 U 로 나오며, 저장·Undo 는 없다", async () => {
  await mount({ ...initial, cards: [card, { id: "note", kind: "text", x: -300, y: 0, text: "메모" }] });
  const pick = (id: string) => act(() => {
    view.container.querySelector(`.scene-card[data-id="${id}"]`)!
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
  });
  pick("note");
  key("i");
  expect(inside()).toBeNull(); // Comfy 가 아닌 카드
  key("a", { ctrlKey: true });
  key("i");
  expect(inside()).toBeNull(); // 둘을 골랐다
  pick("comfy");
  expect(view.container.querySelector(".scene-cardgen-go")?.textContent).toBe("Generate ▶"); // 실행 단추 글자(Jay 11-26)
  key("i");
  expect(inside()).not.toBeNull();
  key("u");
  expect(inside()).toBeNull();
  act(() => actions.current?.flushPending());
  expect(saved).not.toHaveBeenCalled();
});

it("카드 더블클릭과 IN 버튼으로 들어가고 U·밖으로·경로로 나와도 보드·카메라와 저장은 그대로다", async () => {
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
  expect(inside()?.querySelector(".comfy-inside-notice")).toBeNull(); // 노드 정보를 받았다
  key("u");
  enter();
  expect(inside()?.querySelector(".comfy-inside-notice")).toBeNull(); // 아직 응답 전
  await act(async () => { parses[3].reject(new Error("ComfyUI 꺼짐")); });
  expect(inside()?.querySelectorAll(".comfy-inside-node")).toHaveLength(2);
  expect(inside()?.textContent).toContain("출력 1");
  expect(inside()?.querySelector(".comfy-inside-notice")?.textContent).toContain("ComfyUI 노드 정보를 받지 못해");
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

const row = (key: string) => inside()!.querySelector<HTMLElement>(`[data-param-key="${key}"]`)!;
const dot = (key: string) => row(key).querySelector<HTMLButtonElement>(".comfy-inside-dot")!;
const valueButton = (key: string) => row(key).querySelector<HTMLButtonElement>(".comfy-inside-value")!;
/** 바깥 카드의 조절 칸은 카드 밑 창에 있다(Jay 11-26) — '조절 칸' 단추를 눌러 고정해 연다. */
function openParams() {
  if (!view.container.querySelector(".scene-comfynode-pop")) click(view.container.querySelector(".scene-comfynode-paramchip")!);
}
const cfg = () => screen.current!.snapshot().cards.find((item) => item.id === "comfy")!.comfyCfg!;
function inputValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  act(() => {
    const prototype = element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype
      : element.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
function editValue(keyName: string, value: string) {
  click(valueButton(keyName));
  const input = row(keyName).querySelector<HTMLInputElement>("input")!;
  inputValue(input, value);
  key("Enter", {}, input);
}

it("점은 카드 칸과 choices를 만들고 끌 때 수동값은 남기며 Undo/Redo로 점·값을 복원한다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, paramExposed: [] } }] });
  enter();
  const parsed = result("출력");
  parsed.candidates = [{ node_id: "1", class_type: "Source", title: "그림 원본", field: "seed", value: 7,
    type: "number", label: "시드", choices: [7, 9], curated: true, exposed: false }];
  await act(async () => { parses[0].resolve(parsed); });
  click(dot("1|seed"));
  expect(cfg().params).toEqual([{ key: "1|seed", label: "시드", type: "number", choices: [7, 9] }]);
  openParams();
  expect(view.container.querySelector(".scene-comfynode-param select")?.textContent).toContain("9");
  click(valueButton("1|seed"));
  const select = row("1|seed").querySelector<HTMLSelectElement>("select")!;
  inputValue(select, "9"); key("Enter", {}, select);
  expect(cfg().paramValues).toEqual({ "1|seed": 9 });
  expect(row("1|seed").classList.contains("exposed")).toBe(true);
  click(dot("1|seed"));
  expect(cfg().paramExposed).toEqual([]);
  expect(cfg().paramValues).toEqual({ "1|seed": 9 });
  expect(view.container.querySelector(".scene-comfynode-param")).toBeNull();
  key("z", { ctrlKey: true });
  expect(cfg().paramExposed).toEqual(["1|seed"]);
  key("z", { ctrlKey: true });
  expect(cfg().paramValues).toEqual({ "1|seed": 7 }); // 점을 켠 직후 = 파일 값으로 채운 상태(노출 칸은 paramValues 에서 읽힌다)
  key("y", { ctrlKey: true });
  expect(cfg().paramValues).toEqual({ "1|seed": 9 });
});

it("비노출 편집은 주황·카드 N개이고 파일과 같은 값은 세지 않으며 ↺는 키를 지운다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, paramExposed: [] } }] });
  enter();
  expect(dot("1|seed").disabled).toBe(true); // 칸 정보가 오기 전에는 점 켜기를 잠근다
  await act(async () => { parses[0].reject(new Error("ComfyUI 꺼짐")); });
  expect(dot("1|seed").disabled).toBe(false); // 조회 실패면 칸 이름 그대로 켤 수 있다
  editValue("1|seed", "12");
  expect(cfg().paramValues).toEqual({ "1|seed": 12 });
  expect(row("1|seed").classList.contains("changed")).toBe(true);
  expect(view.container.textContent).toContain("안에서 고친 값 1개");
  expect(button(view.container, "안에서 고친 값 1개").hasAttribute("data-comfy-enter")).toBe(true); // GPU 검사 중에도 눌림
  click(row("1|seed").querySelector(".comfy-inside-reset")!);
  expect(cfg().paramValues).toEqual({});
  expect(valueButton("1|seed").textContent).toContain("7");
  expect(row("1|seed").classList.contains("changed")).toBe(false);
  expect(view.container.textContent).not.toContain("안에서 고친 값 1개");
  editValue("1|seed", "7");
  expect(cfg().paramValues).toEqual({});
  editValue("1|seed", "8");
  key("u");
  click(button(view.container, "안에서 고친 값 1개"));
  expect(inside()).not.toBeNull();
  expect(valueButton("1|seed").textContent).toContain("8");
});

it("편집 중 U는 나가지 않고 Esc는 저장 없이 취소하며 바깥 누름은 확정한다", async () => {
  await mount(); enter();
  click(valueButton("1|seed"));
  let input = row("1|seed").querySelector<HTMLInputElement>("input")!;
  inputValue(input, "19"); key("u", {}, input);
  expect(inside()).not.toBeNull();
  key("Escape", {}, input);
  expect(cfg().paramValues ?? {}).toEqual({});
  expect(saved).not.toHaveBeenCalled();
  click(valueButton("1|seed"));
  input = row("1|seed").querySelector<HTMLInputElement>("input")!;
  inputValue(input, "21");
  act(() => input.blur());
  expect(cfg().paramValues).toEqual({ "1|seed": 21 });
});

it("마지막 글 점 끄기와 텍스트 선 제거는 한 번의 Undo이며 연결 중 수동값을 보존한다", async () => {
  const textContent = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "파일 글" } } });
  const scene: Scene = { ...initial, cards: [
    { ...card, comfyCfg: { content: textContent, paramExposed: ["1|text"], paramValues: { "1|text": "수동 글" },
      params: [{ key: "1|text", label: "text", type: "text" }] } },
    { id: "text", kind: "text", x: -250, y: 0, text: "연결 글" },
  ], edges: [{ id: "text-wire", from: "text", to: "comfy", role: "text" }] };
  await mount(scene); enter();
  expect(valueButton("1|text").disabled).toBe(true);
  expect(valueButton("1|text").textContent).toContain("연결된 텍스트 · 연결 글");
  expect(cfg().paramValues).toEqual({ "1|text": "수동 글" });
  expect(row("1|text").classList.contains("changed")).toBe(false);
  act(() => {
    actions.current!.commitDocument({ type: "editComfyParam", cardId: "comfy", key: "1|text", value: "연결 중 보관한 글" });
    actions.current!.flushPending();
  });
  expect(valueButton("1|text").textContent).toContain("연결된 텍스트 · 연결 글");
  const { driveTextParams } = await import("../src/lib/sceneComfyInputs");
  const connected = screen.current!.snapshot();
  expect(driveTextParams("comfy", cfg().paramValues!, cfg().params, connected.cards, connected.edges, {})).toEqual({ "1|text": "연결 글" });
  await act(async () => { parses[0].resolve(result("출력")); });
  click(dot("1|text"));
  expect(screen.current!.snapshot().edges).toEqual([]);
  expect(valueButton("1|text").textContent).toContain("연결 중 보관한 글");
  expect(valueButton("1|text").disabled).toBe(false);
  key("z", { ctrlKey: true });
  expect(cfg().paramExposed).toEqual(["1|text"]);
  expect(screen.current!.snapshot().edges).toEqual(scene.edges);
  key("y", { ctrlKey: true });
  expect(cfg().paramExposed).toEqual([]);
  expect(screen.current!.snapshot().edges).toEqual([]);
  expect(cfg().paramValues).toEqual({ "1|text": "연결 중 보관한 글" });
  const disconnected = screen.current!.snapshot();
  expect(driveTextParams("comfy", cfg().paramValues!, cfg().params, disconnected.cards, disconnected.edges, {})).toEqual({ "1|text": "연결 중 보관한 글" });
});

it("미디어·큰 정수·구조 값은 점과 편집이 잠긴다", async () => {
  const blockedContent = '{"1":{"class_type":"LoadImage","inputs":{"image":"source.png","seed":9007199254740993,"object":{}}},"2":{"class_type":"VHS_LoadVideoPath","inputs":{"video":"clip.mp4"}}}';
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content: blockedContent } }] }); enter();
  for (const key of ["1|image", "1|seed", "1|object", "2|video"]) {
    expect(dot(key).disabled).toBe(true);
    expect(valueButton(key).disabled).toBe(true);
  }
  expect(dot("1|image").title).toContain("미디어 입력점");
  expect(valueButton("1|seed").textContent).toContain("큰 정수");
  expect(cfg().content).toBe(blockedContent);
});

it("체크·소수·여러 줄 글은 종류대로 고치고 원본 JSON은 그대로 둔다", async () => {
  const original = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { enabled: false, gain: .5, text: "첫 줄\n둘째 줄" } } });
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content: original } }] }); enter();
  click(valueButton("1|enabled"));
  const checkbox = row("1|enabled").querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  click(checkbox); key("Enter", {}, checkbox);
  expect(cfg().paramValues?.["1|enabled"]).toBe(true);
  editValue("1|gain", "0.75");
  expect(cfg().paramValues?.["1|gain"]).toBe(.75);
  click(valueButton("1|text"));
  expect(row("1|text").querySelector(".comfy-inside-editor.multiline")).not.toBeNull();
  const textarea = row("1|text").querySelector<HTMLTextAreaElement>("textarea")!;
  inputValue(textarea, "바꾼 첫 줄\n바꾼 둘째 줄");
  key("Enter", {}, textarea);
  expect(cfg().paramValues?.["1|text"]).toBe("바꾼 첫 줄\n바꾼 둘째 줄");
  expect(cfg().content).toBe(original);
  expect(view.container.textContent).toContain("안에서 고친 값 3개");
});

it("안에 있을 때 MCP 생성·연결·되돌리기는 거절하고 나온 뒤에는 허용한다", async () => {
  await mount();
  const { runScreenAction, undoScreenAction } = await import("../src/lib/agentScreenActions");
  const host = { scene: () => screen.current };
  const made = runScreenAction("canvas.create_nodes", { scene_id: initial.id, nodes: [{ kind: "text" }] }, host);
  expect(made.ok).toBe(true);
  enter();
  const receipt = runScreenAction("canvas.create_nodes", { scene_id: initial.id, nodes: [{ kind: "text" }] }, host);
  expect(receipt).toMatchObject({ ok: false, summary: expect.stringContaining("Comfy 안쪽") });
  expect(runScreenAction("canvas.connect", { scene_id: initial.id, pairs: [] }, host).ok).toBe(false);
  expect(undoScreenAction(made.undo!, host)).toMatchObject({ ok: false, message: expect.stringContaining("Comfy 안쪽") });
  key("u");
  expect(undoScreenAction(made.undo!, host).ok).toBe(true);
});

it.each(["scene", "handoff"])("%s 확정은 안쪽의 아직 열린 입력도 기존 저장·인계에 담는다", async (kind) => {
  await mount(); enter();
  click(valueButton("1|seed"));
  const input = row("1|seed").querySelector<HTMLInputElement>("input")!;
  inputValue(input, "31");
  if (kind === "scene") act(() => actions.current!.flushPending());
  else {
    const { flushCanvasMemoryReturn } = await import("../src/lib/popupWindows");
    act(() => flushCanvasMemoryReturn());
  }
  expect(cfg().paramValues).toEqual({ "1|seed": 31 });
  expect(saved.mock.calls.at(-1)?.[0].cards?.find((item) => item.id === "comfy")?.comfyCfg?.paramValues).toEqual({ "1|seed": 31 });
  act(() => changeScene({ ...initial, id: "next", cards: [] }));
  await settle();
  expect(inside()).toBeNull();
});

it("읽기 전용은 점·값·되돌리기가 잠기며 나가기는 된다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const edit = vi.fn(), expose = vi.fn(), undo = vi.fn(), exit = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={content} metadata={{}}
    paramValues={{ "1|seed": 9 }} readOnly flushRef={{ current: null }} onEdit={edit} onExpose={expose}
    onUndo={undo} onRedo={vi.fn()} onExit={exit} />));
  expect(dot("1|seed").disabled).toBe(true);
  expect(valueButton("1|seed").disabled).toBe(true);
  expect(row("1|seed").querySelector<HTMLButtonElement>(".comfy-inside-reset")?.disabled).toBe(true);
  key("z", { ctrlKey: true });
  expect(undo).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled(); expect(expose).not.toHaveBeenCalled();
  click(button(inside()!, "↑ 밖으로")); expect(exit).toHaveBeenCalledOnce();
});

it("저장한 씬으로 보드를 다시 열어도 점·수동값과 바깥 칸이 같다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, paramExposed: [] } }] }); enter();
  editValue("1|seed", "14");
  await act(async () => { parses[0].resolve(result("출력")); });
  click(dot("1|seed"));
  const stored = { ...initial, ...saved.mock.calls.at(-1)![0] };
  view.dispose();
  view = createRenderRoot();
  await mount(stored); enter();
  expect(cfg().paramExposed).toEqual(["1|seed"]);
  expect(cfg().paramValues).toEqual({ "1|seed": 14 });
  expect(valueButton("1|seed").textContent).toContain("14");
  openParams();
  expect(view.container.querySelector<HTMLInputElement>('.scene-comfynode-param input[type="number"]')?.value).toBe("14");
});

it("첫 카메라는 전체를 여백과 최대 1배율로 맞추고 같은 구조의 값 편집은 사용자의 카메라를 유지한다", async () => {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const chain = JSON.stringify(Object.fromEntries(Array.from({ length: 5 }, (_, index) => [String(index), {
    class_type: "Chain", inputs: { value: index, ...(index ? { link: [String(index - 1), 0] } : {}) },
  }])));
  const render = (values = {}, workflow = chain) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={workflow} metadata={{}}
    paramValues={values} flushRef={{ current: null }} onEdit={vi.fn()} onExpose={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render();
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const [x, y, z] = graph.style.transform.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  expect(z).toBeLessThan(1);
  for (const node of inside()!.querySelectorAll<HTMLElement>(".comfy-inside-node")) {
    expect(x + parseFloat(node.style.left) * z).toBeGreaterThanOrEqual(35.99);
    expect(y + parseFloat(node.style.top) * z).toBeGreaterThanOrEqual(35.99);
    expect(x + (parseFloat(node.style.left) + parseFloat(node.style.width)) * z).toBeLessThanOrEqual(564.01);
    expect(y + (parseFloat(node.style.top) + parseFloat(node.style.height)) * z).toBeLessThanOrEqual(314.01);
    expect(node.querySelector("header small")).toBeNull();
  }
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  const moved = graph.style.transform;
  render({ "0|value": 99 });
  expect(graph.style.transform).toBe(moved);
  render({}, '{"1":{"class_type":"Single","inputs":{"value":1}}}');
  expect(graph.style.transform).not.toBe(moved);
  expect(graph.style.transform).toContain("scale(1)");
});

it("긴 글 편집 칸 위 휠은 그래프를 확대하지 않고 Shift+Enter 는 줄바꿈, Enter 는 확정이다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const edit = vi.fn();
  const long = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "가".repeat(120) } },
    "2": { class_type: "KSampler", inputs: { steps: 20 } } });
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={long} metadata={{}} candidates={[]}
    flushRef={{ current: null }} onEdit={edit} onExpose={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  click(valueButton("1|text"));
  const area = row("1|text").querySelector("textarea")!;
  const before = graph.style.transform;
  const wheel = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
  act(() => { area.dispatchEvent(wheel); });
  expect(wheel.defaultPrevented).toBe(false);
  expect(graph.style.transform).toBe(before);
  const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
  act(() => { area.dispatchEvent(shiftEnter); });
  expect(shiftEnter.defaultPrevented).toBe(false);
  expect(row("1|text").querySelector("textarea")).not.toBeNull();
  inputValue(area, "첫 줄\n둘째 줄");
  key("Enter", {}, area);
  expect(edit).toHaveBeenCalledWith("1|text", "첫 줄\n둘째 줄");
  click(valueButton("2|steps")); // 초점 받은 숫자 칸 위 휠은 값을 바꾸지 않고 그래프를 확대한다
  const number = row("2|steps").querySelector<HTMLInputElement>('input[type="number"]')!;
  const numberWheel = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
  act(() => { number.dispatchEvent(numberWheel); });
  expect(numberWheel.defaultPrevented).toBe(true);
  expect(graph.style.transform).not.toBe(before);
  expect(number.value).toBe("20");
});

it("노드 안 칸은 연결 칸이 먼저이고 선은 옮긴 칸 자리에 닿는다(Jay 11-26)", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT } = await import("../src/lib/comfyWorkflow");
  const workflow = JSON.stringify({ "0": { class_type: "Src", inputs: {} }, "1": { class_type: "Sink", inputs: { value: 5, link: ["0", 0] } } });
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={workflow} metadata={{}} candidates={[]}
    flushRef={{ current: null }} onEdit={vi.fn()} onExpose={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const sink = [...inside()!.querySelectorAll<HTMLElement>(".comfy-inside-node")].find((node) => node.getAttribute("aria-label") === "Sink")!;
  expect([...sink.querySelectorAll("[data-param-key]")].map((item) => item.getAttribute("data-param-key"))).toEqual(["1|link", "1|value"]);
  const end = inside()!.querySelector("path")!.getAttribute("d")!.trim().split(/[\s,]+/).slice(-1)[0];
  expect(Number(end)).toBe(parseFloat(sink.style.top) + COMFY_HEADER_HEIGHT + 0.5 * COMFY_ROW_HEIGHT);
});

it("칸 정보가 오기 전에는 점 켜기만 잠기고 이미 켠 점은 끌 수 있다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const expose = vi.fn();
  const two = JSON.stringify({ "1": { class_type: "Source", inputs: { seed: 7, steps: 20 } } });
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={two} metadata={{}} paramExposed={["1|seed"]}
    params={[{ key: "1|seed", label: "시드", type: "number", choices: [7, 9] }]} flushRef={{ current: null }}
    onEdit={vi.fn()} onExpose={expose} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(dot("1|steps").disabled).toBe(true);
  expect(dot("1|seed").disabled).toBe(false);
  click(dot("1|seed"));
  expect(expose).toHaveBeenCalledWith([], []);
});
