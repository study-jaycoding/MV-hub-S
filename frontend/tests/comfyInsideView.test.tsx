import { flushSync } from "react-dom";
// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act, useRef, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { ComfyInputDefinition, ComfyMetadata } from "../src/lib/comfyWorkflow";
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

it('H4 remembered widgets keep values editable but cannot add roles or cut wires', async () => {
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const edit = vi.fn(), role = vi.fn(), cut = vi.fn();
  const metadata: ComfyMetadata = {
    Source: { api_node: null, input_types: { seed: 'INT' }, input_definitions: [{ field: 'seed', type: 'INT', widget: true, forceInput: false, required: true, choices: [7, 9] }], outputs: [{ index: 0, name: 'remembered picture', type: 'IMAGE' }] },
    Sink: { api_node: null, input_types: { image: 'IMAGE' }, input_definitions: [{ field: 'image', type: 'IMAGE', widget: false, forceInput: false, required: true }], outputs: [] },
  };
  act(() => view.root.render(<ComfyInsideView sceneName="H4" workflowName="memory" content={content} metadata={metadata} currentMetadata={{}}
    metadataNotice="이전 노드 정보 · 확인 시각 2026 · 실행 전 다시 확인" candidates={[]} paramValues={{ '1|seed': 8 }} inputBindingVersion={2}
    flushRef={{ current: null }} onEdit={edit} onRole={role} onCutLinks={cut} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(inside()!.textContent).toContain('remembered picture');
  expect(inside()!.textContent).toContain('이전 노드 정보');
  expect(edit).not.toHaveBeenCalled();
  click(valueButton('1|seed'));
  const select = row('1|seed').querySelector<HTMLSelectElement>('select')!;
  expect(select.value).toBe('8');
  key('Enter', {}, select);
  expect(edit).not.toHaveBeenCalled();
  click(valueButton('1|seed'));
  inputValue(row('1|seed').querySelector('select')!, '9');
  key('Enter', {}, row('1|seed').querySelector('select')!);
  expect(edit).toHaveBeenCalledExactlyOnceWith('1|seed', 9);
  chooseRole('1|seed', 'Option');
  expect(role).not.toHaveBeenCalled();
  key('y', {}, inside()!);
  expect(cut).not.toHaveBeenCalled();
  expect(inside()!.textContent).toContain('현재 노드 정보가 필요합니다');
});
// H5 P3: current fake responses carry an observation time; missing time means unknown, never now.
const result = (name: string): ComfyParseResult => ({ metadata_checked_at: Date.now() / 1000, slots: { image_slots: [], video_slots: [], unknown_video_like: [], node_count: 2, params: [] },
  candidates: [], node_count: 2, node_metadata: { Source: { input_types: { seed: "INT" }, api_node: true,
    outputs: [{ index: 0, name, type: "IMAGE" }] } } });
// H4 h4-run-boundary: loader role tests explicitly receive current loader definitions.
const loaderInfo: ComfyMetadata = Object.fromEntries([['LoadImage', 'image'], ['VHS_LoadVideoPath', 'video']].map(([name, field]) => [name, {
  input_types: { [field]: 'COMBO' }, outputs: [], api_node: false,
  input_definitions: [{ field, type: 'COMBO', upload: true, widget: true, forceInput: false, required: true }],
}]));
let view: ReturnType<typeof createRenderRoot>;
let cacheEditingMetadata = false;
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
  parses = []; cacheEditingMetadata = false;
  const cache = (await import("../src/lib/comfyWorkflow")).cacheComfyMetadata;
  vi.spyOn(comfyApi, "parse").mockImplementation((content) => {
    let resolve!: (result: ComfyParseResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<ComfyParseResult>((done, fail) => { resolve = done; reject = fail; });
    const request = { promise, resolve: (result: ComfyParseResult) => { if (cacheEditingMetadata && result.node_metadata) cache(content, result.node_metadata); resolve(result); }, reject };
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
  for (const name of ["setPointerCapture", "releasePointerCapture", "hasPointerCapture"]) delete (Element.prototype as unknown as Record<string, unknown>)[name];
  delete (document as unknown as Record<string, unknown>).elementsFromPoint;
  vi.unstubAllGlobals();
});

it("3A readOnly displays the submitted large integer without rounding and cannot edit it", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const edit = vi.fn(), raw = '{"1":{"class_type":"Source","inputs":{"seed":9007199254740993}}}';
  act(() => view.root.render(<ComfyInsideView sceneName="Record" workflowName="wf" content={raw} metadata={{}}
    readOnly flushRef={{ current: null }} onEdit={edit} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(view.container.textContent).toContain("9007199254740993");
  const value = [...view.container.querySelectorAll<HTMLButtonElement>(".comfy-inside-value")].find(item => item.textContent === "9007199254740993");
  expect(value?.disabled).toBe(true);
  expect(edit).not.toHaveBeenCalled();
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
const changesChip = (count: number) => view.container.querySelector<HTMLButtonElement>(`button[aria-label="안에서 고친 값 ${count}개"]`);
function pickComfy(id?: string) {
  const card = view.container.querySelector<HTMLElement>(id ? `.scene-card[data-id="${id}"]` : ".scene-card-comfy")!;
  if (card.classList.contains("sel") && view.container.querySelector(".scene-comfy-toolbar")) return;
  act(() => flushSync(() => { card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); window.dispatchEvent(new MouseEvent("mouseup", { button: 0 })); }));
}
const enter = () => { pickComfy(); click(button(view.container, "IN")); };

it('H5 complete to incomplete to complete keeps outside count, inside assignments and Ref wires without saving', async () => {
  const { dynamicFixture } = await import('./comfyDynamicFixture');
  const { cacheComfyMetadata } = await import('../src/lib/comfyWorkflow');
  const { cacheComfyDisplayMetadata } = await import('../src/lib/comfyDisplayMetadata');
  const f = dynamicFixture();
  const scene: Scene = { ...initial, cards: [f.card, f.ref], edges: f.edges };
  await mount(scene); enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); });
  await settle(); saved.mockClear();
  const displayed = () => ({ chip: view.container.querySelector('.scene-comfynode-chip.media')?.textContent,
    port: view.container.querySelector('.scene-port.in[data-comfy-input=""]')?.getAttribute('aria-disabled'),
    rows: ['image_1', 'image_2'].map(name => row(`7|model.reference_images.${name}`).textContent),
    wires: [...inside()!.querySelectorAll('[data-cut-role]')].map(path => path.getAttribute('data-cut-role')) });
  openParams();
  const before = displayed();
  expect(before.chip).toBe('2'); expect(before.port).toBe('false');
  expect(before.wires).toContain('7|model.reference_images');
  act(() => {
    const incomplete = { ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } };
    cacheComfyMetadata(f.content, incomplete);
    cacheComfyDisplayMetadata(f.content, { node_metadata: incomplete });
  });
  expect(displayed()).toEqual(before);
  expect(inside()!.textContent).toContain('노드 정보를 새로 받지 못함');
  const count = parses.length;
  act(() => changeScene({ ...scene, cards: scene.cards.map(card => ({ ...card })), edges: scene.edges.map(edge => ({ ...edge })) }));
  await settle();
  expect(parses).toHaveLength(count); expect(displayed()).toEqual(before); expect(saved).not.toHaveBeenCalled();
  act(() => { cacheComfyMetadata(f.content, f.metadata); cacheComfyDisplayMetadata(f.content, { node_metadata: f.metadata }); });
  expect(displayed()).toEqual(before); expect(saved).not.toHaveBeenCalled();
});

it.each([false, true])('H5 linked or manual selector shows the effective branch for graph, Ref wires and assignment, linked=%s', async linked => {
  const { dynamicFixture } = await import('./comfyDynamicFixture');
  const { cacheComfyMetadata } = await import('../src/lib/comfyWorkflow');
  const f = dynamicFixture(), meta = f.metadata.ByteDance2ReferenceNodeV2;
  const model = meta.input_definitions![0];
  model.type = 'STRING'; meta.input_types.model = 'STRING';
  model.options![1].inputs = [{ ...model.options![0].inputs[1], field: 'other_images' }];
  f.card.comfyCfg = { ...f.card.comfyCfg, inputRoles: { '7|model': 'prompt', '7|model.other_images': 'multimodal' },
    paramValues: { '7|model': linked ? 'Seedance 2.0' : 'other' }, params: [{ key: '7|model', label: 'model', type: 'text', inputType: 'STRING' }] };
  cacheComfyMetadata(f.content, f.metadata);
  const text: SceneCard = { id: 'selector', kind: 'text', x: 0, y: 0, text: 'other' };
  const scene: Scene = { ...initial, cards: [f.card, f.ref, text], edges: linked ? [...f.edges, { id: 'selector-edge', from: text.id, to: f.card.id, comfyInput: '7|model', role: 'text' }] : f.edges };
  const { prepareSceneComfyInputs } = await import('../src/lib/sceneComfyInputs');
  if (!linked) {
    const prepared = prepareSceneComfyInputs(f.card.id, f.card.comfyCfg.paramValues!, scene.cards, scene.edges, {}, {});
    expect(prepared.drivenParamValues['7|model']).toBe('other');
    expect(prepared.media.map(item => item.target)).toEqual(Array(2).fill({ node_id: '7', group: 'model.other_images' }));
  }
  await mount(scene);
  expect(view.container.querySelector('.scene-port.in[data-comfy-input=""]')!.getAttribute('aria-disabled')).toBe('false');
  expect(view.container.querySelectorAll('.scene-edge.invalid')).toHaveLength(0);
  enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); });
  expect(inside()!.querySelector('[data-param-key="7|model.reference_images.image_1"]')).toBeNull();
  expect(row('7|model.other_images.image_1').classList.contains('empty-socket')).toBe(false);
  expect(row('7|model.other_images.image_2').classList.contains('empty-socket')).toBe(false);
  expect(inside()!.querySelector('[data-cut-role="7|model.other_images"]')).not.toBeNull();
  expect(valueButton('7|model').disabled).toBe(linked);
  // H5 review 3: display follows effective inputs without overwriting the stored manual selector.
  expect(screen.current!.snapshot().cards.find(card => card.id === f.card.id)!.comfyCfg!.paramValues).toEqual({ '7|model': linked ? 'Seedance 2.0' : 'other' });
  expect(saved).not.toHaveBeenCalled();
});

it.each([false, true])('H5 review position-only moves do not recalculate Comfy candidates, linked=%s', async linked => {
  const workflow = await import('../src/lib/comfyWorkflow');
  const { dynamicFixture } = await import('./comfyDynamicFixture');
  const { cacheComfyDisplayMetadata } = await import('../src/lib/comfyDisplayMetadata');
  const f = dynamicFixture();
  f.card.comfyCfg = { ...f.card.comfyCfg, inputRoles: { ...f.card.comfyCfg!.inputRoles, '7|model.prompt': 'prompt' },
    paramValues: { '7|model.prompt': 'manual' }, params: [{ key: '7|model.prompt', type: 'text', label: 'prompt', inputType: 'STRING' }] };
  cacheComfyDisplayMetadata(f.content, { node_metadata: f.metadata });
  const text: SceneCard = { id: 'text', kind: 'text', x: -300, y: 0, text: 'linked' };
  const scene: Scene = { ...initial, cards: [f.card, f.ref, text], edges: linked ? [...f.edges,
    { id: 'text-wire', from: text.id, to: f.card.id, comfyInput: '7|model.prompt', role: 'text' }] : f.edges };
  await mount(scene);
  enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); });
  await settle();
  const cutGraph = vi.spyOn(workflow, 'comfyCutGraph');
  for (const offset of [20, 40, 60]) {
    act(() => {
      screen.current!.commit({ type: 'arrangeCards', positions: { [f.card.id]: { x: f.card.x + offset, y: f.card.y } } });
      actions.current!.flushPending();
    });
    await settle();
    expect(cutGraph).not.toHaveBeenCalled();
    expect(screen.current!.snapshot().cards.find(card => card.id === f.card.id)!.x).toBe(f.card.x + offset);
  }
});

it("H1 카메라 이동·확대·선택은 cutGraph 0회, 수동값·연결값 변경은 다시 계산한다", async () => {
  const workflow = await import("../src/lib/comfyWorkflow");
  const cutGraph = vi.spyOn(workflow, "comfyCutGraph");
  const content = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "file", seed: 7 } } });
  const source: SceneCard = { id: "text", kind: "text", x: -300, y: 0, text: "linked" };
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content, inputBindingVersion: 1, paramExposed: ["1|text"],
    params: [{ key: "1|text", label: "text", type: "text", inputType: "STRING" }], paramValues: { "1|seed": 8 } } }, source],
    edges: [{ id: "wire", from: "text", to: "comfy", role: "text", comfyInput: "1|text" }] });
  capturePointers(); enter();
  await act(async () => { parses[0].resolve({ ...result(""), candidates: [], node_metadata: { CLIPTextEncode: {
    input_types: { text: "STRING", seed: "INT" }, outputs: [], api_node: false } } }); });
  await settle();
  cutGraph.mockClear(); saved.mockClear();
  act(() => { actions.current!.zoomStep(1); screen.current!.selectCards(["comfy"]); });
  act(() => { actions.current!.zoomStep(-1); screen.current!.selectCards([]); });
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  const pan = (type: string, x: number, y: number) => act(() => viewport.dispatchEvent(Object.assign(new Event(type, { bubbles: true }),
    { pointerId: 18, button: 1, clientX: x, clientY: y })));
  pan("pointerdown", 0, 0); pan("pointermove", 30, 20); pan("pointerup", 30, 20);
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  press(viewport, "pointerdown", 0, 0); press(viewport, "pointermove", 3000, 3000); press(viewport, "pointerup", 3000, 3000);
  expect(nodeBox("1").getAttribute("aria-selected")).toBe("true");
  expect(cutGraph).not.toHaveBeenCalled(); expect(saved).not.toHaveBeenCalled();
  act(() => { screen.current!.commit({ type: "editComfyParam", cardId: "comfy", key: "1|seed", value: 9 }); actions.current!.flushPending(); });
  expect(cutGraph.mock.calls.length).toBeGreaterThan(0); cutGraph.mockClear();
  act(() => { screen.current!.commit({ type: "editNodeText", cardId: "text", text: "changed link" }); actions.current!.flushPending(); });
  expect(cutGraph.mock.calls.length).toBeGreaterThan(0);
  expect(inside()!.textContent).toContain("changed link");
});

it("H1 v1 두 글 칸 중 하나만 끄면 그 선만 사라지고 Undo 한 번으로 복원한다", async () => {
  const textContent = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "one" } }, "2": { class_type: "CLIPTextEncode", inputs: { text: "two" } } });
  const keys = ["1|text", "2|text"];
  const scene: Scene = { ...initial, cards: [{ ...card, comfyCfg: { content: textContent, inputBindingVersion: 1,
    paramExposed: keys, params: keys.map(key => ({ key, label: key, type: "text", inputType: "STRING" })) } },
    { id: "text", kind: "text", x: -250, y: 0, text: "linked" }],
    edges: keys.map((key, i) => ({ id: `wire${i}`, from: "text", to: "comfy", role: "text", comfyInput: key })) };
  await mount(scene); enter();
  await act(async () => { parses[0].resolve({ ...result(""), node_metadata: { CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } } }); });
  click(dot(keys[0]));
  expect(cfg().paramExposed).toEqual([keys[1]]); expect(screen.current!.snapshot().edges).toEqual(scene.edges.slice(1));
  key("z", { ctrlKey: true });
  expect(cfg().paramExposed).toEqual(keys); expect(screen.current!.snapshot().edges).toEqual(scene.edges);
});

it.each([undefined, 1, 2])("set_connections_preserve_role_and_geometry v%s", async version => {
  const c: SceneCard = { ...card, h: 150, comfyCfg: { ...card.comfyCfg, inputBindingVersion: version,
    inputRoles: version === 2 ? {} : undefined } };
  await mount({ ...initial, cards: [c], edges: [] });
  const port = view.container.querySelector<HTMLElement>('.scene-port.in[data-comfy-input="$set"]');
  expect(port).not.toBeNull(); expect(port!.classList.contains("lane-set")).toBe(true);
  expect(port!.getAttribute("aria-disabled")).not.toBe("true");
  expect(port!.title).not.toContain("다음 단계");
  expect(port!.style.top).toBe("calc(50% + 26px)");
  expect(saved).not.toHaveBeenCalled();
});

it("K6 창 '입력' 줄 = 실행 배정 · 조절 칸 0개도 열리고 소리·파일 그대로·빨간 남음을 보인다", async () => {
  const mediaContent = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "original.png" } },
    "2": { class_type: "LoadAudio", inputs: { audio: "original.wav" } },
    "3": { class_type: "LoadVideo", inputs: { file: "original.mp4" } },
  });
  const source: SceneCard = { id: "r", kind: "reference", x: -300, y: 0, refs: [
    { type: "audio", file_path: "/media/voice.wav" }, { type: "image", file_path: "/media/photo.png" },
    { type: "audio", file_path: "/media/extra.wav" },
  ] };
  const value: Scene = { ...initial, cards: [{ ...card, comfyCfg: { content: mediaContent, inputBindingVersion: 1, params: [] } }, source],
    edges: [{ id: "auto", from: "r", to: "comfy", role: "ref" }] };
  await mount(value);
  pickComfy();
  const gear = view.container.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-gear")!;
  expect(gear.getAttribute("aria-label")).toBe("파라미터 0 · 입력 3");
  click(gear);
  const { comfyMediaAssignment } = await import("../src/lib/sceneComfyInputs");
  const assignment = comfyMediaAssignment("comfy", value.cards, value.edges, {});
  const pop = view.container.querySelector(".scene-comfynode-pop")!;
  expect(pop.textContent).toContain("입력");
  expect(pop.textContent).toContain("파라미터");
  for (const row of assignment.rows) {
    const line = pop.querySelector(`[data-input-key="${row.key}"]`)!;
    expect(line.textContent).toContain(row.mode);
    // 화면엔 원래 이름(label) — 업로드 이름(image1.png 식)이 아니다
    expect(line.textContent).toContain(row.item ? row.item.label : "original.mp4");
    if (row.item) expect(line.textContent).not.toContain(row.item.name);
  }
  expect(pop.textContent).toContain("photo.png");
  expect(pop.textContent).toContain("voice.wav");
  expect(pop.querySelector(".excess")?.textContent).toContain("남음");
  expect(pop.querySelector(".excess")?.textContent).toContain("extra.wav");
  act(() => {
    view.container.querySelector('.scene-card[data-id="comfy"]')!
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  expect(view.container.querySelector(".ref-over-line")?.textContent).toContain("오디오 2/1");
  expect(view.container.querySelector<HTMLButtonElement>(".scene-cardgen-go")?.disabled).toBe(false);
});
function key(key: string, extra: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...extra })); });
}

it("파라미터 — 올리면 잠깐 보이고 ⚙ 는 그대로, 누르면 고정되고 ⚙ 라임, ✕·Esc 로 닫힌다(Jay 11-26·11-27)", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, paramValues: { "1|seed": 7 },
    params: [{ key: "1|seed", label: "seed", type: "number" }] } }] });
  const outer = view.container.querySelector<HTMLElement>('.scene-card[data-id="comfy"] .scene-comfynode')!;
  const pop = () => view.container.querySelector<HTMLElement>(".scene-comfynode-pop");
  const wait = (ms: number) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
  const hover = (target: Element, on: boolean) => act(() => {
    target.dispatchEvent(new MouseEvent(on ? "mouseover" : "mouseout", { bubbles: true, relatedTarget: document.body }));
  });
  pickComfy();
  const gear = () => view.container.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-gear")!;
  expect(outer.querySelector(".scene-comfynode-param")).toBeNull(); // 카드 안엔 칸 줄이 없다
  expect(outer.querySelector(".scene-comfynode-inside-changes")).toBeNull(); // 안에서 고친 값이 없으면 줄도 없다
  expect(gear().textContent).toBe("⚙");
  expect(gear().getAttribute("aria-label")).toBe("파라미터 1 · 입력 0"); // K6 창 제목과 같은 개수
  hover(outer, true); await wait(220);
  expect(pop()).not.toBeNull(); // 올리면 잠깐 보인다
  expect(pop()!.getAttribute("aria-label")).toBe("파라미터");
  expect(pop()!.querySelector(".scene-comfynode-pophd b")!.textContent).toBe("파라미터");
  expect([gear().getAttribute("aria-expanded"), gear().getAttribute("aria-pressed")]).toEqual(["true", "false"]); // ⚙ 는 라임 아님(고정 때만)
  hover(outer, false); await wait(380);
  expect(pop()).toBeNull(); // 벗어나면 닫힌다
  hover(outer, true); await wait(220);
  const number = pop()!.querySelector<HTMLInputElement>('input[type="number"]')!;
  act(() => number.focus());
  hover(outer, false); await wait(380);
  expect(pop()).not.toBeNull(); // 창 안에 초점이 있으면 안 닫힌다
  act(() => number.blur());
  click(gear());
  expect(pop()!.classList.contains("pinned")).toBe(true);
  expect(gear().getAttribute("aria-pressed")).toBe("true"); // 누르면 고정 — ⚙ 라임
  const pin = pop()!.querySelector<HTMLElement>('[aria-label="파라미터 고정"]')!;
  expect([pin.textContent, pin.getAttribute("aria-pressed")]).toEqual(["⚙", "true"]);
  hover(outer, false); await wait(380);
  expect(pop()).not.toBeNull(); // 고정은 벗어나도 남는다
  act(() => { pop()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(pop()).toBeNull();
  click(gear());
  click(pop()!.querySelector('[aria-label="파라미터 닫기"]')!);
  expect(pop()).toBeNull();
  expect(rule('.scene-object-toolbar .scene-comfynode-gear[aria-pressed="true"]')).toMatch(/color: var\(--accent\)/); // 라임 = 고정 때만
  expect(rule('.scene-comfynode-gear[aria-expanded="true"]')).toBe("");
  act(() => actions.current?.flushPending());
  expect(saved).not.toHaveBeenCalled(); // 열고 닫기만으로 저장되지 않는다
});

it("카드 머리 단추는 IN·P·⚙·↻ 순서이고 API 는 카드 밖 오른쪽 위 단추다(Jay 11-26·11-27)", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, params: [{ key: "1|seed", label: "seed", type: "number" }] } }] });
  const comfy = view.container.querySelector('.scene-card[data-id="comfy"]')!;
  pickComfy();
  const head = view.container.querySelector(".scene-comfy-toolbar .scene-comfynode-actions")!;
  expect([...head.querySelectorAll("button")].map((item) => item.textContent?.trim())).toEqual(["IN", "P", "⚙", "↻"]);
  const api = view.container.querySelector<HTMLElement>(".scene-comfy-toolbar .scene-comfynode-apiout")!; // 카드 안쪽 틀 밖
  expect([api.textContent?.trim(), api.title]).toEqual(["📂 API", "다른 API(.json)로 교체"]);
  expect(comfy.querySelector(".scene-comfynode .scene-comfynode-apiout")).toBeNull();
});

// 주석을 뺀 scene.css 에서 그 선택자가 든 규칙의 선언들
const sceneCss = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (sel: string) => [...sceneCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].split(",").map((s) => s.trim()).includes(sel)).map((m) => m[2]).join(";");

it("'Comfy' 이름표는 다른 노드처럼 고를 때만 보이고 그때만 마우스를 받는다(Jay 12-01 — 전엔 늘 보임)", () => {
  expect(rule(".scene-comfy-topline .scene-card-hd.scene-card-hd-float")).not.toMatch(/opacity|pointer-events/);
  expect(rule(".scene-card-hd.scene-card-hd-float")).toMatch(/pointer-events: none/);
  expect(rule(".scene-card-hd.scene-card-hd-float")).toMatch(/opacity: 0/);
  expect(rule(".scene-card.sel .scene-card-hd.scene-card-hd-float")).toMatch(/opacity: 1/);
  expect(rule(".scene-card.sel .scene-comfy-topline .scene-card-hd.scene-card-hd-float")).toMatch(/pointer-events: auto/);
  expect(rule(".scene-card.sel .scene-comfynode-apiout")).toBe("");
  expect(rule(".scene-comfynode-pop.pinned")).toBe(""); // 고정해도 창 테두리는 그대로(고정 표시 = 창 머리 ⚙ 라임)
  expect(rule('.scene-comfynode-pophd button[aria-pressed="true"]')).toMatch(/border-color: var\(--pc\)/);
});

it("카드 밑 묶음 — Generate 막대는 제 크기, 조절 칸 창은 막대와 같은 넓이 · 고르지 않으면 보이지 않는 막대가 자리를 잡는다(Jay 11-27)", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, params: [{ key: "1|seed", label: "seed", type: "number" }] } }] });
  const comfy = view.container.querySelector<HTMLElement>('.scene-card[data-id="comfy"]')!;
  const below = () => comfy.querySelector<HTMLElement>(":scope > .scene-comfynode-below");
  expect(below()).toBeNull(); // 고르지 않았고 창도 닫힘 — 아무것도 없음
  act(() => { comfy.querySelector(".scene-comfynode")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 180)); });
  expect([...below()!.children].map((el) => el.className)).toEqual(["scene-cardgen-bar ghost", "scene-comfynode-pop"]);
  expect(below()!.querySelector(".scene-cardgen-bar")!.getAttribute("aria-hidden")).toBe("true");
  act(() => {
    comfy.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
  });
  const bar = below()!.querySelector(".scene-cardgen-bar")!;
  expect([bar.className, bar.getAttribute("aria-hidden")]).toEqual(["scene-cardgen-bar", null]); // 고르면 보이는 막대, 창은 같은 묶음 그대로
  expect(below()!.querySelector(".scene-comfynode-pop")).not.toBeNull();
  // 넓이 규칙 — 묶음 = 내용(막대) 넓이, 창 = 묶음 넓이, Comfy 막대를 카드 넓이로 늘리던 규칙은 없음
  expect(rule(".scene-comfynode-below")).toMatch(/width: max-content/);
  expect(rule(".scene-comfynode-pop")).toMatch(/width: 0; min-width: 100%/);
  expect(rule(".scene-comfynode-below > .scene-cardgen-bar.ghost")).toMatch(/visibility: hidden/);
  expect(sceneCss).not.toMatch(/\.scene-cardgen-bar\.comfy/);
});

it("조절 칸과 미디어 칸이 모두 0개면 머리줄에 ⚙ 가 없다(K6)", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, params: [] } }] });
  pickComfy();
  const head = view.container.querySelector(".scene-comfy-toolbar .scene-comfynode-actions")!;
  expect([...head.querySelectorAll("button")].map((item) => item.textContent?.trim())).toEqual(["IN", "P", "↻"]);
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
  key("u");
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
  expect(inside()?.textContent).toContain("새 내용"); // H4 h4-memory: 조회 실패는 마지막 완전한 출력 이름을 지우지 않는다.
  expect(inside()?.querySelector(".comfy-inside-notice")?.textContent).toContain('노드 정보를 새로 받지 못함');
});

it.each([401, 500, 409, 'AbortError'] as const)('review 2 parse failure %s clears newly remembered reasons; conflict and abort leave the cache untouched', async failure => {
  const { comfyDisplayFor } = await import('../src/lib/comfyDisplayMetadata');
  await mount(); enter();
  await act(async () => parses[0].resolve({ ...result('kept'), metadata_status: { reason: 'cloud_error', target: 'cloud' } }));
  const before = comfyDisplayFor(content)!;
  key('u'); enter();
  const error = failure === 'AbortError' ? Object.assign(new Error('aborted'), { name: 'AbortError' }) : Object.assign(new Error('failed'), { status: failure });
  await act(async () => parses[1].reject(error));
  expect(inside()!.textContent).toContain('kept');
  expect(inside()!.querySelectorAll('[data-node-id]')).toHaveLength(2);
  const after = comfyDisplayFor(content)!;
  if (failure === 409 || failure === 'AbortError') {
    expect(after).toBe(before);
    expect(inside()!.querySelector('.comfy-inside-notice')).toBeNull();
  } else {
    expect(after.sources.Source).toEqual({ ...before.sources.Source, source: 'memory' });
    expect(after.statuses.Source).toBeUndefined();
    expect(inside()!.querySelector('.comfy-inside-notice')!.textContent).toContain('노드 정보를 새로 받지 못함');
    expect(inside()!.querySelector('.comfy-inside-notice')!.textContent).not.toContain('Comfy Cloud 오류 응답');
  }
  expect(saved).not.toHaveBeenCalled();
});

it('review 6 socket descriptions follow the current hub feature without changing graph metadata', async () => {
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { dynamicFixture } = await import('./comfyDynamicFixture');
  const { setHubFeatures } = await import('../src/lib/hubFeatures');
  const f = dynamicFixture(), candidates: never[] = [], roles = {};
  const render = () => act(() => view.root.render(<ComfyInsideView sceneName="features" workflowName="features" content={f.content} metadata={f.metadata}
    candidates={candidates} inputBindingVersion={2} inputRoles={roles} flushRef={{ current: null }}
    onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  setHubFeatures([]); render();
  for (const supported of [false, true, false]) {
    act(() => setHubFeatures(supported ? ['comfy_dynamic_inputs_v1'] : []));
    const description = inside()!.querySelector('[data-physical-key="7|model.reference_images.image_1"]')!.getAttribute('aria-description')!;
    expect(description.startsWith('R: Ref · 잇기/떼기 가능')).toBe(supported);
    expect(description.includes('허브의 동적 입력 지원이 필요합니다')).toBe(!supported);
  }
});

it('H4 elapsed display age does not disable current inside cuts', async () => {
  await mount(); enter();
  await act(async () => { parses[0].resolve(result('current')); });
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301000);
  act(() => changeScene({ ...initial, name: 'clock advanced' }));
  key('y');
  expect(inside()!.querySelector('.comfy-inside-viewport')!.classList.contains('cutting')).toBe(true);
  expect(inside()!.textContent).not.toContain('현재 노드 정보가 필요합니다');
});

it('H4 aborted inside query does not mark the latest display response as memory', async () => {
  await mount(); enter();
  await act(async () => { parses[0].resolve(result('current')); });
  key('u'); enter();
  await act(async () => { parses[1].reject(new DOMException('superseded', 'AbortError')); });
  expect(inside()!.textContent).toContain('current');
  expect(inside()!.querySelector('.comfy-inside-notice')).toBeNull();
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
  pickComfy("comfy"); click(view.container.querySelector(".scene-comfy-toolbar [data-comfy-enter]")!);
  key("u");
  pickComfy("second"); click(view.container.querySelector(".scene-comfy-toolbar [data-comfy-enter]")!);
  await act(async () => { parses[1].resolve(result("두 번째 카드")); });
  await act(async () => { parses[0].resolve(result("앞 카드")); });
  expect(inside()?.textContent).toContain("두 번째 카드");
  expect(inside()?.textContent).not.toContain("앞 카드");
});

const row = (key: string) => inside()!.querySelector<HTMLElement>(`[data-param-key="${key}"]`)!;
const dot = (key: string) => row(key).querySelector<HTMLButtonElement>(".comfy-inside-dot")!;
const valueButton = (key: string) => row(key).querySelector<HTMLButtonElement>(".comfy-inside-value")!;
function chooseRole(keyName: string, role: "Multimodal" | "Prompt" | "Option") {
  if (role === "Option") click(dot(keyName));
  else { act(() => dot(keyName).focus()); key(role === "Multimodal" ? "r" : "t", {}, dot(keyName)); }
}

it("2D dots expose focus, R/T instructions and role state without a context menu", async () => {
  cacheEditingMetadata = true;
  const api = JSON.stringify({ "1": { class_type: "LoadImage", inputs: { image: "file.png" } },
    "7": { class_type: "Seedance", inputs: { "model.prompt": "file", duration: 5 } } });
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content: api, inputBindingVersion: 2, inputRoles: {}, params: [], paramExposed: [] } }] });
  enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result("VIDEO"), candidates: [], node_metadata: {
    LoadImage: { input_types: { image: "COMBO" }, outputs: [], api_node: false },
    Seedance: { input_types: { "model.prompt": "STRING", duration: "INT" }, outputs: [], api_node: true },
  } })); });
  for (const keyName of ["1|image", "7|model.prompt"]) {
    expect(dot(keyName).hasAttribute("aria-haspopup")).toBe(false);
    expect(dot(keyName).getAttribute("aria-description")).toContain("R: Ref");
    act(() => { dot(keyName).focus(); dot(keyName).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(dot(keyName));
    expect(inside()!.querySelector('[role="menu"]')).toBeNull();
  }
  chooseRole("1|image", "Multimodal");
  expect(dot("1|image").getAttribute("aria-pressed")).toBe("true");
  expect(row("1|image").classList.contains("role-multimodal")).toBe(true);
  chooseRole("7|model.prompt", "Prompt");
  expect(cfg().inputRoles?.["7|model.prompt"]).toBe("prompt");
  expect(inside()!.querySelector('[data-input-node="ref"]')).not.toBeNull();
  expect(inside()!.querySelector('[data-input-node="text"]')).not.toBeNull();
  expect(inside()!.querySelectorAll('[data-cut-role]')).toHaveLength(2);
  click(dot("7|model.prompt"));
  expect(cfg().paramExposed).toContain("7|model.prompt");
  expect(cfg().inputRoles).not.toHaveProperty("7|model.prompt");
  chooseRole("1|image", "Prompt");
  expect(inside()!.textContent).toContain("STRING 글 칸 정의 필요");
  chooseRole("1|image", "Multimodal");
  expect(cfg().inputRoles).not.toHaveProperty("1|image");
});

it("C1 Prompt 입력 행과 실행은 같은 model.prompt를 쓰고 아래 파라미터에는 Option만 보인다", async () => {
  const api = JSON.stringify({ "7": { class_type: "Seedance", inputs: { "model.prompt": "파일 글", duration: 5 } } });
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content: api, inputBindingVersion: 2,
    inputRoles: { "7|model.prompt": "prompt" }, paramExposed: ["7|duration"], params: [
      { key: "7|model.prompt", type: "text", label: "prompt", inputType: "STRING" }, { key: "7|duration", type: "number", label: "duration" },
    ] } }, { id: "t", kind: "text", x: -100, y: 0, text: "연결 글" }], edges: [{ id: "prompt", from: "t", to: "comfy", comfyInput: "7|model.prompt" }] });
  openParams();
  const pop = view.container.querySelector(".scene-comfynode-pop")!;
  expect(pop.querySelector('[data-input-key="7|model.prompt"]')?.textContent).toContain("연결 글Prompt");
  expect(pop.querySelectorAll(".scene-comfynode-param")).toHaveLength(1);
  expect(pop.querySelector(".scene-comfynode-param")?.textContent).toContain("duration");
  const { prepareSceneComfyInputs } = await import("../src/lib/sceneComfyInputs");
  const doc = screen.current!.snapshot();
  const snapshot = prepareSceneComfyInputs("comfy", {}, doc.cards, doc.edges, {}, {});
  expect(snapshot.textParamKeys).toEqual(["7|model.prompt"]);
  expect(snapshot.drivenParamValues["7|model.prompt"]).toBe("연결 글");
});
/** 바깥 카드의 파라미터는 카드 밑 '파라미터' 창에 있다(Jay 11-26) — 머리줄 ⚙ 를 눌러 고정해 연다(11-27). */
function openParams() {
  pickComfy();
  if (!view.container.querySelector(".scene-comfynode-pop")) click(view.container.querySelector(".scene-comfy-toolbar .scene-comfynode-gear")!);
}
const cfg = () => screen.current!.snapshot().cards.find((item) => item.id === "comfy")!.comfyCfg!;

function legacyInsideFixture(inputBindingVersion: 1 | undefined, withParams = true) {
  const content = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "file.png" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: "old" } },
    "3": { class_type: "Target", inputs: { text: "new" } },
  });
  const metadata: ComfyMetadata = { ...loaderInfo,
    CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false,
      input_definitions: [{ field: "text", type: "STRING", widget: true, forceInput: false, required: true }] },
    Target: { input_types: { image: "IMAGE", text: "STRING" }, outputs: [], api_node: false, input_definitions: [
      { field: "image", type: "IMAGE", widget: false, forceInput: true, required: true },
      { field: "text", type: "STRING", widget: true, forceInput: false, required: true },
    ] },
  };
  const legacyCard: SceneCard = { ...card, comfyCfg: { content, inputBindingVersion,
    paramExposed: inputBindingVersion === 1 ? ["1|image"] : [],
    ...(withParams ? { params: [{ key: "2|text", label: "text", type: "text" }] } : {}) } };
  return { content, metadata, card: legacyCard, scene: { ...initial, cards: [legacyCard] } };
}

it.each([undefined, 1] as const)("N1 버전 %s의 저장 쪽 파생 선과 점은 노출 여부와 무관하게 같은 역할이다", async version => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const f = legacyInsideFixture(version), onRole = vi.fn();
  f.card.comfyCfg!.paramExposed = [];
  act(() => view.root.render(<ComfyInsideView sceneName="legacy" workflowName="legacy" {...f.card.comfyCfg} content={f.content}
    metadata={f.metadata} candidates={[]} flushRef={{ current: null }} onRole={onRole} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const keys = version === undefined ? ["1|image", "2|text"] : ["2|text"];
  expect([...inside()!.querySelectorAll('[data-cut-role]')].map(path => path.getAttribute('data-cut-role'))).toEqual(keys);
  for (const key of keys) {
    expect(dot(key).getAttribute("aria-pressed")).toBe("true");
    expect(row(key).classList.contains(key === "1|image" ? "role-multimodal" : "role-prompt")).toBe(true);
  }
  expect(onRole).not.toHaveBeenCalled();
});

it.each([undefined, 1] as const)("N1 params 없는 버전 %s 카드는 화면만의 Text 노드·선을 만들지 않는다", async version => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const f = legacyInsideFixture(version, false), onRole = vi.fn();
  f.card.comfyCfg!.paramExposed!.push("2|text");
  act(() => view.root.render(<ComfyInsideView sceneName="legacy" workflowName="legacy" {...f.card.comfyCfg} content={f.content}
    metadata={f.metadata} candidates={[]} flushRef={{ current: null }} onRole={onRole} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(inside()!.querySelector('[data-input-node="text"]')).toBeNull();
  expect(inside()!.querySelector('[data-cut-role="2|text"]')).toBeNull();
  expect(row("2|text").classList.contains("role-prompt")).toBe(false);
  expect(f.card.comfyCfg!.params).toBeUndefined(); expect(onRole).not.toHaveBeenCalled();
});

it.each([
  [undefined, "ref", "wire"], [1, "text", "wire"], [1, "ref", "key"], [undefined, "text", "key"],
] as const)("N1 버전 %s %s %s는 현재 노드 정보가 있으면 보이는 노드로 전환한다", async (version, kind, action) => {
  capturePointers(); cacheEditingMetadata = true;
  const { setHubFeatures } = await import("../src/lib/hubFeatures");
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = legacyInsideFixture(version);
  await mount(f.scene); enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); });
  const keyName = kind === "ref" ? "3|image" : "3|text", input = dot(keyName);
  saved.mockClear();
  if (action === "key") key(kind === "ref" ? "r" : "t", {}, input);
  else {
    const output = inside()!.querySelector(`[data-input-node="${kind}"] [data-input-output]`)!;
    expect(output).not.toBeNull();
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: vi.fn(() => [input]) });
    pointer(output, "pointerdown", 10, 10); pointer(input, "pointermove", 50, 50); pointer(input, "pointerup", 50, 50);
  }
  expect(cfg().inputBindingVersion).toBe(3);
  expect(cfg().inputRoles?.[keyName]).toBe(kind === "ref" ? "multimodal" : "prompt");
  expect(cfg().inputNodes!.find(node => node.id === cfg().inputNodeOf?.[keyName])?.kind).toBe(kind);
  expect(inside()!.textContent).not.toContain("입력 연결을 적용하지 못했습니다");
  expect(saved).toHaveBeenCalledOnce();
});

it.each([
  [undefined, "ref", "wire"], [1, "text", "wire"], [1, "ref", "key"], [undefined, "text", "key"],
] as const)("N1 버전 %s %s %s는 현재 노드 정보가 없으면 안내하고 저장하지 않는다", async (version, kind, action) => {
  capturePointers();
  const { cacheComfyDisplayMetadata } = await import("../src/lib/comfyDisplayMetadata");
  const f = legacyInsideFixture(version);
  cacheComfyDisplayMetadata(f.content, { node_metadata: f.metadata });
  await mount(f.scene); enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: {} })); });
  const before = structuredClone(cfg()), input = dot(kind === "ref" ? "1|image" : "3|text");
  saved.mockClear();
  if (action === "key") key(kind === "ref" ? "r" : "t", {}, input);
  else {
    const output = inside()!.querySelector(`[data-input-node="${kind}"] [data-input-output]`)!;
    expect(output).not.toBeNull();
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: vi.fn(() => [input]) });
    pointer(output, "pointerdown", 10, 10); pointer(input, "pointermove", 50, 50); pointer(input, "pointerup", 50, 50);
  }
  expect(inside()!.textContent).toContain("현재 노드 정보가 필요합니다");
  expect(inside()!.textContent).not.toContain("입력 연결을 적용하지 못했습니다");
  expect(cfg()).toEqual(before); expect(saved).not.toHaveBeenCalled();
});

it("N1 params 없는 v1 카드의 T는 화면 전용 id 없이 새 Text로 전환한다", async () => {
  cacheEditingMetadata = true;
  const f = legacyInsideFixture(1, false);
  await mount(f.scene); enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); });
  expect(inside()!.querySelector('[data-input-node="text"]')).toBeNull();
  key("t", {}, dot("3|text"));
  expect(cfg().inputBindingVersion).toBe(3); expect(cfg().inputRoles?.["3|text"]).toBe("prompt");
  expect(inside()!.querySelector('[data-input-node="text"]')).not.toBeNull();
  expect(inside()!.textContent).not.toContain("입력 연결을 적용하지 못했습니다");
});

it("B review 1 v2 Option 클릭 켬·끔은 메타 실패 뒤에도 v2를 유지하고 Undo 한 번으로 복원한다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, inputBindingVersion: 2, inputRoles: {}, paramExposed: [] } }] });
  enter();
  await act(async () => { parses[0].resolve(result("출력")); });
  click(dot("1|seed"));
  expect(cfg().paramExposed).toEqual(["1|seed"]);
  const enabled = structuredClone(cfg());
  key("u"); enter();
  await act(async () => { parses.at(-1)!.reject(new Error("synthetic metadata failure")); });
  saved.mockClear();
  click(dot("1|seed"));
  expect(cfg()).toMatchObject({ inputBindingVersion: 2, paramExposed: [], inputRoles: {} });
  expect(cfg().inputNodes).toBeUndefined(); expect(cfg().inputNodeOf).toBeUndefined();
  expect(saved).toHaveBeenCalledOnce();
  key("z", { ctrlKey: true }); expect(cfg()).toEqual(enabled);
});

it("B review 5 무효 역할 해제는 현재 메타 안내를 보이고 노드 정보를 받으면 해제할 수 있다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, inputBindingVersion: 2,
    inputRoles: { "1|missing": "prompt" }, params: [{ key: "1|missing", label: "missing", type: "text", inputType: "STRING" }] } }] });
  enter();
  await act(async () => { parses[0].resolve({ ...result(""), node_metadata: {} }); });
  saved.mockClear();
  click(inside()!.querySelector<HTMLButtonElement>(".comfy-inside-invalid-role")!);
  expect(inside()!.textContent).toContain("현재 노드 정보가 필요합니다");
  expect(cfg().inputRoles).toEqual({ "1|missing": "prompt" }); expect(saved).not.toHaveBeenCalled();
  key("u"); enter();
  cacheEditingMetadata = true;
  await act(async () => { parses.at(-1)!.resolve(result("복구")); });
  click(inside()!.querySelector<HTMLButtonElement>(".comfy-inside-invalid-role")!);
  expect(cfg().inputRoles).toEqual({}); expect(cfg().inputBindingVersion).toBe(3);
  expect(saved).toHaveBeenCalledOnce();
});

it.each([1, 2])("B review 4·9·10 v%s Text 번호는 유효 Prompt 순서이며 각 칸의 $&를 보존한다", async version => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { comfyInputPorts } = await import("../src/lib/sceneEdges");
  const content = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { "text$&": "a", "prompt$&": "b", seed: 1 } } });
  const metadata: ComfyMetadata = { CLIPTextEncode: { input_types: { "text$&": "STRING", "prompt$&": "STRING", seed: "INT" }, outputs: [], api_node: false,
    input_definitions: ["text$&", "prompt$&"].map(field => ({ field, type: "STRING", required: true, widget: true, forceInput: false })) } };
  const params = ["1|prompt$&", "1|text$&"].map(key => ({ key, label: key, type: "text" as const, inputType: "STRING" }));
  const config = { content, inputBindingVersion: version, params, paramExposed: ["1|text$&", "1|prompt$&"],
    inputRoles: version === 2 ? { "1|seed": "prompt" as const, "1|prompt$&": "prompt" as const, "1|text$&": "prompt" as const } : undefined };
  act(() => view.root.render(<ComfyInsideView sceneName="order" workflowName="order" {...config} metadata={metadata} candidates={[]}
    flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const nodes = [...inside()!.querySelectorAll<HTMLElement>('[data-input-node="text"]')];
  expect(nodes.map(node => node.querySelector(".comfy-inside-input-number")!.textContent)).toEqual(["1", "2"]);
  expect(nodes.map(node => node.querySelector(".comfy-inside-input-target")!.textContent)).toEqual(["→ prompt$&", "→ text$&"]);
  expect(nodes.map(node => node.querySelector<HTMLElement>(".comfy-inside-input-target")!.title)).toEqual(["prompt$&", "text$&"]);
  if (version === 2) expect(comfyInputPorts(config, metadata).filter(port => port.lane === "text").map(port => port.title))
    .toEqual(["Text 1 · 1|prompt$&", "Text 2 · 1|text$&"]);
});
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

it.each([undefined, 1])("B4 버전 %s 카드의 첫 Option 편집은 입력 버전을 유지하며 choices·수동값·Undo/Redo 보존", async (inputBindingVersion) => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, inputBindingVersion, paramExposed: [] } }] });
  enter();
  const parsed = result("출력");
  parsed.candidates = [{ node_id: "1", class_type: "Source", title: "그림 원본", field: "seed", value: 7,
    type: "number", label: "시드", choices: [7, 9], curated: true, exposed: false }];
  await act(async () => { parses[0].resolve(parsed); });
  click(dot("1|seed"));
  expect(cfg().params).toEqual([{ key: "1|seed", label: "시드", type: "number", choices: [7, 9], inputType: "INT" }]);
  expect(cfg().inputBindingVersion).toBe(inputBindingVersion); // B4: Option은 미디어·Prompt 입력 역할을 바꾸지 않는다.
  expect(cfg().inputRoles).toBeUndefined();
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
  expect(dot("1|seed").disabled).toBe(false); // 2D: 초점·R/T 안내는 유지하고 Option 변경은 검사한다.
  await act(async () => { parses[0].reject(new Error("ComfyUI 꺼짐")); });
  expect(dot("1|seed").disabled).toBe(false); // 조회 실패면 칸 이름 그대로 켤 수 있다
  editValue("1|seed", "12");
  expect(cfg().paramValues).toEqual({ "1|seed": 12 });
  expect(row("1|seed").classList.contains("changed")).toBe(true);
  openParams();
  expect(changesChip(1)!.hasAttribute("data-comfy-enter")).toBe(true); // GPU 검사 중에도 눌림
  // Jay 11-27 시안 B — 이름줄 바로 아래 칩 줄의 주황 칩(연필 + 개수)
  expect(changesChip(1)!.closest(".scene-comfynode-pophd")).not.toBeNull();
  expect(changesChip(1)!.textContent).toBe("1");
  click(row("1|seed").querySelector(".comfy-inside-reset")!);
  expect(cfg().paramValues).toEqual({});
  expect(valueButton("1|seed").textContent).toContain("7");
  expect(row("1|seed").classList.contains("changed")).toBe(false);
  expect(changesChip(1)).toBeNull();
  editValue("1|seed", "7");
  expect(cfg().paramValues).toEqual({});
  editValue("1|seed", "8");
  key("u");
  click(changesChip(1)!);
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
  cacheEditingMetadata = true;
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
  await act(async () => { parses[0].resolve({ ...result("출력"), node_metadata: { CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } } }); });
  chooseRole("1|text", "Prompt"); // 같은 Prompt를 고르면 역할 해제. 왼쪽 클릭은 Option 전환이다.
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

it("C1 옛 카드 미디어 왼쪽 클릭은 무변경, R 전환은 모든 로더 Multimodal·K7·Undo 한 번", async () => {
  cacheEditingMetadata = true;
  const mediaContent = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "one.png" } },
    "2": { class_type: "LoadImage", inputs: { image: "two.png" } },
  });
  const value: Scene = { ...initial, cards: [{ ...card, comfyCfg: { content: mediaContent, paramExposed: [] } },
    { id: "ref", kind: "reference", x: -300, y: 0, refs: [{ type: "image", file_path: "/media/photo.png" }] }],
    edges: [{ id: "old-ref", from: "ref", to: "comfy" }] };
  await mount(value); enter();
  await act(async () => { parses[0].resolve({ ...result(''), node_metadata: loaderInfo }); });
  expect(saved).not.toHaveBeenCalled();
  expect(cfg()).not.toHaveProperty("inputBindingVersion");
  // 옛 카드 자동 파생 선과 점 기준을 맞춤(N1)
  expect(dot("1|image").getAttribute("aria-pressed")).toBe("true");
  expect(dot("2|image").getAttribute("aria-pressed")).toBe("true");
  click(dot("1|image"));
  expect(cfg()).not.toHaveProperty("inputBindingVersion");
  expect(saved).not.toHaveBeenCalled();
  chooseRole("1|image", "Multimodal");
  expect(cfg().inputBindingVersion).toBe(3);
  expect(cfg().inputRoles).toEqual({ "1|image": "multimodal", "2|image": "multimodal" });
  expect(cfg().paramExposed).toEqual([]);
  const current = screen.current!.snapshot();
  expect(current.edges).toEqual([{ ...value.edges[0], role: "ref", comfyInput: `$ref|${cfg().inputNodeOf!["1|image"]}` }]);
  expect(current.edges[0].from).toBe(value.edges[0].from);
  const { comfyMediaAssignment } = await import("../src/lib/sceneComfyInputs");
  const assignment = comfyMediaAssignment("comfy", current.cards, current.edges, {});
  expect(assignment.media[0].target).toEqual({ node_id: "1", field: "image" });
  expect(assignment.rows.find(row => row.key === "2|image")?.mode).toBe("파일 그대로");
  key("z", { ctrlKey: true });
  expect(cfg()).not.toHaveProperty("inputBindingVersion");
  expect(cfg().paramExposed).toEqual([]);
  expect(screen.current!.snapshot().edges).toEqual(value.edges);
});

it("미디어는 입력점만 켜고 큰 정수·구조 값은 점과 편집이 잠긴다", async () => {
  cacheEditingMetadata = true;
  const blockedContent = '{"1":{"class_type":"LoadImage","inputs":{"image":"source.png","seed":9007199254740993,"object":{}}},"2":{"class_type":"VHS_LoadVideoPath","inputs":{"video":"clip.mp4"}}}';
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content: blockedContent } }] }); enter();
  await act(async () => { parses[0].resolve({ ...result(''), node_metadata: loaderInfo }); });
  for (const key of ["1|seed", "1|object"]) {
    expect(dot(key).disabled).toBe(false); // 2D: 초점·R/T 거절 이유는 읽을 수 있다.
    expect(valueButton(key).disabled).toBe(true);
  }
  for (const key of ["1|image", "2|video"]) {
    expect(dot(key).disabled).toBe(false);
    expect(valueButton(key).disabled).toBe(true);
  }
  click(dot("1|image"));
  expect(cfg().inputRoles).toBeUndefined(); // C1: 왼쪽 클릭은 미디어 역할을 켜지 않는다.
  chooseRole("1|image", "Multimodal");
  expect(cfg().inputRoles?.["1|image"]).toBe("multimodal");
  expect(cfg().params).toEqual([]);
  expect(cfg().paramValues).not.toHaveProperty("1|image");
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
  openParams();
  expect(changesChip(3)).not.toBeNull();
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
    paramValues={{ "1|seed": 9 }} readOnly flushRef={{ current: null }} onEdit={edit} onRole={expose}
    onUndo={undo} onRedo={vi.fn()} onExit={exit} />));
  expect(dot("1|seed").hasAttribute("aria-haspopup")).toBe(false);
  expect(valueButton("1|seed").disabled).toBe(true);
  expect(row("1|seed").querySelector<HTMLButtonElement>(".comfy-inside-reset")?.disabled).toBe(true);
  key("z", { ctrlKey: true });
  expect(undo).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled(); expect(expose).not.toHaveBeenCalled();
  key("u"); expect(exit).toHaveBeenCalledOnce();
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
  const metadata: ComfyMetadata = {};
  const render = (values = {}, workflow = chain) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={workflow} metadata={metadata}
    paramValues={values} flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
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
    flushRef={{ current: null }} onEdit={edit} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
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
    flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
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
    onEdit={vi.fn()} onRole={expose} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  click(dot("1|steps"));
  expect(expose).not.toHaveBeenCalled();
  expect(dot("1|seed").disabled).toBe(false);
  click(dot("1|seed"));
  expect(expose).toHaveBeenCalledWith("1|seed", undefined, expect.objectContaining({ key: "1|seed" }), true); // B4: Option만 해제한다는 뜻을 별도로 전달한다.
});

function pointer(target: Element, type: string, x: number, y: number) {
  act(() => { target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }),
    { pointerId: 17, button: 0, clientX: x, clientY: y })); });
}
function capturePointers() {
  Object.defineProperty(Element.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
  Object.defineProperty(Element.prototype, "releasePointerCapture", { configurable: true, value: vi.fn() });
  Object.defineProperty(Element.prototype, "hasPointerCapture", { configurable: true, value: () => true });
}

it("2D Y cuts only replaceable active wires; keyup finishes at pointerup, blur/Escape/cancel abort", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { cutFixture } = await import("./comfyDynamicFixture");
  const f = cutFixture(), raw = JSON.parse(f.content);
  raw["7"].inputs.unsupported = ["1", 0];
  const onCut = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="cut" workflowName="cut" content={JSON.stringify(raw)} metadata={f.metadata}
    candidates={[]} inputBindingVersion={2} inputRoles={{}} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()}
    onCutLinks={onCut} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  const hit = inside()!.querySelector('[data-cut-key="7|model.prompt"]')!;
  const model = inside()!.querySelector('[data-cut-key="7|unsupported"]')!;
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: vi.fn(() => [hit, model]) });
  key("y"); expect(viewport.classList.contains("cutting")).toBe(true);
  pointer(viewport, "pointerdown", 20, 30); pointer(viewport, "pointermove", 90, 50);
  expect(inside()!.querySelector(".scene-cut-stroke")).not.toBeNull();
  expect(inside()!.querySelector(".comfy-inside-marquee")).toBeNull();
  pointer(viewport, "pointerup", 90, 50);
  expect(onCut).toHaveBeenCalledWith(["7|model.prompt"], []);
  expect(inside()!.textContent).toContain("Ref·Text 로 바꿀 수 없는 선 1개");
  key("y"); pointer(viewport, "pointerdown", 10, 10);
  act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "y" })));
  expect(viewport.classList.contains("cutting")).toBe(false);
  expect(inside()!.querySelector(".scene-cut-stroke")).not.toBeNull();
  expect(onCut).toHaveBeenCalledTimes(1);
  pointer(viewport, "pointermove", 30, 35); pointer(viewport, "pointerup", 40, 45);
  expect(onCut).toHaveBeenCalledTimes(2);
  expect(inside()!.querySelector(".scene-cut-stroke")).toBeNull();
  for (const finish of ["blur", "Escape", "pointercancel"]) {
    key("y"); pointer(viewport, "pointerdown", 10, 10);
    if (finish === "Escape") key("Escape");
    else if (finish === "pointercancel") pointer(viewport, finish, 10, 10);
    else act(() => window.dispatchEvent(new Event("blur")));
    expect(viewport.classList.contains("cutting")).toBe(false);
    expect(inside()!.querySelector(".scene-cut-stroke")).toBeNull();
  }
  expect(onCut).toHaveBeenCalledTimes(2);
  delete (document as unknown as Record<string, unknown>).elementsFromPoint;
});

it("delete_only_consumes_selected_input_node", async () => {
  capturePointers();
  await mount(); enter();
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  pointer(nodeBox("1"), "pointerdown", 20, 20); pointer(viewport, "pointerup", 20, 20);
  expect(nodeBox("1").getAttribute("aria-selected")).toBe("true");
  const event = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
  const before = cfg(); saved.mockClear();
  act(() => inside()!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
  expect(cfg()).toEqual(before); expect(saved).not.toHaveBeenCalled();
});

it.each(["ref", "text"] as const)("delete_only_consumes_selected_input_node restores %s with one Undo", async kind => {
  cacheEditingMetadata = true;
  capturePointers();
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const before = { ...card.comfyCfg!, inputBindingVersion: 2,
    insideLayout: { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(content), nodes: {}, inputs: { [kind]: { x: -200, y: 20 } } } };
  await mount({ ...initial, cards: [{ ...card, comfyCfg: before }] }); enter();
  await act(async () => parses.forEach(parse => parse.resolve(result(""))));
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  pointer(inside()!.querySelector(`[data-input-node="${kind}"]`)!, "pointerdown", 20, 20);
  pointer(viewport, "pointerup", 20, 20);
  const snapshot = cfg(); saved.mockClear();
  const event = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
  act(() => inside()!.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(inside()!.querySelector(`[data-input-node="${kind}"]`)).toBeNull();
  expect(saved).toHaveBeenCalledOnce();
  key("z", { ctrlKey: true });
  expect(cfg()).toEqual(snapshot);
  expect(inside()!.querySelector(`[data-input-node="${kind}"]`)).not.toBeNull();
});

it("input_menu_tab_cycles_both_directions", async () => {
  await mount(); enter();
  act(() => (inside() as HTMLElement).focus()); key("Tab");
  const menu = inside()!.querySelector('[role="menu"]')!;
  const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button')];
  expect(document.activeElement).toBe(buttons[0]);
  key("Tab", { shiftKey: true }, document.activeElement!); expect(document.activeElement).toBe(buttons[1]);
  key("Tab", {}, document.activeElement!); expect(document.activeElement).toBe(buttons[0]);
  for (let index = 0; index < 4; index++) {
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => document.activeElement!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true); expect(document.activeElement).toBe(buttons[(index + 1) % 2]);
    expect(inside()!.querySelector('[role="menu"]')).toBe(menu);
  }
  key("Escape", {}, document.activeElement!); expect(inside()!.querySelector('[role="menu"]')).toBeNull();
});

it("2D Tab creates Ref/Text at the pointer; sockets reject original wires, support R/T, and input-node drag/Delete save once", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const { setHubFeatures } = await import("../src/lib/hubFeatures");
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = cutFixture(), placed = vi.fn(), moved = vi.fn(), deleted = vi.fn(), role = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="keys" workflowName="keys" content={f.content} metadata={f.metadata}
    candidates={[]} inputBindingVersion={2} inputRoles={{ "7|model.reference_images": "multimodal" }}
    insideLayout={{ v: 1, source: "manual", contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -200, y: 10 } } }}
    flushRef={{ current: null }} onRole={role} onEdit={vi.fn()} onPlaceInput={placed} onMoveNodes={moved} onDeleteInputs={deleted} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  pointer(viewport, "pointermove", 200, 150);
  act(() => (inside() as HTMLElement).focus()); key("Tab", {}, inside()!);
  expect(inside()!.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
  key("t", {}, document.activeElement!);
  expect(placed).toHaveBeenCalledWith("text", expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }));
  click(valueButton("7|model"));
  const editor = row("7|model").querySelector("select")!;
  key("Tab", {}, editor);
  expect(inside()!.querySelector('[role="menu"]')).toBeNull();
  expect(placed).toHaveBeenCalledTimes(1);
  key("Escape", {}, editor);
  chooseRole("7|model.prompt", "Prompt");
  expect(role).not.toHaveBeenCalled(); expect(inside()!.textContent).toContain("먼저 Y 로 선을 끊으세요");
  expect(dot("7|model.prompt").disabled).toBe(false);
  expect(dot("7|model.prompt").getAttribute("aria-description")).toContain("먼저 Y 로 선을 끊으세요");
  expect(dot("7|model.prompt").hasAttribute("aria-haspopup")).toBe(false);
  const ref = inside()!.querySelector('[data-input-node="ref"]')!;
  pointer(ref, "pointerdown", 20, 20); pointer(viewport, "pointermove", 50, 60); pointer(viewport, "pointerup", 50, 60);
  expect(moved).toHaveBeenCalledOnce();
  expect(moved.mock.calls[0][1]).toEqual({ ref: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }) });
  act(() => (inside() as HTMLElement).focus()); key("Delete", {}, inside()!);
  expect(deleted).toHaveBeenCalledExactlyOnceWith(["ref"], ["$ref"]);
  setHubFeatures([]);
});

it("2D background R/Tab stay inside the card and Ctrl+Y never enters cutting mode", async () => {
  cacheEditingMetadata = true;
  await mount(); enter();
  await act(async () => parses.forEach(parse => parse.resolve(result(""))));
  const count = screen.current!.snapshot().cards.length;
  key("r");
  expect(cfg().inputNodes?.find(node => node.kind === "ref")).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
  expect(screen.current!.snapshot().cards).toHaveLength(count);
  key("y", { ctrlKey: true });
  expect(inside()!.querySelector(".cutting")).toBeNull();
  key("Tab"); expect(inside()!.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
  key("Escape", {}, document.activeElement!);
  expect(inside()!.querySelector('[role="menu"]')).toBeNull();
  expect(screen.current!.snapshot().cards).toHaveLength(count);
});

it("2D uses actual focus for blank R/T and Tab; browser modifiers and focused buttons keep their keys", async () => {
  cacheEditingMetadata = true;
  await mount(); enter();
  await act(async () => parses.forEach(parse => parse.resolve(result(""))));
  const root = inside() as HTMLElement, viewport = root.querySelector<HTMLElement>(".comfy-inside-viewport")!;
  const back = button(root, "캔버스 · 안쪽 시험");
  act(() => back.focus()); key("r"); key("Tab", {}, back);
  expect(cfg().insideLayout?.inputs).toBeUndefined(); expect(root.querySelector('[role="menu"]')).toBeNull();
  act(() => root.focus());
  for (const modifier of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) { key("r", modifier); key("t", modifier); }
  expect(cfg().insideLayout?.inputs).toBeUndefined();
  pointer(viewport, "pointermove", 110, 160); key("r");
  const first = cfg().inputNodes!.find(node => node.kind === "ref")!;
  pointer(viewport, "pointermove", 210, 260); key("r");
  expect(cfg().inputNodes!.filter(node => node.kind === "ref")).toHaveLength(2);
  expect(cfg().inputNodes!.filter(node => node.kind === "ref")[1]).not.toEqual(first);
  expect(root.querySelector('[role="menu"]')).toBeNull();
  act(() => viewport.focus()); key("t", {}, viewport);
  expect(cfg().inputNodes?.find(node => node.kind === "text")).toBeDefined();
  key("Tab"); const menu = root.querySelector('[role="menu"]'); expect(menu).not.toBeNull();
  key("Tab", { repeat: true }, document.activeElement!); expect(root.querySelector('[role="menu"]')).toBe(menu);
});

it("2D damaged cut originals block cutting and the restore button has one-step Undo", async () => {
  const cutLinks = { broken: ["2|image"] };
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...card.comfyCfg, cutLinks } }] }); enter();
  expect(inside()!.textContent).toContain("실행과 끊기 편집을 막습니다");
  key("y"); expect(inside()!.querySelector(".cutting")).toBeNull();
  const restore = button(inside()!, "이 끊김 풀기 · 원래 선 복원");
  expect(restore.title).toContain("원래 선이 돌아옵니다"); click(restore);
  expect(cfg().cutLinks).toBeUndefined(); expect(cfg().content).toBe(content);
  key("z", { ctrlKey: true }); expect(cfg().cutLinks).toEqual(cutLinks);
  expect(inside()!.querySelector('[data-cut-key="2|image"]')).not.toBeNull();
});

it("2D review N1 an unsupported MODEL cut with metadata can restore its wire with one-step Undo", async () => {
  const cutLinks = ["2|image"], metadata: ComfyMetadata = {
    Source: { input_types: { seed: "INT" }, api_node: false, input_definitions: [], outputs: [{ index: 0, name: "MODEL", type: "MODEL" }] },
    Sink: { input_types: { image: "MODEL" }, api_node: false, outputs: [],
      input_definitions: [{ field: "image", type: "MODEL", required: true, widget: false, forceInput: false }] },
  };
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content, inputBindingVersion: 2, inputRoles: {}, cutLinks } }] }); enter();
  expect(parses.length).toBeGreaterThan(0);
  await act(async () => { for (const request of parses) request.resolve({ ...result("MODEL"), node_metadata: metadata }); });
  expect(inside()!.textContent).toContain("Ref·Text로 대신할 수 없거나");
  expect(inside()!.querySelector('[data-cut-key="2|image"]')).toBeNull();
  click(button(inside()!, "이 끊김 풀기 · 원래 선 복원"));
  expect(cfg().cutLinks).toBeUndefined(); expect(cfg().content).toBe(content);
  expect(inside()!.querySelector('[data-cut-key="2|image"]')).not.toBeNull();
  key("z", { ctrlKey: true });
  expect(cfg().cutLinks).toEqual(cutLinks); expect(cfg().content).toBe(content);
  expect(inside()!.querySelector('[data-cut-key="2|image"]')).toBeNull();
});

it("2D review 2 metadata outage blocks execution without offering to restore valid cuts", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { cutFixture } = await import("./comfyDynamicFixture");
  const f = cutFixture();
  act(() => view.root.render(<ComfyInsideView sceneName="metadata" workflowName="metadata" content={f.content} metadata={{}}
    candidates={[]} cutLinks={["7|model.prompt"]} inputBindingVersion={2} inputRoles={{}} flushRef={{ current: null }}
    onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(inside()!.textContent).toContain("ComfyUI 노드 정보 필요");
  expect(inside()!.textContent).not.toContain("이 끊김 풀기");
  key("y"); expect(inside()!.querySelector(".cutting")).toBeNull();
});

it("2D review 2 restoring a damaged cut list exposes the saved linked value for explicit deletion and Undo", async () => {
  const { cutFixture } = await import("./comfyDynamicFixture");
  const f = cutFixture(), keyName = "7|model.prompt", cutLinks = [keyName, "missing|wire"];
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { ...f.card.comfyCfg, inputRoles: {}, cutLinks, paramValues: { [keyName]: "manual" } } }] }); enter();
  expect(inside()!.querySelector(`[aria-label="${keyName} 저장값 삭제"]`)).toBeNull();
  click(button(inside()!, "이 끊김 풀기 · 원래 선 복원"));
  expect(cfg().paramValues?.[keyName]).toBe("manual");
  const remove = inside()!.querySelector<HTMLButtonElement>(`[aria-label="${keyName} 저장값 삭제"]`)!;
  expect(remove).not.toBeNull(); click(remove);
  expect(cfg().paramValues?.[keyName]).toBeUndefined();
  key("z", { ctrlKey: true }); expect(cfg().paramValues?.[keyName]).toBe("manual");
  key("z", { ctrlKey: true }); expect(cfg().cutLinks).toEqual(cutLinks);
});

it("2D roles without positions auto-place inputs, zero roles hide them, and inactive cuts show a nonblocking notice", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { cutFixture } = await import("./comfyDynamicFixture");
  const f = cutFixture();
  const render = (inputRoles: Record<string, "prompt">, paramValues = {}) => act(() => view.root.render(<ComfyInsideView
    sceneName="auto" workflowName="auto" content={f.content} metadata={f.metadata} candidates={[]} inputBindingVersion={2}
    inputRoles={inputRoles} cutLinks={["7|model.prompt"]} paramValues={paramValues} flushRef={{ current: null }}
    onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render({ "7|model.prompt": "prompt" }); expect(inside()!.querySelector('[data-input-node="text"]')).not.toBeNull();
  render({}); expect(inside()!.querySelector('[data-input-node]')).toBeNull();
  render({}, { "7|model": "other" }); expect(inside()!.textContent).toContain("비활성 끊김");
  expect(inside()!.textContent).toContain("실행을 막지 않습니다"); expect(inside()!.textContent).not.toContain("실행과 끊기 편집을 막습니다");
});

it("2D dragging Text output connects the cut STRING socket; cutting its role wire only removes the role", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const f = cutFixture(), cuts = ["7|model.prompt"], onRole = vi.fn(), onCut = vi.fn();
  function render(roles: Record<string, "prompt">) {
    act(() => view.root.render(<ComfyInsideView sceneName="wire" workflowName="wire" content={f.content} metadata={f.metadata}
      candidates={[]} inputBindingVersion={2} inputRoles={roles} cutLinks={cuts}
      insideLayout={{ v: 1, source: "manual", contentKey: comfyContentKey(f.content), nodes: {}, inputs: { text: { x: -220, y: 10 } } }}
      flushRef={{ current: null }} onRole={onRole} onEdit={vi.fn()} onCutLinks={onCut} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  }
  render({});
  const output = inside()!.querySelector('[data-input-output]')!;
  pointer(output, "pointerdown", 10, 10); pointer(dot("7|model.prompt"), "pointerup", 60, 60);
  expect(onRole).toHaveBeenCalledWith("7|model.prompt", "prompt", expect.objectContaining({ inputType: "STRING" }), undefined, "$text");
  render({ "7|model.prompt": "prompt" });
  expect(dot("7|model.prompt").getAttribute("aria-pressed")).toBe("true");
  expect(dot("7|model.prompt").getAttribute("aria-description")).toContain("prompt");
  const roleWire = inside()!.querySelector('[data-cut-role="7|model.prompt"]')!;
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [roleWire] });
  key("y"); const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  pointer(viewport, "pointerdown", 20, 20); pointer(viewport, "pointerup", 30, 40);
  expect(onCut).toHaveBeenCalledWith([], ["7|model.prompt"]);
  expect(cuts).toEqual(["7|model.prompt"]); expect(f.card.comfyCfg!.content).toBe(f.content);
  delete (document as unknown as Record<string, unknown>).elementsFromPoint;
});
const nodeBox = (id: string) => inside()!.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
const nodeTitle = (id: string) => nodeBox(id).querySelector("header")!;

it("안쪽 끌기 뒤에도 앞서 바깥 카드에 놓은 API 교체는 반영된다(1C 독립 리뷰 지적 1)", async () => {
  capturePointers(); await mount();
  const next = content.replace('"seed":7', '"seed":21');
  const file = Object.assign(new File([next], "next.json", { type: "application/json" }), { text: async () => next });
  const zone = view.container.querySelector('.scene-card[data-id="comfy"] .scene-comfynode-body')!;
  act(() => { zone.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: [file], items: [] } })); });
  await settle();
  const apiParse = parses.length - 1; // 바깥 카드 API 교체의 /parse — 아직 응답 전
  enter();
  pointer(nodeTitle("1"), "pointerdown", 0, 0); pointer(nodeTitle("1"), "pointermove", 40, 30); pointer(nodeTitle("1"), "pointerup", 40, 30);
  expect(cfg().insideLayout?.source).toBe("manual");
  click(inside()!.querySelector<HTMLButtonElement>('[aria-label="자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼"]')!); // 자동 배치도 배치 전용 순번만 올린다
  expect(cfg().insideLayout).toBeUndefined();
  await act(async () => { parses[apiParse].resolve(result("새 출력")); });
  await settle();
  expect(cfg().content).toBe(next); // 전엔 끌기·자동 배치가 같은 순번을 올려 이 교체가 알림 없이 버려졌다
});

it("나중에 놓은 일반 저장 파일이 성공해도 앞서 놓은 API 교체는 반영된다(Claude 1C 합의 2차 낮음 1)", async () => {
  await mount();
  const next = content.replace('"seed":7', '"seed":22');
  const drop = (text: string, name: string) => {
    const file = Object.assign(new File([text], name, { type: "application/json" }), { text: async () => text });
    const zone = view.container.querySelector('.scene-card[data-id="comfy"] .scene-comfynode-body')!;
    act(() => { zone.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: [file], items: [] } })); });
  };
  drop(next, "next.json"); await settle();
  const apiParse = parses.length - 1; // API 교체 — /parse 응답 전
  drop(uiLayoutText, "layout.json"); await settle(); // 배치 가져오기는 /parse 없이 바로 반영
  expect(cfg().insideLayout?.source).toBe("comfyui");
  await act(async () => { parses[apiParse].resolve(result("새 출력")); });
  await settle();
  expect(cfg().content).toBe(next);
  expect(cfg().insideLayout).toBeUndefined(); // 교체는 지난 워크플로의 배치를 비운다(기존 규칙)
});

it("보드가 가져오기·자동 배치를 적용했을 때(fitEpoch)만 다시 맞추고, 배치가 바뀌는 것만으로는 맞추지 않는다(Codex 1C 합의 지적)", async () => {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const far = { v: 1 as const, source: "comfyui" as const, contentKey: comfyContentKey(content), nodes: { "1": { x: 3000, y: 2000 }, "2": { x: 3600, y: 2000 } } };
  const metadata: ComfyMetadata = {};
  const render = (layout: typeof far | undefined, fitEpoch: number) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={content}
    metadata={metadata} insideLayout={layout} fitEpoch={fitEpoch} flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(undefined, 0);
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const first = graph.style.transform;
  render(far, 0);
  expect(graph.style.transform).toBe(first); // 끌기·되돌리기·수신으로 배치만 바뀐 경우
  render(far, 1);
  expect(graph.style.transform).not.toBe(first); // 보드가 적용을 알렸다
});

it("다른 카드의 배치 가져오기가 끝나도 지금 보는 카드의 안쪽 카메라는 그대로다(Codex 1C 합의 2차 지적)", async () => {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  await mount({ ...initial, cards: [card, { ...card, id: "second", x: 400 }] });
  let finishRead!: (text: string) => void;
  const held = new Promise<string>((done) => { finishRead = done; });
  const file = Object.assign(new File(["{}"], "layout.json", { type: "application/json" }), { text: () => held });
  const zone = view.container.querySelector('.scene-card[data-id="comfy"] .scene-comfynode-body')!;
  act(() => { zone.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: [file], items: [] } })); });
  pickComfy("second"); click(view.container.querySelector(".scene-comfy-toolbar [data-comfy-enter]")!); // A 를 읽는 동안 B 로 들어간다
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const moved = graph.style.transform;
  await act(async () => { finishRead(uiLayoutText); });
  await settle();
  const cardCfg = (id: string) => screen.current!.snapshot().cards.find((item) => item.id === id)!.comfyCfg!;
  expect(cardCfg("comfy").insideLayout?.source).toBe("comfyui"); // A 에는 들어갔다
  expect(cardCfg("second").insideLayout).toBeUndefined();
  expect(graph.style.transform).toBe(moved); // B 의 카메라는 맞추지 않는다
});

it("가운데 단추는 노드 위에서도 화면을 옮긴다(1C 독립 리뷰 지적 6)", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={content} metadata={{}}
    flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const before = graph.style.transform;
  const press = (type: string, x: number, y: number) => act(() => {
    nodeTitle("1").dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId: 18, button: 1, clientX: x, clientY: y }));
  });
  press("pointerdown", 0, 0); press("pointermove", 30, 20); press("pointerup", 30, 20);
  expect(graph.style.transform).not.toBe(before);
});

function press(target: Element, type: string, x: number, y: number, extra: { shiftKey?: boolean } = {}) {
  act(() => { target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }),
    { pointerId: 19, button: 0, clientX: x, clientY: y, shiftKey: !!extra.shiftKey, ctrlKey: false, metaKey: false })); });
}

it('A3 this entry waits for parse even when old display candidates already exist', async () => {
  const { cacheComfyDisplayMetadata } = await import('../src/lib/comfyDisplayMetadata');
  cacheComfyDisplayMetadata(content, { node_metadata: {}, candidates: [] });
  await mount(); enter();
  expect(inside()!.textContent).not.toContain('칸 종류·목록·선 색이 빠졌습니다');
  await act(async () => parses[parses.length - 1].resolve({ ...result(''), node_metadata: {}, metadata_status: { reason: 'team_key_none', target: 'cloud' } }));
  await settle();
  expect(inside()!.textContent).toContain('서버에 팀 키가 없습니다');
  expect(inside()!.textContent).not.toContain('ComfyUI 를 켠');
});

it('A6 remembered headers use a dot with the shared tooltip and cache age does not add text', async () => {
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { cacheComfyDisplayMetadata, comfyDisplayNotice, comfyDisplayNoticeText } = await import('../src/lib/comfyDisplayMetadata');
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'memory', metadata: result('picture').node_metadata!, sources: { Source: { source: 'memory', checked_at: null } } }, metadata_status: { reason: 'cloud_error', target: 'cloud' } });
  act(() => view.root.render(<ComfyInsideView sceneName="memory" workflowName="memory" content={content} metadata={result('picture').node_metadata!}
    nodeMetadataNotice={name => comfyDisplayNoticeText(comfyDisplayNotice(content, name), true)}
    flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const dots = inside()!.querySelectorAll<HTMLElement>('.comfy-metadata-dot');
  expect(dots).toHaveLength(1);
  expect(dots[0].title).toContain('Comfy Cloud 오류 응답');
  expect(dots[0].title).toContain('다시 들어오면 다시 받습니다');
  expect(inside()!.textContent).not.toContain('이전 노드 정보');
});

it('A3 B summary keeps full titles, shortens deep field names and starts wires at the shared socket height', async () => {
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { comfyContentKey, COMFY_INPUT_NODE } = await import('../src/lib/comfyWorkflow');
  const content = '{"1":{"class_type":"Words","inputs":{"model.reference_images.image_1":"a","model.prompt":"b"}}}';
  act(() => view.root.render(<ComfyInsideView sceneName="shape" workflowName="shape" content={content} metadata={{}}
    inputBindingVersion={2} inputRoles={{ '1|model.reference_images.image_1': 'prompt', '1|model.prompt': 'prompt' }}
    insideLayout={{ v: 1, source: 'manual', contentKey: comfyContentKey(content), nodes: {}, inputs: { text: { x: -240, y: 112 } } }}
    flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const summary = inside()!.querySelector<HTMLElement>('.comfy-inside-input-target')!;
  expect(summary.textContent).toBe('→ reference_images · image_1');
  expect(summary.title).toBe('model.reference_images.image_1');
  const summaries = inside()!.querySelectorAll<HTMLElement>('.comfy-inside-input-target');
  expect(summaries).toHaveLength(2); expect(summaries[1].title).toBe('model.prompt');
  expect([...inside()!.querySelectorAll('.comfy-inside-input-number')].map(node => node.textContent)).toEqual(['1', '2']);
  expect(summary.textContent).not.toMatch(/[…]|\.\.\./);
  const roleWire = inside()!.querySelector<SVGPathElement>('[data-cut-role]')!;
  expect(roleWire.getAttribute('d')).toMatch(new RegExp(`^M${-240 + COMFY_INPUT_NODE.width},${112 + COMFY_INPUT_NODE.socketY} `));
});

it('L2 input summaries and connection pills preserve literal dollar patterns in field names', async () => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const content = JSON.stringify({ '1': { class_type: 'Words', inputs: { 'first$&': 'a', second: 'b', 'target$&': 'c' } } });
  const metadata: ComfyMetadata = { Words: { input_types: { 'first$&': 'STRING', second: 'STRING', 'target$&': 'STRING' }, outputs: [], api_node: false } };
  const role = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="literal" workflowName="literal" content={content} metadata={metadata}
    inputBindingVersion={3} inputRoles={{ '1|first$&': 'prompt', '1|second': 'prompt' }} candidates={[]}
    inputNodes={[{ id: 't1', kind: 'text', x: -300, y: 0 }]} inputNodeOf={{ '1|first$&': 't1', '1|second': 't1' }}
    flushRef={{ current: null }} onRole={role} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const summary = inside()!.querySelector<HTMLElement>('.comfy-inside-input-target')!;
  expect(summary.textContent).toBe('→ first$& 외 1');
  expect(summary.title).toBe('first$&, second');
  const input = dot('1|target$&'), output = inside()!.querySelector('[data-input-output]')!;
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: vi.fn(() => [input]) });
  pointer(output, 'pointerdown', 10, 10); pointer(input, 'pointermove', 60, 60);
  expect(inside()!.querySelector('.comfy-inside-wire-pill')!.textContent).toBe('target$& 에 이음');
  pointer(input, 'pointerup', 60, 60);
  expect(role).toHaveBeenCalledExactlyOnceWith('1|target$&', 'prompt', expect.objectContaining({ inputType: 'STRING' }), undefined, 't1');
});

it('A3 Ref/Text B geometry, range and modifier selection feed one mixed movement and one deletion', async () => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { COMFY_INPUT_NODE, comfyContentKey } = await import('../src/lib/comfyWorkflow');
  const move = vi.fn(), remove = vi.fn();
  const inputs = { ref: { x: -240, y: 0 }, text: { x: -240, y: 112 } };
  act(() => view.root.render(<ComfyInsideView sceneName="mixed" workflowName="mixed" content={content} metadata={{}} candidates={[]}
    insideLayout={{ v: 1, source: 'manual', contentKey: comfyContentKey(content), nodes: {}, inputs }}
    flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onMoveNodes={move} onDeleteInputs={remove} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const viewport = inside()!.querySelector('.comfy-inside-viewport')!;
  const ref = inside()!.querySelector<HTMLElement>('[data-input-node="ref"]')!;
  const text = inside()!.querySelector<HTMLElement>('[data-input-node="text"]')!;
  expect(ref.style.width).toBe(`${COMFY_INPUT_NODE.width}px`);
  expect(ref.style.height).toBe(`${COMFY_INPUT_NODE.height}px`);
  expect(ref.querySelector('.comfy-inside-input-number')!.textContent).toBe('1');
  expect(ref.querySelector('.comfy-inside-input-target')!.textContent).toBe('이은 칸 없음');
  press(viewport, 'pointerdown', -300, -20); press(viewport, 'pointerup', 1000, 1000);
  expect([ref, text, nodeBox('1'), nodeBox('2')].every(node => node.getAttribute('aria-selected') === 'true')).toBe(true);
  press(ref, 'pointerdown', 0, 0, { shiftKey: true });
  expect(ref.getAttribute('aria-selected')).toBe('false');
  expect(move).not.toHaveBeenCalled();
  act(() => ref.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { button: 0, pointerId: 19, clientX: 0, clientY: 0, ctrlKey: true })));
  expect(ref.getAttribute('aria-selected')).toBe('true');
  key('a', { ctrlKey: true });
  press(ref, 'pointerdown', 0, 0); press(viewport, 'pointermove', 60, 40); press(viewport, 'pointerup', 60, 40);
  expect(move).toHaveBeenCalledOnce();
  expect(Object.keys(move.mock.calls[0][0]).sort()).toEqual(['1', '2']);
  expect(move.mock.calls[0][1]).toEqual({ ref: { x: -180, y: 40 }, text: { x: -180, y: 152 } });
  key('Delete'); expect(remove).toHaveBeenCalledExactlyOnceWith(['ref', 'text'], ['$ref', '$text']);
});

it.each(['Escape', 'pointercancel', 'readOnly'] as const)('A3 mixed dragging cancels as a whole on %s', async cancel => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { comfyContentKey } = await import('../src/lib/comfyWorkflow');
  const move = vi.fn(), metadata = {}, layout = { v: 1 as const, source: 'manual' as const, contentKey: comfyContentKey(content), nodes: {}, inputs: { ref: { x: -240, y: 0 } } };
  const render = (readOnly = false) => act(() => view.root.render(<ComfyInsideView sceneName="cancel" workflowName="cancel" content={content} metadata={metadata}
    readOnly={readOnly} insideLayout={layout} onMoveNodes={move} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(); key('a', { ctrlKey: true });
  const viewport = inside()!.querySelector('.comfy-inside-viewport')!, ref = inside()!.querySelector<HTMLElement>('[data-input-node="ref"]')!;
  press(ref, 'pointerdown', 0, 0); press(viewport, 'pointermove', 60, 40);
  expect(ref.style.left).toBe('-180px');
  if (cancel === 'Escape') key('Escape');
  else if (cancel === 'readOnly') render(true);
  else press(viewport, 'pointercancel', 60, 40);
  press(viewport, 'pointerup', 60, 40);
  expect(move).not.toHaveBeenCalled(); expect(ref.style.left).toBe('-240px');
});

it.each(['ref', 'text'] as const)('A3 %s wiring previews compatible rows, rejects other rows and uses physical/logical keys', async kind => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { dynamicFixture } = await import('./comfyDynamicFixture');
  const { comfyContentKey } = await import('../src/lib/comfyWorkflow');
  const { setHubFeatures } = await import('../src/lib/hubFeatures');
  setHubFeatures(['comfy_input_binding_v1', 'comfy_dynamic_inputs_v1']);
  const f = dynamicFixture(), role = vi.fn();
  const layout = { v: 1 as const, source: 'manual' as const, contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -240, y: 0 }, text: { x: -240, y: 112 } } };
  const render = (values?: Record<string, string>) => act(() => view.root.render(<ComfyInsideView sceneName="wire" workflowName="wire" content={f.content}
    metadata={f.metadata} candidates={[]} paramValues={values} inputBindingVersion={2} insideLayout={layout}
    flushRef={{ current: null }} onRole={role} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render();
  const viewport = inside()!.querySelector<HTMLElement>('.comfy-inside-viewport')!;
  const rect = (left: number, top: number, width: number, height: number) => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {} });
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 1200, 900));
  const target = kind === 'ref' ? '7|model.reference_images.image_1' : '7|model.prompt';
  const inputDot = inside()!.querySelector<HTMLButtonElement>(`[data-physical-key="${target}"]`)!;
  vi.spyOn(inputDot, 'getBoundingClientRect').mockReturnValue(rect(500, 300, 10, 10));
  let under: Element = inputDot.closest('.comfy-inside-input')!;
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: vi.fn(() => [under, viewport]) });
  const output = inside()!.querySelector(`[data-input-node="${kind}"] [data-input-output]`)!;
  pointer(output, 'pointerdown', 200, 100);
  expect(inside()!.querySelectorAll('.wire-compatible').length).toBeGreaterThan(0);
  expect(inside()!.querySelectorAll('.wire-dimmed').length).toBeGreaterThan(0);
  pointer(viewport, 'pointermove', 505, 305);
  expect(inputDot.closest('.comfy-inside-input')!.classList.contains('wire-attached')).toBe(true);
  expect(inside()!.querySelector('.comfy-inside-wire-pill')!.textContent).toBe(`${target.split('|')[1]} 에 이음`);
  pointer(viewport, 'pointerup', 505, 305);
  expect(role).toHaveBeenCalledOnce();
  expect(role.mock.calls[0][0]).toBe(kind === 'ref' ? '7|model.reference_images' : target);
  expect(role.mock.calls[0][1]).toBe(kind === 'ref' ? 'multimodal' : 'prompt');
  role.mockClear();
  pointer(output, 'pointerdown', 200, 100);
  under = row('7|model');
  pointer(inputDot, 'pointermove', 505, 305); // 실제 판정이 있으면 이벤트 대상의 맞는 점보다 우선한다.
  expect(inside()!.querySelector('.comfy-inside-wire-pill.rejected')).not.toBeNull();
  pointer(inputDot, 'pointerup', 505, 305);
  expect(role).not.toHaveBeenCalled();
  pointer(output, 'pointerdown', 200, 100);
  under = inputDot;
  pointer(viewport, 'pointermove', 505, 305);
  render({ '7|model': 'other' }); // 옵션이 달라지면 시작 때 만든 후보는 버린다.
  expect(inside()!.querySelector('.comfy-inside-wire-pill')).toBeNull();
  pointer(viewport, 'pointerup', 505, 305);
  expect(role).not.toHaveBeenCalled();
  setHubFeatures([]);
});

it.each(['missing', 'empty'] as const)('A3 wiring falls back only to a direct input dot when hit testing is %s', async hitTesting => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { comfyContentKey } = await import('../src/lib/comfyWorkflow');
  const content = '{"1":{"class_type":"Words","inputs":{"text":"a"}}}';
  const metadata: ComfyMetadata = { Words: { input_types: { text: 'STRING' }, outputs: [], api_node: false } };
  const role = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="fallback" workflowName="fallback" content={content} metadata={metadata} candidates={[]}
    insideLayout={{ v: 1, source: 'manual', contentKey: comfyContentKey(content), nodes: {}, inputs: { text: { x: -240, y: 0 } } }}
    flushRef={{ current: null }} onRole={role} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  if (hitTesting === 'empty') Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: vi.fn(() => []) });
  else delete (document as unknown as Record<string, unknown>).elementsFromPoint;
  const output = inside()!.querySelector('[data-input-output]')!, input = dot('1|text');
  const viewport = inside()!.querySelector('.comfy-inside-viewport')!;
  pointer(output, 'pointerdown', 10, 10); pointer(viewport, 'pointerup', 60, 60);
  expect(role).not.toHaveBeenCalled();
  pointer(output, 'pointerdown', 10, 10); pointer(input, 'pointermove', 60, 60);
  expect(inside()!.querySelector('.comfy-inside-wire-pill')!.textContent).toBe('text 에 이음');
  pointer(input, 'pointerup', 60, 60);
  expect(role).toHaveBeenCalledExactlyOnceWith('1|text', 'prompt', expect.objectContaining({ inputType: 'STRING' }), undefined, '$text');
});

it('A3 body wiring snaps to the nearest eligible row but never through overlays, outputs or collapsed nodes', async () => {
  capturePointers();
  const { ComfyInsideView } = await import('../src/components/scene/ComfyInsideView');
  const { comfyContentKey } = await import('../src/lib/comfyWorkflow');
  const content = '{"1":{"class_type":"Words","inputs":{"first":"a","second":"b"}}}';
  const metadata: ComfyMetadata = { Words: { input_types: { first: 'STRING', second: 'STRING' }, outputs: [{ index: 0, name: 'out', type: 'STRING' }], api_node: false } };
  const role = vi.fn();
  const render = (collapsed = false) => act(() => view.root.render(<ComfyInsideView sceneName="body" workflowName="body" content={content} metadata={metadata} candidates={[]}
    insideLayout={{ v: 1, source: 'manual', contentKey: comfyContentKey(content), nodes: { '1': { x: 0, y: 0, ...(collapsed ? { collapsed: true } : {}) } }, inputs: { text: { x: -240, y: 0 } } }}
    flushRef={{ current: null }} onRole={role} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render();
  const viewport = inside()!.querySelector<HTMLElement>('.comfy-inside-viewport')!;
  const rect = (top: number, height = 10) => ({ x: 0, y: top, left: 0, top, width: 1200, height, right: 1200, bottom: top + height, toJSON() {} });
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(rect(0, 900));
  for (const [index, dot] of [...inside()!.querySelectorAll<HTMLButtonElement>('[data-input-key]')].entries())
    vi.spyOn(dot, 'getBoundingClientRect').mockReturnValue(rect(100 + index * 100));
  let under: Element = nodeBox('1').querySelector('header')!;
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: vi.fn(() => [under, viewport]) });
  const output = inside()!.querySelector('[data-input-output]')!;
  pointer(output, 'pointerdown', 20, 20); pointer(viewport, 'pointermove', 100, 198);
  expect(inside()!.querySelector('.comfy-inside-wire-pill')!.textContent).toBe('second 에 이음');
  pointer(viewport, 'pointerup', 100, 198);
  expect(role.mock.calls[0][0]).toBe('1|second'); role.mockClear();
  for (const excluded of [document.body, nodeBox('1').querySelector('.comfy-inside-output')!]) {
    under = excluded; pointer(output, 'pointerdown', 20, 20); pointer(viewport, 'pointermove', 100, 198); pointer(viewport, 'pointerup', 100, 198);
    expect(role).not.toHaveBeenCalled();
  }
  render(true); under = nodeBox('1').querySelector('header')!;
  pointer(output, 'pointerdown', 20, 20); pointer(viewport, 'pointermove', 100, 198); pointer(viewport, 'pointerup', 100, 198);
  expect(role).not.toHaveBeenCalled();
});
async function renderInside(props: { readOnly?: boolean; onMoveNodes?: (positions: Record<string, { x: number; y: number }>) => void } = {}) {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={content} metadata={{}} {...props}
    flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
}
const isSelected = (id: string) => nodeBox(id).getAttribute("aria-selected") === "true";

it("캔버스처럼 — 빈 곳 왼쪽 끌기는 화면을 옮기지 않고 범위 선택, 빈 곳 클릭은 풀기, Shift 끌기는 더한다(Jay 11-27)", async () => {
  await renderInside();
  const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const before = graph.style.transform;
  const [cx, cy] = graph.style.transform.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/)!.slice(1).map(Number);
  const at = (id: string) => ({ x: cx + parseFloat(nodeBox(id).style.left), y: cy + parseFloat(nodeBox(id).style.top) }); // 카메라 배율 1
  press(viewport, "pointerdown", 0, 0); press(viewport, "pointermove", 3000, 3000);
  expect(inside()!.querySelector(".comfy-inside-marquee")).not.toBeNull(); // 끄는 동안 사각형
  press(viewport, "pointerup", 3000, 3000);
  expect(graph.style.transform).toBe(before); // 화면은 그대로
  expect([isSelected("1"), isSelected("2")]).toEqual([true, true]);
  expect(inside()!.querySelector(".comfy-inside-marquee")).toBeNull();
  press(viewport, "pointerdown", 1, 1); press(viewport, "pointerup", 1, 1); // 빈 곳 클릭 = 풀기
  expect([isSelected("1"), isSelected("2")]).toEqual([false, false]);
  const one = at("1");
  press(viewport, "pointerdown", one.x - 4, one.y - 4); press(viewport, "pointerup", one.x + 8, one.y + 8); // 노드 1 에만 걸침
  expect([isSelected("1"), isSelected("2")]).toEqual([true, false]);
  const two = at("2");
  press(viewport, "pointerdown", two.x - 4, two.y - 4, { shiftKey: true }); press(viewport, "pointerup", two.x + 8, two.y + 8, { shiftKey: true });
  expect([isSelected("1"), isSelected("2")]).toEqual([true, true]); // Shift = 더하기
  key("Escape"); expect([isSelected("1"), isSelected("2")]).toEqual([false, false]);
  key("a", { ctrlKey: true }); expect([isSelected("1"), isSelected("2")]).toEqual([true, true]);
});

it("노드 몸통을 눌러도 고르고 끌어 옮긴다 — 고른 두 노드는 함께 옮겨 한 번 저장·Ctrl+Z 한 번(Jay 11-27)", async () => {
  capturePointers(); await mount(); enter();
  const from = (id: string) => ({ x: parseFloat(nodeBox(id).style.left), y: parseFloat(nodeBox(id).style.top) });
  const one = from("1"), two = from("2");
  const body = nodeBox("1").querySelector(".comfy-inside-body")!; // 제목줄이 아닌 몸통
  pointer(body, "pointerdown", 10, 10); pointer(body, "pointerup", 10, 10);
  expect([isSelected("1"), isSelected("2")]).toEqual([true, false]); expect(saved).not.toHaveBeenCalled(); // 누르기만 = 고르기(저장 없음)
  key("a", { ctrlKey: true });
  pointer(body, "pointerdown", 10, 10); pointer(body, "pointermove", 70, 50);
  expect(from("1")).toEqual({ x: one.x + 60, y: one.y + 40 }); expect(from("2")).toEqual({ x: two.x + 60, y: two.y + 40 });
  pointer(body, "pointerup", 70, 50);
  expect(saved).toHaveBeenCalledTimes(1);
  const layout = cfg().insideLayout!;
  expect([layout.nodes["1"], layout.nodes["2"]]).toEqual([{ x: one.x + 60, y: one.y + 40 }, { x: two.x + 60, y: two.y + 40 }]);
  key("z", { ctrlKey: true }); expect(cfg().insideLayout).toBeUndefined(); // 한 번에 되돌림
});

it("Shift+클릭은 고르기 더하기·빼기, 보기 모드는 고르기만 되고 옮기지 않는다(Jay 11-27)", async () => {
  const move = vi.fn();
  await renderInside({ onMoveNodes: move });
  press(nodeBox("1"), "pointerdown", 5, 5); press(nodeBox("1"), "pointerup", 5, 5);
  press(nodeBox("2"), "pointerdown", 5, 5, { shiftKey: true }); press(nodeBox("2"), "pointerup", 5, 5, { shiftKey: true });
  expect([isSelected("1"), isSelected("2")]).toEqual([true, true]);
  press(nodeBox("1"), "pointerdown", 5, 5, { shiftKey: true }); press(nodeBox("1"), "pointerup", 5, 5, { shiftKey: true });
  expect([isSelected("1"), isSelected("2")]).toEqual([false, true]);
  await renderInside({ readOnly: true, onMoveNodes: move });
  const left = nodeBox("1").style.left;
  press(nodeBox("1"), "pointerdown", 5, 5); press(nodeBox("1"), "pointermove", 80, 60); press(nodeBox("1"), "pointerup", 80, 60);
  expect(isSelected("1")).toBe(true); expect(nodeBox("1").style.left).toBe(left); expect(move).not.toHaveBeenCalled();
});

it("제목 끌기는 선과 함께 움직이고 확대율을 반영하며 놓기·캡처 상실은 한 번만 저장한다", async () => {
  capturePointers(); await mount(); enter();
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 180, clientX: 40, clientY: 50, bubbles: true, cancelable: true })));
  const camera = graph.style.transform;
  const zoom = Number(camera.match(/scale\(([^)]+)\)/)![1]);
  const from = { x: parseFloat(nodeBox("1").style.left), y: parseFloat(nodeBox("1").style.top) };
  const other = { x: parseFloat(nodeBox("2").style.left), y: parseFloat(nodeBox("2").style.top) };
  const wire = inside()!.querySelector("path")!.getAttribute("d");
  const header = nodeTitle("1");
  pointer(header, "pointerdown", 10, 10); pointer(header, "pointermove", 70, 40);
  expect(parseFloat(nodeBox("1").style.left)).toBeCloseTo(from.x + 60 / zoom);
  expect(inside()!.querySelector("path")!.getAttribute("d")).not.toBe(wire);
  expect(graph.style.transform).toBe(camera); expect(saved).not.toHaveBeenCalled();
  pointer(header, "pointerup", 70, 40); pointer(header, "lostpointercapture", 70, 40);
  expect(saved).toHaveBeenCalledTimes(1);
  const layout = cfg().insideLayout!;
  expect(layout.nodes["1"].x).toBeCloseTo(from.x + 60 / zoom);
  expect(layout.nodes["2"]).toEqual(other); // 첫 이동은 화면 전체 좌표를 저장
  key("z", { ctrlKey: true }); expect(cfg().insideLayout).toBeUndefined();
  key("y", { ctrlKey: true }); expect(cfg().insideLayout).toEqual(layout);
  key("u"); enter(); expect(parseFloat(nodeBox("1").style.left)).toBe(layout.nodes["1"].x);
});

it.each(["click", "Escape", "pointercancel", "lostpointercapture"])("제목 끌기의 %s는 저장하지 않는다", async (ending) => {
  capturePointers(); await mount(); enter();
  const header = nodeTitle("1"), left = nodeBox("1").style.left;
  pointer(header, "pointerdown", 10, 10);
  if (ending !== "click") pointer(header, "pointermove", 70, 40);
  if (ending === "Escape") key("Escape"); else pointer(header, ending === "click" ? "pointerup" : ending, 70, 40);
  pointer(header, "pointerup", 70, 40);
  expect(nodeBox("1").style.left).toBe(left); expect(saved).not.toHaveBeenCalled();
});

it.each(["scene", "handoff", "close"])("끌기 중 %s flush는 기존 대상에 한 번 확정한다", async (kind) => {
  capturePointers(); await mount(); enter();
  const header = nodeTitle("1");
  pointer(header, "pointerdown", 10, 10); pointer(header, "pointermove", 70, 40);
  if (kind === "handoff") {
    const { flushCanvasMemoryReturn } = await import("../src/lib/popupWindows"); act(() => flushCanvasMemoryReturn());
  } else if (kind === "close") act(() => window.dispatchEvent(new Event("pagehide")));
  else act(() => actions.current!.flushPending());
  expect(cfg().insideLayout?.nodes["1"]).toBeDefined(); expect(saved).toHaveBeenCalledTimes(1);
  pointer(header, "pointerup", 70, 40); expect(saved).toHaveBeenCalledTimes(1);
  act(() => changeScene({ ...initial, id: "next", cards: [] })); await settle();
  expect(inside()).toBeNull();
});

it("권한·대상 변경은 끌기를 취소하고 보기 모드의 배치 단추·끌기는 잠긴다", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const move = vi.fn(), flushRef = { current: null as (() => void) | null };
  const render = (readOnly = false, workflow = content) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={workflow}
    metadata={{}} readOnly={readOnly} flushRef={flushRef} onMoveNodes={move} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(); const left = nodeBox("1").style.left;
  pointer(nodeTitle("1"), "pointerdown", 0, 0); pointer(nodeTitle("1"), "pointermove", 50, 50); render(true);
  act(() => flushRef.current?.()); expect(move).not.toHaveBeenCalled(); expect(nodeBox("1").style.left).toBe(left);
  pointer(nodeTitle("1"), "pointerdown", 0, 0); pointer(nodeTitle("1"), "pointermove", 50, 50); pointer(nodeTitle("1"), "pointerup", 50, 50);
  expect(move).not.toHaveBeenCalled(); expect(button(inside()!, "ComfyUI Import").disabled).toBe(true);
  expect(inside()!.querySelector<HTMLButtonElement>('[aria-label="자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼"]')!.disabled).toBe(true);
  render(); pointer(nodeTitle("1"), "pointerdown", 0, 0); pointer(nodeTitle("1"), "pointermove", 50, 50);
  render(false, content.replace('"seed":7', '"seed":8')); act(() => flushRef.current?.()); expect(move).not.toHaveBeenCalled();
});

const uiLayoutText = JSON.stringify({ nodes: [{ id: 1, type: "Source", pos: [100, 200], size: [400, 200], flags: { collapsed: true } },
  { id: 2, type: "Sink", pos: [700, 200], size: [300, 100] }, { id: 9, type: "Note", pos: [0, 0], size: [100, 100] }],
  groups: [{ title: "그룹", color: "#3f789e", bounding: [20, 50, 1200, 700] }] });
function dropInside(text = uiLayoutText, mixed = false) {
  const file = Object.assign(new File([text], "layout.json"), { text: async () => text });
  act(() => inside()!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file], types: ["Files", ...(mixed ? ["application/x-ch-genlist","application/x-ch-gen"] : [])], getData: () => "g1,g2" } })));
}

it.each([false,true])("안쪽 놓기·파일 고르기는 생성 형식이 함께 와도 배치만 가져온다 (mixed=%s)", async mixed => {
  await mount(); enter();
  expect(inside()!.querySelector<HTMLButtonElement>('[aria-label="자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼"]')!.disabled).toBe(true); // 저장된 자리가 없으면 잠김(Claude 화면 확인 11-26)
  dropInside(uiLayoutText,mixed); await settle();
  expect(inside()!.querySelector<HTMLButtonElement>('[aria-label="자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼"]')!.disabled).toBe(false);
  expect(parses).toHaveLength(1); // 진입 메타만, 일반 저장 파일은 /parse에 보내지 않는다
  expect(cfg().content).toBe(content); expect(inside()?.textContent).toContain("메모 1개");
  expect(inside()?.textContent).toContain("배치만 가져왔습니다");
  expect(nodeBox("1").style.height).toBe("30px");
  expect(inside()!.querySelector("path")!.getAttribute("d")).toMatch(/^M500,185 /);
  expect(inside()!.querySelector<HTMLElement>(".comfy-inside-group")!.style.top).toBe("50px");
  const count = saved.mock.calls.length;
  click(nodeBox("1").querySelector(".comfy-inside-collapse")!);
  expect(parseFloat(nodeBox("1").style.height)).toBeGreaterThan(30); expect(saved).toHaveBeenCalledTimes(count);
  expect(cfg().insideLayout?.nodes["1"].collapsed).toBe(true);
  click(inside()!.querySelector<HTMLButtonElement>('[aria-label="자동 배치 — 옮긴 자리·가져온 배치를 지우고 처음처럼"]')!); expect(cfg().insideLayout).toBeUndefined();
  const input = inside()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = Object.assign(new File([uiLayoutText], "layout.json"), { text: async () => uiLayoutText });
  const pick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  click(button(inside()!, "ComfyUI Import")); expect(pick).toHaveBeenCalledOnce(); pick.mockRestore();
  Object.defineProperty(input, "files", { configurable: true, value: [file] }); act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  await settle(); expect(cfg().insideLayout?.source).toBe("comfyui"); expect(parses).toHaveLength(1);
});

it("IDB·허브 원문인 손상 배치와 contentKey 불일치는 사용 지점에서 자동 배치한다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const raw = { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(content), nodes: { "1": { x: 9999, y: 8888 }, "2": { x: 7777, y: 6666 } } };
  const render = (layout?: typeof raw) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={content} metadata={{}}
    insideLayout={layout} flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(); const automatic = nodeBox("1").style.left;
  render(raw); expect(nodeBox("1").style.left).toBe("9999px");
  render({ ...raw, nodes: { ...raw.nodes, "2": { x: NaN, y: 0 } } }); expect(nodeBox("1").style.left).toBe(automatic);
  render({ ...raw, contentKey: "different" }); expect(nodeBox("1").style.left).toBe(automatic); expect(raw.nodes["1"].x).toBe(9999);
});

it("늦은 배치 가져오기는 먼저 확정한 제목 끌기를 덮지 않는다", async () => {
  capturePointers(); await mount(); enter();
  let release!: (text: string) => void;
  const read = new Promise<string>((resolve) => { release = resolve; });
  const file = Object.assign(new File([], "late.json"), { text: () => read });
  act(() => inside()!.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [file] } })));
  pointer(nodeTitle("1"), "pointerdown", 0, 0); pointer(nodeTitle("1"), "pointermove", 40, 20); pointer(nodeTitle("1"), "pointerup", 40, 20);
  const manual = cfg().insideLayout;
  await act(async () => { release(uiLayoutText); }); await settle();
  expect(cfg().insideLayout).toEqual(manual); expect(cfg().insideLayout?.source).toBe("manual"); expect(parses).toHaveLength(1);
});

it("값은 소켓 뒤의 둥근 상자·긴 글 상자 안에 있고 임시 편집도 노드 안에 둔다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const long = JSON.stringify({ "1": { class_type: "A", inputs: { text: "긴 글".repeat(100) } } });
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={long} metadata={{}} candidates={[]}
    flushRef={{ current: null }} onEdit={vi.fn()} onRole={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect(valueButton("1|text").classList.contains("comfy-inside-multiline")).toBe(true);
  expect(row("1|text").closest(".comfy-inside-widget.multiline")).not.toBeNull();
  expect(row("1|text").closest(".comfy-inside-body")).not.toBeNull();
  click(valueButton("1|text")); expect(row("1|text").querySelector(".comfy-inside-editor.multiline textarea")).not.toBeNull();
});


it("좁은 181px 파라미터 창도 제목과 입력 개수를 자르지 않는다 — 보통 한 줄, 안 들어가면 개수 묶음만 통째 다음 줄", () => {
  // jsdom은 글자 폭을 재지 않는다. 실측(미리보기 181px 창): gap 4px 에서 한 자리 개수는 높이 14px·넘침 0,
  // '12 · 입력 12' 는 높이 28px·넘침 0. 자르던 CSS 제한이 없고, 개수 묶음이 글자 단위로 쪼개지지 않는지 본다.
  expect(rule(".scene-comfynode-pophd b")).toMatch(/white-space: normal/);
  expect(rule(".scene-comfynode-pophd b")).not.toMatch(/overflow: hidden|white-space: nowrap/);
  expect(rule(".scene-comfynode-chip")).toMatch(/white-space: nowrap/);
  expect(rule(".scene-comfynode-inputs")).toMatch(/flex-wrap: wrap/);
  expect(rule(".scene-comfynode-pophd")).toMatch(/gap: 4px/);
});

it("Prompt 값은 보라·Multimodal은 파랑·Option은 라임의 같은 역할색을 쓴다", () => {
  const css = readFileSync(new NodeURL("../src/styles/comfy-inside.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.comfy-inside-input\.exposed \.comfy-inside-value \{ color: var\(--role-color, var\(--accent\)\); \}/);
  expect(css).toContain(".comfy-inside-input.role-prompt { --role-color: #b48cff; }");
  expect(css).toContain(".comfy-inside-input.role-multimodal { --role-color: #6ea8ff; }");
  expect(css).toContain(".comfy-inside-input.role-option { --role-color: var(--accent); }");
});

async function dynamicInside() {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { setHubFeatures, COMFY_DYNAMIC_INPUTS_FEATURE } = await import("../src/lib/hubFeatures");
  setHubFeatures([COMFY_DYNAMIC_INPUTS_FEATURE]);
  const grow = (field: string, type: string): ComfyInputDefinition => ({ field, type: "COMFY_AUTOGROW_V3", widget: false, forceInput: false, required: false,
    autogrow: { names: ["item_0", "item_1", "item_2"], min: 0, type, template_required: true, injectable: type === "IMAGE" } });
  let metadata: ComfyMetadata = { ...loaderInfo, Switch: { input_types: { model: "COMFY_DYNAMICCOMBO_V3" }, outputs: [], api_node: true,
    input_definitions: [{ field: "model", type: "COMFY_DYNAMICCOMBO_V3", widget: true, forceInput: false, required: true, options: [
      { key: "A", inputs: [
        { field: "first_frame", type: "IMAGE", widget: false, forceInput: false, required: false },
        grow("ref_images", "IMAGE"), grow("assets", "STRING"),
        { field: "prompt", type: "STRING", widget: true, forceInput: false, required: true, default: "기본 글" },
      ] },
      { key: "B", inputs: [{ field: "audio", type: "AUDIO", widget: false, forceInput: false, required: false }] },
    ] }] } };
  const api = JSON.stringify({ "7": { class_type: "Switch", inputs: { model: "A", "model.ref_images.item_1": ["2", 0] } },
    "2": { class_type: "LoadImage", inputs: { image: "source.png" } } });
  let roles: NonNullable<SceneCard["comfyCfg"]>["inputRoles"] = {};
  let values: Record<string, string | number | boolean> = {};
  const onRole = vi.fn((key: string, role: "multimodal" | "prompt" | "option" | undefined) => {
    roles = { ...roles }; if (role === "multimodal" || role === "prompt") roles[key] = role; else delete roles[key]; render();
  });
  const onEdit = vi.fn((key: string, value?: string | number | boolean) => { values = { ...values }; if (value === undefined) delete values[key]; else values[key] = value; render(); });
  function render() {
    act(() => view.root.render(<ComfyInsideView sceneName="C2" workflowName="options" content={api} metadata={metadata} candidates={[]}
      inputBindingVersion={2} inputRoles={roles} paramValues={values} flushRef={{ current: null }} onRole={onRole} onEdit={onEdit}
      onUndo={() => {}} onRedo={() => {}} onExit={() => {}} />));
  }
  render();
  return { onRole, onEdit, roles: () => roles, values: () => values,
    metadata: (next: ComfyMetadata) => { metadata = next; render(); }, setHubFeatures };
}

it("C2 빈 일반 입력과 묶음 마지막 사용 이름 다음 줄을 보여 주고 R로 Multimodal을 고른다", async () => {
  const state = await dynamicInside();
  expect(row("7|model.first_frame").textContent).toContain("빈 칸");
  expect(row("7|model.ref_images.item_2").textContent).toContain("빈 칸");
  expect(inside()!.querySelector('[data-param-key="7|model.ref_images.item_0"]')).toBeNull(); // 앞 빈 이름을 메우지 않는다
  click(dot("7|model.first_frame"));
  expect(state.onRole).not.toHaveBeenCalled();
  chooseRole("7|model.first_frame", "Multimodal");
  expect(state.roles()).toHaveProperty("7|model.first_frame", "multimodal");
  chooseRole("7|model.ref_images.item_2", "Multimodal");
  expect(state.roles()).toHaveProperty("7|model.ref_images", "multimodal");
  chooseRole("7|model.assets.item_0", "Multimodal");
  expect(inside()!.textContent).toContain("빈 미디어 칸·허용 묶음·기존 로더 파일 칸만 지원");
  expect(state.roles()).not.toHaveProperty("7|model.assets");
});

it("Jay 11-27 '컨피처럼' — 밖에서 Multimodal 로 이은 만큼 묶음 칸이 늘고(실행 배정과 같은 칸) 그 아래 빈 칸 하나", async () => {
  const { dynamicFixture } = await import("./comfyDynamicFixture");
  const f = dynamicFixture(); // 묶음 이름 image_1~3 · 밖 레퍼런스 카드 한 장에 그림 둘
  const parseResult = (): ComfyParseResult => ({ ...result(""), node_metadata: f.metadata });
  await mount({ ...initial, cards: [f.card, f.ref], edges: f.edges });
  // 카드 칩 줄(Jay 11-27 시안 B) — 파랑 그림 칩 = 밖에서 들어오는 개수, 글·고친 값이 없으면 그 칩은 없다
  openParams();
  const media = view.container.querySelector<HTMLElement>(".scene-comfynode-pophd .scene-comfynode-chip.media")!;
  expect([media.textContent, media.title]).toEqual(["2", "그림 입력 2개"]);
  expect(view.container.querySelector(".scene-comfynode-chip.text, .scene-comfynode-inside-changes")).toBeNull();
  enter();
  await act(async () => { parses.forEach(parse => parse.resolve(parseResult())); });
  await settle();
  const label = (field: string) => row(`7|model.reference_images.${field}`);
  expect(label("image_1").textContent).toContain("image_1 · ");
  expect(label("image_1").textContent).not.toContain("빈 칸");
  expect(label("image_1").classList.contains("empty-socket")).toBe(false);
  expect(label("image_2").textContent).not.toContain("빈 칸");
  expect(label("image_3").textContent).toContain("빈 칸");
  expect(label("image_3").classList.contains("empty-socket")).toBe(true);
  // 실행 배정과 같은 칸 이름 — 안쪽에 보인 칸 = 실행 때 넣을 칸
  const { comfyMediaAssignment } = await import("../src/lib/sceneComfyInputs");
  const assigned = comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}).rows.filter(item => item.mode === "자동").map(item => item.key);
  expect(assigned).toEqual(["7|model.reference_images.image_1", "7|model.reference_images.image_2"]);
});

it("밖 배정이 묶음 이름 끝까지 차면 빈 칸을 더 만들지 않는다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { dynamicFixture } = await import("./comfyDynamicFixture");
  const f = dynamicFixture();
  const assigned = new Map(["image_1", "image_2", "image_3"].map(name => [`7|model.reference_images.${name}`, `${name}.png`]));
  act(() => view.root.render(<ComfyInsideView sceneName="끝" workflowName="grow" content={f.content} metadata={f.metadata} candidates={[]}
    inputBindingVersion={2} inputRoles={f.card.comfyCfg!.inputRoles} assignedMedia={assigned} flushRef={{ current: null }}
    onRole={() => {}} onEdit={() => {}} onUndo={() => {}} onRedo={() => {}} onExit={() => {}} />));
  const rows = [...inside()!.querySelectorAll<HTMLElement>('[data-param-key^="7|model.reference_images."]')];
  expect(rows.map(item => item.textContent)).toEqual(["model.reference_images.image_1 · image_1.png", "model.reference_images.image_2 · image_2.png",
    "model.reference_images.image_3 · image_3.png"]);
});

it.each([{}, { fields: null }, true, 7, { fields: [7] }])("gap plan: corrupt entry %j renders through ComfyCard and inside view without saving", async entry => {
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyInputNodesError } = await import("../src/lib/comfyWorkflow");
  const { prepareSceneComfyInputs } = await import("../src/lib/sceneComfyInputs");
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.reference_images";
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: 0, y: 0 }];
  cfg.inputNodeOf = { [key]: "r" }; cfg.inputRoles = { [key]: "multimodal" };
  cfg.inputGroupPlan = { [key]: entry } as never;
  const before = structuredClone(cfg);
  await mount({ ...initial, cards: [f.card], edges: [] });
  expect(view.container.querySelector(".scene-comfynode-body")).not.toBeNull();
  enter(); await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); }); await settle();
  expect(inside()).not.toBeNull();
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card], [], {}, {})).toThrow(comfyInputNodesError(cfg)!);
  expect(cfg).toEqual(before); expect(saved).not.toHaveBeenCalled();
});

it("gap plan: SceneBoard passes the plan to inside view, showing the restored middle gap and assigned physical row", async () => {
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyGroupDefinition, editWorkflowNumbers, cacheComfyMetadata } = await import("../src/lib/comfyWorkflow");
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.reference_images";
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: -300, y: 0 }];
  cfg.inputNodeOf = { [key]: "r" }; cfg.inputRoles = { [key]: "multimodal" };
  cfg.inputGroupPlan = { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"], required: ["model.reference_images.image_1"], end: 1,
    definitionKey: comfyGroupDefinition(cfg, key)!.definitionKey } };
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { delete copy["7"].inputs["model.reference_images.image_1"]; });
  cacheComfyMetadata(cfg.content!, f.metadata);
  const edge = { id: "r", from: f.ref.id, to: f.card.id, comfyInput: "$ref|r" };
  await mount({ ...initial, cards: [f.card, { ...f.ref, refs: f.ref.refs!.slice(0, 1) }], edges: [edge] });
  enter(); await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); }); await settle();
  expect(row("7|model.reference_images.image_1").classList.contains("empty-socket")).toBe(false);
  expect(row("7|model.reference_images.image_3").classList.contains("empty-socket")).toBe(true);
  expect(inside()!.querySelector('[data-input-node-id="r"]')).not.toBeNull();
  expect(saved).not.toHaveBeenCalled();
});

it("C2 옵션 변경은 활성 빈 칸을 바꾸며 이전 역할은 안내에 남기고 직접 해제할 수 있다", async () => {
  const state = await dynamicInside();
  chooseRole("7|model.first_frame", "Multimodal");
  click(valueButton("7|model"));
  inputValue(row("7|model").querySelector("select")!, "B");
  key("Enter", {}, row("7|model").querySelector("select")!);
  expect(state.values()).toHaveProperty("7|model", "B");
  expect(inside()!.querySelector('[data-param-key="7|model.first_frame"]')).toBeNull();
  expect(row("7|model.audio").textContent).toContain("빈 칸");
  expect(state.roles()).toHaveProperty("7|model.first_frame", "multimodal");
  const invalid = inside()!.querySelector<HTMLButtonElement>(".comfy-inside-invalid-role")!;
  expect(invalid.textContent).toContain("7|model.first_frame");
  click(invalid);
  expect(state.roles()).not.toHaveProperty("7|model.first_frame");
});

it("C2 정의에만 있던 글 기본값도 저장하고 메타 실패·불완전에서는 역할을 보존한다", async () => {
  const state = await dynamicInside();
  expect(valueButton("7|model.prompt").textContent).toBe("값 입력 필요 · 기본 글");
  // B안(Jay 12-01): 필수 빈 칸 줄만 .need — '값 입력 필요' 는 빨간 글자, 기본값은 흐린 따로 글자
  expect(row("7|model.prompt").classList.contains("need")).toBe(true);
  expect(valueButton("7|model.prompt").querySelector(".comfy-inside-need")?.textContent).toBe("값 입력 필요");
  expect(valueButton("7|model.prompt").querySelector(".comfy-inside-need-default")?.textContent).toBe(" · 기본 글");
  expect(row("7|model").classList.contains("need")).toBe(false);
  // 내보낸(역할 있는) 칸이어도 비어 있으면 빨강이 역할 색을 이긴다 — 실제 CSS 파일로 계산
  const css = document.createElement("style");
  css.textContent = readFileSync(new NodeURL("../src/styles/comfy-inside.css", import.meta.url), "utf8");
  document.head.append(css);
  try {
    const probe = document.createElement("div");
    probe.className = "comfy-inside-widget";
    probe.innerHTML = '<div class="comfy-inside-input exposed role-option need"><button class="comfy-inside-dot"></button><span><label>x</label></span></div>';
    document.body.append(probe);
    const line = probe.firstElementChild as HTMLElement;
    expect(getComputedStyle(line).boxShadow).toContain("#ff6b6b");
    expect(getComputedStyle(line.querySelector("button")!).borderColor).toBe("rgb(255, 107, 107)");
    expect(getComputedStyle(line.querySelector("label")!).color).toBe("rgb(255, 179, 179)");
    probe.remove();
  } finally { css.remove(); }
  click(valueButton("7|model.prompt"));
  key("Enter", {}, row("7|model.prompt").querySelector("input")!);
  expect(state.onEdit).toHaveBeenCalledWith("7|model.prompt", "기본 글");
  chooseRole("7|model.first_frame", "Multimodal");
  state.metadata({ Switch: { input_types: {}, outputs: [], api_node: true, incomplete: true } });
  expect(inside()!.textContent).toContain("노드 정보 불완전");
  expect(state.roles()).toHaveProperty("7|model.first_frame", "multimodal");
  state.metadata({});
  expect(state.roles()).toHaveProperty("7|model.first_frame", "multimodal");
  expect(state.onRole).toHaveBeenCalledTimes(1);
});

it("C2 지원 표시가 없으면 빈 칸 메뉴에서 이유를 보이고 역할을 추가하지 않는다", async () => {
  const state = await dynamicInside();
  state.setHubFeatures([]);
  chooseRole("7|model.first_frame", "Multimodal");
  expect(inside()!.textContent).toContain("허브의 동적 입력 지원이 필요합니다");
  expect(state.onRole).not.toHaveBeenCalled();
});

it("C2 완료된 빈 메타 요청은 재진입 때 다시 조회한다", async () => {
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content, inputBindingVersion: 2, inputRoles: {} } }] });
  expect(parses).toHaveLength(1); // 바깥에서도 실행 준비용 메타를 미리 받는다.
  await act(async () => { parses[0].resolve({ ...result(""), node_metadata: {} }); });
  await settle();
  enter(); expect(parses).toHaveLength(2);
  await act(async () => { parses[1].resolve(result("다시 받은 출력")); });
  expect(inside()?.textContent).toContain("다시 받은 출력");
});


it("B3 비활성 분기에서만 쓰던 로더는 공통 후보에서 빠지고 안쪽의 안내·메뉴 이유·해제가 일치한다", async () => {
  const state = await dynamicInside();
  chooseRole("2|image", "Multimodal");
  expect(state.roles()).toHaveProperty("2|image", "multimodal");
  click(valueButton("7|model"));
  inputValue(row("7|model").querySelector("select")!, "B");
  key("Enter", {}, row("7|model").querySelector("select")!);
  const invalid = inside()!.querySelector<HTMLButtonElement>(".comfy-inside-invalid-role")!;
  expect(invalid.textContent).toContain("2|image");
  expect(invalid.title).toBe("현재 활성 입력 목적이 아닙니다");
  expect(state.roles()).toHaveProperty("2|image", "multimodal");
  click(invalid);
  expect(state.roles()).not.toHaveProperty("2|image");
  chooseRole("2|image", "Multimodal");
  expect(inside()!.textContent).toContain("빈 미디어 칸·허용 묶음·기존 로더 파일 칸만 지원");
  expect(state.onRole).toHaveBeenCalledTimes(2); // 다시 켜려는 메뉴는 저장 명령을 보내지 않는다.
});

it("B6 화면을 이동·확대한 뒤 옵션으로 칸 수가 바뀌어도 카메라는 유지한다", async () => {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  await dynamicInside();
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const moved = graph.style.transform;
  const beforeRows = inside()!.querySelectorAll(".comfy-inside-row").length;
  click(valueButton("7|model"));
  inputValue(row("7|model").querySelector("select")!, "B");
  key("Enter", {}, row("7|model").querySelector("select")!);
  expect(inside()!.querySelectorAll(".comfy-inside-row").length).not.toBe(beforeRows);
  expect(graph.style.transform).toBe(moved);
});


it.each([undefined, 1])("B4 버전 %s의 마지막 STRING Option을 끄면 입력 버전·수동값을 보존하고 글 선은 함께 정리한다", async (inputBindingVersion) => {
  const textContent = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "파일 글" } } });
  const scene: Scene = { ...initial, cards: [
    { ...card, comfyCfg: { content: textContent, inputBindingVersion, paramExposed: ["1|text"], paramValues: { "1|text": "수동 글" },
      params: [{ key: "1|text", label: "text", type: "text", inputType: "STRING" }] } },
    { id: "text", kind: "text", x: -250, y: 0, text: "연결 글" },
  ], edges: [{ id: "text-wire", from: "text", to: "comfy", role: "text", ...(inputBindingVersion === 1 ? { comfyInput: "1|text" } : {}) }] };
  await mount(scene); enter();
  await act(async () => { parses[0].resolve({ ...result(""), node_metadata: { CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } } }); });
  click(dot("1|text"));
  expect(cfg().paramExposed).toEqual([]);
  expect(cfg().inputBindingVersion).toBe(inputBindingVersion);
  expect(cfg().inputRoles).toBeUndefined();
  expect(cfg().paramValues).toEqual({ "1|text": "수동 글" });
  expect(screen.current!.snapshot().edges).toEqual([]); // 재확인 #3: 마지막 글 목적과 글 선은 같은 Undo로 정리한다.
  key("z", { ctrlKey: true });
  expect(cfg().paramExposed).toEqual(["1|text"]);
  expect(screen.current!.snapshot().edges).toEqual(scene.edges);
});


it("B4 옛 카드의 메뉴는 Option 선택과 명시적 Prompt 해제 명령을 구분한다", async () => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const onRole = vi.fn();
  const api = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "글" } } });
  act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={api}
    metadata={{ CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } }} candidates={[]}
    paramExposed={["1|text"]} params={[{ key: "1|text", type: "text", label: "text", inputType: "STRING" }]}
    flushRef={{ current: null }} onRole={onRole} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  chooseRole("1|text", "Option");
  expect(onRole).toHaveBeenLastCalledWith("1|text", undefined, expect.objectContaining({ key: "1|text" }), true);
  onRole.mockClear();
  chooseRole("1|text", "Prompt");
  expect(onRole).toHaveBeenLastCalledWith("1|text", undefined, expect.objectContaining({ key: "1|text" }));
});


it("B2 같은 워크플로를 부모가 다시 그릴 때 메타 목록 키로 본문을 JSON 직렬화하지 않는다", async () => {
  const scene: Scene = { ...initial, cards: [{ ...card, comfyCfg: { content, inputBindingVersion: 2, inputRoles: {} } }] };
  await mount(scene);
  expect(parses).toHaveLength(1);
  await act(async () => { parses[0].resolve(result("메타 완료")); });
  await settle();
  const stringify = vi.spyOn(JSON, "stringify");
  let bodyListCalls: unknown[][];
  try {
    act(() => changeScene({ ...scene })); // 같은 카드·본문, 다른 씬 사본으로 부모 렌더를 일으킨다.
    await settle();
    // scope·content 캐시 키와 구분해, 이전 보드가 만들던 본문 1개짜리 목록만 잡는다.
    bodyListCalls = stringify.mock.calls.filter(([value]) => Array.isArray(value) && value.length === 1 && value[0] === content);
  } finally {
    stringify.mockRestore();
  }
  expect(bodyListCalls).toHaveLength(0);
});


it.each(["untouched", "wheel", "pan"])("late_metadata_preserves_user_camera (%s)", async interaction => {
  capturePointers();
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const api = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: {} } });
  const render = (metadata: ComfyMetadata, fitEpoch = 0) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={api}
    metadata={metadata} paramExposed={["1|text"]} params={[{ key: "1|text", label: "text", type: "text" }]} fitEpoch={fitEpoch} candidates={[]} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render({});
  if (interaction === "wheel") act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  if (interaction === "pan") {
    const viewport = inside()!.querySelector(".comfy-inside-viewport")!;
    act(() => viewport.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }),
      { pointerId: 17, button: 1, clientX: 100, clientY: 100 })));
    pointer(viewport, "pointermove", 160, 140); pointer(viewport, "pointerup", 160, 140);
  }
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const moved = graph.style.transform;
  const metadata: ComfyMetadata = { CLIPTextEncode: { input_types: {}, outputs: [], api_node: false, input_definitions: [{
    field: "text", type: "STRING", widget: true, forceInput: false, required: false,
  }, ...Array.from({ length: 25 }, (_, index) => ({
    field: `image_${index}`, type: "IMAGE", widget: false, forceInput: false, required: false,
  }))] } };
  render(metadata);
  expect(inside()!.querySelectorAll(".empty-socket")).toHaveLength(25);
  expect(inside()!.querySelector('[data-input-node="text"]')).not.toBeNull();
  // A9 메타만 늦게 온 경우에는 사용자가 옮긴 카메라를 보존한다. 명시적 맞춤은 계속 허용한다.
  if (interaction !== "untouched") {
    expect(graph.style.transform).toBe(moved);
    render(metadata, 1);
  }
  expect(graph.style.transform).not.toBe(moved);
  const [x, y, z] = graph.style.transform.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const node = nodeBox("1");
  expect(x + parseFloat(node.style.left) * z).toBeGreaterThanOrEqual(35.99);
  expect(y + (parseFloat(node.style.top) + parseFloat(node.style.height)) * z).toBeLessThanOrEqual(314.01);
});

it("재확인 #1 같은 노드 번호의 다른 API를 열어도 카메라를 다시 맞춘다", async () => {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("comfy-inside-viewport") ? { x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350, toJSON() {} }
      : nativeRect.call(this);
  });
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const metadata: ComfyMetadata = {};
  const render = (api: string) => act(() => view.root.render(<ComfyInsideView sceneName="씬" workflowName="wf" content={api}
    metadata={metadata} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(content);
  act(() => inside()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, clientX: 100, clientY: 100, bubbles: true, cancelable: true })));
  const graph = inside()!.querySelector<HTMLElement>(".comfy-inside-graph")!;
  const moved = graph.style.transform;
  render(content.replace('"seed":7', '"seed":8'));
  expect(graph.style.transform).not.toBe(moved);
});

it("재확인 #4 값 칸의 Multimodal은 지원 종류를 설명하고 비활성 목적과 구분한다", async () => {
  await mount(); enter();
  await act(async () => { parses[0].resolve(result("")); });
  chooseRole("1|seed", "Multimodal");
  expect(inside()!.textContent).toContain("빈 미디어 칸·허용 묶음·기존 로더 파일 칸만 지원");
  expect(cfg().inputRoles).toBeUndefined();
});

it.each([false, true])("incomplete_metadata_stale_value_can_be_deleted_and_undone (incomplete=%s)", async incomplete => {
  const values = { "1|seed": 12, "1|removed": "이전 값" };
  const parsed = result("");
  parsed.node_metadata!.Source.input_definitions = [{ field: "seed", type: "INT", required: true, widget: true, forceInput: false }];
  parsed.node_metadata!.Source.incomplete = incomplete;
  await mount({ ...initial, cards: [{ ...card, comfyCfg: { content, inputBindingVersion: 2, inputRoles: {}, paramValues: values } }] });
  await act(async () => { parses[0].resolve(parsed); });
  enter();
  await act(async () => { parses[1].resolve(parsed); });
  const remove = inside()!.querySelector<HTMLButtonElement>('[data-unapplied-key="1|removed"]')!;
  expect(remove.textContent).toContain("1|removed");
  expect(remove.getAttribute("aria-label")).toBe("1|removed 저장값 삭제");
  expect(inside()!.textContent).toContain("현재 API에 적용되지 않는 저장값");
  click(remove);
  expect(cfg().paramValues).toEqual({ "1|seed": 12 });
  key("z", { ctrlKey: true });
  expect(cfg().paramValues).toEqual(values);
  expect(inside()!.querySelector('[data-unapplied-key="1|removed"]')).not.toBeNull();
  key("y", { ctrlKey: true });
  expect(cfg().paramValues).toEqual({ "1|seed": 12 });
  expect(inside()!.querySelector('[data-unapplied-key="1|removed"]')).toBeNull();
});

it("v3 노드 출력에서 끌면 그 id를 역할 명령에 전달하고 칸 위 R은 선택한 Ref를 쓴다", async () => {
  capturePointers();
  const { setHubFeatures } = await import("../src/lib/hubFeatures");
  setHubFeatures(["comfy_dynamic_inputs_v1"]);
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView");
  const { v3Fixture } = await import("./comfyDynamicFixture");
  const f = v3Fixture(), onRole = vi.fn(), remove = vi.fn(), cfg = f.card.comfyCfg!;
  act(() => view.root.render(<ComfyInsideView sceneName="v3" workflowName="v3" metadata={f.metadata} currentMetadata={f.metadata} candidates={[]}
    {...cfg} flushRef={{ current: null }} onRole={onRole} onEdit={vi.fn()} onDeleteInputs={remove} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  expect([...inside()!.querySelectorAll('.comfy-inside-input-number')].map(node => node.textContent)).toEqual(["1", "2", "1", "2"]);
  const ref2 = inside()!.querySelector<HTMLElement>('[data-input-node-id="r2"]')!;
  pointer(ref2.querySelector('[data-input-output]')!, "pointerdown", 10, 10);
  const target = dot("7|model.reference_images.image_1");
  pointer(target, "pointerup", 60, 60);
  expect(onRole).toHaveBeenLastCalledWith("7|model.reference_images", "multimodal", undefined, undefined, "r2");
  onRole.mockClear();
  const viewport = inside()!.querySelector('.comfy-inside-viewport')!;
  pointer(ref2, "pointerdown", 10, 10); pointer(viewport, "pointerup", 10, 10);
  key("r", {}, target);
  expect(onRole).toHaveBeenLastCalledWith("7|model.reference_images", "multimodal", undefined, undefined, "r2");
  key("Delete", {}, inside()!); expect(remove).toHaveBeenCalledExactlyOnceWith(["ref"], ["r2"]);
});


it("rename r4 editor handles code points, IME, isolated keys and single Enter/blur/flush or Escape", async () => {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn(), move = vi.fn(), undo = vi.fn(), exit = vi.fn(), place = vi.fn(), flush = { current: null as (() => void) | null };
  act(() => view.root.render(<ComfyInsideView sceneName="rename" workflowName="rename" {...f.card.comfyCfg!} content={f.content}
    metadata={f.metadata} flushRef={flush} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onMoveNodes={move} onPlaceInput={place} onUndo={undo} onRedo={vi.fn()} onExit={exit} />));
  const editor = () => inside()!.querySelector<HTMLInputElement>('input[aria-label="입력 노드 이름"]')!;
  const open = () => act(() => { inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!.textContent).toBe("같은 이름");
  expect(inside()!.querySelector('[data-input-node-id="r2"] .comfy-inside-input-name')!.textContent).toBe("Ref 2");
  expect(inside()!.querySelector('[data-input-node-id="t1"] .comfy-inside-input-kind')!.textContent).toBe("Text");
  open(); expect(document.activeElement).toBe(editor()); const input = editor();
  pointer(input, "pointerdown", 10, 10); pointer(input, "pointermove", 100, 100); pointer(input, "pointerup", 100, 100); expect(move).not.toHaveBeenCalled();
  inputValue(input, "😀".repeat(21)); key("Enter", {}, input); expect(rename).not.toHaveBeenCalled(); expect(editor()).toBe(input); expect(inside()!.querySelector('[role="alert"]')!.textContent).toContain("20자");
  inputValue(input, "😀".repeat(20) + "  "); key("Enter", { isComposing: true }, input); expect(rename).not.toHaveBeenCalled();
  for (const [value, extra] of [["Delete", {}], ["r", {}], ["t", {}], ["Tab", {}], ["u", {}], ["y", {}], ["a", { ctrlKey: true }], ["z", { ctrlKey: true }], ["F2", {}]] as const) key(value, extra, input);
  expect(undo).not.toHaveBeenCalled(); expect(place).not.toHaveBeenCalled(); expect(exit).not.toHaveBeenCalled();
  key("Enter", {}, input); act(() => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); flush.current?.(); });
  expect(rename).toHaveBeenCalledExactlyOnceWith("r1", "😀".repeat(20) + "  ");
  rename.mockClear(); open(); inputValue(editor(), "취소"); const cancelled = editor(); key("Escape", {}, cancelled);
  act(() => { cancelled.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); flush.current?.(); }); expect(rename).not.toHaveBeenCalled();
  open(); inputValue(editor(), "바깥 저장"); act(() => { editor().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); expect(rename).toHaveBeenCalledExactlyOnceWith("r1", "바깥 저장");
  rename.mockClear(); open(); inputValue(editor(), "인계 저장"); act(() => { flush.current?.(); flush.current?.(); }); expect(rename).toHaveBeenCalledExactlyOnceWith("r1", "인계 저장");
});

it.each(["enter", "blur", "flush"])("label-chars: editor keeps invalid text open on %s and allows correction", async action => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn(), flush = { current: null as (() => void) | null };
  f.card.comfyCfg!.inputNodes![0].label = "가\u202E나";
  act(() => view.root.render(<ComfyInsideView sceneName="rename" workflowName="rename" {...f.card.comfyCfg!} content={f.content}
    metadata={f.metadata} flushRef={flush} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const name = inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!;
  expect(name.textContent).toBe("Ref 1");
  act(() => { name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  const input = inside()!.querySelector<HTMLInputElement>('input[aria-label="입력 노드 이름"]')!;
  const invalid = action === "enter" ? "\t이름" : action === "blur" ? "\uFEFF이름" : "가\u202E나";
  inputValue(input, invalid);
  if (action === "enter") key("Enter", {}, input);
  else act(() => { if (action === "blur") input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); else flush.current?.(); });
  expect(rename).not.toHaveBeenCalled(); expect(inside()!.querySelector('input[aria-label="입력 노드 이름"]')).toBe(input);
  expect(input.value).toBe(invalid); expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(inside()!.querySelector('[role="alert"]')!.textContent).toBe("이름에 쓸 수 없는 글자가 있습니다");
  inputValue(input, "가족 👩‍👩‍👧‍👦"); key("Enter", {}, input);
  expect(rename).toHaveBeenCalledExactlyOnceWith("r1", "가족 👩‍👩‍👧‍👦");
  expect(inside()!.querySelector('input[aria-label="입력 노드 이름"]')).toBeNull();
});

it.each([0x115f, 0x1160, 0x3164, 0xffa0, 0x2800])("label-chars R3b: filler U+%i falls back and stays editable after rejection", async point => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn(), label = String.fromCodePoint(point);
  f.card.comfyCfg!.inputNodes![0].label = label;
  act(() => view.root.render(<ComfyInsideView sceneName="rename" workflowName="rename" {...f.card.comfyCfg!} content={f.content}
    metadata={f.metadata} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const name = inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!;
  expect(name.textContent).toBe("Ref 1");
  act(() => { name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  const input = inside()!.querySelector<HTMLInputElement>('input[aria-label="입력 노드 이름"]')!;
  inputValue(input, label); key("Enter", {}, input);
  expect(rename).not.toHaveBeenCalled(); expect(input.value).toBe(label);
  expect(inside()!.querySelector('input[aria-label="입력 노드 이름"]')).toBe(input);
  expect(inside()!.querySelector('[role="alert"]')!.textContent).toBe("이름에 쓸 수 없는 글자가 있습니다");
  inputValue(input, "고친 이름"); key("Enter", {}, input); expect(rename).toHaveBeenCalledExactlyOnceWith("r1", "고친 이름");
});

it.each(["content", "delete", "readonly"])("rename r4 refuses late save after %s", async change => {
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn(), flush = { current: null as (() => void) | null };
  const render = (changed = false) => act(() => view.root.render(<ComfyInsideView sceneName="rename" workflowName="rename" {...f.card.comfyCfg!}
    content={changed && change === "content" ? "{}" : f.content} inputNodes={changed && change === "delete" ? [] : f.card.comfyCfg!.inputNodes}
    readOnly={changed && change === "readonly"} metadata={f.metadata} flushRef={flush} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  render(); act(() => { inside()!.querySelector('.comfy-inside-input-name')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  inputValue(inside()!.querySelector('input[aria-label="입력 노드 이름"]')!, "늦은 저장"); const lateFlush = flush.current!;
  render(true); act(() => { lateFlush(); }); expect(rename).not.toHaveBeenCalled(); expect(inside()!.querySelector('input[aria-label="입력 노드 이름"]')).toBeNull();
  key("F2"); expect(rename).not.toHaveBeenCalled();
});

it("rename r4 F2 requires exactly one input and rejects modifiers, repeats, IME, ordinary or multiple nodes", async () => {
  capturePointers(); const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="rename" workflowName="rename" {...f.card.comfyCfg!} content={f.content} metadata={f.metadata}
    flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  const hasEditor = () => !!inside()!.querySelector('input[aria-label="입력 노드 이름"]'), node = inside()!.querySelector('[data-input-node-id="r1"]')!;
  key("F2"); expect(hasEditor()).toBe(false); pointer(node, "pointerdown", 0, 0); pointer(node, "pointerup", 0, 0);
  for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }]) { key("F2", extra); expect(hasEditor()).toBe(false); }
  key("a", { ctrlKey: true }); key("F2"); expect(hasEditor()).toBe(false); key("Escape");
  const ordinary = inside()!.querySelector('[data-node-id="7"]')!; pointer(ordinary, "pointerdown", 0, 0); pointer(ordinary, "pointerup", 0, 0); key("F2"); expect(hasEditor()).toBe(false);
  key("Escape"); pointer(node, "pointerdown", 0, 0); pointer(node, "pointerup", 0, 0); key("F2"); expect(hasEditor()).toBe(true);
  key("Escape", {}, inside()!.querySelector('input')!); expect(rename).not.toHaveBeenCalled();
});

it("rename r5 port tooltips and grouped parameter rows agree without internal keys", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture();
  await mount({ ...initial, cards: f.cards, edges: f.edges });
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); }); await settle();
  expect(view.container.querySelector('.scene-port.in[data-comfy-input="$ref|r1"]')!.getAttribute('title')).toBe('같은 이름 · Ref 1 → 7|model.reference_images'); openParams();
  const rows = [...view.container.querySelectorAll('.scene-comfynode-input[data-input-key]')];
  expect(rows.filter(node => node.getAttribute('data-input-key')!.includes('reference_images.')).map(node => node.firstElementChild!.textContent)).toEqual(['🖼 같은 이름', '🖼 같은 이름']);
  expect(rows.filter(node => node.classList.contains('prompt')).map(node => node.firstElementChild!.textContent)).toEqual(['✎ 같은 이름', '✎ ' + '😀'.repeat(20)]);
  expect(rows.map(node => node.firstElementChild!.textContent).join('')).not.toMatch(/#|\$text|\|/); expect(saved).not.toHaveBeenCalled();
});

it("rename r5/r6 inside and wire names avoid compositing layers and wire names hide at existing LOD", () => {
  const rules = ['scene', 'comfy-inside'].flatMap(name => [...readFileSync(new NodeURL(`../src/styles/${name}.css`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)])
    .filter(([, selector]) => /scene-comfy-wire-name|comfy-inside-input-name/.test(selector)); expect(rules.length).toBeGreaterThan(0);
  for (const [, selector, body] of rules) expect(body, selector.trim()).not.toMatch(/backdrop-filter|mask|will-change|transform|animation|overflow\s*:\s*auto/);
  expect(rules.some(([, selector, body]) => selector.trim() === '.scene-board[data-lod-low] .scene-comfy-wire-name' && /display:\s*none/.test(body))).toBe(true);
});


it("rename r2/r5 board integration saves once and Undo updates inside names and port tooltips", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture();
  await mount({ ...initial, cards: f.cards, edges: f.edges }); enter();
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(""), node_metadata: f.metadata })); }); await settle(); saved.mockClear();
  act(() => { inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  const input = inside()!.querySelector<HTMLInputElement>('input[aria-label="입력 노드 이름"]')!; inputValue(input, '  キャラクター  '); key('Enter', {}, input);
  expect(saved).toHaveBeenCalledTimes(1); expect(screen.current!.snapshot().cards[0].comfyCfg!.inputNodes![0].label).toBe('キャラクター');
  expect(view.container.querySelector('.scene-port.in[data-comfy-input="$ref|r1"]')!.getAttribute('title')).toBe('キャラクター · Ref 1 → 7|model.reference_images');
  key('z', { ctrlKey: true }); expect(inside()!.querySelector('[data-input-node-id="r1"] .comfy-inside-input-name')!.textContent).toBe('같은 이름');
  expect(view.container.querySelector('.scene-port.in[data-comfy-input="$ref|r1"]')!.getAttribute('title')).toBe('같은 이름 · Ref 1 → 7|model.reference_images');
});

it.each([undefined, 1, 2])("rename r5 v%s legacy ports have no adjacent names and keep media row node title", async version => {
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture"); const f = v3ImageRefsFixture(), cfg = f.card.comfyCfg!;
  cfg.inputBindingVersion = version; delete cfg.inputNodes; delete cfg.inputNodeOf; if (version !== 2) delete cfg.inputRoles; cfg.paramExposed = ['3|text'];
  await mount({ ...initial, cards: f.cards, edges: [] });
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); }); await settle();
  expect(view.container.querySelectorAll('.scene-comfy-input-name')).toHaveLength(0);
  openParams(); const row = view.container.querySelector('.scene-comfynode-input[data-input-key="1|image"]');
  if (version === undefined) expect(row).toBeNull(); // 버전 없는 카드는 입력 배정 줄 자체가 없다.
  else { expect(row!.firstElementChild!.textContent).toBe(version === 2 ? '🖼 Ref 1' : '🖼 LoadImage'); expect(row!.firstElementChild!.textContent).not.toContain('#'); }
});

it("rename outside correction v2/v3 have no adjacent names and keep names and destinations in port tooltips", async () => {
  const { namedV3Fixture } = await import('./comfyDynamicFixture');
  for (const version of [2, 3]) {
    const f = namedV3Fixture(), cfg = f.card.comfyCfg!;
    cfg.inputBindingVersion = version;
    if (version === 2) { delete cfg.inputNodes; delete cfg.inputNodeOf; }
    await mount({ ...initial, cards: f.cards, edges: [] });
    await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); }); await settle();
    expect(view.container.querySelectorAll('.scene-comfy-input-name')).toHaveLength(0);
    const ports = [...view.container.querySelectorAll<HTMLElement>(`.scene-card[data-id="${f.card.id}"] .scene-port.in[data-comfy-input]`)];
    expect(ports).toHaveLength(5);
    const refs = ports.filter(port => port.dataset.role === 'ref'), texts = ports.filter(port => port.dataset.role === 'text');
    expect(refs[0].title).toBe(version === 2 ? 'Ref 1 · 7|model.reference_images 외 1' : '같은 이름 · Ref 1 → 7|model.reference_images');
    expect(texts[0].title).toBe(version === 2 ? 'Text 1 · 7|model.prompt' : '같은 이름 · Text 1 → 7|model.prompt 외 1');
    if (version === 3) expect(refs[1].title).toBe('Ref 2 · 7|model.reference_videos');
    expect(saved).not.toHaveBeenCalled();
  }
  expect(readFileSync(new NodeURL('../src/styles/scene.css', import.meta.url), 'utf8')).not.toContain('.scene-comfy-input-name');
});

it("rename r6 dragging uses actual selected point or unique body target, clears on blur/up and shows rejection", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture();
  await mount({ ...initial, cards: f.cards, edges: [] });
  await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); }); await settle();
  const point = view.container.querySelector('.scene-card[data-id="dynamic"] .scene-port.in[data-comfy-input="$ref|r1"]')!;
  const body = view.container.querySelector('.scene-card[data-id="dynamic"]')!;
  let hit: Element = point;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => hit) });
  const start = () => act(() => { view.container.querySelector('.scene-card[data-id="dynamic-ref"] .scene-port.out')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 5, clientY: 5 })); });
  const move = () => act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 50, clientY: 50 })); await new Promise(done => requestAnimationFrame(done)); });
  start(); await move(); expect(view.container.querySelector('.scene-comfy-wire-name')!.textContent).toBe('같은 이름');
  hit = body; await move(); expect(view.container.querySelector('.scene-comfy-wire-name')!.textContent).toContain('목적 Ref·Text 점');
  hit = point; await move(); act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 50, clientY: 50 })); });
  expect(view.container.querySelector('.scene-comfy-wire-name')).toBeNull(); expect(view.container.querySelector('.scene-edge.temp')).toBeNull();
  expect(screen.current!.snapshot().edges).toMatchObject([{ to: 'dynamic', from: 'dynamic-ref', comfyInput: '$ref|r1' }]);
  start(); await move(); expect(view.container.querySelector('.scene-comfy-wire-name')!.classList.contains('rejected')).toBe(true);
  act(() => { window.dispatchEvent(new Event('blur')); }); expect(view.container.querySelector('.scene-comfy-wire-name')).toBeNull(); expect(view.container.querySelector('.scene-edge.temp')).toBeNull();
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});


async function renameReviewInside(readOnly = false) {
  capturePointers();
  const { ComfyInsideView } = await import("../src/components/scene/ComfyInsideView"); const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), rename = vi.fn();
  act(() => view.root.render(<ComfyInsideView sceneName="review" workflowName="review" {...f.card.comfyCfg!} content={f.content} metadata={f.metadata}
    readOnly={readOnly} flushRef={{ current: null }} onRole={vi.fn()} onEdit={vi.fn()} onRenameInput={rename} onMoveNodes={vi.fn()} onUndo={vi.fn()} onRedo={vi.fn()} onExit={vi.fn()} />));
  return { rename, name: (id = "r1") => inside()!.querySelector(`[data-input-node-id="${id}"] .comfy-inside-input-name`)!,
    viewport: inside()!.querySelector('.comfy-inside-viewport')!, editor: () => inside()!.querySelector<HTMLInputElement>('input[aria-label="입력 노드 이름"]') };
}

it.each(["captured", "direct"])("rename review 2 original pointer sequence opens exactly one editor when dblclick is %s", async route => {
  const state = await renameReviewInside();
  for (let i = 0; i < 2; i++) {
    pointer(state.name(), 'pointerdown', 10, 10); pointer(state.viewport, 'pointerup', 10, 10);
    act(() => { state.viewport.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }
  act(() => { (route === 'captured' ? state.viewport : state.name()).dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  expect(inside()!.querySelectorAll('.comfy-inside-name-editor')).toHaveLength(1);
  inputValue(state.editor()!, '한 번'); key('Enter', {}, state.editor()!); expect(state.rename).toHaveBeenCalledExactlyOnceWith('r1', '한 번');
});

it.each(["first-drag", "second-drag", "between", "different-node", "shift", "ctrl", "meta", "alt", "multiple", "readonly"])("rename review 2 captured double-click refuses %s", async reason => {
  const state = await renameReviewInside(reason === 'readonly');
  if (reason === 'multiple') key('a', { ctrlKey: true });
  const modifiers = { shiftKey: reason === 'shift', ctrlKey: reason === 'ctrl', metaKey: reason === 'meta', altKey: reason === 'alt' };
  const down = (node: Element, x: number) => act(() => { node.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }),
    { pointerId: 17, button: 0, clientX: x, clientY: 10, ...modifiers })); });
  down(state.name(), 10);
  if (reason === 'first-drag') pointer(state.viewport, 'pointermove', 14, 10);
  pointer(state.viewport, 'pointerup', reason === 'first-drag' ? 14 : 10, 10);
  down(state.name(reason === 'different-node' ? 'r2' : 'r1'), reason === 'between' ? 14 : 10);
  if (reason === 'second-drag') pointer(state.viewport, 'pointermove', 14, 10);
  pointer(state.viewport, 'pointerup', reason === 'second-drag' || reason === 'between' ? 14 : 10, 10);
  act(() => { state.viewport.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, ...modifiers })); });
  expect(state.editor()).toBeNull(); expect(state.rename).not.toHaveBeenCalled();
});

it.each(['socket', 'widget'])("rename N2 press clears stale name presses before a stopped %s pointerdown", async kind => {
  const state = await renameReviewInside();
  for (let i = 0; i < 2; i++) {
    pointer(state.name(), 'pointerdown', 10, 10); pointer(state.viewport, 'pointerup', 10, 10);
  }
  const selection = () => [...inside()!.querySelectorAll('[aria-selected="true"]')];
  const before = selection(); expect(before).toEqual([state.name().closest('[data-input-node-id]')]);
  const dot = inside()!.querySelector(`.comfy-inside-${kind === 'socket' ? 'row' : 'widget'} .comfy-inside-dot`)!;
  expect(dot).not.toBeNull();
  for (let i = 0; i < 2; i++) { pointer(dot, 'pointerdown', 10, 10); pointer(dot, 'pointerup', 10, 10); }
  act(() => { dot.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  expect(state.editor()).toBeNull(); expect(state.rename).not.toHaveBeenCalled(); expect(selection()).toEqual(before);
});

it.each(['outside', 'inside'])("rename N2 multi first captured double-click on a node %s the selection", async where => {
  const state = await renameReviewInside();
  const node = (id: string) => inside()!.querySelector(`[data-input-node-id="${id}"]`)!;
  pointer(node('r2'), 'pointerdown', 10, 10); pointer(state.viewport, 'pointerup', 10, 10);
  press(node('t1'), 'pointerdown', 10, 10, { shiftKey: true }); press(state.viewport, 'pointerup', 10, 10);
  expect([...inside()!.querySelectorAll('[aria-selected="true"]')]).toEqual([node('r2'), node('t1')]);
  const id = where === 'outside' ? 'r1' : 'r2';
  for (let i = 0; i < 2; i++) {
    pointer(state.name(id), 'pointerdown', 10, 10); pointer(state.viewport, 'pointerup', 10, 10);
    act(() => { state.viewport.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }
  act(() => { state.viewport.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  if (where === 'outside') {
    expect(inside()!.querySelectorAll('.comfy-inside-name-editor')).toHaveLength(1);
    expect([...inside()!.querySelectorAll('[aria-selected="true"]')]).toEqual([node('r1')]);
    inputValue(state.editor()!, '첫 시도'); key('Enter', {}, state.editor()!);
    expect(state.rename).toHaveBeenCalledExactlyOnceWith('r1', '첫 시도');
  } else {
    expect(state.editor()).toBeNull(); expect(state.rename).not.toHaveBeenCalled();
    expect([...inside()!.querySelectorAll('[aria-selected="true"]')]).toEqual([node('r2'), node('t1')]);
  }
});

it("rename review 12 unique card-body target names the point actually connected", async () => {
  const { namedV3Fixture } = await import('./comfyDynamicFixture'); const f = namedV3Fixture();
  f.card.comfyCfg!.inputNodes = f.card.comfyCfg!.inputNodes!.filter(node => node.kind !== 'ref' || node.id === 'r1');
  delete f.card.comfyCfg!.inputRoles!['7|model.reference_videos']; delete f.card.comfyCfg!.inputNodeOf!['7|model.reference_videos'];
  await mount({ ...initial, cards: f.cards, edges: [] }); await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); }); await settle();
  const body = view.container.querySelector('.scene-card[data-id="dynamic"]')!;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => body });
  act(() => { view.container.querySelector('.scene-card[data-id="dynamic-ref"] .scene-port.out')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 5, clientY: 5 })); });
  await act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 50, clientY: 50 })); await new Promise(done => requestAnimationFrame(done)); });
  expect(view.container.querySelector('.scene-comfy-wire-name')!.textContent).toBe('같은 이름');
  act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 50, clientY: 50 })); });
  expect(screen.current!.snapshot().edges).toMatchObject([{ from: 'dynamic-ref', to: 'dynamic', comfyInput: '$ref|r1' }]);
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

it("rename review 8 incompatible source has no name pill and makes no connection", async () => {
  const { namedV3Fixture } = await import('./comfyDynamicFixture'); const f = namedV3Fixture();
  const render: SceneCard = { id: 'render-source', kind: 'render', x: 0, y: 600 };
  await mount({ ...initial, cards: [...f.cards, render], edges: [] }); await act(async () => { parses.forEach(parse => parse.resolve({ ...result(''), node_metadata: f.metadata })); }); await settle();
  const point = view.container.querySelector('.scene-card[data-id="dynamic"] .scene-port.in[data-comfy-input="$ref|r1"]')!;
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => point });
  act(() => { view.container.querySelector('.scene-card[data-id="render-source"] .scene-port.out')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 5, clientY: 5 })); });
  await act(async () => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 50, clientY: 50 })); await new Promise(done => requestAnimationFrame(done)); });
  const pill = view.container.querySelector('.scene-comfy-wire-name'); expect(!pill || pill.classList.contains('rejected')).toBe(true);
  act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 50, clientY: 50 })); }); expect(screen.current!.snapshot().edges).toEqual([]);
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});
