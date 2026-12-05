// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { Scene } from "../src/lib/scenes";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const io = vi.hoisted(() => ({ http: vi.fn(async (_url: string, _init?: RequestInit) => ({})), skipped: new Set<string>() }));
vi.mock("../src/lib/http", async original => ({ ...await original<typeof import("../src/lib/http")>(), jsonFetch: io.http }));
vi.mock("../src/api", () => ({ api: { locateAssets: async (tokens: string[]) => ({ fixed: [], unresolved: [], missing: [], local: [], open: tokens }) } }));
vi.mock("../src/lib/sceneBackup", () => ({ initSceneBackup: async () => false, countBackupOnlyScenes: async () => 0,
  importFromBackup: async () => 0, subscribeSceneRestore: () => () => {}, subscribeSceneBackupSkipped: () => () => {},
  subscribeSceneBackupSkippedIds: () => () => {}, getSceneBackupSkippedIds: () => io.skipped, subscribeSceneBackupForked: () => () => {} }));
vi.mock("../src/lib/sceneCardLinks", () => ({ initSceneCardLinks: () => {}, serverCardLinks: () => [], mergeCardLinksIntoScenes: () => null, subscribeCardLinksLoaded: () => () => {} }));

type Popup = typeof import("../src/lib/popupWindows");
type Bar = typeof import("../src/components/scene/SceneBar");
type Store = typeof import("../src/lib/sceneStore");
type Coordination = ReturnType<typeof import("../src/lib/useSceneCoordination").useSceneCoordination>;
const bucket = "local::_none", F = { id: "F", name: "Act_01" };
const scene = (id: string, extra: Partial<Scene> = {}): Scene => ({ id, name: id, cards: [], edges: [], created_at: 1, ...extra });
const initial = () => [scene("a"), scene("b"), scene("c")];
const target = (sceneId: string) => ({ account: "local", bucket, sceneId });
const rect = (left: number, top = 0, width = 100, height = 30) => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
let popup: Popup, bar: Bar, store: Store, root: Root, host: HTMLDivElement;
let held: Set<string>, stores: Store[];
let coordination: Coordination;
let callbacks: { onSelect: ReturnType<typeof vi.fn>; onAdd: ReturnType<typeof vi.fn>; onRename: ReturnType<typeof vi.fn>;
  onDelete: ReturnType<typeof vi.fn>; onReorder: ReturnType<typeof vi.fn>; onAssignWorkspace: ReturnType<typeof vi.fn>;
  onTabFolder: ReturnType<typeof vi.fn>; onFocusScene: ReturnType<typeof vi.fn>; onDropFile: ReturnType<typeof vi.fn> };
let windowListeners: Array<[string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined]>;
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); sessionStorage.clear(); window.name = ""; held = new Set(); stores = []; windowListeners = [];
  vi.stubGlobal("BroadcastChannel", undefined);
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((name, listener, options) => {
    windowListeners.push([name, listener, options]); add(name, listener, options);
  });
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    query: async () => ({ held: [...held].map(name => ({ name })), pending: [] }), request: () => new Promise(() => {}),
  } });
  store = await import("../src/lib/sceneStore"); stores.push(store);
  await store.initSceneStore(() => ({ [bucket]: initial() }), null, () => true);
  popup = await import("../src/lib/popupWindows"); bar = await import("../src/components/scene/SceneBar");
  vi.spyOn(navigator.locks, "request").mockImplementationOnce(((_name: string, run: () => unknown) => Promise.resolve().then(run)) as never);
  await popup.claimSceneWriter();
  popup.shareCanvasMemory(async () => true); popup.setCanvasReturnRead(async () => true);
  callbacks = { onSelect: vi.fn(), onAdd: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onReorder: vi.fn(),
    onAssignWorkspace: vi.fn(), onTabFolder: vi.fn(), onFocusScene: vi.fn(), onDropFile: vi.fn() };
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); stores.forEach(value => value.resetSceneStoreForTest());
  windowListeners.forEach(([name, listener, options]) => window.removeEventListener(name, listener, options));
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(window, "opener"); window.name = "";
});
const layout = () => {
  vi.spyOn(host.querySelector(".scene-bar")!, "getBoundingClientRect").mockReturnValue(rect(0, 0, 600));
  host.querySelectorAll(".scene-tab-wrap, .scene-tab-folder").forEach((el, index) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(index * 100)));
};
function draw(props: Partial<ComponentProps<Bar["SceneBar"]>> = {}) {
  const Component = bar.SceneBar;
  act(() => root.render(<Component scenes={initial()} activeId="b" workspaceContext={{ scope: "personal", id: null, name: null }} {...callbacks} {...props} />));
  layout();
}
function transfer(): DataTransfer {
  const values = new Map<string, string>();
  return { get types() { return [...values.keys()]; }, files: [], items: [], dropEffect: "none", effectAllowed: "uninitialized",
    setData: (key: string, value: string) => values.set(key, value), getData: (key: string) => values.get(key) ?? "",
    setDragImage: vi.fn() } as unknown as DataTransfer;
}
function send(type: string, element: Element, data: DataTransfer, init: MouseEventInit = {}) {
  const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 15, screenX: 20, screenY: 15, ...init }), { dataTransfer: data });
  act(() => { element.dispatchEvent(event); }); return event;
}
const tab = (id: string) => host.querySelector<HTMLElement>(`[data-scene-tab="${id}"] .scene-tab`)!;
async function outside(id: string) {
  const data = transfer(); send("dragstart", tab(id), data);
  await act(async () => {
    send("dragend", tab(id), data, { screenX: window.screenX + window.outerWidth + 10 });
    await vi.advanceTimersByTimeAsync(400);
  });
  return data;
}
function childFor(id: string) {
  const values = new Map<string, string>(); let href = "about:blank";
  const child = { closed: false, document: { title: popup.canvasSceneWindowTitle(store.readWorkingBucket(bucket).find(scene => scene.id === id)!.name) },
    location: { get href() { return href; }, set href(value: string) { href = new URL(value, window.location.origin).href; } },
    sessionStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
    focus: vi.fn(), addEventListener: vi.fn(), close: vi.fn(() => { child.closed = true; held.delete(popup.sceneWindowLock(target(id))); }),
    __mvhubCanvasMemory: { prepare: vi.fn(async () => true) },
  };
  return child;
}
async function open(id: string) {
  const child = childFor(id); vi.spyOn(window, "open").mockReturnValueOnce(child as unknown as Window);
  let result: Awaited<ReturnType<Popup["openSceneWindow"]>>;
  await act(async () => { result = await popup.openSceneWindow(target(id)); });
  expect(result!.ok).toBe(true); held.add(popup.sceneWindowLock(target(id)));
  if (!result!.ok) throw new Error("open failed");
  return { child, context: result!.context };
}
const dataFor = (context: Parameters<Popup["acceptsSceneHandover"]>[0], change = {}) => {
  const data = transfer(); data.setData(popup.SCENE_TAB_MIME, JSON.stringify({ origin: window.location.origin,
    account: context.account, bucket: context.bucket, sceneId: context.sceneId, windowId: context.windowId, handoffId: context.handoffId, ...change })); return data;
};
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function bootWholeCoordinator() {
  // 창 사이 전달 자체는 V2 시험의 분리된 모듈·저장소로 검증하고, 여기서는 그 인수 자료로 실제 UI를 부팅한다.
  const memory = (window as unknown as { __mvhubCanvasMemory: { save: () => Record<string, unknown> } }).__mvhubCanvasMemory.save();
  const values = new Map<string, string>();
  const session: Storage = { get length() { return values.size; }, key: at => [...values.keys()][at] ?? null,
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); }, clear: () => values.clear() };
  vi.stubGlobal("sessionStorage", session); vi.spyOn(window, "sessionStorage", "get").mockReturnValue(session);
  Object.defineProperty(window, "opener", { configurable: true, value: { __mvhubCanvasMemory: { takeCoordinator: async () => memory.__sceneCoordinator } } });
  window.name = "contenthub-canvas"; vi.resetModules();
  store = await import("../src/lib/sceneStore"); stores.push(store);
  await store.initSceneStore(() => ({ [bucket]: initial() }), null, () => true);
  popup = await import("../src/lib/popupWindows"); bar = await import("../src/components/scene/SceneBar");
  popup.shareCanvasMemory(async () => true); popup.setCanvasReturnRead(async () => true);
  vi.spyOn(navigator.locks, "request").mockImplementationOnce(((_name: string, _options: unknown, run: () => unknown) => Promise.resolve().then(run)) as never);
  expect(await popup.claimCanvasWindow()).toBe(true); held.add("mvhub-canvas-window");
  expect(await popup.adoptCanvasCoordinator()).toBe(true); expect(popup.isSceneCoordinator()).toBe(true); expect(popup.ownsTabList()).toBe(true);
}
async function drawCoordination(beforeSelect?: () => void) {
  const { useSceneCoordination } = await import("../src/lib/useSceneCoordination");
  const data = await import("../src/lib/scenes"); data.setActiveSceneId(null, "b");
  store.setSceneOwnershipGate(popup.allowsSceneChanges, popup.sceneOwnershipToken);
  const Component = bar.SceneBar;
  function Screen() {
    const c = useSceneCoordination(undefined, false, beforeSelect); coordination = c;
    return <><Component scenes={c.scenes} activeId={c.activeSceneId} workspaceContext={{ scope: "personal", id: null, name: null }}
      onSelect={c.selectScene} onAdd={c.addScene} onRename={c.renameScene} onDelete={c.removeSceneById} onReorder={c.reorderScenes}
      onAssignWorkspace={c.setSceneWorkspace} onTabFolder={c.changeTabFolder} detachedIds={c.detachedIds}
      onDetachScene={id => popup.openSceneWindow(target(id))} onAttachScene={c.attachScene} />
      {c.sceneAway ? <div className="canvas-away" /> : c.activeScene ? <div data-board={c.activeScene.id} /> : null}</>;
  }
  await act(async () => root.render(<Screen />)); layout();
}
async function reloadMain(context: Parameters<Popup["acceptsSceneHandover"]>[0], announce = true) {
  const saved = store.readWorkingBucket(bucket); vi.resetModules();
  let channel: { onmessage?: (event: MessageEvent) => void } | undefined;
  vi.stubGlobal("BroadcastChannel", class {
    onmessage?: (event: MessageEvent) => void;
    constructor(name: string) { if (name === "mvhub-canvas-scenes") channel = this; }
    postMessage() {} close() {}
  });
  const freshStore = await import("../src/lib/sceneStore"); stores.push(freshStore);
  await freshStore.initSceneStore(() => ({ [bucket]: saved }), null, () => true);
  const fresh = await import("../src/lib/popupWindows");
  vi.spyOn(navigator.locks, "request").mockImplementationOnce(((_name: string, run: () => unknown) => Promise.resolve().then(run)) as never);
  await fresh.claimSceneWriter(); await fresh.findSceneWindows();
  if (announce) {
    await act(async () => { channel!.onmessage!(new MessageEvent("message", { data: { type: "open", context } })); });
    expect(fresh.getSceneWindows()[0].context).toMatchObject(context);
  }
  return fresh;
}

describe("떼기·취소·탭 표현", () => {
  it("App은 씬 창에만 떼기를 숨기고 현재 조정 창에 붙이기를 연결하며 J5 안내를 표시하지 않는다", () => {
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toContain("onDetachScene={isSceneWindow() ? undefined : detachCanvasScene}");
    expect(app).toContain("onAttachScene={isSceneCoordinator() && ownsTabList() ? attachCanvasScene : undefined}");
    expect(app).not.toContain("다른 창을 닫은 뒤 캔버스 전체를 열어 주세요");
    expect(app).not.toContain("캔버스 전체가 다른 창에 열려 있습니다");
    expect(app).toContain('t(canvasOtherTab ? CANVAS_OTHER_TAB : "캔버스가 별도 창에 떠 있습니다")');
    const opening = app.slice(app.indexOf("const openCanvasWindow = async"), app.indexOf("const onLogout = async"));
    expect(opening).toContain("isSceneCoordinator()");
    expect(opening.indexOf("beginCanvasCoordinatorHandoff()")).toBeLessThan(opening.indexOf("settleSceneWrites("));
    expect(opening.indexOf("settleSceneWrites(")).toBeLessThan(opening.indexOf("openEmbedWindow(EMBED_MODES.canvas" , opening.indexOf("beginCanvasCoordinatorHandoff()")));
  });
  it("창 밖 dragend는 400ms 기다린 뒤 한 번만 떼며 끝 좌표를 유지한다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(async () => ({ ok: false as const, reason: "blocked" as const })); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data, { screenX: -200, screenY: 500 });
    await act(async () => { await vi.advanceTimersByTimeAsync(399); }); expect(detach).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(detach).toHaveBeenCalledExactlyOnceWith("a", -200, 500);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); expect(detach).toHaveBeenCalledOnce();
  });
  it.each(["main", "whole"])("%s: 창 밖 dragend 뒤 120ms의 Escape keyup은 창과 다시 열기 없이 취소한다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    vi.useFakeTimers(); const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const detach = vi.fn((id: string) => popup.openSceneWindow(target(id))); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragover", tab("a"), data, { clientX: 250 });
    data.dropEffect = "none";
    send("dragend", tab("a"), data, { screenX: -1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true })));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(detach).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
    expect(host.querySelector("[data-scene-retry], .scene-drop-line")).toBeNull();
    expect(callbacks.onReorder).not.toHaveBeenCalled(); expect(callbacks.onTabFolder).not.toHaveBeenCalled();
    expect(store.readWorkingBucket(bucket).map(scene => scene.id)).toEqual(["a", "b", "c"]);
  });
  it("400ms 뒤의 Escape keyup은 이미 시작한 떼기에 영향이 없다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(async () => ({ ok: false as const, reason: "blocked" as const })); draw({ onDetachScene: detach });
    await outside("a"); expect(detach).toHaveBeenCalledOnce();
    act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true })));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(detach).toHaveBeenCalledOnce(); expect(host.querySelector("[data-scene-retry]")).not.toBeNull();
  });
  it("기다리는 동안 Shift keyup은 떼기를 취소하지 않는다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(async () => ({ ok: false as const, reason: "blocked" as const })); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data, { screenX: -1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true })));
    await act(async () => { await vi.advanceTimersByTimeAsync(280); }); expect(detach).toHaveBeenCalledExactlyOnceWith("a", -1, 15);
  });
  it("기다리는 동안 언마운트하면 keyup 리스너와 떼기 예약을 거둔다", async () => {
    vi.useFakeTimers(); const removed = vi.spyOn(window, "removeEventListener"), detach = vi.fn(); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data, { screenX: -1 });
    const keyup = windowListeners.filter(([name]) => name === "keyup").at(-1)?.[1];
    act(() => root.unmount()); expect(removed).toHaveBeenCalledWith("keyup", keyup, true);
    await vi.advanceTimersByTimeAsync(1000); expect(detach).not.toHaveBeenCalled();
  });
  it("다른 끌기를 시작하면 앞선 떼기 예약을 취소한다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(async () => ({ ok: false as const, reason: "blocked" as const })); draw({ onDetachScene: detach });
    const first = transfer(); send("dragstart", tab("a"), first); send("dragend", tab("a"), first, { screenX: -1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    const next = transfer(); send("dragstart", tab("c"), next); send("dragend", tab("c"), next, { screenX: -2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(399); }); expect(detach).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(detach).toHaveBeenCalledExactlyOnceWith("c", -2, 15);
  });
  it("다른 요소의 HTML 끌기를 시작해도 앞선 떼기 예약을 취소한다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data, { screenX: -1 });
    const other = document.createElement("div"); host.append(other);
    act(() => other.dispatchEvent(new Event("dragstart", { bubbles: true })));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(detach).not.toHaveBeenCalled(); expect(host.querySelector("[data-scene-retry]")).toBeNull();
  });
  it("기다리는 동안 계정을 바꾸면 옛 씬을 떼지 않는다", async () => {
    vi.useFakeTimers(); const detach = vi.fn(); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data, { screenX: -1 });
    const account = await import("../src/lib/accountScope"); account.setAccountScope("other"); draw({ onDetachScene: detach });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(detach).not.toHaveBeenCalled(); expect(host.querySelector("[data-scene-retry]")).toBeNull();
  });
  it.each([["main", 1000], ["main", 5000], ["whole", 1000], ["whole", 5000]] as const)("%s: 400ms 뒤 빈 창부터 확보하고 긴 끌기는 다시 열기 클릭의 허가로 연다: %sms", async (role, elapsed) => {
    if (role === "whole") await bootWholeCoordinator();
    vi.useFakeTimers(); let activatedAt = Date.now(); const child = childFor("a");
    const opened = vi.spyOn(window, "open").mockImplementation(() => Date.now() - activatedAt < 4500 ? child as unknown as Window : null);
    draw({ onDetachScene: (id, x, y) => popup.openSceneWindow(target(id), undefined, popup.sceneWindowDropRect(x, y)) });
    const data = transfer(); send("dragstart", tab("a"), data);
    await act(async () => { await vi.advanceTimersByTimeAsync(elapsed); });
    send("dragend", tab("a"), data, { screenX: -1 }); expect(opened).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(opened).toHaveBeenCalledOnce(); expect(opened.mock.calls[0][0]).toBe("about:blank");
    expect(opened.mock.calls[0][2]).toBe("popup=yes,width=1440,height=900,left=-19,top=-1");
    if (elapsed === 5000) {
      expect(popup.getSceneWindows()).toHaveLength(0); activatedAt = Date.now();
      await act(async () => { host.querySelector<HTMLButtonElement>("[data-scene-retry]")!.click(); });
      expect(opened).toHaveBeenCalledTimes(2); expect(opened.mock.calls[1][0]).toBe("about:blank");
      expect(opened.mock.calls[1][2]).toBe(opened.mock.calls[0][2]);
    }
    expect(popup.getSceneWindows()).toHaveLength(1); expect(child.location.href).toContain("scene=a");
    expect(host.querySelector("[data-scene-retry]")).toBeNull();
  });
  it.each([["none", -1, true], ["none", 20, false], ["move", -1, false]])("떼기 판정은 창 밖·dropEffect none만: %s %s", (effect, x, expected) => {
    expect(bar.shouldTearOff(effect as string, x as number, 20)).toBe(expected);
  });
  it("작은 창 그림은 투명하지 않은 연결된 요소이고 MIME에 씬 원문을 싣지 않는다", () => {
    draw(); const data = transfer(); send("dragstart", tab("a"), data);
    const image = vi.mocked(data.setDragImage).mock.calls[0][0];
    expect(document.body.contains(image)).toBe(true); expect(image.className).toBe("scene-tab-drag-image");
    expect(JSON.parse(data.getData(popup.SCENE_TAB_MIME))).toEqual({ origin: window.location.origin, ...target("a"), windowId: "", handoffId: "" });
  });
  it("창 밖에 놓아야 떼고 창 안 취소·놓을 곳 없음·Esc는 그대로 둔다", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(async () => ({ ok: false as const, reason: "blocked" as const })); draw({ onDetachScene: detach });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragend", tab("a"), data);
    expect(detach).not.toHaveBeenCalled();
    send("dragstart", tab("a"), data); send("dragover", tab("a"), data, { clientX: 250 });
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    send("dragend", tab("a"), data); expect(callbacks.onReorder).not.toHaveBeenCalled();
    await outside("a"); expect(detach).toHaveBeenCalledExactlyOnceWith("a", window.screenX + window.outerWidth + 10, 15); expect(callbacks.onTabFolder).not.toHaveBeenCalled();
  });
  it("HTML 끌기 중 pointercancel은 취소로 오해하지 않는다", () => {
    draw(); const data = transfer(); send("dragstart", tab("c"), data);
    act(() => tab("c").dispatchEvent(new Event("pointercancel", { bubbles: true })));
    send("dragover", tab("c"), data); send("drop", tab("c"), data);
    expect(callbacks.onReorder).toHaveBeenCalledExactlyOnceWith({ id: "c", beforeId: "a" });
  });
  it("음수 화면 좌표에서도 이 창의 사각형을 기준으로 판정한다", () => {
    vi.stubGlobal("screenX", -1920); vi.stubGlobal("outerWidth", 1280);
    expect(bar.shouldTearOff("none", -1000, 20)).toBe(false);
    expect(bar.shouldTearOff("none", -2000, 20)).toBe(true);
  });
  it.each([false, true])("폴더 목록에서 창 밖 취소·Esc는 목록도 유지한다: Esc=%s", async escape => {
    const detach = vi.fn(); draw({ scenes: [scene("a"), scene("b", { tabFolder: F }), scene("c", { tabFolder: F })], activeId: "a", onDetachScene: detach });
    act(() => host.querySelector<HTMLButtonElement>(".scene-tab-folder")!.click());
    const row = [...host.querySelectorAll(".scene-tab-menu-item")].find(el => el.textContent === "b")!;
    const data = transfer(); send("dragstart", row, data);
    if (escape) {
      act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(host.querySelector(".scene-tab-menu")).not.toBeNull();
    }
    send("dragend", row, data, { screenX: -1 });
    expect(detach).not.toHaveBeenCalled(); expect(callbacks.onTabFolder).not.toHaveBeenCalled();
    expect(host.querySelector(".scene-tab-menu")).not.toBeNull();
  });
  it("목록 탭을 자기 폴더에 놓거나 저장이 거절되면 목록을 닫지 않는다", () => {
    const G = { id: "G", name: "Act_02" };
    draw({ scenes: [scene("a"), scene("b", { tabFolder: F }), scene("c", { tabFolder: G })], activeId: "a" });
    act(() => host.querySelector<HTMLButtonElement>('[data-tab-folder="F"]')!.click());
    const row = [...host.querySelectorAll(".scene-tab-menu-item")].find(el => el.textContent === "b")!;
    let data = transfer(); send("dragstart", row, data); send("dragover", row, data, { clientX: 150 }); send("drop", row, data, { clientX: 150 });
    expect(callbacks.onTabFolder).not.toHaveBeenCalled(); expect(host.querySelector(".scene-tab-menu")).not.toBeNull();
    callbacks.onTabFolder.mockReturnValue(false); data = transfer();
    send("dragstart", row, data); send("dragover", row, data, { clientX: 250 }); send("drop", row, data, { clientX: 250 });
    expect(callbacks.onTabFolder).toHaveBeenCalledExactlyOnceWith({ type: "put", id: "b", folder: G, beforeId: null });
    expect(host.querySelector(".scene-tab-menu")).not.toBeNull();
  });
  it("고정된 창은 탭 하나·추가와 삭제 없음·자기 탭을 밖에 놓아도 그대로", async () => {
    vi.useFakeTimers();
    const detach = vi.fn(); draw({ fixedScene: true, onDetachScene: detach });
    expect(host.querySelectorAll(".scene-tab")).toHaveLength(1); expect(host.querySelector(".scene-add, .scene-del, .scene-tab-folder")).toBeNull();
    await outside("b"); expect(detach).not.toHaveBeenCalled();
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toContain("fixedScene={!!fixedCanvasScene}");
    expect(app).toContain("onLoadSceneFile={fixedCanvasScene ? undefined : handleLoadSceneFile}");
    expect(app).toContain('onKeepScene={!fixedCanvasScene && hubHasFeature("scene_keep_v1")');
    expect(app).toContain('onOpenSceneKeeps={!fixedCanvasScene && hubHasFeature("scene_keep_v1")');
    expect(app).toContain("canvasSceneWindowTitle(activeScene.name)");
    expect(app).toMatch(/useEffect\(\(\) => \{ if \(canvasTitle\) document.title = canvasTitle; \}, \[canvasTitle\]\)/);
  });
  it.each(["main", "whole"])("%s: 점선 탭은 창을 앞으로 가져오고 이름·삭제·공간·폴더 변경은 받지 않는다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    draw({ detachedIds: new Set(["a"]) });
    expect(tab("a").closest(".scene-tab-wrap")?.classList.contains("away")).toBe(true);
    act(() => tab("a").click()); expect(callbacks.onFocusScene).toHaveBeenCalledExactlyOnceWith("a"); expect(callbacks.onSelect).not.toHaveBeenCalled();
    act(() => { tab("a").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); tab("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    expect(host.querySelector("input, .scene-ws-menu")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-scene-tab="a"] .scene-del')!.disabled).toBe(true);
    const data = transfer(); send("dragstart", tab("a"), data); send("dragover", tab("a"), data, { clientX: 250 }); send("drop", tab("a"), data, { clientX: 250 });
    expect(callbacks.onReorder).toHaveBeenCalledExactlyOnceWith({ id: "a", beforeId: null }); expect(callbacks.onTabFolder).not.toHaveBeenCalled();
  });
  it.each(["main", "whole"])("%s: 폴더 안에 숨은 뗀 탭도 각각 점선으로 남고 폴더 이름·풀기는 막는다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    draw({ scenes: [scene("a"), scene("b", { tabFolder: F }), scene("c", { tabFolder: F })], activeId: "a", detachedIds: new Set(["b", "c"]) });
    expect(host.querySelectorAll(".scene-tab-wrap.away")).toHaveLength(2);
    act(() => host.querySelector(".scene-tab-folder")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(host.querySelector(".scene-tab-menu input")).toBeNull();
    expect(host.querySelectorAll(".scene-tab-menu button:disabled")).toHaveLength(2);
  });
  it.each(["main", "whole"])("%s: 점선 탭을 폴더 가운데에 놓아도 폴더를 바꾸지 않고 순서만 바꾼다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    draw({ scenes: [scene("a"), scene("b", { tabFolder: F }), scene("c")], activeId: "c", detachedIds: new Set(["a"]) });
    const data = transfer(); send("dragstart", tab("a"), data); send("dragover", tab("a"), data, { clientX: 150 }); send("drop", tab("a"), data, { clientX: 150 });
    expect(callbacks.onReorder).toHaveBeenCalledExactlyOnceWith({ id: "a", beforeId: "c" }); expect(callbacks.onTabFolder).not.toHaveBeenCalled();
  });
  it("이름·삭제 창을 연 뒤 다른 창에서 쓰기 시작하면 그 입력도 닫는다", () => {
    draw(); act(() => tab("b").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(host.querySelector("input")).not.toBeNull(); draw({ detachedIds: new Set(["b"]) }); expect(host.querySelector("input")).toBeNull();
    draw(); act(() => host.querySelector<HTMLButtonElement>('[data-scene-tab="b"] .scene-del')!.click());
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull(); draw({ detachedIds: new Set(["b"]) }); expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
  it("열기 실패는 그대로 남고 다시 열기의 클릭으로 빈 창을 새로 확보한다", async () => {
    vi.useFakeTimers();
    const child = childFor("a"); const opened = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValueOnce(child as unknown as Window);
    const detach = vi.fn((id: string, screenX: number, screenY: number) => popup.openSceneWindow(target(id), undefined, popup.sceneWindowDropRect(screenX, screenY)));
    draw({ onDetachScene: detach }); await outside("a");
    expect(popup.getSceneWindows()).toHaveLength(0); expect(callbacks.onSelect).not.toHaveBeenCalled();
    const retry = host.querySelector<HTMLButtonElement>("[data-scene-retry]")!;
    expect(retry.textContent).toBe("다시 열기");
    await act(async () => { retry.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); retry.click(); });
    expect(opened).toHaveBeenCalledTimes(2); expect(popup.getSceneWindows()).toHaveLength(1); expect(host.querySelector("[data-scene-retry]")).toBeNull();
    expect(detach.mock.calls).toEqual([["a", window.screenX + window.outerWidth + 10, 15], ["a", window.screenX + window.outerWidth + 10, 15]]);
    expect(opened.mock.calls[0][2]).toBe(`popup=yes,width=1440,height=900,left=${window.screenX + window.outerWidth + 10 - 18},top=-1`);
    expect(opened.mock.calls[1][2]).toBe(opened.mock.calls[0][2]);
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toMatch(/const detachCanvasScene = \(sceneId: string, screenX: number, screenY: number\)/);
    expect(app).toContain("}, sceneWindowDropRect(screenX, screenY)).then(result => {");
    act(() => document.body.click()); expect(child.close).not.toHaveBeenCalled();
  });
  it("다시 열기는 시간 또는 다른 누름으로 사라진다", async () => {
    vi.useFakeTimers(); draw({ onDetachScene: async () => ({ ok: false, reason: "blocked" }) }); await outside("a");
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); }); expect(host.querySelector("[data-scene-retry]")).toBeNull();
    await outside("a"); expect(host.querySelector("[data-scene-retry]")).not.toBeNull();
    act(() => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))); expect(host.querySelector("[data-scene-retry]")).toBeNull();
  });
  it("계정을 바꾼 뒤 도착한 열기 실패로 다시 열기를 표시하지 않는다", async () => {
    vi.useFakeTimers();
    const result = deferred<Awaited<ReturnType<Popup["openSceneWindow"]>>>(); draw({ onDetachScene: () => result.promise }); await outside("a");
    const account = await import("../src/lib/accountScope"); account.setAccountScope("other"); draw({ onDetachScene: () => result.promise });
    await act(async () => { result.resolve({ ok: false, reason: "blocked" }); }); expect(host.querySelector("[data-scene-retry]")).toBeNull();
  });
  it.each(["main", "whole"])("%s: 전용 MIME은 파일·다른 앱 자료로 처리하지 않는다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    draw({ onAttachScene: vi.fn(async () => true) }); const data = transfer(); data.setData(popup.SCENE_TAB_MIME, "{}");
    Object.defineProperty(data, "types", { value: [popup.SCENE_TAB_MIME, "Files"] });
    send("dragover", host.querySelector(".scene-bar")!, data); expect(host.querySelector(".file-over")).toBeNull();
    send("drop", host.querySelector(".scene-bar")!, data); expect(callbacks.onDropFile).not.toHaveBeenCalled();
    expect(callbacks.onTabFolder).not.toHaveBeenCalled();
  });
  it("통째 창의 보통 탭도 휠 패널·이름 바꾸기·선택을 유지한다", async () => {
    await bootWholeCoordinator(); const wheel = vi.fn(); draw({ onWheelTab: wheel });
    act(() => tab("a").dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 })));
    expect(wheel).toHaveBeenCalledExactlyOnceWith("a");
    act(() => tab("a").click()); expect(callbacks.onSelect).toHaveBeenCalledExactlyOnceWith("a");
    act(() => tab("a").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const input = host.querySelector<HTMLInputElement>(".scene-tab input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Changed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(callbacks.onRename).toHaveBeenCalledExactlyOnceWith("a", "Changed");
  });
});

describe("붙이기의 검증·준비·재읽기", () => {
  it("dragover에는 자료를 읽지 않고 drop에서만 현재 문맥을 검증한다", async () => {
    const { context } = await open("a"), attach = vi.fn(async () => true);
    draw({ onAttachScene: attach }); const data = dataFor(context), getData = data.getData;
    data.getData = vi.fn(() => { throw new Error("protected drag data"); });
    send("dragover", host.querySelector(".scene-bar")!, data, { clientX: 210 });
    expect(data.getData).not.toHaveBeenCalled(); expect(host.querySelector(".scene-drop-line")).not.toBeNull();
    data.getData = getData; send("drop", host.querySelector(".scene-bar")!, data, { clientX: 210 });
    expect(attach).toHaveBeenCalledExactlyOnceWith(context, "c"); expect(callbacks.onReorder).not.toHaveBeenCalled();
  });
  it.each(["null", "[]", "{", '"text"'])("잘못된 MIME 자료는 받지 않는다: %s", value => {
    const data = transfer(); data.setData(popup.SCENE_TAB_MIME, value); expect(popup.readSceneTabDrag(data)).toBeNull();
  });
  it.each(["origin", "account", "windowId", "handoffId", "sceneId", "bucket"])("다른 %s 또는 모르는 회차는 받지 않는다", async key => {
    const { context } = await open("a"); expect(popup.readSceneTabDrag(dataFor(context))).toEqual(context);
    expect(popup.readSceneTabDrag(dataFor(context, { [key]: "wrong" }))).toBeNull();
  });
  it("관리자가 아닌 창은 알려진 회차도 받지 않는다", async () => {
    const { context } = await open("a"); popup.setHubCanvasPaused(true);
    expect(popup.readSceneTabDrag(dataFor(context))).toBeNull(); popup.setHubCanvasPaused(false);
  });
  it.each(["main", "whole"])("%s: 탭 줄은 삽입선을 표시하고 준비·닫기·재읽기가 끝난 뒤 최신 순서에만 삽입한다", async role => {
    if (role === "whole") await bootWholeCoordinator();
    vi.useFakeTimers();
    store.applySceneOp(all => { all[bucket] = all[bucket].map(s => s.id === "a" ? { ...s, tabFolder: F, workspace: { id: "w", name: "Work" } } : s); return { write: true, value: null }; });
    await store.settleSceneStoreForTest(); await drawCoordination();
    const { child, context } = await open("a"), prepare = deferred<boolean>(), read = deferred<boolean>();
    child.__mvhubCanvasMemory.prepare.mockImplementation(() => prepare.promise);
    popup.setCanvasReturnRead(async () => { if (!await read.promise) return false; return store.refreshSceneStore(); });
    const data = dataFor(context), row = host.querySelector(".scene-bar")!;
    send("dragover", row, data, { clientX: 210 }); expect(host.querySelector(".scene-drop-line")).not.toBeNull();
    send("drop", row, data, { clientX: 210 });
    expect(child.close).not.toHaveBeenCalled(); expect(popup.ownsScene(target("a"))).toBe(false);
    await act(async () => { prepare.resolve(true); }); expect(child.close).toHaveBeenCalledOnce();
    store.writeSceneStoreAsOtherWindowForTest(all => { const byId = new Map(all[bucket].map(s => [s.id, s])); all[bucket] = [byId.get("b")!, byId.get("c")!, byId.get("a")!]; });
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(popup.ownsScene(target("a"))).toBe(false); expect(coordination.scenes.map(s => s.id)).toEqual(["a", "b", "c"]);
    await act(async () => { read.resolve(true); await vi.advanceTimersByTimeAsync(40); });
    await store.settleSceneStoreForTest();
    expect(store.readConfirmedBucket(bucket).map(s => s.id)).toEqual(["b", "a", "c"]);
    expect(store.readConfirmedBucket(bucket).find(s => s.id === "a")).toMatchObject({ tabFolder: F, workspace: { id: "w", name: "Work" } });
    expect(coordination.activeSceneId).toBe("a");
  });
  it("준비 거절이면 창·순서·편집권을 유지하고 삽입하지 않는다", async () => {
    await drawCoordination(); const { child, context } = await open("a"); child.__mvhubCanvasMemory.prepare.mockResolvedValue(false);
    let ok = true; await act(async () => { ok = await coordination.attachScene(context, "c"); });
    expect(ok).toBe(false); expect(child.close).not.toHaveBeenCalled(); expect(popup.ownsScene(target("a"))).toBe(false);
    expect(store.readWorkingBucket(bucket).map(s => s.id)).toEqual(["a", "b", "c"]);
  });
  it("복귀 뒤 순서 저장이 거절되면 성공으로 삼키지 않는다", async () => {
    vi.useFakeTimers(); await drawCoordination(); const { context } = await open("a");
    popup.setCanvasReturnRead(async () => { store.setSceneOwnershipGate(() => false); return true; });
    let attached!: Promise<boolean>; act(() => { attached = coordination.attachScene(context, "c"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); }); expect(await attached).toBe(false);
    expect(store.readWorkingBucket(bucket).map(s => s.id)).toEqual(["a", "b", "c"]);
  });
  it("판에 붙이면 삽입 위치를 지정하지 않아 원래 순서와 폴더를 유지한다", async () => {
    vi.useFakeTimers(); await drawCoordination(); const { context } = await open("a");
    let attached!: Promise<boolean>; act(() => { attached = coordination.attachScene(context); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); }); expect(await attached).toBe(true);
    expect(store.readWorkingBucket(bucket).map(s => s.id)).toEqual(["a", "b", "c"]);
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(coordination.activeSceneId).toBe("a");
    expect(app).toMatch(/onDropCapture=[\s\S]*?readSceneTabDrag\(event.dataTransfer\)[\s\S]*?attachCanvasScene\(context\);/);
  });
});

describe("활성 씬과 창 앞으로 가져오기", () => {
  it("목록으로 떠날 때도 실제 공통 관문은 화면·카메라·입력을 순서대로 확정한다", async () => {
    const order: string[] = [];
    await drawCoordination(() => order.push("before"));
    coordination.sceneActionRef.current = { flushCamera: () => order.push("camera"), flushPending: () => order.push("pending") } as never;
    act(() => coordination.flushBeforeSceneLeave());
    expect(order).toEqual(["before", "camera", "pending"]); expect(coordination.activeSceneId).toBe("b");
    order.length = 0;
    act(() => { expect(coordination.selectScene("a")).toBe(true); });
    expect(order).toEqual(["before", "camera", "pending"]);
    coordination.sceneActionRef.current = null;
  });
  it("생성 id와 이름 변경 성공을 돌려주고 저장 거절·없는 대상은 실패를 돌려준다", async () => {
    await drawCoordination(); let id: string | null = null;
    act(() => { id = coordination.addScene(); });
    expect(id).toBe(coordination.activeSceneId); expect(store.readWorkingBucket(bucket).at(-1)?.id).toBe(id);
    act(() => { expect(coordination.renameScene(id!, "New name")).toBe(true); });
    expect(store.readWorkingBucket(bucket).at(-1)?.name).toBe("New name");
    expect(coordination.selectScene("missing")).toBe(false);
    act(() => { expect(coordination.renameScene("missing", "Lost")).toBe(false); });
    store.setSceneOwnershipGate(() => false);
    act(() => { expect(coordination.addScene()).toBeNull(); expect(coordination.renameScene(id!, "Rejected")).toBe(false); });
    expect(store.readWorkingBucket(bucket).at(-1)?.name).toBe("New name");
  });
  it("다른 창이 소유한 대상은 이름·공간·삭제 관문에서 다시 거절한다", async () => {
    await drawCoordination(); await open("a");
    const before = JSON.stringify(store.readWorkingBucket(bucket));
    act(() => {
      expect(coordination.renameScene("a", "Rejected")).toBe(false);
      coordination.setSceneWorkspace("a", { id: "wrong", name: "Wrong" }); coordination.removeSceneById("a");
    });
    expect(JSON.stringify(store.readWorkingBucket(bucket))).toBe(before);
  });
  it("창을 닫아 돌아온 씬은 메인에서 보던 씬을 바꾸지 않는다", async () => {
    vi.useFakeTimers(); await drawCoordination(); const { child } = await open("a");
    expect(coordination.activeSceneId).toBe("b");
    await act(async () => { child.close(); await popup.findSceneWindows(); await vi.advanceTimersByTimeAsync(400); });
    expect(popup.ownsScene(target("a"))).toBe(true);
    expect(coordination.activeSceneId).toBe("b");
  });
  it("새 씬 추가를 포함한 모든 전환은 떠나기 전 화면 값을 같은 관문에서 잡는다", async () => {
    const captured: Array<string | null> = [];
    await drawCoordination(() => { captured.push(coordination.activeSceneId); });
    act(() => coordination.addScene()); const added = coordination.activeSceneId;
    expect(added).not.toBe("b"); expect(captured).toEqual(["b"]);
    act(() => coordination.selectScene("a")); expect(captured).toEqual(["b", added]); expect(coordination.activeSceneId).toBe("a");
  });
  it("보던 씬을 떼면 오른쪽·왼쪽 이웃으로 가고 모두 떼면 판만 비우며 씬을 만들지 않는다", async () => {
    vi.useFakeTimers();
    await drawCoordination(); await open("b"); expect(coordination.activeSceneId).toBe("c");
    await open("c"); expect(coordination.activeSceneId).toBe("a");
    const { context } = await open("a"); expect(coordination.activeSceneId).toBeNull(); expect(coordination.activeScene).toBeNull();
    expect(host.querySelector("[data-board]")).toBeNull(); expect(host.querySelector(".canvas-away")).not.toBeNull();
    expect(host.querySelectorAll(".scene-tab-wrap.away")).toHaveLength(3); expect(store.readWorkingBucket(bucket)).toHaveLength(3);
    let attached!: Promise<boolean>; act(() => { attached = coordination.attachScene(context); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); }); expect(await attached).toBe(true);
    expect(coordination.activeSceneId).toBe("a"); expect(host.querySelector('[data-board="a"]')).not.toBeNull();
  });
  it("빈 창 확보 실패는 보던 씬과 폴더·순서를 바꾸지 않는다", async () => {
    vi.useFakeTimers();
    await drawCoordination(); vi.spyOn(window, "open").mockReturnValue(null); await outside("b");
    expect(coordination.activeSceneId).toBe("b"); expect(host.querySelector('[data-board="b"]')).not.toBeNull();
    expect(store.readWorkingBucket(bucket).map(s => s.id)).toEqual(["a", "b", "c"]);
  });
  it("같은 이름의 두 씬도 클릭한 Window만 focus하고 제목 보조 경로는 같은 제목을 쓴다", async () => {
    store.applySceneOp(all => { all[bucket] = all[bucket].map(s => ({ ...s, name: "같은 이름" })); return { write: true, value: null }; });
    await store.settleSceneStoreForTest(); const a = await open("a"), b = await open("b"); io.http.mockClear();
    popup.bringSceneForward(target("b"));
    expect(b.child.focus).toHaveBeenCalledOnce(); expect(a.child.focus).not.toHaveBeenCalled();
    expect(JSON.parse(String(io.http.mock.calls[0][1]?.body)).titles).toEqual(["같은 이름 — 캔버스"]);
  });
  it("메인 새로 고침 뒤 안정적인 이름으로 참조를 찾고 살아 있는 창을 다시 내비게이션하지 않는다", async () => {
    const { child, context } = await open("a");
    const expected = child.location.href, fresh = await reloadMain(context);
    const opened = vi.spyOn(window, "open").mockClear().mockReturnValue(child as unknown as Window);
    fresh.bringSceneForward(target("a"));
    expect(opened).toHaveBeenCalledExactlyOnceWith("", expect.stringContaining("contenthub-scene-"));
    expect(child.location.href).toBe(expected); expect(child.focus).toHaveBeenCalledOnce();
  });
  it("참조 복구가 빈 창을 만들면 닫고 확인된 정확한 제목으로만 보조 요청한다", async () => {
    const { context } = await open("a"), fresh = await reloadMain(context);
    const blank = { location: { href: "about:blank" }, close: vi.fn(), focus: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(blank as unknown as Window); io.http.mockClear(); fresh.bringSceneForward(target("a"));
    expect(blank.close).toHaveBeenCalledOnce(); expect(blank.focus).not.toHaveBeenCalled();
    expect(JSON.parse(String(io.http.mock.calls[0][1]?.body)).titles).toEqual(["a — 캔버스"]);
  });
  it("준비 중인 창을 앞으로 요청해도 확보한 빈 창을 닫거나 다시 열지 않는다", async () => {
    const ready = deferred<boolean>(), child = childFor("a"); popup.shareCanvasMemory(() => ready.promise);
    const opened = vi.spyOn(window, "open").mockReturnValue(child as unknown as Window);
    const opening = popup.openSceneWindow(target("a")); popup.bringSceneForward(target("a"));
    expect(opened).toHaveBeenCalledOnce(); expect(child.close).not.toHaveBeenCalled();
    ready.resolve(true); expect((await opening).ok).toBe(true);
  });
  it("새 메인이 잠금만 발견한 경우에도 기존 창의 문맥을 확인해 참조를 복구한다", async () => {
    const { child, context } = await open("a"), fresh = await reloadMain(context, false);
    expect(fresh.getSceneWindows()[0].context.windowId).toBe("unknown");
    vi.spyOn(window, "open").mockReturnValue(child as unknown as Window); fresh.bringSceneForward(target("a"));
    expect(fresh.getSceneWindows()[0].context).toEqual({ ...context, documentSequence: 0 }); expect(child.focus).toHaveBeenCalledOnce();
  });
  it("전체 올리기는 제목 중복을 빼고 8개씩 나누며 씬 제목은 200자 안이다", async () => {
    const scenes = Array.from({ length: 11 }, (_, i) => scene(`s${i}`, { name: i < 2 ? "같은 이름" : `이름${i}` }));
    store.applySceneOp(all => { all[bucket] = scenes; return { write: true, value: null }; }); await store.settleSceneStoreForTest();
    for (const s of scenes) await open(s.id);
    io.http.mockClear(); act(() => window.dispatchEvent(new Event("focus")));
    const bodies = io.http.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    expect(bodies.map(body => body.titles.length)).toEqual([8, 2]);
    expect(new Set(bodies.flatMap(body => body.titles)).size).toBe(10);
    expect(popup.canvasSceneWindowTitle("x".repeat(300))).toHaveLength(200);
  });
});
