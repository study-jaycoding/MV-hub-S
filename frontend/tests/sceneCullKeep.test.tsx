// @vitest-environment jsdom
// 캔버스 끊김 없애기(docs/status/캔버스_끊김없애기_2026-11-11.md) — 실제 SceneBoard 로 본다.
//  · 이력 컬링: 범위 판정(보이는 범위 ± 1500)으로 붙은 카드는 확대해도 보이는 범위의 4배(+ 1500) 밖으로 나가야 뗀다 — 확대 뒤 쉴 때 떼어 낸 카드를
//    다시 축소할 때 그대로 다시 붙여 그 프레임이 끊겼다. 들어오는 기준은 그대로다. 늘 그리는 카드(선택 등)로만 붙었던 카드는 기억하지 않는다.
//  · 캔버스 층의 filter: blur(0px) — 크롬의 그릴 범위를 무한으로 두는 장치(보이는 것은 그대로).
// 화면(보드)은 1000×600, 첫 카메라는 배율 50%·이동 0 → 보이는 범위 0..2000 × 0..1200, 컬링 범위 −1500..3500 × −1500..2700.
//  휠은 (0, 0)에서 굴려 왼쪽 위가 고정된다 — 배율 z 에서 보이는 범위 0..1000/z, 떼는 범위 오른쪽 끝 = 보이는 가운데 + 보이는 폭 × 2 + 1500 = 2500/z + 1500.
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url"; // jsdom 이 전역 URL 을 바꿔 둔다 — 파일 주소는 node 의 URL 로
import { act, useEffect, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SceneBoard } from "../src/components/scene/SceneBoard";
import type { SceneGenDataApi } from "../src/lib/useSceneGenData";
import type { Scene } from "../src/lib/scenes";
import type { GpuBoardProps } from "../src/features/canvas/gpu/GpuBoard";
import { saveGpuBoard } from "../src/lib/theme";

const fixture = vi.hoisted(() => ({ data: null as unknown as SceneGenDataApi, gpu: null as GpuBoardProps | null }));
vi.mock("../src/lib/useSceneGenData", () => ({ useSceneGenData: () => fixture.data }));
vi.mock("../src/features/canvas/gpu/GpuBoard", async original => {
  const real = await original<typeof import("../src/features/canvas/gpu/GpuBoard")>();
  function FakeGpuBoard(props: GpuBoardProps) {
    fixture.gpu = props;
    useEffect(() => {
      if (props.phase === "preparing") props.dispatch({ type: "prepared", token: props.token });
      if (props.phase === "probing") props.dispatch({ type: "probe", token: props.token, medianMs: 1 });
      if (props.phase === "probing" && props.activationPending) props.dispatch({ type: "activate", token: props.token });
    }, [props.phase, props.token, props.activationPending]);
    return <canvas className="scene-gpu-board" />;
  }
  return { ...real, GpuBoard: FakeGpuBoard };
});
beforeAll(async () => { await import("../src/features/canvas/gpu/GpuBoard"); });

const noop = () => {};
let host: HTMLDivElement;
let root: Root;
let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("Unexpected socket in isolated UI test"); } });
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("Unexpected network in isolated UI test"))));
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = noop; });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [w, h] = this.matches(".scene-board") ? [1000, 600] : [0, 0];
    return { x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h, toJSON: noop } as DOMRect;
  });
  // jsdom 은 높이가 늘 0 이라 '아직 못 잰 카드는 늘 그린다'(keepIds)에 걸려 컬링이 안 일어난다 — 카드 높이를 흉내 낸다
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches(".scene-card") ? 130 : 0;
  });
  localStorage.clear();
  sessionStorage.clear();
  fixture.gpu = null;
  fixture.data = {
    genData: {}, genDataRef: { current: {} }, setGenData: noop, missingIds: new Set(), disabledIds: new Set(), refParents: {},
  } as unknown as SceneGenDataApi;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const textCard = (id: string, x: number, y: number) => ({ id, kind: "text", x, y, w: 152, h: 130, text: id });
const show = (scene: { id: string; cards: object[]; camera?: object }, props: Partial<ComponentProps<typeof SceneBoard>> = {}) => act(async () => {
  const value = { name: scene.id, created_at: 0, groups: [], edges: [], camera: { z: 0.5, x: 0, y: 0 }, ...scene } as never;
  root.render(<SceneBoard scene={value} onChange={noop} {...props} />);
});
const flush = () => act(async () => { for (let i = 0; i < 4; i++) frames.splice(0).forEach((cb) => cb(0)); });
const board = () => host.querySelector<HTMLElement>(".scene-board")!;
const has = (id: string) => !!host.querySelector(`.scene-card[data-id="${id}"]`);
const zoom = () => +(/scale[(]([-0-9.]+)[)]/.exec(host.querySelector<HTMLElement>(".scene-canvas")!.style.transform)?.[1] ?? 0);
it("화면 밖 메모의 글이 바뀌면 한 번 다시 붙여 높이를 재고 다시 컬링한다", async () => {
  const measured = vi.fn();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.matches('.scene-card[data-id="memo"]')) measured(this.querySelector(".scene-memonode-text")?.textContent);
    return this.matches(".scene-card") ? 176 : 0;
  });
  const cards = (text: string) => [textCard("a", 100, 100), { id: "memo", kind: "memo", x: 9000, y: 100, text, w: 176, h: 176 }];
  await show({ id: "memo-cull", cards: cards("처음") }); await flush(); expect(has("memo")).toBe(false);
  measured.mockClear();
  await show({ id: "memo-cull", cards: cards("새 글\n여러 줄") }); await flush();
  expect(measured.mock.calls.some(([text]) => String(text).includes("새 글\n여러 줄"))).toBe(true);
  expect(has("memo")).toBe(false);
});
/** (0, 0)에서 휠 n 칸 — 굴린 뒤 쉼 정리(150ms)까지 기다린다 */
async function wheel(n: number, deltaY: number) {
  for (let i = 0; i < n; i++) {
    await act(async () => { board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, clientX: 0, clientY: 0 })); });
    await flush();
  }
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  await flush();
}
const key = (k: string, ctrl = false) => act(async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, ctrlKey: ctrl, bubbles: true, cancelable: true }));
});

it("범위 판정으로 붙은 카드는 확대해도 보이는 범위의 4배 안이면 남고, 그 밖으로 나가면 다음 확정 때 뗀다 — 다시 축소하면 다시 붙는다", async () => {
  // c 는 확대하며 컬링 범위를 나가는 카드 — 그때의 확정(쉼 정리)이 떼는 범위 판정을 다시 돌린다(떼기만을 위해서는 다시 그리지 않는다)
  await show({ id: "S", cards: [textCard("a", 100, 100), textCard("c", 2300, 100), textCard("b", 3300, 100), textCard("far", 4000, 100)] });
  await flush();
  expect([has("a"), has("c"), has("b"), has("far")]).toEqual([true, true, true, false]); // far 는 컬링 범위(…3500) 밖
  // 4칸(약 73%) — 보이는 범위 오른쪽 끝 2000 → 약 1366 으로 확정 문턱(500)을 넘어 쉼 정리가 돈다. 컬링 범위 끝 약 2866 < b(3300), 떼는 범위 끝 약 4915
  await wheel(4, -100);
  expect(zoom()).toBeGreaterThan(0.73);
  expect([has("a"), has("c"), has("b"), has("far")]).toEqual([true, true, true, false]); // 쉼 정리 뒤에도 b 는 남는다(전에는 뗐다)
  await wheel(7, -100); // 약 143% — 컬링 범위 끝 약 2200 < c(2300)라 확정이 돈다 · 떼는 범위 끝 약 3250: c 는 안, b 는 밖
  expect(zoom()).toBeGreaterThan(1.4);
  expect([has("a"), has("c"), has("b")]).toEqual([true, true, false]);
  await wheel(11, 100); // 다시 50% — b 는 들어오는 기준(컬링 범위)으로 다시 붙는다
  expect([has("a"), has("c"), has("b"), has("far")]).toEqual([true, true, true, false]);
});

it("늘 그리는 카드(선택)로만 붙었던 카드는 기억하지 않는다 — 선택을 풀면 컬링 범위 밖이라 뗀다", async () => {
  await show({ id: "S", cards: [textCard("a", 100, 100), textCard("s", 3700, 100)] });
  await flush();
  expect(has("s")).toBe(false);
  await key("a", true);
  await flush();
  expect(has("s")).toBe(true);
  await key("Escape");
  await flush();
  expect(has("s")).toBe(false); // 떼는 범위(…5500) 안이지만 범위 판정으로 붙은 적이 없다
});

it("씬을 바꾸면 옛 씬에서 붙었던 기억을 쓰지 않는다 — 바꾼 직후 옛 씬의 보이는 범위로 잰 것도 기억하지 않는다", async () => {
  await show({ id: "S", cards: [textCard("x", 3300, 100)] });
  await flush();
  expect(has("x")).toBe(true);
  // 2칸(약 60%) — 확정 문턱 안이라 확정 범위는 50% 의 것(컬링 끝 3500, x 안)으로 남는다
  await wheel(2, -100);
  expect(has("x")).toBe(true);
  // 같은 id 의 카드가 있는 새 씬을 지금 배율로 연다 — 새 씬에서는 들어오는 기준(새로 잰 컬링 범위 …약 3150, x 밖)으로만 정한다.
  //  바꾼 직후의 그리기는 옛 씬의 확정 범위(…3500)를 잠깐 쓰는데, 그때 들어온 x 를 새 씬의 기억으로 남기면 떼는 범위(…약 5630) 덕에 남는다
  const z = zoom();
  await show({ id: "S2", cards: [textCard("x", 3300, 100)], camera: { z, x: 0, y: 0 } });
  await flush();
  await flush();
  expect(has("x")).toBe(false);
});

it("캔버스 층에 filter: blur(0px) 를 건다 — 크롬의 그릴 범위를 무한으로 두는 장치", () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].trim() === ".scene-canvas");
  expect(rule?.[2]).toMatch(/filter: blur\(0px\)/);
});

const generationCard = (id: string, x: number, y = 100) => ({
  id, kind: "generation", genId: `gen-${id}`, x, y, w: 152, h: 130,
});

async function loadRatio(id: string) {
  await act(async () => {
    const node = document.createElement("div");
    node.className = "linb-node";
    const image = document.createElement("img");
    Object.defineProperties(image, { naturalWidth: { value: 320 }, naturalHeight: { value: 160 } });
    node.append(image);
    host.querySelector(`.scene-card[data-id="${id}"]`)!.append(node);
    image.dispatchEvent(new Event("load"));
    node.remove();
  });
}

it("masonry 비율을 아직 재지 않은 화면 밖 선택 생성 카드는 측정 높이가 있어도 유지한다", async () => {
  const cards = [generationCard("masonry-unknown", 9000)];
  await show({ id: "masonry-unknown", cards }, { cardShape: "masonry" }); await flush();
  await key("a", true); await flush();
  expect(has("masonry-unknown")).toBe(true);
  expect(host.querySelector('.scene-card[data-id="masonry-unknown"]')?.classList.contains("sel")).toBe(true);
});

it("masonry 비율을 이미 잰 선택 생성 카드는 화면 밖으로 가면 컬링한다", async () => {
  const near = generationCard("masonry-measured", 100);
  await show({ id: "masonry-measured", cards: [near] }, { cardShape: "masonry" }); await flush();
  await loadRatio(near.id); await flush();
  await key("a", true); await flush();
  await show({ id: "masonry-measured", cards: [{ ...near, x: 9000 }] }, { cardShape: "masonry" }); await flush();
  expect(has(near.id)).toBe(false);
});

it("masonry 선택 카드의 비율 측정이 끝나면 다음 렌더에서 화면 밖 DOM을 뗀다", async () => {
  const card = generationCard("masonry-loaded", 9000);
  await show({ id: "masonry-loaded", cards: [card] }, { cardShape: "masonry" }); await flush();
  await key("a", true); await flush();
  expect(has(card.id)).toBe(true);
  await loadRatio(card.id);
  expect(has(card.id)).toBe(true); // load stores the ratio; the queued frame schedules the render.
  await flush();
  expect(has(card.id)).toBe(false);
});

it("확정 크기 생성물 100개는 선택·미측정이어도 화면 밖 DOM을 붙이지 않고 논리 선택과 Undo를 유지한다", async () => {
  const initial = generationCard("visible", 100);
  await show({ id: "fixed", cards: [initial] }); await flush();
  const readFarHeight = vi.fn();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this.matches('.scene-card[data-id^="far-"]')) readFarHeight();
    return this.matches(".scene-card") ? 130 : 0;
  });
  const cards = [initial, ...Array.from({ length: 99 }, (_, i) => generationCard(`far-${i}`, 9000 + i * 200))];
  const changed = vi.fn<(patch: Partial<Scene>) => void>();
  await show({ id: "fixed", cards }, { onChange: changed }); await flush();
  await key("a", true); await flush();
  expect(host.querySelectorAll(".scene-card")).toHaveLength(1);
  expect(readFarHeight).not.toHaveBeenCalled();
  changed.mockClear();
  await key("Delete"); await flush();
  expect(changed.mock.calls.some(([patch]) => patch.cards?.length === 0)).toBe(true); // selection includes the 99 culled cards
  await key("z", true); await flush();
  const restored = [...changed.mock.calls].reverse().find(([patch]) => patch.cards?.length === 100)?.[0].cards;
  expect(restored?.map(card => [card.id, card.x, card.y])).toEqual(cards.map(card => [card.id, card.x, card.y]));
  expect(host.querySelectorAll(".scene-card")).toHaveLength(1);
});

it("선택된 확정 크기 생성물은 팬·줌으로 들어오면 같은 카드와 선택 상태로 다시 그린다", async () => {
  const cards = [generationCard("near", 100), generationCard("far", 9000)];
  await show({ id: "fixed-pan", cards }); await flush();
  await key("a", true); await flush();
  expect(has("far")).toBe(false);
  // Pan uses the board's live viewport; selected IDs are independent of mounted DOM.
  await act(async () => { board().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 1, clientX: 100, clientY: 100 })); });
  await act(async () => { window.dispatchEvent(new MouseEvent("mousemove", { buttons: 4, clientX: -4400, clientY: 100 })); });
  await flush();
  await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { button: 1, clientX: -4400, clientY: 100 })); });
  await flush();
  expect(has("far")).toBe(true);
  expect(host.querySelector('.scene-card[data-id="far"]')?.classList.contains("sel")).toBe(true);
  await wheel(2, -100);
  expect(host.querySelector('.scene-card[data-id="far"]')?.classList.contains("sel")).toBe(true);
});

it("확정 생성 카드라도 포커스를 쥔 자식은 화면 밖에서 유지하고 포커스 해제 뒤 컬링한다", async () => {
  await show({ id: "focused", cards: [generationCard("g", 100)] }); await flush();
  const input = document.createElement("input");
  host.querySelector('.scene-card[data-id="g"]')!.append(input);
  input.focus();
  await show({ id: "focused", cards: [generationCard("g", 9000)] }); await flush();
  expect(has("g")).toBe(true); expect(document.activeElement).toBe(input);
  input.blur();
  await show({ id: "focused", cards: [generationCard("g", 9000)] }); await flush();
  expect(has("g")).toBe(false);
});

it("자동 높이·편집 카드와 생성 대기 표식은 화면 밖에서도 유지한다", async () => {
  await show({ id: "waiting", cards: [] }); await flush();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(0);
  const cards = [
    generationCard("fixed", 9000),
    { ...generationCard("pending", 9200), pendingGenerationAttempts: [{ attemptId: "attempt", generationId: "pending-gen", createdAt: 1 }] },
    { id: "auto", kind: "reference", x: 9400, y: 100, refs: [{ type: "image", file_path: "https://fixture.invalid/a.png", name: "a", origin: "url" }] },
    { id: "memo", kind: "memo", x: 9600, y: 100, text: "editing", w: 176, h: 176 },
  ];
  await show({ id: "waiting", cards }); await flush();
  await key("a", true); await flush();
  expect([has("fixed"), has("pending"), has("auto"), has("memo")]).toEqual([false, true, true, true]);
});

it("같은 모델의 확정 프레임 크기가 바뀌면 DOM 측정 없이 컬링 경계와 렌더 크기를 함께 갱신한다", async () => {
  await show({ id: "frame", cards: [] }, { cardShape: "square" }); await flush();
  const cards = [generationCard("above", 100, -2000)];
  await show({ id: "frame", cards }, { cardShape: "square" }); await flush();
  await key("a", true); await flush();
  expect(has("above")).toBe(false);
  await show({ id: "frame", cards }, { cardShape: "square", cardScale: 4 }); await flush();
  const element = host.querySelector<HTMLElement>('.scene-card[data-id="above"]')!;
  expect(element).not.toBeNull();
  expect([element.style.width, element.style.height]).toEqual(["608px", "608px"]);
  expect(element.classList.contains("sel")).toBe(true);
});

async function paintUnified() {
  await flush();
  await act(async () => {
    const props = fixture.gpu!;
    props.onAtlasFrame?.(props.sceneId, props.model, () => true);
  });
  await flush();
}

async function enableUnified() {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  await act(async () => { saveGpuBoard(true); });
  await flush(); await paintUnified();
  expect(board().dataset.gpu).toBe("gpu");
  expect(fixture.gpu?.unified).toBe(true);
}

it("GPU 통합 보기는 DOM keepIds 대신 atlas로 화면 밖 선택 카드를 보존하며 선택·좌표·Undo를 유지한다", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [generationCard("gpu-near", 100), generationCard("gpu-far", 9000)];
  const changed = vi.fn<(patch: Partial<Scene>) => void>();
  await show({ id: "gpu-selected", cards }, { onChange: changed, cardShape: "square" }); await flush();
  await enableUnified();
  await key("a", true); await paintUnified();
  // UnifiedCards bypasses renderCards/keepIds: both cards remain in the GPU model, neither needs DOM.
  expect(fixture.gpu!.model.cards.map(card => card.id)).toEqual(cards.map(card => card.id));
  expect([has("gpu-near"), has("gpu-far")]).toEqual([false, false]);
  changed.mockClear();
  await key("Delete"); await flush();
  expect(changed.mock.calls.some(([patch]) => patch.cards?.length === 0)).toBe(true);
  await key("z", true); await paintUnified();
  const restored = [...changed.mock.calls].reverse().find(([patch]) => patch.cards?.length === 2)?.[0].cards;
  expect(restored?.map(card => [card.id, card.x, card.y])).toEqual(cards.map(card => [card.id, card.x, card.y]));
  expect(fixture.gpu!.model.cards.map(card => card.id)).toEqual(cards.map(card => card.id));
  expect(has("gpu-far")).toBe(false);
});

it("GPU 통합 보기의 DOM 전달 끌기는 화면 밖 선택 카드도 붙이고 이동·Undo 뒤에는 다시 atlas로 돌린다", async () => {
  localStorage.setItem("mvhub.canvas.unifiedBoard", "1");
  const cards = [generationCard("gpu-drag-near", 110, 110), generationCard("gpu-drag-far", 8910, 110)];
  const changed = vi.fn<(patch: Partial<Scene>) => void>();
  await show({ id: "gpu-drag", cards, camera: { z: 1, x: 0, y: 0 } }, { onChange: changed, cardShape: "square" }); await flush();
  await enableUnified();
  await key("a", true); await paintUnified();
  expect(has("gpu-drag-far")).toBe(false);
  await act(async () => { fixture.gpu!.onHover("gpu-drag-near"); }); await flush();
  const near = host.querySelector<HTMLElement>('.scene-card[data-id="gpu-drag-near"]')!;
  expect(near).not.toBeNull();
  await act(async () => {
    // The top edge uses the DOM route, preserving the drag-time mounting exception.
    const down = new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 120, clientY: 112 });
    Object.defineProperty(down, "pointerId", { value: 71 });
    near.dispatchEvent(down);
    near.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 120, clientY: 112 }));
  });
  await act(async () => { window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, clientX: 340, clientY: 112 })); }); await flush();
  expect(has("gpu-drag-far")).toBe(true);
  await act(async () => { window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 340, clientY: 112 })); });
  await paintUnified();
  const moved = [...changed.mock.calls].reverse().find(([patch]) => patch.cards)?.[0].cards;
  expect(moved?.map(card => [card.id, card.x, card.y])).toEqual(cards.map(card => [card.id, card.x + 220, card.y]));
  expect(has("gpu-drag-far")).toBe(false);
  await key("z", true); await paintUnified();
  const restored = [...changed.mock.calls].reverse().find(([patch]) => patch.cards)?.[0].cards;
  expect(restored?.map(card => [card.id, card.x, card.y])).toEqual(cards.map(card => [card.id, card.x, card.y]));
  expect(has("gpu-drag-far")).toBe(false);
});
