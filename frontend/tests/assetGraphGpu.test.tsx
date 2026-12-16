// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AtlasRequest, GpuScene, GpuCamera } from "../src/features/canvas/api";

const fx = vi.hoisted(() => ({ load: vi.fn(), draws: vi.fn(), scenes: vi.fn(), connections: vi.fn(), sync: vi.fn(), disposed: vi.fn(), destroyed: vi.fn(),
  scene: null as GpuScene | null, positions: new Map<string, { x: number; y: number }>(), hidden: new Set<string>(), dragging: new Set<string>(),
  entries: new Map<string, object>(), requests: [] as AtlasRequest[], generation: -1, options: null as any, atlasDeps: null as any,
  createFailure: false, tickFailure: false, lost: false, ticks: 0, decode: vi.fn(), gpu: true,
  thumb: vi.fn((_p: string, path: string) => `/thumb/${path}`),
  targetTiers: new Map<string, number>(), hitBuilds: vi.fn(), lookups: vi.fn(),
}));
vi.mock("../src/features/canvas/api", async () => {
  const hit = await import("../src/features/canvas/gpu/gpuHit");
  return { ...hit, buildHitIndex: (...args: Parameters<typeof hit.buildHitIndex>) => { fx.hitBuilds(); return hit.buildHitIndex(...args); }, loadGpuKit: fx.load };
});
vi.mock("../src/lib/theme", async original => ({ ...await original<typeof import("../src/lib/theme")>(), useGpuMode: () => fx.gpu }));
vi.mock("../src/api", () => ({ api: new Proxy({ assetThumbUrl: fx.thumb },
  { get: (target, key: string) => target[key as keyof typeof target] ?? (() => new Promise(() => {})) }) }));
vi.mock("../src/components/MediaThumbnail", () => ({ MediaThumbnail: ({ thumb }: { thumb: string }) => <img src={thumb} /> }));
import { AssetGraphView, type AssetGraphViewProps } from "../src/components/assets/graph/AssetGraphView";
import { AssetGraphGpu, type AssetGraphGpuHandle } from "../src/components/assets/graph/AssetGraphGpu";
import { buildGraphGpuScene, graphGpuConnections, graphGpuConnectionUpdater, type GraphGpuInput } from "../src/components/assets/graph/assetGraphGpuScene";
import { graphCards, keywordModel, NONE_ANCHOR_ID } from "../src/components/assets/graph/assetGraphModel";
import { makeStore } from "../src/lib/storage";
import { EMPTY_ASSET_META } from "../src/components/assets/assetsViewModel";
import { readGraphPlace, writeGraphPlace } from "../src/components/assets/graph/assetGraphStore";
import { createCardAtlas } from "../src/features/canvas/gpu/cardAtlas";

let root: Root, host: HTMLDivElement, now: number, nextFrame: number, frames: Map<number, FrameRequestCallback>;
let props: AssetGraphViewProps;
const files = (n: number) => graphCards(false, [], [], Array.from({ length: n }, (_, i) => ({ path: `p/${i}.jpg`, name: `word_${i}.jpg`, type: "image" as const })));
const kit = () => ({
  createGpuRenderer(canvas: HTMLCanvasElement, options: unknown) {
    fx.options = options;
    if (fx.createFailure) return null;
    return {
      setScene(scene: GpuScene) { fx.scenes(scene); fx.scene = scene; fx.positions = new Map(scene.cards.map(c => [c.id, { x: c.x, y: c.y }])); fx.hidden.clear(); fx.dragging.clear(); },
      setPositions(positions: Map<string, { x: number; y: number }>) { for (const [id, p] of positions) fx.positions.set(id, p); },
      setConnections: fx.connections, setGroups() {}, setHidden(ids: Set<string>) { fx.hidden = new Set(ids); },
      setResultExport(ids: Set<string>) { fx.dragging = new Set(ids); },
      draw(camera: GpuCamera) { canvas.width = camera.width; canvas.height = camera.height; fx.draws(camera); },
      lost: () => fx.lost, destroy: fx.destroyed,
    };
  },
  createCardAtlas(deps: unknown) {
    fx.atlasDeps = deps;
    return {
      sync(requests: AtlasRequest[], _visible: unknown, _scale: number, generation: number) {
        fx.sync(requests, _visible, _scale, generation);
        if (generation !== fx.generation) { fx.entries.clear(); fx.generation = generation; }
        const old = new Map(fx.requests.map(r => [r.id, r.key]));
        fx.targetTiers = new Map(requests.map(r => [r.id, (_visible as Set<string>).has(r.id) ? kit().atlasTier(_scale) : .25]));
        for (const r of requests) if (old.get(r.id) !== r.key) fx.entries.delete(r.id);
        const keep = new Set(requests.map(r => r.id));
        for (const id of fx.entries.keys()) if (!keep.has(id)) fx.entries.delete(id);
        fx.requests = requests;
      },
      tick() {
        fx.ticks++;
        if (fx.tickFailure) throw new Error("atlas budget");
        let baked = 0;
        for (const r of fx.requests) if (!fx.entries.has(r.id) || (fx.entries.get(r.id) as { tier: number }).tier !== fx.targetTiers.get(r.id)) {
          fx.entries.set(r.id, { id: r.id, key: r.key, tier: fx.targetTiers.get(r.id) }); baked++;
        }
        return { baked, pending: 0, uploadedPx: 0 };
      },
      lookup: (id: string) => { fx.lookups(id); return fx.entries.get(id) ?? null; },
      isReady: (r: AtlasRequest) => (fx.entries.get(r.id) as { key?: string; tier?: number })?.key === r.key
        && (fx.entries.get(r.id) as { tier?: number })?.tier === fx.targetTiers.get(r.id),
      reset() { fx.entries.clear(); }, dispose: fx.disposed,
    };
  },
  atlasTier: (scale: number) => scale >= .5 ? Math.min(scale, 2.5) : scale <= .3125 ? .25 : .5,
  decodeImage: fx.decode, makeCanvas: vi.fn(), UNDRAWABLE: "undrawable",
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  now = 1000; nextFrame = 0; frames = new Map(); localStorage.clear(); vi.clearAllMocks();
  fx.scene = null; fx.entries.clear(); fx.requests = []; fx.generation = -1; fx.ticks = 0;
  fx.createFailure = false; fx.tickFailure = false; fx.lost = false; fx.gpu = true;
  fx.load.mockImplementation(async () => kit()); fx.decode.mockResolvedValue(null);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => { frames.set(++nextFrame, f); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} }));
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  const store = makeStore("gpu.");
  store.setJSON("graph.settings", { forceOn: false });
  writeGraphPlace(store, "here", { selected: [], picked: [], anchors: {}, view: { x: 500, y: 300, z: 1 }, pins: { "p/0.jpg": { x: 0, y: 160 }, "p/1.jpg": { x: 240, y: 160 } } });
  props = { project: "P", place: "here", store, centerLabel: "root", dirSegments: [], cards: files(401), meta: {}, scale: 1, fit: "cover", tagResetSignal: 0,
    onEnter: vi.fn(), onPreview: vi.fn(), onSetTags: vi.fn(), onAddTags: vi.fn(), onRemoveTags: vi.fn(), onToggleSource: vi.fn(), onComment: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
async function render(patch: Partial<AssetGraphViewProps> = {}) {
  props = { ...props, ...patch };
  await act(async () => { root.render(<AssetGraphView {...props} />); await vi.dynamicImportSettled(); });
}
async function frame(ms = 200) {
  now += ms;
  await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(now)); });
}
const board = () => host.querySelector(".agv")!;
const canvas = () => host.querySelector<HTMLCanvasElement>("[data-graph-gpu]")!;
const pointer = (target: Element, type: string, x = 500, y = 460, init: MouseEventInit = {}) => act(() => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...init }));
});
const click = (target: Element, x = 500, y = 460, init: MouseEventInit = {}) => { pointer(target, "pointerdown", x, y, init); pointer(target, "pointerup", x, y, init); };
const key = (name: string, init: KeyboardEventInit = {}) => act(() => { board().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })); });
const overlay = () => host.querySelector<HTMLElement>("[data-graph-card]")!;

describe("GPU graph integration", () => {
  it("loads no GPU kit at 400 cards or with GPU disabled", async () => {
    await render({ cards: files(400) }); expect(fx.load).not.toHaveBeenCalled(); expect(host.querySelectorAll("[data-graph-card]")).toHaveLength(400);
    fx.gpu = false; await render({ cards: files(401) }); expect(fx.load).not.toHaveBeenCalled(); expect(host.textContent).toContain("GPU 모드");
  });
  it("B8 counts the scene and visible cards independently, draws the current generation", async () => {
    await render(); await frame();
    expect(canvas().dataset.scene).toBe("401"); expect(canvas().dataset.expected).toBe("401");
    expect(Number(canvas().dataset.visible)).toBeGreaterThan(0); expect(Number(canvas().dataset.visible)).toBeLessThan(401);
    expect(canvas().dataset.visibleReady).toBe(canvas().dataset.visible);
    expect(canvas().dataset.drawn).toBe(canvas().dataset.gen); expect(canvas().dataset.visibleFailed).toBe("0");
    expect(fx.options.dimAlpha).toBe(.28); expect(fx.options.dragAlpha).toBe(.92);
    expect(host.querySelectorAll("[data-graph-card]")).toHaveLength(0);
  });
  it("first press and rapid background double-click resolve the card before hover", async () => {
    await render(); click(board());
    expect(overlay().dataset.graphCard).toBe("p/0.jpg"); expect(overlay().classList.contains("sel")).toBe(true);
    pointer(board(), "dblclick"); expect(props.onPreview).toHaveBeenCalledWith(props.cards[0].kind === "file" ? props.cards[0].file : null);
  });
  it("Shift/Ctrl selection, marquee, select-all and shortcuts retain existing routes", async () => {
    await render({ onSource: vi.fn(), onToggleDisabled: vi.fn(), onColor: vi.fn() }); click(board()); click(board(), 740, 460, { ctrlKey: true });
    expect(fx.scene!.cards.filter(c => c.border[0] > .5)).toHaveLength(2);
    click(board(), 500, 460, { shiftKey: true }); expect(overlay().classList.contains("sel")).toBe(false);
    pointer(board(), "pointerdown", 390, 390); pointer(board(), "pointermove", 850, 540); pointer(board(), "pointerup", 850, 540);
    key("a", { ctrlKey: true }); expect(host.querySelector(".agv-stat")!.textContent).toContain("401");
    key("s"); expect(props.onSource).toHaveBeenCalledWith(props.cards.map(c => c.id));
    key("d"); expect(props.onToggleDisabled).toHaveBeenCalledWith(props.cards.map(c => c.id));
    key("c"); expect(props.onComment).toHaveBeenCalled();
    key("i"); expect(props.onPreview).toHaveBeenCalled();
  });
  it("D7 DOM anchor, center, controls and notes win over GPU hit", async () => {
    await render();
    for (const target of [host.querySelector("[data-graph-anchor]")!, host.querySelector("[data-graph-center]")!, host.querySelector(".agv-panel")!]) {
      click(target); expect(host.querySelector("[data-graph-card].sel")).toBeNull();
    }
    const note = document.createElement("div"); note.dataset.graphNote = "fake"; board().appendChild(note);
    pointer(note, "dblclick"); expect(props.onPreview).not.toHaveBeenCalled(); note.remove();
    expect(fx.scene!.cards.every(c => c.dim)).toBe(true);
  });
  it("D7 hovered DOM card wins, held overlay survives movement, then moves after release", async () => {
    await render(); pointer(board(), "pointermove"); await frame(16);
    const a = overlay(); expect(a.dataset.graphCard).toBe("p/0.jpg");
    const s = a.querySelector("button")!;
    pointer(s, "pointerdown"); pointer(board(), "pointermove", 740, 460); await frame(16);
    expect(overlay().dataset.graphCard).toBe("p/0.jpg");
    pointer(board(), "pointerup", 740, 460);
    pointer(board(), "pointermove", 740, 460); await frame(16);
    expect(overlay().dataset.graphCard).toBe("p/1.jpg");
  });
  it("focused button and open tag/menu UI pin the overlay", async () => {
    await render(); pointer(board(), "pointermove"); await frame(16);
    const s = overlay().querySelector<HTMLButtonElement>("button")!; act(() => s.focus());
    pointer(board(), "pointermove", 740, 460); await frame(16); expect(overlay().dataset.graphCard).toBe("p/0.jpg");
    act(() => s.blur()); const t = overlay().querySelectorAll("button")[1]; pointer(t, "click");
    pointer(board(), "pointermove", 740, 460); await frame(16); expect(overlay().dataset.graphCard).toBe("p/0.jpg");
    key("Escape"); pointer(board(), "contextmenu"); pointer(board(), "pointermove", 740, 460); await frame(16);
    expect(overlay().dataset.graphCard).toBe("p/0.jpg"); expect(document.querySelector("[role=menu]")).not.toBeNull();
  });
  it("S changes only its atlas entry; camera/selection do not change resource generation", async () => {
    await render(); await frame(); const other = fx.entries.get("p/1.jpg"), generation = fx.generation;
    pointer(board(), "pointermove"); await frame(16); pointer(overlay().querySelector("button")!, "click");
    expect(props.onToggleSource).toHaveBeenCalledWith("p/0.jpg");
    await render({ meta: { "p/0.jpg": { ...EMPTY_ASSET_META, is_source: true } } }); await frame();
    expect(fx.generation).toBe(generation); expect(fx.entries.get("p/1.jpg")).toBe(other);
    click(board()); pointer(board(), "pointerdown", 1000, 700, { button: 1 });
    pointer(board(), "pointermove", 1010, 710, { button: 1 }); pointer(board(), "pointerup", 1010, 710, { button: 1 });
    await frame(); expect(fx.entries.get("p/1.jpg")).toBe(other);
  });
  it("drag moves the hit index and overlay, release pins the actual position and raises layout-gen", async () => {
    await render(); const layoutGen = Number(canvas().dataset.layoutGen);
    pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510);
    expect(overlay().classList.contains("dragging")).toBe(true); expect(fx.dragging.has("p/0.jpg")).toBe(true);
    expect(fx.positions.get("p/0.jpg")).toEqual({ x: 15, y: 161 });
    pointer(board(), "pointerup", 600, 510);
    expect(Number(canvas().dataset.layoutGen)).toBeGreaterThan(layoutGen);
    await new Promise(resolve => setTimeout(resolve, 330));
    expect(readGraphPlace(props.store, "here").pins["p/0.jpg"]).toEqual({ x: 100, y: 210 });
  });
  it("D9 setScene during drag restores positions, hidden overlay and drag flags", async () => {
    await render(); pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510);
    const pos = fx.positions.get("p/0.jpg");
    await render({ meta: { "p/1.jpg": { ...EMPTY_ASSET_META, is_source: true } } });
    expect(fx.positions.get("p/0.jpg")).toEqual(pos); expect(fx.hidden.has("p/0.jpg")).toBe(true); expect(fx.dragging.has("p/0.jpg")).toBe(true);
    pointer(board(), "pointercancel"); expect(fx.dragging.size).toBe(0);
  });
  it("D7 undrawable cards stay DOM and receive events above the GPU plane", async () => {
    await render(); act(() => fx.atlasDeps.onUndrawable("p/1.jpg"));
    const card = host.querySelector('[data-graph-card="p/1.jpg"]')!; expect(card).not.toBeNull();
    pointer(card, "dblclick"); expect(props.onPreview).toHaveBeenCalledWith((props.cards[1] as any).file);
    expect(fx.hidden.has("p/1.jpg")).toBe(true); expect(canvas().dataset.scene).toBe("401");
  });
  it("OS export releases capture and restores GPU position before the callback", async () => {
    const exportDrag = vi.fn(() => { expect(fx.dragging.size).toBe(0); expect(fx.positions.get("p/0.jpg")).toEqual({ x: -85, y: 111 }); });
    await render({ onExportDrag: exportDrag });
    const release = vi.fn(); (board() as any).releasePointerCapture = release;
    pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510); pointer(board(), "pointermove", 1300, 500);
    expect(release).toHaveBeenCalled(); expect(exportDrag).toHaveBeenCalledOnce();
  });
  it("400/401 transition preserves selection, camera and tag editing and disposes GPU resources", async () => {
    await render(); click(board()); pointer(overlay().querySelectorAll("button")[1], "click");
    const camera = host.querySelector<HTMLElement>(".agv-world")!.style.transform;
    await render({ cards: props.cards.slice(0, 400) });
    expect(fx.destroyed).toHaveBeenCalledOnce(); expect(fx.disposed).toHaveBeenCalledOnce();
    expect(host.querySelector(".agv-tagpop")).not.toBeNull(); expect(host.querySelector('[data-graph-card="p/0.jpg"]')!.classList.contains("sel")).toBe(true);
    expect(host.querySelector<HTMLElement>(".agv-world")!.style.transform).toBe(camera);
    await render({ cards: files(401) }); expect(canvas()).not.toBeNull();
  });
  it.each(["import", "creation", "budget", "context"])("falls back safely on %s failure", async kind => {
    if (kind === "import") fx.load.mockRejectedValue(new Error("import failed"));
    if (kind === "creation") fx.createFailure = true;
    await render();
    if (kind === "budget") { fx.tickFailure = true; await frame(); }
    if (kind === "context") { pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510); act(() => { fx.lost = true; fx.options.onContextLost(); }); }
    expect(canvas()).toBeNull(); expect(host.textContent).toContain("GPU로 그리지 못했습니다");
    expect(readGraphPlace(props.store, "here").pins["p/0.jpg"]).toEqual({ x: 0, y: 160 });
  });
  it("restores a saved .02 view after a temporary DOM .12 display without overwriting it", async () => {
    const saved = { selected: [], picked: [], pins: {}, anchors: {}, view: { x: 10, y: 20, z: .02 } };
    writeGraphPlace(props.store, "here", saved); await render();
    expect(host.querySelector<HTMLElement>(".agv-world")!.style.transform).toContain("scale(0.02)");
    await render({ cards: props.cards.slice(0, 400) });
    expect(host.querySelector<HTMLElement>(".agv-world")!.style.transform).toContain("scale(0.12)");
    await new Promise(resolve => setTimeout(resolve, 330)); expect(readGraphPlace(props.store, "here").view).toEqual(saved.view);
    await render({ cards: files(401) }); expect(host.querySelector<HTMLElement>(".agv-world")!.style.transform).toContain("scale(0.02)");
  });
  it.each([2000, 5000])("fits %i cards with a positive GPU zoom", async count => {
    props.store.setJSON("graph.places", {}); await render({ cards: files(count) });
    const camera = fx.draws.mock.lastCall![0] as GpuCamera;
    expect(camera.z).toBeGreaterThanOrEqual(.02); expect(camera.z).toBeLessThan(.12);
    for (const c of fx.scene!.cards) { expect(c.x * camera.z + camera.x).toBeGreaterThanOrEqual(0); expect((c.y + c.h) * camera.z + camera.y).toBeLessThanOrEqual(800); }
  });
  it("reports one storage warning until the next successful save", async () => {
    const trySetJSON = vi.fn(() => false); await render({ store: { ...props.store, trySetJSON } }); click(board());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    expect(host.querySelector('[role=status]')?.textContent).toContain("저장 공간");
    const notice = host.querySelector('[role=status]'); click(board(), 740, 460);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    expect(host.querySelector('[role=status]')).toBe(notice);
  });

  it("GPU folder hit routes file drops, double-click and I/U to the same folder", async () => {
    const folder = { path: "p/0.jpg", name: "word_folder", type: "folder" as const };
    const cards = graphCards(true, [{ folder, files: [], category: "CH", folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0, children: [] }], [], []);
    const imported = vi.fn(async () => {});
    await render({ cards: [...cards, ...files(401).slice(1)], onImportFiles: imported, dirSegments: ["assets", "CH"] });
    const file = new File(["test"], "sample.png");
    for (const type of ["dragover", "drop"]) act(() => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 500, clientY: 460 });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items: [], dropEffect: "none" } });
      board().dispatchEvent(event);
    });
    expect(imported).toHaveBeenCalledExactlyOnceWith([file], folder.path, undefined);
    pointer(board(), "dblclick"); expect(props.onEnter).toHaveBeenLastCalledWith(folder.path);
    click(board()); key("i"); expect(props.onEnter).toHaveBeenLastCalledWith(folder.path);
    key("u"); expect(props.onEnter).toHaveBeenLastCalledWith("assets");
  });

  it("hand tool routes folder double-click, context menu and file drop to the background", async () => {
    const folder = { path: "p/0.jpg", name: "word_folder", type: "folder" as const };
    const cards = graphCards(true, [{ folder, files: [], category: "CH", folderCount: 0, imageCount: 0, videoCount: 0, audioCount: 0, children: [] }], [], []);
    const imported = vi.fn(async () => {});
    await render({ cards: [...cards, ...files(401).slice(1)], onImportFiles: imported, importDir: "background" });
    const hand = host.querySelector<HTMLButtonElement>('.scene-tool-rail button[aria-label^="\uC190"]')!;
    expect(hand).not.toBeNull(); pointer(hand, "click"); expect(board().classList.contains("agv-hand")).toBe(true);
    pointer(board(), "dblclick"); pointer(board(), "contextmenu");
    expect(props.onEnter).not.toHaveBeenCalled(); expect(props.onPreview).not.toHaveBeenCalled();
    expect(host.querySelector(".agv-cardmenu")).toBeNull();
    const file = new File(["test"], "sample.png");
    for (const type of ["dragover", "drop"]) act(() => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 500, clientY: 460 });
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items: [], dropEffect: "none" } });
      board().dispatchEvent(event);
    });
    expect(imported).toHaveBeenCalledExactlyOnceWith([file], "background", expect.any(Function));
  });
  it("multiple-card drag pins both cards and undo restores both positions", async () => {
    await render(); click(board()); click(board(), 740, 460, { ctrlKey: true });
    pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510);
    expect(fx.positions.get("p/0.jpg")).toEqual({ x: 15, y: 161 });
    expect(fx.positions.get("p/1.jpg")).toEqual({ x: 255, y: 161 });
    expect(fx.dragging).toEqual(new Set(["p/0.jpg", "p/1.jpg"]));
    pointer(board(), "pointerup", 600, 510);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    const saved = readGraphPlace(props.store, "here");
    expect(saved.pins["p/0.jpg"]).toEqual({ x: 100, y: 210 }); expect(saved.pins["p/1.jpg"]).toEqual({ x: 340, y: 210 });
    key("z", { ctrlKey: true });
    expect(fx.positions.get("p/0.jpg")).toEqual({ x: -85, y: 111 }); expect(fx.positions.get("p/1.jpg")).toEqual({ x: 155, y: 111 });
  });

  it("anchor drag marks all members and keeps their placed positions after rebuilding", async () => {
    await render(); const before = new Map(fx.positions), anchor = host.querySelector<HTMLElement>("[data-graph-anchor]")!;
    pointer(anchor, "pointerdown"); pointer(board(), "pointermove", 540, 490);
    expect(fx.dragging.size).toBe(401);
    expect(fx.positions.get("p/0.jpg")).toEqual({ x: before.get("p/0.jpg")!.x + 40, y: before.get("p/0.jpg")!.y + 30 });
    pointer(board(), "pointerup", 540, 490);
    expect(fx.dragging.size).toBe(0);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    expect(Object.keys(readGraphPlace(props.store, "here").pins)).toHaveLength(401);
  });

  it("400/401 transitions retain an in-progress drag until release", async () => {
    await render(); pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510);
    await render({ cards: files(400) });
    expect(host.querySelector('[data-graph-card="p/0.jpg"]')!.classList.contains("dragging")).toBe(true);
    await render({ cards: files(401) });
    expect(fx.dragging.has("p/0.jpg")).toBe(true);
    expect(fx.positions.get("p/0.jpg")).toEqual({ x: 15, y: 161 });
    pointer(board(), "pointerup", 600, 510); expect(fx.dragging.size).toBe(0);
  });

  it("Masonry original size and colorbar use one frame for drawing, hit and marquee", async () => {
    await render({ cardShape: "masonry", meta: { "p/0.jpg": { ...EMPTY_ASSET_META, color: "#ff0000" } } });
    fx.decode.mockImplementation(async (_src, _w, _h, size) => { size({ w: 400, h: 100 }); return null; });
    await act(async () => { await fx.atlasDeps.decode("/thumb/p/0.jpg", 100, 100); });
    await frame();
    const card = fx.scene!.cards.find(c => c.id === "p/0.jpg")!;
    expect(card.h).toBe(58); expect(card.y).toBe(138);
    click(board(), 500, 492); expect(overlay().dataset.graphCard).toBe(card.id);
    expect(overlay().classList.contains("sel")).toBe(true);
    pointer(board(), "pointerdown", 400, 490); pointer(board(), "pointermove", 600, 497); pointer(board(), "pointerup", 600, 497);
    expect(fx.scene!.cards.find(c => c.id === "p/0.jpg")!.border[0]).toBeGreaterThan(.5);
  });

  it("wheel, minus button and quickmark share the .02 minimum", async () => {
    await render({ quickmarkStart: { seq: 1, n: 1, center: { x: 0, y: 0, z: .001 } } });
    expect(fx.draws.mock.lastCall![0].z).toBe(.02);
    act(() => board().dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100, clientX: 600, clientY: 400 })));
    expect(fx.draws.mock.lastCall![0].z).toBe(.02);
    const minus = host.querySelector<HTMLButtonElement>(".agv-zoombar button")!;
    expect(minus).toBeDefined(); pointer(minus, "click"); expect(fx.draws.mock.lastCall![0].z).toBe(.02);
  });

  it("real layout glide advances visible positions and clears glide only at its final frame", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const animate = vi.fn(() => ({ cancel() {}, effect: { getComputedTiming: () => ({ progress: 0 }) } }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    try {
      await render(); const before = new Map(fx.positions);
      key("a", { ctrlKey: true }); key("h"); expect(canvas().dataset.glide).toBe("0");
      const gen = canvas().dataset.layoutGen;
      await frame(16); await frame(200);
      expect(canvas().dataset.glide).toBe("1"); expect(fx.positions).not.toEqual(before); expect(canvas().dataset.layoutGen).toBe(gen);
      await frame(220); expect(canvas().dataset.glide).toBe("0"); expect(canvas().dataset.drawn).toBe(canvas().dataset.gen);
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });

  it("GPU glide ignores a stale RAF timestamp, restarts at its shown position and survives a click mid-flight", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, currentTime: 0, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      await render(); key("a", { ctrlKey: true }); key("h");
      const start = new Map(fx.positions), gen = canvas().dataset.layoutGen, stale = now;
      now += 700;
      expect(canvas().dataset.glide).toBe("0"); expect(fx.positions).toEqual(start);
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(stale)); });
      expect(canvas().dataset.glide).toBe("0"); expect(fx.positions).toEqual(start);
      await frame(16); expect(canvas().dataset.glide).toBe("1"); expect(fx.positions).not.toEqual(start);
      const first = new Map(fx.positions);
      await frame(150); expect(fx.positions).not.toEqual(first); expect(canvas().dataset.glide).toBe("1");
      expect(canvas().dataset.layoutGen).toBe(gen);
      const middle = new Map(fx.positions);
      key("h"); // a new placement starts from the actual displayed progress
      for (const [id, p] of middle) {
        expect(fx.positions.get(id)!.x).toBeCloseTo(p.x, 6); expect(fx.positions.get(id)!.y).toBeCloseTo(p.y, 6);
      }
      expect(canvas().dataset.glide).toBe("0");
      await frame(16); await frame(100);
      const grabbed = fx.positions.get("p/0.jpg")!;
      pointer(board(), "pointerdown", grabbed.x + 85 + 500, grabbed.y + 49 + 300);
      expect(canvas().dataset.glide).toBe("1");
      pointer(board(), "pointerup", grabbed.x + 85 + 500, grabbed.y + 49 + 300);
      await frame(500); expect(canvas().dataset.glide).toBe("0");
      for (const box of fx.scene!.cards) {
        expect(fx.positions.get(box.id)!.x).toBeCloseTo(box.x, 6); expect(fx.positions.get(box.id)!.y).toBeCloseTo(box.y, 6);
      }
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });

  it.each([32, 700])("GPU glide moves on its second callback even when both RAF stamps precede its %ims-delayed start", async delay => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, currentTime: 0, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      await render(); key("a", { ctrlKey: true }); key("h");
      const before = new Map(fx.positions), stale = now, layoutGen = canvas().dataset.layoutGen;
      now += delay;
      const started = now;
      expect(canvas().dataset.glide).toBe("0");
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(stale)); });
      expect(canvas().dataset.glide).toBe("0"); expect(fx.positions).toEqual(before);
      now += 16;
      expect(stale + 16).toBeLessThan(started);
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(stale + 16)); });
      expect(canvas().dataset.glide).toBe("1"); expect(fx.positions).not.toEqual(before);
      expect(canvas().dataset.layoutGen).toBe(layoutGen); expect(canvas().dataset.drawn).toBe(canvas().dataset.gen);
      const progress = 1 - Math.pow(1 - 16 / 400, 3);
      for (const box of fx.scene!.cards) {
        const from = before.get(box.id)!;
        expect(fx.positions.get(box.id)!.x).toBeCloseTo(from.x + (box.x - from.x) * progress, 6);
        expect(fx.positions.get(box.id)!.y).toBeCloseTo(from.y + (box.y - from.y) * progress, 6);
      }
      await frame(384); expect(canvas().dataset.glide).toBe("0");
      for (const box of fx.scene!.cards) {
        expect(fx.positions.get(box.id)!.x).toBeCloseTo(box.x, 6); expect(fx.positions.get(box.id)!.y).toBeCloseTo(box.y, 6);
      }
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });

  it.each(["blank", "card", "pan", "cancel"])("a %s press during GPU glide still reaches the final layout", async action => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      await render(); key("a", { ctrlKey: true }); key("h"); await frame(16); await frame(100);
      const before = new Map(fx.positions), point = fx.positions.get("p/0.jpg")!;
      const x = action === "card" ? point.x + 585 : 1199, y = action === "card" ? point.y + 349 : 799;
      const button = action === "pan" ? 1 : 0;
      pointer(board(), "pointerdown", x, y, { button });
      if (action === "pan") pointer(board(), "pointermove", x - 70, y - 30, { button });
      if (action === "cancel") pointer(board(), "pointercancel", x, y, { button });
      else pointer(board(), "pointerup", action === "pan" ? x - 70 : x, action === "pan" ? y - 30 : y, { button });
      await frame(100); expect(canvas().dataset.glide).toBe("1"); expect(fx.positions).not.toEqual(before);
      await frame(200); expect(canvas().dataset.glide).toBe("0");
      for (const box of fx.scene!.cards) {
        expect(fx.positions.get(box.id)!.x).toBeCloseTo(box.x, 6); expect(fx.positions.get(box.id)!.y).toBeCloseTo(box.y, 6);
      }
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });
  it.each([{ group: false, end: "cancel" }, { group: false, end: "release" }, { group: true, end: "cancel" }, { group: true, end: "release" }])(
    "a glide-to-drag transition uses final coordinates (group=$group, $end)", async ({ group, end: finish }) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      await render(); key("a", { ctrlKey: true }); key("h"); await frame(16); await frame(100);
      if (!group) click(board(), -1000, -1000);
      const top = fx.scene!.cards.at(-1)!, id = top.id;
      const finals = new Map(fx.scene!.cards.map(c => [c.id, { x: c.x, y: c.y }])), point = fx.positions.get(id)!;
      const x = point.x + 500 + top.w / 2, y = point.y + 300 + top.h / 2;
      pointer(board(), "pointerdown", x, y); pointer(board(), "pointermove", x + 50, y + 25);
      expect(canvas().dataset.glide).toBe("0");
      const actual = fx.positions.get(id)!, end = finals.get(id)!;
      expect(actual.x).toBeCloseTo(end.x + 50, 6); expect(actual.y).toBeCloseTo(end.y + 25, 6);
      for (const [other, final] of finals) if (other !== id) {
        expect(fx.positions.get(other)!.x).toBeCloseTo(final.x + (group ? 50 : 0), 6); expect(fx.positions.get(other)!.y).toBeCloseTo(final.y + (group ? 25 : 0), 6);
      }
      if (finish === "cancel") pointer(board(), "pointercancel");
      else {
        pointer(board(), "pointerup", x + 50, y + 25);
        expect(fx.positions.get(id)!.x).toBeCloseTo(end.x + 50, 6);
        expect(fx.positions.get(id)!.y).toBeCloseTo(end.y + 25, 6);
      }
      await frame(16); await frame(500);
      for (const final of fx.scene!.cards) {
        expect(fx.positions.get(final.id)!.x).toBeCloseTo(final.x, 6); expect(fx.positions.get(final.id)!.y).toBeCloseTo(final.y, 6);
      }
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });
  it("panning during an auto-fit glide preserves the manual camera and subsequent GPU hits", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      writeGraphPlace(props.store, "here", { ...readGraphPlace(props.store, "here"), view: null });
      await render(); key("a", { ctrlKey: true }); key("h"); await frame(16); await frame(100);
      const midway = fx.draws.mock.lastCall![0];
      pointer(board(), "pointerdown", 100, 100, { button: 1 });
      pointer(board(), "pointermove", 130, 80, { button: 1 }); pointer(board(), "pointerup", 130, 80, { button: 1 });
      const manual = fx.draws.mock.lastCall![0];
      expect(manual.x).toBeCloseTo(midway.x + 30, 6); expect(manual.y).toBeCloseTo(midway.y - 20, 6);
      await frame(300); expect(canvas().dataset.glide).toBe("0"); expect(fx.draws.mock.lastCall![0]).toEqual(manual);
      const top = fx.scene!.cards.at(-1)!;
      pointer(board(), "dblclick", manual.x + (top.x + top.w / 2) * manual.z, manual.y + (top.y + top.h / 2) * manual.z);
      expect(props.onPreview).toHaveBeenCalledExactlyOnceWith((props.cards.at(-1) as any).file);
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });
  it("auto-fit follows the delayed GPU glide clock and unmount cancels its queued step", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ pause() {}, play() {}, cancel() {}, currentTime: 0, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      writeGraphPlace(props.store, "here", { ...readGraphPlace(props.store, "here"), view: null });
      await render(); const before = fx.draws.mock.lastCall![0];
      key("a", { ctrlKey: true }); key("h");
      const stale = now; now += 900;
      expect(canvas().dataset.glide).toBe("0"); expect(fx.draws.mock.lastCall![0]).toEqual(before);
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(stale)); });
      expect(fx.draws.mock.lastCall![0]).toEqual(before);
      await frame(160); const middle = fx.draws.mock.lastCall![0];
      expect(middle).not.toEqual(before); expect(canvas().dataset.glide).toBe("1");
      await frame(240); const end = fx.draws.mock.lastCall![0];
      expect(end).not.toEqual(middle); expect(canvas().dataset.glide).toBe("0");
      key("z", { ctrlKey: true });
      await act(async () => root.render(null)); const calls = fx.draws.mock.calls.length;
      await frame(800); expect(fx.draws).toHaveBeenCalledTimes(calls);
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });

  it("GPU anchors start their compositor clock once after a delayed commit; DOM keeps its browser clock", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const animations: Array<{ pause: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn>; seek: ReturnType<typeof vi.fn>; currentTime: number; startTime: number | null; effect: { getComputedTiming(): { progress: number } } }> = [];
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: (_frames: Keyframe[], options: KeyframeAnimationOptions) => {
      expect(_frames.every(f => Object.keys(f).length === 1 && "transform" in f)).toBe(true);
      let current = 123;
      const seek = vi.fn();
      const animation = { pause: vi.fn(), play: vi.fn(), cancel: vi.fn(), seek, startTime: null as number | null,
        get currentTime() { return current; }, set currentTime(value: number) { seek(value); current = value; },
        effect: { getComputedTiming: () => ({ progress: 0 }) } };
      if (fx.gpu && props.cards.length > 400) expect(options.fill).toBe("both");
      animations.push(animation); return animation;
    } });
    try {
      const original = kit(), pointWrites = vi.fn(() => true);
      fx.load.mockResolvedValue({ ...original, createGpuRenderer: (...args: Parameters<typeof original.createGpuRenderer>) => ({ ...original.createGpuRenderer(...args), setLinePoints: pointWrites }) });
      const cards = graphCards(false, [], [], Array.from({ length: 2000 }, (_, i) => ({ path: `p/${i}.jpg`, name: `word${i % 55}_${i}.jpg`, type: "image" as const })));
      props.store.setJSON("graph.settings", { forceOn: false, keywordCount: 0 });
      writeGraphPlace(props.store, "here", { ...readGraphPlace(props.store, "here"), anchors: Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`keyword|kw:word${i}`, { x: 50 + i, y: 50 }])) });
      await render({ cards }); click(host.querySelector("[data-graph-center]")!); key("h");
      expect(animations.length).toBeGreaterThan(0);
      expect(animations.every(a => a.pause.mock.calls.length > 0 && a.currentTime === 0)).toBe(true);
      const committed = { scenes: fx.scenes.mock.calls.length, syncs: fx.sync.mock.calls.length, builds: fx.hitBuilds.mock.calls.length };
      const anchorStyles = [...host.querySelectorAll<HTMLElement>("[data-graph-anchor]")].map(node => [node, node.style.left, node.style.top] as const);
      const stale = now; now += 700;
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(stale)); });
      expect(animations.every(a => a.currentTime === 0)).toBe(true);
      const started = now;
      expect(animations.every(a => a.startTime === started && a.play.mock.calls.length === 1)).toBe(true);
      expect(fx.scenes).toHaveBeenCalledTimes(committed.scenes); expect(fx.sync).toHaveBeenCalledTimes(committed.syncs);
      expect(fx.hitBuilds).toHaveBeenCalledTimes(committed.builds);
      expect(animations).toHaveLength(55);
      const scenes = fx.scenes.mock.calls.length, syncs = fx.sync.mock.calls.length, builds = fx.hitBuilds.mock.calls.length, connections = fx.connections.mock.calls.length;
      const before = new Map(fx.positions); now += 16;
      await act(async () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(f => f(started - 1)); });
      expect(canvas().dataset.glide).toBe("1"); expect(fx.positions).not.toEqual(before);
      await frame(104); await frame(120);
      expect(animations.every(a => a.startTime === started && a.seek.mock.calls.length === 1 && a.pause.mock.calls.length === 1 && a.play.mock.calls.length === 1)).toBe(true);
      expect(fx.scenes).toHaveBeenCalledTimes(scenes); expect(fx.sync).toHaveBeenCalledTimes(syncs);
      expect(fx.hitBuilds).toHaveBeenCalledTimes(builds); expect(fx.connections).toHaveBeenCalledTimes(connections);
      expect(pointWrites.mock.calls.length).toBeGreaterThan(0);
      for (const [node, left, top] of anchorStyles) { expect(node.style.left).toBe(left); expect(node.style.top).toBe(top); }
      await frame(160); expect(animations.every(a => a.cancel.mock.calls.length > 0)).toBe(true);
      await act(async () => root.render(null)); animations.length = 0;
      await render({ cards: files(400) }); key("a", { ctrlKey: true }); key("h");
      expect(host.querySelector("[data-graph-gpu]")).toBeNull(); expect(animations.length).toBeGreaterThan(0);
      await frame(16); expect(animations.every(a => a.currentTime === 123 && a.pause.mock.calls.length === 0)).toBe(true);
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });

  it("atlas baking waits for release and 150ms idle without resetting resources", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(); await frame(); const ticks = fx.ticks, generation = fx.generation;
      pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510); await frame(500);
      expect(fx.ticks).toBe(ticks);
      pointer(board(), "pointerup", 600, 510); await frame(100); expect(fx.ticks).toBe(ticks);
      await vi.advanceTimersByTimeAsync(50);
      await frame(60); expect(fx.ticks).toBeGreaterThan(ticks); expect(fx.generation).toBe(generation);
    } finally { vi.useRealTimers(); }
  });

  it("settles with no RAF and resumes on decode, DPR, release and visibility", async () => {
    await render(); await frame(); await frame();
    expect(frames.size).toBe(0);
    await fx.atlasDeps.decode("late", 20, 20);
    expect(frames.size).toBe(1);
    await frame();
    vi.stubGlobal("devicePixelRatio", 2);
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    expect(frames.size).toBe(1);
    await frame();
    expect(fx.draws.mock.lastCall![0].dpr).toBe(2);
    pointer(board(), "pointerdown"); await frame();
    pointer(board(), "pointerup");
    expect(frames.size).toBeGreaterThan(0);
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(frames.size).toBe(0);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await frame();
    expect(frames.size).toBe(0);
  });

  it("oversized current place reports budget failure and preserves previous stored bytes", async () => {
    const state = readGraphPlace(props.store, "here"); state.pins["a".repeat(1_000_010)] = { x: 1, y: 2 };
    props.store.setJSON("graph.places", { here: state });
    const before = props.store.get("graph.places"); await render(); click(board());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    expect(host.querySelector(".agv-group-notice")?.textContent).toContain("옮기거나 고른 카드가 너무 많습니다");
    expect(props.store.get("graph.places")).toBe(before);
  });
});

function smallInput(): GraphGpuInput {
  const cards = files(2), model = keywordModel(cards, [], 0);
  const layout = { cards: new Map([[cards[0].id, { x: 100, y: 100 }], [cards[1].id, { x: 3000, y: 0 }]]), anchors: new Map(), boxes: [] };
  return { project: "P", model, layout, cards: cards.map((card, i) => ({ card, box: { x: i ? 2950 : 50, y: i ? -50 : 50, w: 100, h: 100 }, selected: false, dim: false, fresh: false, disabled: false })),
    thumbPx: 256, contain: false, nameOn: true, stcOn: true, unit: "건", isTag: false, lit: null, centerOn: false, linkWidth: 1, accent: "#c8f04a" };
}
describe("GPU lifecycle and scene contract", () => {
  it("glide defers hit indexing until a query or the end, with current overlap order and cached ready counts", async () => {
    const input = smallInput(), handle = createRef<AssetGraphGpuHandle>();
    await act(async () => { root.render(<AssetGraphGpu sceneId="lazy" input={input} layoutResult={input.layout} view={{ x: 0, y: 0, z: 1 }}
      width={1200} height={800} hidden={new Set()} dragging={new Set()} handle={handle} onFailure={vi.fn()} onUndrawable={vi.fn()} onSize={vi.fn()} />); });
    await frame(); fx.hitBuilds.mockClear(); fx.lookups.mockClear();
    const moved = { ...input.layout, cards: new Map(input.cards.map(c => [c.card.id, { x: 500, y: 400 }])) };
    act(() => handle.current!.paint(moved, new Set(), true));
    expect(fx.hitBuilds).not.toHaveBeenCalled(); expect(fx.lookups).toHaveBeenCalledExactlyOnceWith("p/1.jpg");
    expect(canvas().dataset.visible).toBe("2"); expect(canvas().dataset.visibleReady).toBe("1");
    expect(handle.current!.hit(500, 400)).toBe(input.cards[1].card.id);
    expect(handle.current!.hit(100, 100)).toBeNull(); expect(fx.hitBuilds).toHaveBeenCalledTimes(1);
    act(() => handle.current!.paint(input.layout, new Set(), true));
    expect(fx.hitBuilds).toHaveBeenCalledTimes(1);
    act(() => handle.current!.paint(input.layout, new Set(), false));
    expect(fx.hitBuilds).toHaveBeenCalledTimes(2); expect(handle.current!.hit(100, 100)).toBe(input.cards[0].card.id);
    expect(canvas().dataset.visible).toBe("1"); expect(canvas().dataset.visibleReady).toBe("1");
    expect(fx.lookups).toHaveBeenCalledExactlyOnceWith("p/1.jpg");
  });
  it("ready, failure, eviction and visibility-reset markers reconcile before another draw", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(); await frame(); const visible = canvas().dataset.visible, draws = fx.draws.mock.calls.length;
      expect(canvas().dataset.visibleReady).toBe(visible);
      await act(async () => { await fx.atlasDeps.decode("/thumb/p/0.jpg", 10, 10); });
      expect(canvas().dataset.visibleFailed).toBe("1"); expect(fx.draws).toHaveBeenCalledTimes(draws);
      fx.decode.mockResolvedValue({ width: 10, height: 10, close() {} });
      await act(async () => { await fx.atlasDeps.decode("/thumb/p/0.jpg", 10, 10); });
      expect(canvas().dataset.visibleFailed).toBe("0");
      // The fake atlas completes an evicted card on a timer continuation.
      fx.entries.delete("p/0.jpg");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(canvas().dataset.visibleReady).toBe(visible); expect(fx.draws).toHaveBeenCalledTimes(draws);
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(canvas().dataset.visibleReady).toBe("0");
    } finally { vi.useRealTimers(); }
  });
  it("an offscreen evicted thumbnail is rechecked immediately when it enters view", async () => {
    const input = smallInput(), handle = createRef<AssetGraphGpuHandle>();
    await act(async () => { root.render(<AssetGraphGpu sceneId="eviction" input={input} layoutResult={input.layout} view={{ x: 0, y: 0, z: .25 }}
      width={400} height={400} hidden={new Set()} dragging={new Set()} handle={handle} onFailure={vi.fn()} onUndrawable={vi.fn()} onSize={vi.fn()} />); });
    await frame(); expect(canvas().dataset.visibleReady).toBe("1");
    expect(fx.entries.has("p/1.jpg")).toBe(true); fx.entries.delete("p/1.jpg");
    act(() => handle.current!.camera({ x: -700, y: 100, z: .25 }));
    expect(canvas().dataset.visible).toBe("1"); expect(canvas().dataset.visibleReady).toBe("0");
    await frame(); expect(canvas().dataset.visibleReady).toBe("1");
  });
  it("streamed connection points reuse arrays and equal full geometry through repeated glides", () => {
    const input = smallInput();
    input.layout.anchors = new Map(input.model.anchors.map((a, i) => [a.id, { x: i * 200, y: -100 }]));
    input.layout.boxes = [{ anchor: NONE_ANCHOR_ID, x0: -100, y0: -200, x1: 500, y1: 300 }];
    const update = graphGpuConnectionUpdater(input), changes = new Map<string, Float32Array>();
    const initial = update(input.layout), points = new Map(initial.filter(l => l.points.length === 4).map(l => [l.id, l.points]));
    for (const distance of [10, 20, 40, 80, 0]) {
      const moved = { ...input.layout,
        cards: new Map([...input.layout.cards].map(([id, p]) => [id, { x: p.x + distance, y: p.y - distance }])),
        anchors: new Map([...input.layout.anchors].map(([id, p]) => [id, { x: p.x - distance, y: p.y + distance }])),
        boxes: input.layout.boxes.map(b => ({ ...b, x1: b.x1 + distance })) };
      const lines = update(moved, changes);
      expect(lines).toBe(initial); expect(lines).toEqual(graphGpuConnections(input, moved));
      expect(changes.size).toBeGreaterThan(0);
      for (const [id, p] of points) expect(lines.find(l => l.id === id)!.points).toBe(p);
      update(moved, changes); expect(changes.size).toBe(0);
    }
  });
  it("remaining-budget clock charges the queue scan and every continuation to the same 4ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit(), costs: number[] = [];
      fx.load.mockResolvedValue({ ...original, createCardAtlas: (deps: any) => {
        const atlas = original.createCardAtlas(deps);
        return { ...atlas, tick: () => {
          const before = now, start = deps.now();
          now += 1.25; // 5000-request fixed filter cost: greater than the old 1ms slice
          if (costs.length % 2 === 0) now += .25; // decode slots empty after the first 1.5ms
          else while (deps.now() - start < deps.budgets.bakeMs) now += .25;
          costs.push(now - before); return atlas.tick();
        } };
      } });
      await render();
      for (let f = 0; f < 3; f++) {
        const before = now + 200; await frame();
        for (let i = 0; i < 8; i++) await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); await vi.advanceTimersByTimeAsync(0); });
        expect(now - before).toBe(4);
      }
      expect(costs).toEqual([1.5, 2.5, 1.5, 2.5, 1.5, 2.5]); expect(canvas().dataset.visibleReady).toBe(canvas().dataset.visible);
    } finally { vi.useRealTimers(); }
  });

  it.each([.6, .7, 1.1])("fractional %sms bake work shares a 4ms frame ceiling across more than two completions", async cost => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit();
      fx.load.mockResolvedValue({ ...original, createCardAtlas: (deps: unknown) => {
        const atlas = original.createCardAtlas(deps);
        return { ...atlas, tick: () => { const result = atlas.tick(); now += cost; return result; } };
      } });
      await render();
      for (let frameIndex = 0; frameIndex < 2; frameIndex++) {
        const start = now + 200, ticks = fx.ticks; await frame();
        for (let i = 0; i < 12; i++) await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); await vi.advanceTimersByTimeAsync(0); });
        expect(fx.ticks - ticks).toBeGreaterThan(2); expect(now - start).toBeLessThanOrEqual(4);
      }
    } finally { vi.useRealTimers(); }
  });
  it.each(["drag", "hidden", "context"])("queued decode continuation stops on %s", async reason => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(); await frame(); const ticks = fx.ticks;
      await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); });
      if (reason === "drag") pointer(board(), "pointerdown");
      else if (reason === "hidden") {
        Object.defineProperty(document, "hidden", { configurable: true, value: true }); act(() => document.dispatchEvent(new Event("visibilitychange")));
      } else act(() => fx.options.onContextLost());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(ticks);
    } finally { vi.useRealTimers(); }
  });
  it.each([1.5, 4.1])("a measured %sms slice blocks a continuation that cannot fit the remaining frame budget", async cost => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit();
      fx.load.mockResolvedValue({ ...original, createCardAtlas: (deps: unknown) => {
        const atlas = original.createCardAtlas(deps);
        return { ...atlas, tick: () => { const result = atlas.tick(); now += cost; return result; } };
      } });
      await render(); const start = now + 200; await frame();
      for (let i = 0; i < 10; i++) await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(cost > 4 ? 1 : 2);
      expect(now - start).toBeCloseTo(cost > 4 ? cost : 3, 6);
    } finally { vi.useRealTimers(); }
  });
  it("decode completions reuse the remaining 4ms beyond two passes and are cancelled on unmount", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit();
      fx.load.mockResolvedValue({ ...original, createCardAtlas: (deps: unknown) => {
        const atlas = original.createCardAtlas(deps);
        return { ...atlas, tick: () => { const result = atlas.tick(); now += 1; return result; } };
      } });
      await render(); const started = now + 200; await frame();
      expect(fx.atlasDeps.budgets).toEqual({ bakeMs: 4 });
      const first = fx.ticks;
      await act(async () => { await Promise.all(Array.from({ length: 6 }, () => fx.atlasDeps.decode("cached", 10, 10))); await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(first + 1);
      for (let i = 0; i < 10; i++) await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(first + 3); // four 1ms calls, no fixed two-pass ceiling
      expect(now - started).toBe(4);
      await frame(16); const second = fx.ticks;
      await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); });
      await render({ cards: files(400) });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(second);
    } finally { vi.useRealTimers(); }
  });
  it("does not spend another slice when the first overran its allowance", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit();
      fx.load.mockResolvedValue({ ...original, createCardAtlas: (deps: unknown) => {
        const atlas = original.createCardAtlas(deps);
        return { ...atlas, tick: () => { const result = atlas.tick(); now += 2.1; return result; } };
      } });
      await render(); await frame(); const first = fx.ticks;
      await act(async () => { await fx.atlasDeps.decode("cached", 10, 10); await vi.advanceTimersByTimeAsync(0); });
      expect(fx.ticks).toBe(first);
    } finally { vi.useRealTimers(); }
  });
  it("real atlas prepares 2000 cached thumbnails within 180 frames without raising any budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit();
      const context = new Proxy({ measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop() {} }) },
        { get: (target, key) => (target as Record<string, unknown>)[key as string] ?? (() => {}) });
      fx.load.mockResolvedValue({ ...original,
        createGpuRenderer: (...args: Parameters<typeof original.createGpuRenderer>) => ({ ...original.createGpuRenderer(...args), ensurePage() {}, upload() {}, deletePage() {} }),
        makeCanvas: (width: number, height: number) => ({ width, height, getContext: () => context }),
        decodeImage: async () => ({ width: 8, height: 8, close() {} }),
        createCardAtlas: (deps: Parameters<typeof createCardAtlas>[0]) => { fx.atlasDeps = deps; return createCardAtlas(deps); },
      });
      const cards = files(2000), model = keywordModel(cards, [], 6), input = smallInput();
      input.model = model;
      input.layout = { cards: new Map(cards.map((c, i) => [c.id, { x: i % 50 * 50, y: Math.floor(i / 50) * 30 }])), anchors: new Map(), boxes: [] };
      input.cards = cards.map(card => ({ card, box: { ...input.layout.cards.get(card.id)!, w: 40, h: 20 }, selected: false, dim: false, fresh: false, disabled: false }));
      const handle = createRef<AssetGraphGpuHandle>();
      await act(async () => { root.render(<AssetGraphGpu sceneId="throughput" input={input} layoutResult={input.layout} view={{ x: 100, y: 100, z: .25 }}
        width={1200} height={800} hidden={new Set()} dragging={new Set()} handle={handle} onFailure={e => { throw new Error(e); }} onUndrawable={vi.fn()} onSize={vi.fn()} />); });
      await frame(150);
      let framesUsed = 0;
      while (canvas().dataset.visibleReady !== "2000" && framesUsed < 180) {
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        await frame(1000 / 60); framesUsed++;
      }
      expect(canvas().dataset.visible).toBe("2000"); expect(canvas().dataset.visibleReady).toBe("2000");
      expect(framesUsed).toBeLessThanOrEqual(170);
      expect(canvas().dataset.visibleFailed).toBe("0"); expect(canvas().dataset.drawn).toBe(canvas().dataset.gen);
      expect(fx.atlasDeps.budgets).toEqual({ bakeMs: 4 });
    } finally { vi.useRealTimers(); }
  });
  it.each([2000, 5000])("real atlas finishes %i cards despite queue scan cost, charging at most 4ms per frame", async count => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const original = kit(), costs: number[] = [];
      let total = 0, readyReads = 0;
      const context = new Proxy({ measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop() {} }) },
        { get: (target, key) => (target as Record<string, unknown>)[key as string] ?? (() => {}) });
      fx.load.mockResolvedValue({ ...original,
        createGpuRenderer: (...args: Parameters<typeof original.createGpuRenderer>) => ({ ...original.createGpuRenderer(...args), ensurePage() {}, upload() { now += .125; }, deletePage() {} }),
        makeCanvas: (width: number, height: number) => ({ width, height, getContext: () => context }),
        decodeImage: async () => ({ width: 8, height: 8, close() {} }),
        createCardAtlas: (deps: Parameters<typeof createCardAtlas>[0]) => {
          fx.atlasDeps = deps; let first = true;
          const atlas = createCardAtlas({ ...deps, now: () => {
            const time = deps.now();
            if (first) { first = false; now += count === 5000 ? 1.25 : .25; }
            return time;
          } });
          return { ...atlas, lookup: (id: string) => { readyReads++; return atlas.lookup(id); },
            tick: () => { first = true; const start = now, result = atlas.tick(); total += now - start; return result; } };
        },
      });
      const all = files(count), input = smallInput(); input.model = keywordModel(all, [], 6);
      input.layout = { cards: new Map(all.map((c, i) => [c.id, { x: i % 100 * 50, y: Math.floor(i / 100) * 30 }])), anchors: new Map(), boxes: [] };
      input.cards = all.map(card => ({ card, box: { ...input.layout.cards.get(card.id)!, w: 40, h: 20 }, selected: false, dim: false, fresh: false, disabled: false }));
      const handle = createRef<AssetGraphGpuHandle>();
      await act(async () => { root.render(<AssetGraphGpu sceneId="scan-cost" input={input} layoutResult={input.layout} view={{ x: 10, y: 10, z: .25 }}
        width={2000} height={1000} hidden={new Set()} dragging={new Set()} handle={handle} onFailure={e => { throw new Error(e); }} onUndrawable={vi.fn()} onSize={vi.fn()} />); });
      let used = 0;
      while (canvas().dataset.visibleReady !== String(count) && used < 510) {
        total = 0; readyReads = 0; await frame(used === 0 ? 150 : 1000 / 60);
        for (let i = 0; i < 8; i++) await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        costs.push(total); expect(total).toBeLessThanOrEqual(4.000001);
        if (used > 0) expect(readyReads).toBeLessThanOrEqual(48); // baked cards only, not 2000/5000
        used++;
      }
      expect(canvas().dataset.visibleReady).toBe(String(count));
      expect(used).toBeLessThanOrEqual(count === 5000 ? 500 : 170);
      expect(Math.max(...costs)).toBeGreaterThan(1);
    } finally { vi.useRealTimers(); }
  });
  it("connection updates preserve unrelated edges and match a full rebuild after card, anchor and group moves", () => {
    const input = smallInput();
    input.layout.anchors = new Map(input.model.anchors.map((a, i) => [a.id, { x: i * 200, y: -100 }]));
    input.layout.boxes = [{ anchor: NONE_ANCHOR_ID, x0: -100, y0: -200, x1: 500, y1: 300 }];
    const update = graphGpuConnectionUpdater(input), initial = update(input.layout);
    expect(update(input.layout)).toBe(initial);
    const card = input.model.cards[0].id;
    const moved = { ...input.layout, cards: new Map(input.layout.cards).set(card, { x: 500, y: 600 }) };
    const next = update(moved);
    expect(next).toEqual(graphGpuConnections(input, moved));
    const incident = new Set(input.model.links.filter(l => l.card === card).map(l => JSON.stringify([l.card, l.anchor])));
    expect(incident.size).toBeGreaterThan(0);
    for (let i = 0; i < initial.length; i++) {
      if (incident.has(initial[i].id!)) expect(next[i]).not.toBe(initial[i]); else expect(next[i]).toBe(initial[i]);
    }
    const all = { ...moved, cards: new Map([...moved.cards].map(([id, p]) => [id, { x: p.x + 10, y: p.y - 20 }])),
      anchors: new Map([...moved.anchors].map(([id, p]) => [id, { x: p.x - 50, y: p.y + 50 }])),
      boxes: moved.boxes.map(b => ({ ...b, x0: b.x0 - 200, x1: b.x1 + 400 })) };
    expect(update(all)).toEqual(graphGpuConnections(input, all));
    expect(update(input.layout)).toEqual(graphGpuConnections(input, input.layout));
  });
  it("preview cleanup cannot start a glide at the old layout generation, including grouped drag", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ cancel() {}, effect: { getComputedTiming: () => ({ progress: 0 }) } }) });
    try {
      await render(); key("a", { ctrlKey: true });
      const oldGen = Number(canvas().dataset.layoutGen);
      pointer(board(), "pointerdown"); pointer(board(), "pointermove", 600, 510);
      await frame(16);
      expect(canvas().dataset.glide).toBe("0"); expect(Number(canvas().dataset.layoutGen)).toBe(oldGen);
      const held = fx.positions.get("p/0.jpg");
      await render({ meta: { "p/1.jpg": { ...EMPTY_ASSET_META, is_source: true } } });
      expect(canvas().dataset.glide).toBe("0"); expect(fx.positions.get("p/0.jpg")).toEqual(held);
      pointer(board(), "pointerup", 600, 510);
      expect(Number(canvas().dataset.layoutGen)).toBeGreaterThan(oldGen);
      const released = fx.positions.get("p/0.jpg"); await frame(16);
      expect(fx.positions.get("p/0.jpg")).toEqual(released);
    } finally { delete (Element.prototype as { animate?: unknown }).animate; }
  });
  it("late decoder results are closed after unmount, not applied", async () => {
    await render(); let resolve!: (value: unknown) => void; fx.decode.mockImplementation(() => new Promise(r => { resolve = r; }));
    const pending = fx.atlasDeps.decode("late", 100, 100), close = vi.fn();
    await render({ cards: files(400) }); resolve({ close }); expect(await pending).toBeNull(); expect(close).toHaveBeenCalledOnce();
  });
  it("B8 camera changes draw-gen only, paint tracks actual glide and hit locations", async () => {
    const input = smallInput(), handle = createRef<AssetGraphGpuHandle>();
    const p = { sceneId: "a", input, layoutResult: input.layout, view: { x: 0, y: 0, z: 1 }, width: 1200, height: 800,
      hidden: new Set<string>(), dragging: new Set<string>(), handle, onFailure: vi.fn(), onUndrawable: vi.fn(), onSize: vi.fn() };
    await act(async () => { root.render(<AssetGraphGpu {...p} />); }); await frame();
    const layout = canvas().dataset.layoutGen, generation = canvas().dataset.gen, resource = fx.generation;
    act(() => handle.current!.camera({ x: 12, y: 0, z: .2 }));
    expect(canvas().dataset.layoutGen).toBe(layout); expect(canvas().dataset.gen).not.toBe(generation);
    expect(canvas().dataset.visibleReady).toBe("1"); // the formerly offscreen card is already at the new .25 tier
    expect(Number(canvas().dataset.visibleReady)).toBeLessThan(Number(canvas().dataset.visible));
    const moved = { ...input.layout, cards: new Map([["p/0.jpg", { x: 400, y: 400 }]]) };
    act(() => handle.current!.paint(moved, new Set(["p/0.jpg"]), true));
    expect(handle.current!.hit(400, 400)).toBe("p/0.jpg"); expect(handle.current!.hit(100, 100)).toBeNull();
    expect(canvas().dataset.glide).toBe("1"); expect(canvas().dataset.layoutGen).toBe(layout);
    act(() => handle.current!.paint(moved, new Set(), false)); expect(canvas().dataset.glide).toBe("0");
    await frame(); expect(fx.generation).toBe(resource); expect(canvas().dataset.drawn).toBe(canvas().dataset.gen);
    act(() => handle.current!.camera({ x: 12, y: 0, z: .25 }));
    expect(canvas().dataset.visibleReady).toBe(canvas().dataset.visible); // .20 and .25 target the same atlas tier
  });
  it("zero-sized canvas never reports drawn, visibility resets resources", async () => {
    const input = smallInput(), handle = createRef<AssetGraphGpuHandle>();
    const p = { sceneId: "a", input, layoutResult: input.layout, view: { x: 0, y: 0, z: .02 }, width: 0, height: 0,
      hidden: new Set<string>(), dragging: new Set<string>(), handle, onFailure: vi.fn(), onUndrawable: vi.fn(), onSize: vi.fn() };
    await act(async () => { root.render(<AssetGraphGpu {...p} />); }); await frame(); expect(canvas().dataset.drawn).toBe("-1");
    const resource = fx.generation;
    Object.defineProperty(document, "hidden", { configurable: true, value: true }); act(() => document.dispatchEvent(new Event("visibilitychange")));
    Object.defineProperty(document, "hidden", { configurable: true, value: false }); act(() => document.dispatchEvent(new Event("visibilitychange"))); await frame();
    expect(fx.generation).toBeGreaterThan(resource);
  });
  it("state and decoration are separate from baking keys", () => {
    const input = smallInput(), before = buildGraphGpuScene(input);
    const changed = buildGraphGpuScene({ ...input, cards: input.cards.map(c => ({ ...c, selected: true, dim: true, tone: "#aabbcc" })) });
    expect(changed.requests.map(r => r.key)).toEqual(before.requests.map(r => r.key));
    expect(changed.scene.cards.every(c => c.dim && c.borderWidth === 1)).toBe(true);
    expect(changed.scene.rects.some(r => r.soft === 18 && r.under)).toBe(true);
    expect(changed.scene.rects.some(r => r.borderWidth === 3 && r.owner)).toBe(true);
  });

  it("card additions and deletions sync in one resource generation; scene replacement disposes it", async () => {
    await render(); await frame(); const generation = fx.generation, entry = fx.entries.get("p/0.jpg");
    await render({ cards: files(402) }); await frame(); expect(fx.generation).toBe(generation); expect(fx.entries.get("p/0.jpg")).toBe(entry);
    await render({ cards: files(401) }); await frame(); expect(fx.entries.get("p/0.jpg")).toBe(entry); expect(fx.entries.has("p/401.jpg")).toBe(false);
    const drawGen = Number(canvas().dataset.gen), layoutGen = Number(canvas().dataset.layoutGen);
    await render({ project: "other" }); expect(fx.disposed).toHaveBeenCalledOnce(); expect(fx.destroyed).toHaveBeenCalledOnce();
    expect(Number(canvas().dataset.gen)).toBeGreaterThan(drawGen); expect(Number(canvas().dataset.layoutGen)).toBeGreaterThan(layoutGen);
    await frame(); expect(fx.generation).toBeGreaterThan(generation);
  });

  it("metadata rebuilding during an imperative camera glide preserves the visible camera", async () => {
    const input = smallInput(), handle = createRef<AssetGraphGpuHandle>();
    const p = { sceneId: "a", input, layoutResult: input.layout, view: { x: 0, y: 0, z: 1 }, width: 1200, height: 800,
      hidden: new Set<string>(), dragging: new Set<string>(), handle, onFailure: vi.fn(), onUndrawable: vi.fn(), onSize: vi.fn() };
    await act(async () => { root.render(<AssetGraphGpu {...p} />); }); await frame();
    act(() => handle.current!.camera({ x: 123, y: 456, z: .5 }));
    await act(async () => root.render(<AssetGraphGpu {...p} input={{ ...input, nameOn: false }} />));
    expect(fx.draws.mock.lastCall![0]).toMatchObject({ x: 123, y: 456, z: .5 });
  });

  it("failed visible decodes are counted separately and near-prefetch is wider than visible", async () => {
    await render(); await frame();
    const near = fx.sync.mock.lastCall![1] as Set<string>;
    expect(near.size).toBeGreaterThan(Number(canvas().dataset.visible));
    await act(async () => { await fx.atlasDeps.decode("/thumb/p/0.jpg", 100, 100); });
    click(board()); expect(Number(canvas().dataset.visibleFailed)).toBeGreaterThan(0);
  });
});

it("원본 비율 알림은 주소를 다시 만들지 않고 같은 주소의 카드들을 한 프레임에 반영한다", async () => {
  fx.thumb.mockImplementation((_project, path) => path === "p/1.jpg" ? "/thumb/p/0.jpg" : "/thumb/" + path);
  try {
    await render({ project: "sizes", cardShape: "masonry" }); await frame();
    fx.decode.mockImplementation(async (_src, _w, _h, size) => { size({ w: 400, h: 100 }); return null; });
    fx.thumb.mockClear(); fx.scenes.mockClear();
    for (const path of ["0", "2", "0"]) {
      await act(async () => { await fx.atlasDeps.decode("/thumb/p/" + path + ".jpg", 100, 100); });
    }
    expect(fx.thumb.mock.calls.length).toBe(0);
    expect(fx.scenes).not.toHaveBeenCalled();
    await frame();
    expect(fx.scenes).toHaveBeenCalledTimes(1);
    expect(fx.thumb.mock.calls.length).toBe(401);
    for (const i of [0, 1, 2]) expect(fx.scene!.cards.find(c => c.id === "p/" + i + ".jpg")!.h).toBe(44);
    const old = fx.atlasDeps;
    await render({ project: "other-sizes" }); await frame();
    fx.scenes.mockClear();
    await old.decode("/thumb/p/2.jpg", 100, 100); await frame();
    expect(fx.scenes).not.toHaveBeenCalled();
  } finally { fx.thumb.mockReset(); }
});

it("디코드만 기다리면 프레임을 멈추고 완료 신호로 재개한다", async () => {
  fx.load.mockImplementationOnce(async () => {
    const original = kit();
    return { ...original, createCardAtlas: (deps: unknown) => ({
      ...original.createCardAtlas(deps),
      tick: () => ({ baked: 0, pending: 1, uploadedPx: 0, waitingForDecode: true }),
    }) };
  });
  await render(); await frame(); await frame();
  expect(frames.size).toBe(0);
  fx.atlasDeps.onDecodeReady();
  expect(frames.size).toBe(1);
});
