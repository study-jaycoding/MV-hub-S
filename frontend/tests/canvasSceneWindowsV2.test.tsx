// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SceneWindowContext } from "../src/lib/popupWindows";

const network = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/http", async original => ({ ...await original<typeof import("../src/lib/http")>(), jsonFetch: network }));

type Popup = typeof import("../src/lib/popupWindows");
type Realm = { surface: Window; session: Storage; popup: Popup; store: typeof import("../src/lib/sceneStore"); queryFails: boolean; closed: boolean };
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

type Port = {
  save: () => Record<string, unknown>;
  load: (memory: Record<string, unknown>, context?: SceneWindowContext, info?: { id: string; account: string }) => string[];
  settled: (context?: SceneWindowContext) => Promise<boolean>;
  ready: (context: SceneWindowContext) => Promise<boolean>;
  takeCoordinator: (identity: { account: string; documentId: string }, child?: Window) => Promise<unknown>;
};
const portOf = (value: Realm) => (value.surface as unknown as { __mvhubCanvasMemory: Port }).__mvhubCanvasMemory;
async function ticks() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
async function wholeFor(main: Realm, announce = true) {
  const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
  Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
  expect(await whole.popup.claimCanvasWindow()).toBe(true);
  const adopting = whole.popup.adoptCanvasCoordinator();
  await ticks(); enter(whole);
  expect(await adopting).toBe(true);
  if (announce) whole.popup.announceCanvasWindow();
  await deliver(); enter(whole);
  return whole;
}

describe("통째 창 조정 역할과 단일 반환", () => {
  it("통째 창은 잠금을 얻어도 인수·발견 전 일반 쓰기와 탭 조작을 하지 않는다", async () => {
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    expect(whole.popup.ownsScene(target("b"))).toBe(false);
    expect(whole.popup.ownsTabList()).toBe(false);
    expect(whole.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "b" ? { ...scene, name: "blocked" } : scene);
      return { write: true, value: null };
    }).ok).toBe(false);
  });

  it("인수 목록을 잠금과 대조하고 unknown은 쓰기·붙이기·focus에서 뺀다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const { child } = await childFor(main, "a");
    const whole = await wholeFor(main);
    expect(whole.popup.isSceneCoordinator()).toBe(true);
    expect(whole.popup.getSceneWindows()[0].context).toEqual(child.popup.currentSceneWindow());
    expect(whole.popup.ownsScene(target("a"))).toBe(false);
    expect(whole.popup.ownsScene(target("b"))).toBe(true);
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
    const stranger = await realm(); locks.set(stranger.popup.sceneWindowLock(target("b")), stranger);
    enter(whole); expect(await whole.popup.findSceneWindows()).toBe(true);
    const unknown = whole.popup.getSceneWindows().find(state => state.context.sceneId === "b")!;
    expect(unknown.context.windowId).toBe("unknown"); expect(whole.popup.ownsScene(target("b"))).toBe(false);
    expect(await whole.popup.requestSceneAttach(target("b"), 1)).toBe(false);
    const blank = { location: { href: "about:blank" }, close: vi.fn(), focus: vi.fn() };
    vi.mocked(whole.surface.open).mockReturnValueOnce(blank as unknown as Window);
    whole.popup.bringSceneForward(target("b")); expect(blank.close).toHaveBeenCalledOnce(); expect(blank.focus).not.toHaveBeenCalled();
  });

  it("잠금 조회 실패는 빈 목록으로 인수하지 않고 일반 쓰기를 계속 막는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true); whole.queryFails = true;
    expect(await whole.popup.adoptCanvasCoordinator()).toBe(false);
    expect(whole.popup.ownsScene(target("a"))).toBe(false); expect(whole.popup.ownsTabList()).toBe(false);
  });

  it("메인 opener는 같은 호출에서 최종 접수 칸만 돌려주고 직접·채널 중복도 한 번 접수한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main); const context = child.popup.currentSceneWindow()!;
    const mainLoad = vi.fn(() => true), wholeLoad = vi.fn(() => true);
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: mainLoad });
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: wholeLoad });
    whole.popup.registerCanvasMemory("refused", { durable: true, save: () => null, load: () => false });
    const info = { id: "one-return", account: "local" }, memory = { sceneWrites: ["pending"], refused: "refused" };
    enter(main); expect(portOf(main).load(memory, context, info)).toEqual(["sceneWrites"]);
    expect(mainLoad).not.toHaveBeenCalled(); expect(wholeLoad).toHaveBeenCalledOnce();
    expect(portOf(main).load(memory, context, info)).toEqual(["sceneWrites"]);
    for (const recipient of channels.filter(item => item.name === "mvhub-canvas-scenes")) deliveries.push({ recipient, message: { type: "memory", context, memory, info } });
    await deliver(); expect(wholeLoad).toHaveBeenCalledOnce(); expect(mainLoad).not.toHaveBeenCalled();
  });

  it("opener가 던져도 채널로 현재 담당자에게 반환하고 관측·쉬는 메인은 접수하지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main);
    const observer = await realm(); enter(observer); const claim = observer.popup.claimSceneWriter(); await vi.advanceTimersByTimeAsync(501); await claim;
    await observer.popup.findFloatingCanvas(); await observer.popup.findSceneWindows(); await deliver();
    const mainLoad = vi.fn(() => true), observerLoad = vi.fn(() => true), wholeLoad = vi.fn(() => true);
    for (const [item, load] of [[main, mainLoad], [observer, observerLoad], [whole, wholeLoad]] as const) {
      enter(item); item.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load });
    }
    portOf(main).load = () => { throw new Error("opener unavailable"); };
    enter(child); const accepted = vi.fn(); child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["last"], load: () => false, accepted });
    child.surface.close(); await deliver();
    expect(wholeLoad).toHaveBeenCalledOnce(); expect(mainLoad).not.toHaveBeenCalled(); expect(observerLoad).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled(); // 채널 전송은 동기 접수 확인이 아니다.
  });

  it.each([false, true])("ready는 관측 메인의 응답 순서와 무관하게 현재 담당자 하나만 답한다: 역순 %s", async reverse => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main); child.surface.close(); await deliver();
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    const claiming = next.popup.claimSceneWindow(); await ticks();
    if (reverse) deliveries.reverse(); await deliver(); enter(next);
    expect(await claiming).toBe(true);
    const answers = messages.filter(item => item.message.type === "ready-result");
    expect(answers).toHaveLength(1); expect(answers[0].realm).toBe(whole);
  });

  it("느린 반환을 확정하기 전에는 조정 역할을 넘기지 않고 A→B→A 소유 회차도 바꾼다", async () => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    const before = main.popup.sceneOwnershipToken(target("b"));
    const { child } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(20000); main.store.delaySceneStoreWritesForTest(1000);
    expect(child.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "last", kind: "text", x: 0, y: 0 }] } : scene); return { write: true, value: null }; }).ok).toBe(true);
    child.surface.close(); enter(main); expect(main.store.sceneStoreHasPending()).toBe(true);
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    let done: boolean | undefined; const adoption = whole.popup.adoptCanvasCoordinator().then(value => { done = value; return value; });
    await ticks(); enter(whole); expect(done).toBeUndefined(); expect(whole.popup.ownsTabList()).toBe(false);
    enter(main); await vi.advanceTimersByTimeAsync(2500); await ticks(); enter(whole); expect(await adoption).toBe(true);
    expect(await whole.store.refreshSceneStore()).toBe(true);
    expect(whole.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(whole.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("last");
    whole.popup.announceCanvasWindow(); whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(1000);
    expect(main.popup.sceneOwnershipToken(target("b"))).not.toBe(before);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0);
  });

  it.each(["scene-first", "whole-first"])("닫힘 순서 %s에서도 미확정 반환 책임을 잇고 원본을 한 번만 확정한다", async order => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    const { child } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    const whole = await wholeFor(main); await import("../src/lib/sceneBoot");
    whole.popup.setCanvasReturnRead(whole.store.refreshSceneStore);
    main.store.delaySceneStoreWritesForTest(600); whole.store.delaySceneStoreWritesForTest(600); child.store.delaySceneStoreWritesForTest(20000);
    enter(child); expect(child.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "kept", kind: "text", x: 1, y: 2 }] } : scene); return { write: true, value: null }; }).ok).toBe(true);
    const calls = vi.spyOn(portOf(main), "load");
    if (order === "scene-first") { child.surface.close(); whole.surface.close(); }
    else { whole.surface.close(); child.surface.close(); }
    enter(main); expect(main.popup.ownsScene(target("a"))).toBe(false); expect(main.popup.ownsScene(target("b"))).toBe(false);
    const returned = calls.mock.calls.find(([, context]) => context?.sceneId === "a")!;
    expect(returned).toBeTruthy(); portOf(main).load(...returned); portOf(main).load(...returned);
    await deliver(); enter(main); await vi.advanceTimersByTimeAsync(3500); await ticks();
    expect(main.popup.isCanvasFloating()).toBe(false); expect(main.popup.isSceneCoordinator()).toBe(true);
    expect(main.popup.getSceneWindows()).toHaveLength(0);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0);
    expect(main.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(main.store.readConfirmedBucket(bucket)[0].cards.map(card => card.id)).toEqual(["kept"]);
    expect(main.store.sceneStoreLoadForTest().pending).toBe(0);
    const version = main.store.sceneStoreLoadForTest().txStarts;
    portOf(main).load(...returned); await ticks();
    expect(main.store.sceneStoreLoadForTest().txStarts).toBe(version);
  });

  it("통째 창만 닫으면 씬 창은 남고 메인은 잠금·확정·재읽기 뒤 점선 목록을 이어받는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main);
    let finish!: (ok: boolean) => void;
    const read = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    enter(main); main.popup.setCanvasReturnRead(read); whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    expect(main.popup.isCanvasFloating()).toBe(true); expect(child.closed).toBe(false);
    expect(main.popup.getSceneWindows()[0].context).toEqual(child.popup.currentSceneWindow());
    expect(read).toHaveBeenCalledOnce(); finish(true); await ticks();
    expect(main.popup.isCanvasFloating()).toBe(false); expect(main.popup.ownsScene(target("a"))).toBe(false); expect(main.popup.ownsScene(target("b"))).toBe(true);
    // 자식의 opener를 바꾸지 않고 현재 담당자의 ready를 확인한다.
    expect(await portOf(main).ready(child.popup.currentSceneWindow()!)).toBe(true);
  });

  it.each([false, true])("F5 틈에 메인이 ready를 받고 늦은 새 문서도 인수 뒤 편집한다: 참조 유실 %s", async loseReference => {
    const original = await realm(); await original.popup.claimSceneWriter(); const { child } = await childFor(original, "a");
    const whole = await wholeFor(original);
    let main = original;
    if (loseReference) {
      original.closed = true; for (const [name, owner] of locks) if (owner === original) locks.delete(name); pump();
      main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver();
      Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    }
    whole.surface.close();
    Object.defineProperty(whole.surface, "closed", { configurable: true, get: () => false }); // 같은 WindowProxy는 새 문서를 기다리는 동안에도 살아 있다.
    await deliver(); enter(main); expect(main.popup.isSceneCoordinator()).toBe(true);
    // 새 자식 문서는 opener를 바꾸지 않고 채널로 임시 담당자에게 준비를 확인한다.
    child.surface.close(); await deliver();
    const nextChild = await realm(child.surface.name, child.surface.location.href, child.session);
    const ready = nextChild.popup.claimSceneWindow(); await ticks(); await deliver(); enter(main); expect(await ready).toBe(true);
    await vi.advanceTimersByTimeAsync(900);
    if (!loseReference) { expect(main.popup.isCanvasFloating()).toBe(true); expect(main.popup.ownsScene(target("b"))).toBe(false); }
    const nextWhole = await realm("contenthub-canvas", "http://localhost/?embed=canvas", whole.session);
    Object.defineProperty(nextWhole.surface, "opener", { configurable: true, value: main.surface });
    expect(await nextWhole.popup.claimCanvasWindow()).toBe(true);
    let finish!: (ok: boolean) => void;
    // 반환 확정을 지연시켜 새 문서도 인수 전에는 편집하지 못함을 본다.
    main.popup.shareCanvasMemory(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const adopting = nextWhole.popup.adoptCanvasCoordinator(); await ticks(); enter(nextWhole);
    expect(nextWhole.popup.ownsScene(target("b"))).toBe(false); expect(nextWhole.popup.ownsTabList()).toBe(false);
    enter(main); finish(true); await ticks(); enter(nextWhole); expect(await adopting).toBe(true);
    expect(nextWhole.popup.getSceneWindows()[0].context).toEqual(nextChild.popup.currentSceneWindow());
    expect(nextWhole.popup.ownsScene(target("a"))).toBe(false); expect(nextWhole.popup.ownsScene(target("b"))).toBe(true);
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(false); expect(main.popup.ownsScene(target("b"))).toBe(false);
  });

  it("persisted pagehide는 저장 책임을 넘기거나 accepted를 부르지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    const accepted = vi.fn(), load = vi.fn(() => true);
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load });
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["pending"], load: () => false, accepted });
    whole.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); await deliver(); enter(main);
    expect(load).not.toHaveBeenCalled(); expect(accepted).not.toHaveBeenCalled(); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it("열기 전 확정 동안 새 떼기·붙이기를 막고 취소하면 원래 편집을 돌려준다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const finish = main.popup.beginCanvasCoordinatorHandoff();
    expect(await main.popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "unavailable" });
    expect(await main.popup.requestSceneAttach(target("a"), 1)).toBe(false);
    expect(main.popup.ownsScene(target("b"))).toBe(false);
    expect(main.popup.flushWriterInput(() => main.popup.ownsScene(target("b")))).toBe(true);
    finish(); expect(main.popup.ownsScene(target("b"))).toBe(true); expect(child.closed).toBe(false);
  });

  it("opener 참조가 없어도 채널로 인수하고 닫기 반환을 현재 프로필 주인에게 보낸다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); await deliver(); enter(whole); expect(await adoption).toBe(true);
    whole.popup.announceCanvasWindow(); await deliver(); whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    expect(main.popup.isCanvasFloating()).toBe(false); expect(main.popup.isSceneCoordinator()).toBe(true); expect(child.closed).toBe(false);
    expect(main.popup.getSceneWindows()[0].context).toEqual(child.popup.currentSceneWindow());
  });

  it("메인 부재에서도 통째 창이 살아 있으면 새 씬 문서는 그 창의 ready를 기다린다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main); main.closed = true;
    for (const [name, owner] of locks) if (owner === main) locks.delete(name); pump(); child.surface.close(); await deliver();
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    const ready = next.popup.claimSceneWindow(); await ticks(); await deliver(); enter(next); expect(await ready).toBe(true);
    expect(messages.filter(item => item.message.type === "ready-result").map(item => item.realm)).toEqual([whole]);
    expect(next.popup.ownsScene(target("a"))).toBe(true);
  });

  it("통째 창이 남은 새 프로필 메인은 발견·관측만 하고 반환을 따로 접수하지 않는다", async () => {
    const original = await realm(); await original.popup.claimSceneWriter(); const { child } = await childFor(original, "a");
    const whole = await wholeFor(original); original.closed = true;
    for (const [name, owner] of locks) if (owner === original) locks.delete(name); pump();
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver(); enter(main);
    const load = vi.fn(() => true); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load });
    expect(main.popup.isSceneCoordinator()).toBe(false); expect(main.popup.ownsScene(target("b"))).toBe(false);
    expect(portOf(main).load({ sceneWrites: ["last"] }, child.popup.currentSceneWindow()!, { account: "local", id: "observer" })).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    expect(main.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "b" ? { ...scene, cards: [{ id: "bypass", kind: "text", x: 0, y: 0 }] } : scene); return { write: true, value: null }; }, { handover: true }).ok).toBe(false);
    expect(main.store.readWorkingBucket(bucket)[1].cards).toEqual([]);
    enter(whole); expect(whole.popup.isSceneCoordinator()).toBe(true);
  });

  it("인수 중이던 빈 씬 창은 옛 열기 실패 뒤 잠금·재읽기를 확인해 회수한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const blank = await realm(); enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(blank.surface);
    let finish!: (ok: boolean) => void;
    const settled = portOf(main).settled;
    portOf(main).settled = () => new Promise<boolean>(resolve => { finish = resolve; });
    const opening = main.popup.openSceneWindow(target("a")); await ticks();
    expect(main.popup.getSceneWindows()[0].phase).toBe("preparing");
    const whole = await wholeFor(main);
    expect(whole.popup.getSceneWindows()[0].phase).toBe("returning"); expect(whole.popup.ownsScene(target("a"))).toBe(false);
    enter(main); finish(false); await ticks(); expect(await opening).toEqual({ ok: false, reason: "save" }); expect(blank.closed).toBe(true);
    portOf(main).settled = settled;
    enter(whole); await vi.advanceTimersByTimeAsync(350); expect(whole.popup.ownsScene(target("a"))).toBe(true);
  });

  it("조정 교체는 비활성 씬의 대기 메모리도 옮기고 늦게 등록된 칸에 한 번만 전달한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const drafts = new Map([["a", "pending-a"], ["b", "pending-b"]]);
    main.popup.registerCanvasMemory("drafts", { save: () => null, load: () => {}, saveCoordinator: () => [...drafts], acceptedCoordinator: () => drafts.clear() });
    const whole = await wholeFor(main), load = vi.fn();
    expect(drafts.size).toBe(0);
    expect((portOf(whole).save().__sceneCoordinator as { parts: Record<string, unknown> }).parts.drafts).toEqual([["a", "pending-a"], ["b", "pending-b"]]);
    whole.popup.registerCanvasMemory("drafts", { save: () => null, load: () => {}, loadCoordinator: load });
    expect(load).toHaveBeenCalledExactlyOnceWith([["a", "pending-a"], ["b", "pending-b"]]);
    whole.popup.registerCanvasMemory("drafts", { save: () => null, load: () => {}, loadCoordinator: load });
    expect(load).toHaveBeenCalledOnce();
  });

  it("씬별 반환 뒤 통째 반환의 낡은 Undo가 최신 씬 기록을 덮지 않고 인수 때 편집 횟수를 기준으로 삼는다", async () => {
    const history = (id: string) => ({ undo: [{ cards: [], edges: [], groups: [] }], redo: [], lastCommit: { cards: [{ id, kind: "text" as const, x: 0, y: 0 }], edges: [], groups: [] } });
    const main = await realm(); await main.popup.claimSceneWriter(); const undo = await import("../src/lib/sceneUndoStore");
    undo.noteLocalSceneEdit("a"); undo.saveSceneHistory("a", history("before"));
    const { child } = await childFor(main, "a"), context = child.popup.currentSceneWindow()!;
    const whole = await wholeFor(main); const wholeUndo = await import("../src/lib/sceneUndoStore");
    enter(main); expect(portOf(main).load({ sceneHistories: { account: "local", handoffId: context.handoffId, entries: [["a", history("newest")]] } }, context, { account: "local", id: "history-return" })).toEqual([]);
    enter(whole); expect(wholeUndo.takeSceneHistory("a", history("newest").lastCommit)?.lastCommit.cards[0].id).toBe("newest");
    // 통째 내보내기 칸을 낡은 것으로 만들어도 씬별 접수 기록을 나중에 다시 적용한다.
    whole.popup.registerCanvasMemory("sceneHistories", { save: () => ({ account: "local", handoffId: whole.popup.canvasHandoffId(), entries: [["a", history("stale-whole")]] }), load: () => {} });
    whole.surface.close(); enter(main);
    expect(undo.takeSceneHistory("a", history("newest").lastCommit)?.lastCommit.cards[0].id).toBe("newest");
  });

  it("새 메인의 미처리 언로드 일지가 있으면 통째 인수를 열지 않고 닫힘 재검증 뒤 기존 계약으로 복구한다", async () => {
    sharedIndexedDB(); vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" }] as unknown as PerformanceEntry[]);
    const old = await realm(); await old.popup.claimSceneWriter(); const oldBoot = await import("../src/lib/sceneBoot");
    const { child } = await childFor(old, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(20000); old.store.delaySceneStoreWritesForTest(20000);
    child.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "journal-return", kind: "text", x: 0, y: 0 }] } : scene); return { write: true, value: null }; });
    child.surface.close(); enter(old); oldBoot.saveSceneUnloadJournal();
    expect(old.session.getItem("mvhub.sceneUnloadJournal")).not.toBeNull();
    old.surface.close(); old.store.resetSceneStoreForTest();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const main = await realm("", "http://localhost/", old.session); await main.popup.claimSceneWriter(); await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows();
    const boot = await import("../src/lib/sceneBoot"); await boot.recoverSceneUnloadJournal();
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    main.popup.setSceneWriterRead(async () => { if (!await main.store.refreshSceneStore()) return false; await boot.recoverSceneUnloadJournal(); return true; });
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    enter(whole); const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole);
    expect(await adoption).toBe(false); expect(whole.popup.ownsScene(target("a"))).toBe(false);
    whole.popup.announceCanvasWindow(); whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(1000);
    expect(main.popup.isCanvasFloating()).toBe(false);
    expect(main.session.getItem("mvhub.sceneUnloadJournal")).toBeNull();
    expect(main.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("journal-return");
  });

  it("인수 뒤 재읽기가 실패하면 편집을 열지 않고 이미 맡은 반환은 닫기 인계로 보존한다", async () => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    const { child } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); await import("../src/lib/sceneBoot");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true); whole.popup.setCanvasReturnRead(async () => false);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole); expect(await adoption).toBe(false);
    expect(whole.popup.ownsScene(target("b"))).toBe(false); expect(whole.popup.ownsTabList()).toBe(false);
    whole.popup.announceCanvasWindow(); whole.store.delaySceneStoreWritesForTest(1000); child.store.delaySceneStoreWritesForTest(20000);
    enter(child); child.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "failed-boot-return", kind: "text", x: 0, y: 0 }] } : scene); return { write: true, value: null }; });
    child.surface.close(); whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(1500);
    expect(main.popup.isCanvasFloating()).toBe(false); expect(main.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("failed-boot-return");
    expect(main.store.sceneStoreConflicts()).toHaveLength(0);
  });

  it("새 통째 문서의 요청이 옛 문서의 채널 반환보다 앞서도 책임 도착을 기다려 인수한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main); Object.defineProperty(whole.surface, "opener", { configurable: true, value: null });
    whole.surface.close(); Object.defineProperty(whole.surface, "closed", { configurable: true, get: () => false });
    const next = await realm("contenthub-canvas", "http://localhost/?embed=canvas", whole.session);
    Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface }); expect(await next.popup.claimCanvasWindow()).toBe(true);
    let done: boolean | undefined; const adoption = next.popup.adoptCanvasCoordinator().then(ok => { done = ok; return ok; });
    await ticks(); expect(done).toBeUndefined(); enter(next); expect(next.popup.ownsTabList()).toBe(false);
    await deliver(); enter(main); await vi.advanceTimersByTimeAsync(30); await ticks(); enter(next); expect(await adoption).toBe(true);
    expect(next.popup.getSceneWindows()[0].context).toEqual(child.popup.currentSceneWindow());
    expect(child.closed).toBe(false); enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it("F5 임시 조정 창은 붙이기 준비·닫힘·재읽기를 받으면서 일반 편집은 멈춘다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    whole.surface.close(); Object.defineProperty(whole.surface, "closed", { configurable: true, get: () => false }); await deliver(); enter(main);
    const attaching = main.popup.requestSceneAttach(target("a")); await ticks(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    expect(await attaching).toBe(true); expect(child.closed).toBe(true);
    expect(main.popup.getSceneWindows()).toHaveLength(0); expect(main.popup.ownsScene(target("a"))).toBe(false); expect(main.popup.ownsTabList()).toBe(false);
    const next = await realm("contenthub-canvas", "http://localhost/?embed=canvas", whole.session);
    Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface }); expect(await next.popup.claimCanvasWindow()).toBe(true);
    const adoption = next.popup.adoptCanvasCoordinator(); await ticks(); enter(next); expect(await adoption).toBe(true);
    expect(next.popup.ownsScene(target("a"))).toBe(true);
  });

  it("통째 문서의 pendingReady를 넘긴 뒤 옛 문서의 끝나지 않은 약속 대신 메인의 채널 응답으로 부팅한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    let finish!: (ok: boolean) => void;
    portOf(whole).settled = () => new Promise<boolean>(resolve => { finish = resolve; });
    child.surface.close(); await deliver();
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface });
    const ready = next.popup.claimSceneWindow(); await ticks();
    whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(3100); await deliver(); enter(next);
    expect(await ready).toBe(true);
    enter(main); expect(main.popup.acceptsSceneHandover(next.popup.currentSceneWindow()!)).toBe(true);
    finish(true); await ticks(); await deliver(); enter(main);
    expect(main.popup.acceptsSceneHandover(next.popup.currentSceneWindow()!)).toBe(true);
    expect(main.popup.acceptsSceneHandover(child.popup.currentSceneWindow()!)).toBe(false);
  });

  it("관측 메인에 늦게 온 옛 통째 응답은 승격 뒤 현재 창의 반환을 거절하게 만들지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const oldWhole = await wholeFor(main);
    const observer = await realm(); const waiting = observer.popup.claimSceneWriter(); await vi.advanceTimersByTimeAsync(501); await waiting;
    await observer.popup.findFloatingCanvas(); await observer.popup.findSceneWindows(); await deliver();
    const oldNotice = messages.find(item => item.realm === oldWhole && item.message.type === "observe")!.message;
    oldWhole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    const current = await wholeFor(main);
    for (const recipient of channels.filter(item => item.realm === observer && item.name === "mvhub-canvas-coordinator")) deliveries.push({ recipient, message: oldNotice });
    await deliver(); main.surface.close(); enter(observer); await ticks(); await deliver(); enter(observer);
    expect(observer.popup.hasProfileSceneWriter()).toBe(true);
    const load = vi.fn(() => true);
    observer.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load });
    enter(current); current.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["last-current"], load: () => false });
    current.surface.close(); await deliver(); enter(observer); await vi.advanceTimersByTimeAsync(350);
    expect(load).toHaveBeenCalledExactlyOnceWith(["last-current"], undefined);
  });

  it("미확정 쓰기가 없는 반환도 같은 식별자로 온 화면 메모리를 중복 적용하지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const load = vi.fn(); main.popup.registerCanvasMemory("plain", { save: () => null, load });
    main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: () => false });
    const context = child.popup.currentSceneWindow()!, memory = { sceneWrites: [], plain: "once" }, info = { account: "local", id: "empty-return" };
    expect(portOf(main).load(memory, context, info)).toEqual([]); expect(portOf(main).load(memory, context, info)).toEqual([]);
    expect(load).toHaveBeenCalledExactlyOnceWith("once", context);
  });

  it("조정 문서를 찾기 전에 보낸 ready도 인수 완료 알림 뒤 같은 요청으로 다시 확인한다", async () => {
    const old = await realm(); await old.popup.claimSceneWriter(); const { child } = await childFor(old, "a"); old.surface.close();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver();
    child.surface.close(); await deliver();
    const next = await realm(child.surface.name, child.surface.location.href, child.session);
    let done: boolean | undefined; const ready = next.popup.claimSceneWindow().then(ok => { done = ok; return ok; });
    await ticks(); await deliver(); expect(done).toBeUndefined();
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    enter(whole); const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole); expect(await adoption).toBe(true);
    await deliver(); enter(next); expect(done).toBe(true); expect(await ready).toBe(true);
    const requests = messages.filter(item => item.realm === next && item.message.type === "ready").map(item => (item.message as { request: string }).request);
    expect(requests).toHaveLength(2); expect(new Set(requests).size).toBe(1);
  });
});

