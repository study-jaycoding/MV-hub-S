// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncExternalStore } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SceneWindowContext } from "../src/lib/popupWindows";
import type { WriterStatus } from "../src/lib/sceneWriter";

const network = vi.hoisted(() => vi.fn());
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useSyncExternalStore: vi.fn() }));
vi.mock("../src/lib/http", async original => ({ ...await original<typeof import("../src/lib/http")>(), jsonFetch: network }));

type Popup = typeof import("../src/lib/popupWindows");
type Realm = { surface: Window; session: Storage; popup: Popup; store: typeof import("../src/lib/sceneStore"); writer: typeof import("../src/lib/sceneWriter"); notebook: typeof import("../src/lib/sceneNotebook"); features: typeof import("../src/lib/hubFeatures"); queryFails: boolean; closed: boolean };
const realms: Realm[] = [];
const locks = new Map<string, Realm>();
const queue: Array<{ name: string; realm: Realm; run: () => unknown; resolve: () => void; reject: (reason: unknown) => void; signal?: AbortSignal }> = [];
const channels: Array<{ realm: Realm; name: string; onmessage: ((event: MessageEvent) => void) | null }> = [];
const deliveries: Array<{ recipient: typeof channels[number]; message: unknown }> = [];
const messages: Array<{ realm: Realm; message: { type?: string } }> = [];
let active: Realm;
const bucket = "local::_none";
const target = (sceneId: string) => ({ account: "local", bucket, sceneId });
const baseScenes = ["a", "b"].map(id => ({ id, name: id, cards: [], edges: [], created_at: 1 }));
function storage(): Storage {
  const values = new Map<string, string>();
  return { get length() { return values.size; }, key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); }, clear: () => values.clear() };
}
// 문서별 연결이 같은 저장소를 읽고, 트랜잭션은 공유 큐에서 원자적으로 확정된다.
function sharedIndexedDB() {
  let saved = new Map<string, unknown>(), tail = Promise.resolve();
  type Request = { result?: unknown; onsuccess?: () => void };
  vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
  vi.stubGlobal("indexedDB", { open: () => {
    const database = { close: () => {}, transaction: () => {
      const jobs: Array<() => void> = [];
      let live: Map<string, unknown>, started = false, scheduled = false, committed = false, ended = false;
      let finish!: () => void;
      const previous = tail; tail = new Promise<void>(resolve => { finish = resolve; });
      const tick = () => {
        if (!started || scheduled || ended) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (ended) return;
          jobs.shift()?.();
          if (jobs.length) tick();
          else if (committed) { ended = true; saved = live; tx.oncomplete?.(); finish(); }
        });
      };
      const request = (read: () => unknown) => {
        const result: Request = {};
        jobs.push(() => { result.result = structuredClone(read()); result.onsuccess?.(); }); tick(); return result;
      };
      const entries = (range: { lower: string; upper: string }) => [...live].filter(([key]) => key >= range.lower && key <= range.upper).sort(([a], [b]) => a.localeCompare(b));
      const tx = { durability: "strict", oncomplete: null as (() => void) | null, onabort: null as (() => void) | null,
        objectStore: () => ({ get: (key: string) => request(() => live.get(key)),
          getAllKeys: (range: { lower: string; upper: string }) => request(() => entries(range).map(([key]) => key)),
          getAll: (range: { lower: string; upper: string }) => request(() => entries(range).map(([, value]) => value)),
          put: (value: unknown, key: string) => request(() => { live.set(key, structuredClone(value)); }),
          delete: (key: string) => request(() => { live.delete(key); }),
        }),
        commit: () => { committed = true; tick(); },
        abort: () => { ended = true; tx.onabort?.(); finish(); },
      };
      void previous.then(() => { live = new Map(saved); started = true; tick(); });
      return tx;
    } };
    const request: { result: typeof database; onsuccess?: () => void } = { result: database };
    queueMicrotask(() => request.onsuccess?.()); return request;
  } });
}
function enter(realm: Realm) {
  active = realm;
  vi.stubGlobal("window", realm.surface); vi.stubGlobal("sessionStorage", realm.session);
  vi.stubGlobal("navigator", { locks: {
    query: async () => { if (realm.queryFails) throw new Error("query denied"); return { held: [...locks.keys()].map(name => ({ name })), pending: [] }; },
    request: (name: string, second: { signal?: AbortSignal } | (() => unknown), third?: () => unknown) => new Promise<void>((resolve, reject) => {
      const item = { name, realm, run: (third ?? second) as () => unknown, resolve, reject, signal: third ? (second as { signal?: AbortSignal }).signal : undefined };
      item.signal?.addEventListener("abort", () => { const at = queue.indexOf(item); if (at >= 0) { queue.splice(at, 1); reject(new Error("aborted")); } });
      queue.push(item); pump();
    }),
  } });
}
function pump() {
  for (const item of [...queue]) {
    if (locks.has(item.name)) continue;
    queue.splice(queue.indexOf(item), 1); locks.set(item.name, item.realm);
    const previous = active; enter(item.realm);
    const work = item.run(); enter(previous);
    void Promise.resolve(work).then(() => { if (locks.get(item.name) === item.realm) locks.delete(item.name); item.resolve(); pump(); });
  }
}
async function deliver() {
  while (deliveries.length) {
    const { recipient, message } = deliveries.shift()!;
    if (recipient.realm.closed) continue;
    enter(recipient.realm); recipient.onmessage?.({ data: structuredClone(message) } as MessageEvent);
    // 같은 문서의 준비·저장 약속을 비운 뒤 다음 창의 전역으로 바꾼다.
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }
}
async function realm(name = "", url = "http://localhost/", session = storage()): Promise<Realm> {
  const events = new EventTarget();
  const value = { surface: null!, session, popup: null!, store: null!, queryFails: false, closed: false } as Realm;
  let address = new URL(url);
  value.surface = Object.assign(events, {
    name, document: { title: name || "main" }, opener: null, sessionStorage: session,
    get closed() { return value.closed; },
    close: () => {
      const previous = active; enter(value);
      events.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); value.closed = true;
      for (const [key, owner] of locks) if (owner === value) locks.delete(key);
      enter(previous); pump();
    },
    focus: vi.fn(), open: vi.fn(), screen: { availWidth: 1920, availHeight: 1080 },
    location: { get search() { return address.search; }, get href() { return address.href; }, set href(href: string) { address = new URL(href, address); } },
  }) as unknown as Window;
  Object.defineProperty(value.surface, "closed", { configurable: true, get: () => value.closed });
  realms.push(value); enter(value); vi.resetModules();
  value.store = await import("../src/lib/sceneStore");
  value.popup = await import("../src/lib/popupWindows");
  value.writer = await import("../src/lib/sceneWriter");
  value.notebook = await import("../src/lib/sceneNotebook");
  value.features = await import("../src/lib/hubFeatures");
  await value.store.initSceneStore(() => ({ [bucket]: structuredClone(baseScenes) }), null, () => true);
  value.store.setSceneOwnershipGate(value.popup.allowsSceneChanges, value.popup.sceneOwnershipToken);
  value.popup.setCanvasReturnRead(async () => true);
  value.popup.shareCanvasMemory(() => value.store.settleSceneWrites(3000));
  // 직접 손잡이도 실제 브라우저처럼 수신 창의 전역 환경에서 실행한다.
  const port = (value.surface as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>).__mvhubCanvasMemory;
  for (const [key, fn] of Object.entries(port)) port[key] = (...args) => {
    const previous = active; enter(value);
    try {
      const result = fn(...args);
      if (result instanceof Promise) return result.finally(() => enter(previous));
      enter(previous); return result;
    } catch (error) { enter(previous); throw error; }
  };
  return value;
}
async function childFor(main: Realm, id: string) {
  const child = await realm();
  enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(child.surface);
  const opened = await main.popup.openSceneWindow(target(id));
  expect(opened.ok).toBe(true);
  child.surface.name = `contenthub-scene-${encodeURIComponent(JSON.stringify(["local", bucket, id]))}`;
  Object.defineProperty(child.surface, "opener", { configurable: true, value: main.surface });
  // 다시 부팅한 문서: 기존 빈 창의 모듈·문맥은 쓰지 않는다.
  const booted = await realm(child.surface.name, child.surface.location.href, child.session);
  Object.defineProperty(booted.surface, "opener", { configurable: true, value: main.surface });
  // 실제 참조는 빈 창의 WindowProxy다. 그 손잡이로 새 문서의 포트를 노출한다.
  Object.assign(child.surface, { __mvhubCanvasMemory: (booted.surface as unknown as Record<string, unknown>).__mvhubCanvasMemory, close: booted.surface.close });
  Object.defineProperty(child.surface, "closed", { configurable: true, get: () => booted.closed });
  enter(booted); expect(await booted.popup.claimSceneWindow()).toBe(true); booted.popup.announceCanvasWindow();
  await deliver(); enter(main);
  return { child: booted, context: (opened as { ok: true; context: SceneWindowContext }).context };
}

beforeEach(() => {
  vi.useFakeTimers(); locks.clear(); queue.length = 0; channels.length = 0; deliveries.length = 0; messages.length = 0; realms.length = 0;
  network.mockReset(); network.mockRejectedValue(new Error("unexpected network"));
  localStorage.clear();
  vi.stubGlobal("BroadcastChannel", class {
    onmessage: ((event: MessageEvent) => void) | null = null;
    realm = active;
    constructor(public name: string) { channels.push(this); }
    postMessage(message: unknown) { messages.push({ realm: this.realm, message: message as { type?: string } }); for (const recipient of channels) if (recipient !== this && recipient.name === this.name) deliveries.push({ recipient, message }); }
    close() { const at = channels.indexOf(this); if (at >= 0) channels.splice(at, 1); }
  });
});
afterEach(() => { for (const item of realms) item.store.resetSceneStoreForTest(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("창별 모듈·세션·잠금 클라이언트를 분리한 수명", () => {
  it.each([
    ["opener", "success"], ["channel", "success"], ["opener", "refuse"], ["channel", "refuse"],
    ["opener", "throw"], ["channel", "throw"],
  ])("복귀 읽기 중 %s의 새 문서 준비는 옛 문맥을 유지하고 %s 뒤 수명을 잇는다", async (path, outcome) => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    enter(child); const oldContext = child.popup.currentSceneWindow()!;
    let finishRead!: (ok: boolean) => void, finishSaved!: (ok: boolean) => void, failSaved!: (error: Error) => void;
    const read = vi.fn().mockReturnValueOnce(new Promise<boolean>(resolve => { finishRead = resolve; })).mockResolvedValue(true);
    const saved = new Promise<boolean>((resolve, reject) => { finishSaved = resolve; failSaved = reject; });
    enter(main); main.popup.setCanvasReturnRead(read);
    const port = (main.surface as unknown as { __mvhubCanvasMemory: { settled: () => Promise<boolean>; ready: (context: SceneWindowContext) => Promise<boolean> } }).__mvhubCanvasMemory;
    port.settled = vi.fn(() => saved);
    child.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(301);
    expect(read).toHaveBeenCalledOnce();
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    if (path === "opener") Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface });
    const nextContext = next.popup.currentSceneWindow()!;
    const claiming = next.popup.claimSceneWindow();
    for (let i = 0; i < 40; i++) await Promise.resolve();
    await deliver(); enter(main); expect(port.settled).toHaveBeenCalledOnce();
    expect(main.popup.acceptsSceneHandover(oldContext)).toBe(true);
    expect(await port.ready(oldContext)).toBe(false);
    expect(await port.ready({ ...nextContext, windowId: "other-window" })).toBe(false);
    expect(await port.ready({ ...nextContext, handoffId: "old-handoff" })).toBe(false);
    expect(port.settled).toHaveBeenCalledOnce();
    finishRead(true);
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(main.popup.acceptsSceneHandover(oldContext)).toBe(true);
    // 저장 대기 중 도착한 옛 문서의 closed도 새 준비를 취소해서는 안 된다.
    for (const recipient of channels.filter(item => item.realm === main && item.name === "mvhub-canvas-scenes")) deliveries.push({ recipient, message: { type: "closed", context: oldContext } });
    await deliver(); enter(main); await vi.advanceTimersByTimeAsync(301);
    expect(main.popup.acceptsSceneHandover(oldContext)).toBe(true);
    if (outcome === "throw") failSaved(new Error("settle failed")); else finishSaved(outcome === "success");
    for (let i = 0; i < 40; i++) await Promise.resolve();
    await deliver(); enter(main);
    expect(await claiming).toBe(outcome === "success");
    if (outcome === "success") {
      expect(main.popup.acceptsSceneHandover(nextContext)).toBe(true);
      expect(main.popup.acceptsSceneHandover(oldContext)).toBe(false);
      enter(next); expect(next.popup.ownsScene(target("a"))).toBe(true);
    } else {
      expect(main.popup.acceptsSceneHandover(oldContext)).toBe(true);
      expect(main.popup.getSceneWindows()[0].phase).toBe("returning");
      next.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(1000);
      expect(read.mock.calls.length).toBeGreaterThan(1);
      expect(main.popup.getSceneWindows()).toHaveLength(0); expect(main.popup.ownsScene(target("a"))).toBe(true);
    }
  });
  it.each([false, true])("공유 저장소의 옛 문서 인계를 확정한 뒤 새 문서 준비를 허용해 원본 편집을 지킨다: 저장 거절 %s", async refuse => {
    sharedIndexedDB();
    const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    const { child, context } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(5000);
    expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "before-reload", kind: "text", x: 0, y: 0, text: "kept" }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    main.store.delaySceneStoreWritesForTest(800);
    main.store.failSceneStoreWritesForTest(refuse);
    child.surface.close(); enter(main);
    expect(main.store.sceneStoreHasPending()).toBe(true);
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface });
    const nextContext = next.popup.currentSceneWindow()!;
    expect(nextContext).toMatchObject({ windowId: context.windowId, handoffId: context.handoffId });
    expect(nextContext.documentId).not.toBe(child.popup.currentSceneWindow()!.documentId);
    let ready: boolean | undefined;
    const claiming = next.popup.claimSceneWindow().then(value => { ready = value; return value; });
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(ready).toBeUndefined(); enter(next); expect(next.popup.ownsScene(target("a"))).toBe(false);
    enter(main); await vi.advanceTimersByTimeAsync(2000);
    if (refuse) {
      await deliver(); enter(main); await vi.advanceTimersByTimeAsync(1000); await deliver(); enter(main);
      expect(await claiming).toBe(false);
      expect(main.popup.acceptsSceneHandover(child.popup.currentSceneWindow()!)).toBe(true);
      expect(main.popup.acceptsSceneHandover(nextContext)).toBe(false);
      enter(next); expect(next.popup.ownsScene(target("a"))).toBe(false);
      return;
    }
    expect(await claiming).toBe(true);
    enter(next); expect(await next.store.refreshSceneStore()).toBe(true);
    expect(next.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(next.store.readConfirmedBucket(bucket)[0].cards[0]?.id).toBe("before-reload");
    enter(main); expect(await main.store.refreshSceneStore()).toBe(true);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0);
    expect(main.popup.acceptsSceneHandover(nextContext)).toBe(true);
    expect(main.popup.acceptsSceneHandover(context)).toBe(false);
    const readyPort = (main.surface as unknown as { __mvhubCanvasMemory: { ready: (context: SceneWindowContext) => Promise<boolean> } }).__mvhubCanvasMemory;
    expect(await readyPort.ready(child.popup.currentSceneWindow()!)).toBe(false);
    expect(await readyPort.ready({ ...nextContext, windowId: "other-window" })).toBe(false);
    expect(await readyPort.ready({ ...nextContext, handoffId: "old-handoff" })).toBe(false);
  });
  function hub(main: Realm, generation = "g") {
    let status: WriterStatus = { boot_id: "boot", account_epoch: 1, writer: null, handoff: null };
    network.mockImplementation(async (_url: string, init: RequestInit) => {
      const { action } = JSON.parse(init.body as string);
      if (action === "claim" || action === "force") status = { ...status, token: "token", writer: { browser_id: "browser", tab_id: "tab", generation, expires_in_ms: 90000 }, handoff: null };
      if (action === "release") status = { ...status, token: undefined, writer: null, handoff: null };
      return { ...structuredClone(status), ...(action === "request" ? { request_id: "request" } : {}) };
    });
    const sync = vi.spyOn(main.notebook, "syncSceneNotebook").mockResolvedValue({ status: "ready", changed: false });
    main.features.setHubFeatures(["scene_writer_confirm_v1"]);
    return { sync, handoff: () => { status.handoff = { request_id: "r", generation, browser_id: "other", tab_id: "other" }; },
      take: (forced: boolean) => { if (!forced) status.writer = null; } };
  }
  async function drive(main: Realm, steps = 25) {
    for (let i = 0; i < steps; i++) { enter(main); await vi.advanceTimersByTimeAsync(20); await deliver(); }
    enter(main);
  }
  it.each(["reload", "reopen"])("%s 뒤 새 메인의 claim은 두 씬 창을 준비·닫기 없이 유지하고 give는 모두 거둔다", async mode => {
    const old = await realm(); await old.popup.claimSceneWriter();
    old.store.setSceneLeaseGeneration("local", "opening-generation");
    old.session.setItem("mvhub.sceneLeaseGeneration", "opening-generation");
    const a = await childFor(old, "a"), b = await childFor(old, "b");
    for (const { child } of [a, b]) {
      enter(child); child.features.setHubFeatures(["scene_writer_confirm_v1"]); child.writer.startSceneWriter();
      expect(child.store.sceneLeaseGeneration(bucket)).toBe("opening-generation");
    }
    const ports = [a, b].map(({ child }) => (child.surface as unknown as { __mvhubCanvasMemory: { settled: () => Promise<boolean> } }).__mvhubCanvasMemory);
    const settled = ports.map(port => vi.spyOn(port, "settled"));
    old.surface.close();
    const main = await realm("", "http://localhost/", mode === "reload" ? old.session : storage());
    if (mode === "reload") for (const { child } of [a, b]) Object.defineProperty(child.surface, "opener", { configurable: true, value: main.surface });
    await main.popup.claimSceneWriter(); expect(await main.popup.findSceneWindows()).toBe(true); await deliver(); enter(main);
    const server = hub(main, "new-generation"); main.writer.startSceneWriter(); await drive(main);
    expect(main.writer.getSceneWriterView().mode).toBe("writer");
    expect(a.child.closed).toBe(false); expect(b.child.closed).toBe(false);
    settled.forEach(fn => expect(fn).not.toHaveBeenCalled());
    expect(messages.filter(item => item.realm === main && item.message?.type === "prepare")).toHaveLength(0);
    expect(main.popup.getSceneWindows().map(state => state.context.sceneId)).toEqual(["a", "b"]);
    expect(main.popup.ownsScene(target("a"))).toBe(false); expect(main.popup.ownsScene(target("b"))).toBe(false);
    for (const { child, context } of [a, b]) {
      enter(child);
      expect(child.popup.ownsScene(context)).toBe(true);
      expect(child.store.sceneLeaseGeneration(bucket)).toBe("new-generation");
      expect(child.session.getItem("mvhub.sceneLeaseGeneration")).toBe("new-generation");
      expect(child.store.applySceneOp(all => {
        all[bucket] = all[bucket].map(scene => scene.id === context.sceneId ? { ...scene, cards: [{ id: "after-refresh", kind: "text", x: 0, y: 0, text: "saved" }] } : scene);
        return { write: true, value: null };
      }).ok).toBe(true);
      expect(await child.store.settleSceneWrites(3000)).toBe(true);
      expect(child.store.readConfirmedBucket(bucket).find(scene => scene.id === context.sceneId)?.cards[0].id).toBe("after-refresh");
    }
    enter(main);
    server.handoff(); main.writer.signalSceneWriter(); await drive(main);
    expect(a.child.closed).toBe(true); expect(b.child.closed).toBe(true);
    settled.forEach(fn => expect(fn).toHaveBeenCalledOnce());
    expect(main.popup.getSceneWindows()).toHaveLength(0);
    expect(main.writer.getSceneWriterView()).toMatchObject({ mode: "away", handed: true });
  });
  it.each([false, true])("이전 세대 저장이 늦으면 바꾸지 않고 재시도하며 그사이 온 중지 신호도 지킨다: %s", async interrupt => {
    const main = await realm(); main.store.setSceneLeaseGeneration("local", "old");
    const { child } = await childFor(main, "a"); enter(child);
    child.features.setHubFeatures(["scene_writer_confirm_v1"]); child.writer.startSceneWriter();
    const channel = channels.find(item => item.realm === child && item.name === "mvhub-scene-lease")!;
    const signal = (paused: boolean, generation: string) => channel.onmessage!({ data: { account: "local", paused, generation } } as MessageEvent);
    child.store.delaySceneStoreWritesForTest(4000);
    expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "old-edit", kind: "text", x: 0, y: 0 }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    signal(true, "old"); signal(false, "new");
    await vi.advanceTimersByTimeAsync(100);
    expect(child.popup.ownsScene(target("a"))).toBe(false);
    expect(child.store.unconfirmedSceneWrites()[0].leaseGeneration).toBe("old");
    if (interrupt) signal(true, "new");
    await vi.advanceTimersByTimeAsync(3000);
    expect(child.store.sceneLeaseGeneration(bucket)).toBe("old");
    child.store.delaySceneStoreWritesForTest(0);
    await vi.advanceTimersByTimeAsync(2000);
    if (interrupt) {
      expect(child.popup.ownsScene(target("a"))).toBe(false);
      expect(child.store.sceneLeaseGeneration(bucket)).toBe("old");
      signal(false, "new"); await vi.advanceTimersByTimeAsync(0);
    }
    expect(child.popup.ownsScene(target("a"))).toBe(true);
    expect(child.store.sceneLeaseGeneration(bucket)).toBe("new");
    expect(child.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("old-edit");
  });
  it("통째 창은 인수 전 씬 창·상태·저장·잠금을 바꾸지 않고 인수 뒤 씬 창을 연다", async () => {
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    expect(whole.popup.ownsTabList()).toBe(false); expect(whole.popup.canvasWindowLive()).toBe(false);
    expect(await whole.popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "unavailable" });
    expect(whole.surface.open).not.toHaveBeenCalled(); expect(whole.popup.getSceneWindows()).toHaveLength(0);
    expect(whole.store.sceneStoreLoadForTest().pending).toBe(0); expect(locks.size).toBe(0);
    const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    expect(app).toContain("onDetachScene={isSceneWindow() ? undefined : detachCanvasScene}");
    expect(await whole.popup.claimCanvasWindow()).toBe(true); expect(await whole.popup.adoptCanvasCoordinator()).toBe(true);
    const { child } = await childFor(whole, "a");
    expect(child.closed).toBe(false); expect(whole.popup.ownsTabList()).toBe(true); expect(whole.popup.ownsScene(target("a"))).toBe(false);
  });
  it.each([false, true])("닫기 인계 저장이 느려도 재읽기 확정까지 문맥을 유지해 원본에 쓴다: 첫 저장 실패 %s", async failFirst => {
    const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    const { child } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(10000);
    expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "closing-edit", kind: "text", x: 0, y: 0 }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    main.store.delaySceneStoreWritesForTest(4000);
    main.store.failSceneStoreWritesForTest(failFirst);
    child.surface.close(); await deliver(); enter(main);
    expect(main.store.sceneStoreHasPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(350);
    expect(main.popup.ownsScene(target("a"))).toBe(false);
    expect(main.popup.getSceneWindows()).toHaveLength(1);
    expect(main.store.readConfirmedBucket(bucket)[0].cards).toEqual([]);
    if (failFirst) {
      await vi.advanceTimersByTimeAsync(4000);
      expect(main.popup.ownsScene(target("a"))).toBe(false);
      expect(main.store.sceneStoreHasPending()).toBe(true);
      main.store.failSceneStoreWritesForTest(false); main.store.delaySceneStoreWritesForTest(0);
    }
    await vi.advanceTimersByTimeAsync(9000);
    expect(main.popup.ownsScene(target("a"))).toBe(true);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0);
    expect(main.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(main.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("closing-edit");
  });
  it("claim에서도 통째 창의 준비·닫기·재읽기는 유지한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    let off = () => {};
    vi.mocked(useSyncExternalStore).mockImplementation((subscribe, snapshot) => { off = subscribe(() => {}); return snapshot(); });
    main.popup.useCanvasFloating(); // 앱의 실제 구독처럼 닫힘 신호를 듣는다.
    const child = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    const port = (child.surface as unknown as { __mvhubCanvasMemory: { prepare: () => Promise<boolean>; settled: () => Promise<boolean> } }).__mvhubCanvasMemory;
    const prepare = vi.spyOn(port, "prepare"), settled = vi.spyOn(port, "settled");
    enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(child.surface); main.popup.openEmbedWindow("canvas");
    Object.defineProperty(child.surface, "opener", { configurable: true, value: main.surface });
    enter(child); expect(await child.popup.claimCanvasWindow()).toBe(true); expect(await child.popup.adoptCanvasCoordinator()).toBe(true);
    enter(child); child.popup.announceCanvasWindow(); await deliver(); enter(main);
    hub(main); main.writer.startSceneWriter(); await drive(main);
    expect(prepare).not.toHaveBeenCalled(); expect(settled).toHaveBeenCalled(); expect(child.closed).toBe(false);
    expect(main.popup.isCanvasFloating()).toBe(true); expect(main.writer.getSceneWriterView().mode).toBe("writer");
    off();
  });
  it.each([
    { notebook: false, forced: false }, { notebook: false, forced: true },
    { notebook: true, forced: false }, { notebook: true, forced: true },
  ])("명시적 take와 공책 시작은 합류·복원 전에 모든 씬 창을 거둔다: %j", async ({ notebook, forced }) => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const server = hub(main); main.writer.startSceneWriter(); await drive(main);
    const a = await childFor(main, "a"), b = await childFor(main, "b"); enter(main);
    server.take(forced);
    if (notebook) {
      vi.spyOn(main.notebook, "prepareNotebookStart").mockImplementation(async (_id, settle) => {
        if (!await settle()) return null;
        return { kind: "confirm", id: "offer", account: "local", count: 2, hubCount: 0, provenanceFingerprint: "source", localFingerprint: "local", bookFingerprint: "book" };
      });
      const start = main.writer.startSceneNotebook("offer"); await drive(main, forced ? 325 : 25); await start;
    } else {
      main.writer.takeSceneWriter(); await drive(main, forced ? 325 : 25);
    }
    expect(main.writer.getSceneWriterView().mode).toBe("writer");
    expect(a.child.closed).toBe(true); expect(b.child.closed).toBe(true);
    expect(main.popup.getSceneWindows()).toHaveLength(0);
    expect(network.mock.calls.some(([, init]) => JSON.parse(init.body as string).action === "force")).toBe(forced);
  });
  it("임대를 받았지만 첫 준비가 중단된 뒤 재확인해도 씬 회수를 요청하지 않는다", async () => {
    const main = await realm();
    let eligible = true;
    const status: WriterStatus = { boot_id: "boot", account_epoch: 1, writer: null, handoff: null };
    const settle = vi.fn(async () => { eligible = false; return true; });
    const client = new main.writer.SceneWriterClient({
      account: () => "local", eligible: () => eligible,
      send: async (_account, body) => {
        if (body.action === "claim") { status.token = "token"; status.writer = { browser_id: "b", tab_id: "t", generation: "g", expires_in_ms: 90000 }; }
        return structuredClone(status);
      },
      sync: async () => ({ status: "ready", changed: false }), settle, lost: () => {}, generation: () => {}, changed: () => {}, notice: () => {}, names: () => "", localCount: () => 0,
    }, "b", "t");
    client.configure(true); await client.refresh();
    eligible = true; settle.mockImplementation(async () => true); await client.refresh();
    expect(settle.mock.calls).toEqual([[false], [false]]); expect(client.view.mode).toBe("writer");
  });
  it.each([
    { saved: false, x: 2200, y: 100, width: 1440, height: 900, allowed: true },
    { saved: true, x: -1800, y: -300, width: 1000, height: 800, allowed: true },
    { saved: true, x: -1800, y: 100, width: 1000, height: 800, allowed: false },
  ])("놓은 화면 좌표와 저장된 크기를 창 열기·허락 뒤 이동에 쓴다: %j", async ({ saved, x, y, width, height, allowed }) => {
    const main = await realm(), child = await realm(); enter(main);
    if (saved) localStorage.setItem("mvhub.popupRect", JSON.stringify({ canvas: { left: 100, top: 40, width, height } }));
    const move = vi.fn(); child.surface.moveTo = move;
    const permission = vi.fn(() => allowed ? Promise.resolve({}) : Promise.reject(new Error("denied")));
    Object.assign(main.surface, { getScreenDetails: permission });
    vi.mocked(main.surface.open).mockReturnValueOnce(child.surface);
    expect((await main.popup.openSceneWindow(target("a"), undefined, main.popup.sceneWindowDropRect(x, y))).ok).toBe(true);
    expect(main.surface.open).toHaveBeenCalledWith("about:blank", expect.any(String), `popup=yes,width=${width},height=${height},left=${x - 18},top=${y - 16}`);
    expect(permission).toHaveBeenCalledOnce();
    if (allowed) expect(move).toHaveBeenCalledExactlyOnceWith(x - 18, y - 16);
    else expect(move).not.toHaveBeenCalled();
    expect(main.popup.getSceneWindows()).toHaveLength(1);
  });
  it("빈 창 확보 실패와 확정 실패는 상태를 남기지 않는다", async () => {
    const main = await realm(); enter(main);
    vi.mocked(main.surface.open).mockReturnValueOnce(null);
    expect(await main.popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "blocked" });
    expect(main.popup.getSceneWindows()).toHaveLength(0);
    const close = vi.fn(); vi.mocked(main.surface.open).mockReturnValueOnce({ closed: false, close } as unknown as Window);
    const port = (main.surface as unknown as Record<string, { settled: () => Promise<boolean> }>).__mvhubCanvasMemory;
    port.settled = async () => false;
    expect(await main.popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "save" });
    expect(close).toHaveBeenCalledOnce(); expect(main.popup.ownsScene(target("a"))).toBe(true);
  });
  it("두 씬을 따로 열고 A를 닫아도 B의 상태·문맥·잠금은 남는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const a = await childFor(main, "a"), b = await childFor(main, "b");
    expect(main.popup.getSceneWindows().map(item => item.context.sceneId)).toEqual(["a", "b"]);
    expect(main.popup.ownsScene(target("a"))).toBe(false);
    enter(a.child); expect(a.child.popup.ownsScene(target("a"))).toBe(true); expect(a.child.popup.ownsScene(target("b"))).toBe(false);
    a.child.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(301);
    expect(main.popup.ownsScene(target("a"))).toBe(true);
    expect(main.popup.ownsScene(target("b"))).toBe(false);
    expect(main.popup.getSceneWindows()[0].context.handoffId).toBe(b.context.handoffId);
  });
  it("조회 실패는 쓰기·전체 창 열기를 막고 확인된 씬 창의 존재는 전체 창 열기를 막지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); main.queryFails = true;
    expect(await main.popup.findSceneWindows()).toBe(false);
    expect(main.popup.ownsTabList()).toBe(false);
    const notice = vi.fn(); main.popup.openEmbedWindow("canvas", notice);
    expect(notice).toHaveBeenCalledOnce(); expect(main.surface.open).not.toHaveBeenCalled();
    main.queryFails = false; expect(await main.popup.findSceneWindows()).toBe(true);
    const { child } = await childFor(main, "a"); const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(whole.surface); notice.mockClear(); main.popup.openEmbedWindow("canvas", notice);
    expect(notice).not.toHaveBeenCalled(); expect(main.surface.open).toHaveBeenLastCalledWith(expect.stringContaining("?embed=canvas"), "contenthub-canvas", expect.any(String));
    expect(child.closed).toBe(false);
  });
  it("새 메인은 잠금 조회로 두 씬을 발견하며 옛 문서 closed는 새 문서를 풀지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const a = await childFor(main, "a"), b = await childFor(main, "b");
    const refreshed = await realm(); enter(refreshed);
    expect(await refreshed.popup.findSceneWindows()).toBe(true); await deliver(); enter(refreshed);
    expect(refreshed.popup.getSceneWindows()).toHaveLength(2);
    const old = { ...a.child.popup.currentSceneWindow()!, documentId: "old-document" };
    for (const recipient of channels.filter(item => item.realm === refreshed && item.name === "mvhub-canvas-scenes")) deliveries.push({ recipient, message: { type: "closed", context: old } });
    await deliver(); enter(refreshed); await vi.advanceTimersByTimeAsync(301);
    expect(refreshed.popup.getSceneWindows().map(item => item.context.sceneId)).toEqual(["a", "b"]);
    expect(b.child.popup).not.toBe(a.child.popup); expect(b.child.session).not.toBe(a.child.session);
  });
  it("재읽기 실패 동안은 복귀하지 않고 성공 뒤에만 돌아온다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const a = await childFor(main, "a");
    const read = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    enter(main); main.popup.setCanvasReturnRead(read);
    a.child.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(301);
    expect(main.popup.ownsScene(target("a"))).toBe(false);
    await vi.advanceTimersByTimeAsync(1000); expect(main.popup.ownsScene(target("a"))).toBe(true);
  });
  it("진행 중 작업은 그 씬만 막고 씬 창·통째 창은 함께 쓴다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const done = main.popup.beginSceneWork(target("a"))!;
    expect(await main.popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "busy" });
    const b = await childFor(main, "b"); enter(main);
    expect(await main.popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "busy" }); done();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(whole.surface); const notice = vi.fn(); main.popup.openEmbedWindow("canvas", notice);
    expect(notice).not.toHaveBeenCalled(); enter(whole); expect(await whole.popup.claimCanvasWindow()).toBe(true); expect(await whole.popup.adoptCanvasCoordinator()).toBe(true);
    const a = await childFor(whole, "a");
    expect(a.child.closed || b.child.closed).toBe(false); expect(whole.popup.getSceneWindows()).toHaveLength(2);
  });
  it("회수는 모든 자식 손잡이를 사용하고 한 창의 실패를 정상 인계로 보고하지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const a = await childFor(main, "a"), b = await childFor(main, "b");
    const bport = (b.child.surface as unknown as Record<string, { settled: () => Promise<boolean> }>).__mvhubCanvasMemory;
    bport.settled = async () => false;
    enter(main); const collected = main.popup.collectCanvasForWriter(4500);
    await vi.advanceTimersByTimeAsync(4501); await deliver(); enter(main);
    expect(await collected).toBe(false);
    expect(a.child.closed).toBe(true); expect(b.child.closed).toBe(false);
  });
  it("회수 마감 뒤 늦게 성공한 prepare는 창을 닫지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const a = await childFor(main, "a");
    let finish!: (ok: boolean) => void;
    const childPort = (a.child.surface as unknown as Record<string, { settled: () => Promise<boolean> }>).__mvhubCanvasMemory;
    childPort.settled = () => new Promise(resolve => { finish = resolve; });
    enter(main); const result = main.popup.collectCanvasForWriter(4500);
    enter(main); await vi.advanceTimersByTimeAsync(4501); expect(await result).toBe(false);
    finish(true); await Promise.resolve(); await deliver(); enter(main);
    expect(a.child.closed).toBe(false); expect(main.popup.ownsScene(target("a"))).toBe(false);
  });
});
