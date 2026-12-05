// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SceneWindowContext } from "../src/lib/popupWindows";

const network = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/http", async original => ({ ...await original<typeof import("../src/lib/http")>(), jsonFetch: network }));

type Popup = typeof import("../src/lib/popupWindows");
type Realm = { surface: Window; session: Storage; popup: Popup; store: typeof import("../src/lib/sceneStore"); writer: typeof import("../src/lib/sceneWriter"); notebook: typeof import("../src/lib/sceneNotebook"); features: typeof import("../src/lib/hubFeatures"); queryFails: boolean; queryWait?: Promise<void>; closed: boolean };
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
    query: async () => { if (realm.queryWait) await realm.queryWait; if (realm.queryFails) throw new Error("query denied"); return { held: [...locks].map(([name, owner]) => ({ name, clientId: String(realms.indexOf(owner)) })), pending: [] }; },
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
    name, document: { title: name || "main" }, HTMLIFrameElement, opener: null, sessionStorage: session,
    get closed() { return value.closed; },
    close: () => {
      const previous = active; enter(value);
      events.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })); value.closed = true;
      for (const [key, owner] of locks) if (owner === value) locks.delete(key);
      enter(previous); pump();
    },
    focus: vi.fn(), open: vi.fn(), screen: { availWidth: 1920, availHeight: 1080 },
    location: { get origin() { return address.origin; }, get search() { return address.search; }, get href() { return address.href; }, set href(href: string) { address = new URL(href, address); } },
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
async function childFor(main: Realm, id: string, announceOpen = true) {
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
  if (announceOpen) await deliver();
  enter(main);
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
  freezeWriter: (request: string, deadline: number) => Promise<unknown>;
  prepare: (context: SceneWindowContext | undefined, request: string, deadline: number) => Promise<boolean>;
  cancel: (request: string) => void;
  save: () => Record<string, unknown>;
  load: (memory: Record<string, unknown>, context?: SceneWindowContext, info?: { id: string; account: string }) => string[];
  settled: (context?: SceneWindowContext) => Promise<boolean>;
  ready: (context: SceneWindowContext) => Promise<boolean>;
  takeCoordinator: (identity: { account: string; documentId: string }, child?: Window, deadline?: number) => Promise<unknown>;
};
const portOf = (value: Realm) => (value.surface as unknown as { __mvhubCanvasMemory: Port }).__mvhubCanvasMemory;
async function ticks() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
async function drive(value: Realm, ms = 600) {
  for (let elapsed = 0; elapsed < ms; elapsed += 20) { enter(value); await vi.advanceTimersByTimeAsync(20); await deliver(); }
  enter(value);
}
function crash(value: Realm) {
  value.closed = true;
  for (const [name, owner] of locks) if (owner === value) locks.delete(name);
  pump();
}
function claimHarness(value: Realm) {
  let account = "local", boot = "boot", writer = false;
  const claims: number[] = [];
  const settle = vi.fn(async () => false);
  const client = new value.writer.SceneWriterClient({
    account: () => account, eligible: () => true,
    send: async (_account, body) => {
      if (body.action === "claim") { writer = true; claims.push(Date.now()); }
      if (body.action === "release") writer = false;
      return { boot_id: boot, account_epoch: 1, token: writer ? "token" : undefined,
        writer: writer ? { browser_id: "browser", tab_id: "tab", generation: boot, expires_in_ms: 90000 } : null, handoff: null };
    },
    settle, sync: async () => ({ status: "ready", changed: false }), generation: () => {}, lost: () => {}, changed: () => {},
    notice: () => {}, names: () => "", localCount: () => 0,
  }, "browser", "tab");
  client.configure(true);
  return { client, settle, claims, account: () => { account = "other"; client.configure(true); }, restart: () => { boot += "-next"; writer = false; } };
}
async function hubFor(main: Realm) {
  vi.spyOn(main.notebook, "syncSceneNotebook").mockResolvedValue({ status: "ready", changed: false });
  let generation = "new", boot = "boot", writer = false;
  network.mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    if (body.action === "claim") writer = true;
    if (body.action === "release") writer = false;
    return { boot_id: boot, account_epoch: 1, token: writer ? "token" : undefined,
      writer: writer ? { browser_id: "browser", tab_id: "tab", generation, expires_in_ms: 90000 } : null, handoff: null };
  });
  main.features.setHubFeatures(["scene_writer_confirm_v1"]); main.writer.startSceneWriter();
  return { restart: () => { boot = "restart"; generation = "new-again"; writer = false; } };
}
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
// open 방송 전에는 통째 창만 아는 자식도 실제 열기 입구를 거친다.
async function spawnedByWhole(whole: Realm, sceneId: string) {
  return (await childFor(whole, sceneId, false)).child;
}

describe("페이지 열기 요청", () => {
  it.each([true, false])("등록된 씬 창 요청에 성공 또는 거절을 답하고 고정 대상은 유지한다(%s)", async allowed => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const { child } = await childFor(main, "a");
    enter(main); const open = vi.fn(() => allowed), stop = main.popup.onPageOpenRequest(open);
    enter(child); const context = child.popup.currentSceneWindow(); const pending = child.popup.requestPageOpen("b");
    await deliver();
    expect(await pending).toBe(allowed ? "opened" : "rejected");
    expect(open).toHaveBeenCalledWith("b", "a");
    enter(child); expect(child.popup.currentSceneWindow()).toEqual(context);
    stop();
  });
  it("기한이 지난 요청은 열지 않고 요청 창은 시간 초과로 끝난다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const { child } = await childFor(main, "a");
    enter(main); const open = vi.fn(() => true), stop = main.popup.onPageOpenRequest(open);
    enter(child); const pending = child.popup.requestPageOpen("b");
    await vi.advanceTimersByTimeAsync(5001);
    expect(await pending).toBe("timeout"); await deliver();
    expect(open).not.toHaveBeenCalled(); stop();
  });
});

describe("통째 창 조정 역할과 단일 반환", () => {
  it.each(["direct", "channel"])("L1 마지막 조회 뒤 요청 마감이 지나면 포기한 문서에 인수를 넘기지 않는다: %s", async route => {
    const main = await realm(); await main.popup.claimSceneWriter();
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    if (route === "direct") Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await drive(whole, 12_000); expect(await adoption).toBe(false);
    finish(); await ticks(); await deliver(); enter(main);
    expect(main.popup.isSceneCoordinator()).toBe(true); expect(main.popup.isCanvasFloating()).toBe(false);
    enter(whole); expect(whole.popup.ownsTabList()).toBe(false);
  });

  it.each(["direct", "channel"])("L1 마지막 조회 중 끝난 문서에는 인수를 넘기지 않는다: %s", async route => {
    const main = await realm(); await main.popup.claimSceneWriter(); const take = vi.spyOn(portOf(main), "takeCoordinator");
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    if (route === "direct") Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); await deliver();
    const identity = route === "direct" ? take.mock.calls[0][0]
      : (messages.find(item => item.realm === whole && item.message.type === "take")!.message as unknown as { identity: { account: string; documentId: string } }).identity;
    for (const recipient of channels.filter(item => item.realm === main && item.name === "mvhub-canvas-coordinator")) deliveries.push({ recipient,
      message: { type: "return", identity, memory: {}, info: { id: "ended-before-grant", account: "local", coordinator: identity } } });
    await deliver(); finish(); await ticks(); await deliver(); enter(main);
    expect(main.popup.isSceneCoordinator()).toBe(true);
    await drive(whole, 12_000); expect(await adoption).toBe(false); expect(whole.popup.ownsTabList()).toBe(false);
  });

  it("L1 마지막 조회 뒤 닫힌 창에는 잠금 조회가 살아 있는 창을 보고해도 넘기지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface }); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks();
    whole.closed = true; // 닫히기 전 잠금 조회 응답이 뒤늦게 도착하는 순서.
    finish(); await ticks(); enter(main); expect(main.popup.isSceneCoordinator()).toBe(true);
    await drive(whole, 12_000); expect(await adoption).toBe(false);
  });

  it.each(["direct", "channel"])("L1 응답 전달 여유에 들어오면 마감 전에라도 인수를 확정하지 않는다: %s", async route => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const begin = vi.fn(); main.popup.registerCanvasMemory("baseline", { save: () => null, load: () => {}, begin });
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    if (route === "direct") Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await drive(whole, 11_800);
    finish(); await ticks(); await deliver();
    expect(begin).not.toHaveBeenCalled();
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(true);
    await drive(whole, 200); expect(await adoption).toBe(false); expect(whole.popup.ownsTabList()).toBe(false);
  });

  it("L1 begin 뒤 동기 처리 중 마감이 지나도 인수 기준만 바꾼 채 거절하지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const deadline = Date.now() + 1000;
    const begin = vi.fn(() => vi.setSystemTime(deadline));
    enter(main); main.popup.registerCanvasMemory("baseline", { save: () => null, load: () => {}, begin });
    expect(await portOf(main).takeCoordinator({ account: "local", documentId: "begin-before-deadline" }, whole.surface, deadline)).toBeTruthy();
    expect(begin).toHaveBeenCalledOnce(); enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it("L1 이미 받은 정상 인수는 이어지는 검사에서 시계가 마감을 지나도 버리지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const take = portOf(main).takeCoordinator;
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface }); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const deadline = Date.now() + 12_000;
    vi.spyOn(portOf(main), "takeCoordinator").mockImplementation(async (...args) => { const transfer = await take(...args); vi.setSystemTime(deadline); return transfer; });
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole);
    expect(await adoption).toBe(true); expect(whole.popup.isSceneCoordinator()).toBe(true);
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it("L1 마감 없는 옛 직접 요청은 마지막 조회가 길어져도 기존대로 받는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const transfer = portOf(main).takeCoordinator({ account: "local", documentId: "legacy" }, whole.surface); await ticks();
    await vi.advanceTimersByTimeAsync(13_000); finish(); await ticks(); expect(await transfer).toBeTruthy();
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it("L1 잘못된 타입의 요청 마감은 산술 전에 거절하고 조정 역할을 유지한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    expect(await portOf(main).takeCoordinator({ account: "local", documentId: "invalid-deadline" }, whole.surface, 1000n as unknown as number)).toBeNull();
    enter(main); expect(main.popup.isSceneCoordinator()).toBe(true);
  });

  it.each([false, true])("L2 확정 알림과 자료가 짝지어지면 필터 집합에서도 지운다: 알림 먼저 %s", async confirmationFirst => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows(); const whole = await wholeFor(main);
    const { child } = await childFor(whole, "a"); const additions = vi.spyOn(Set.prototype, "add");
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: () => true });
    enter(child); child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["paired"], load: () => false });
    vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); }); child.surface.close();
    const held = confirmationFirst ? deliveries.splice(0).filter(item => {
      if (item.recipient.realm === main && (item.message as { type?: string }).type === "memory") return true;
      deliveries.push(item); return false;
    }) : [];
    await deliver(); enter(whole); expect(await portOf(whole).settled()).toBe(true); await deliver();
    const notice = messages.find(item => item.realm === whole && item.message.type === "confirmed")!.message as unknown as { ids: string[] };
    const key = JSON.stringify(["local", notice.ids[0]]);
    const filter = additions.mock.contexts[additions.mock.calls.findIndex(([value]) => value === key)] as Set<string>;
    expect(filter).toBeDefined();
    if (confirmationFirst) { expect(filter.size).toBe(1); deliveries.push(...held); await deliver(); }
    expect(filter.size).toBe(0);
  });

  it.each(["return", "crash", "observe"])("L2 통째 조정 문서가 끝나거나 바뀌면 짝 없는 확정 ID도 비운다: %s", async ending => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    let observer: Realm | undefined;
    if (ending === "observe") {
      observer = await realm(); const waiting = observer.popup.claimSceneWriter(); await vi.advanceTimersByTimeAsync(501); await waiting;
      await observer.popup.findFloatingCanvas(); await observer.popup.findSceneWindows(); await deliver();
    }
    const additions = vi.spyOn(Set.prototype, "add"), id = "unpaired-confirmed";
    const identity = (messages.find(item => item.realm === whole && item.message.type === "observe")!.message as unknown as { identity: unknown }).identity;
    for (const recipient of channels.filter(item => (item.realm === main || item.realm === observer) && item.name === "mvhub-canvas-coordinator")) deliveries.push({ recipient,
      message: { type: "confirmed", identity, ids: [id] } });
    await deliver(); const key = JSON.stringify(["local", id]);
    const filters = [...new Set(additions.mock.contexts.filter((_, at) => additions.mock.calls[at][0] === key))] as Set<string>[];
    expect(filters).toHaveLength(observer ? 2 : 1); filters.forEach(filter => expect(filter.size).toBe(1));
    enter(main); await main.popup.findFloatingCanvas(); await deliver(); filters.forEach(filter => expect(filter.has(key)).toBe(true));
    if (observer) {
      whole.surface.close(); await deliver();
      const next = await wholeFor(main); await deliver();
      enter(next); expect(next.popup.isSceneCoordinator()).toBe(true);
      filters.forEach(filter => expect(filter.has(key)).toBe(false));
    } else { if (ending === "crash") crash(whole); else whole.surface.close(); await drive(main, 500); }
    if (!observer) filters.forEach(filter => expect(filter.size).toBe(0));
  });

  it("L2 되찾기는 미확정 큐를 처리한 뒤 확정 ID 집합을 비운다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows(); const whole = await wholeFor(main);
    const { child } = await childFor(whole, "a"), additions = vi.spyOn(Set.prototype, "add");
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: () => true });
    vi.spyOn(whole.store, "settleSceneWrites").mockResolvedValue(false);
    enter(child); child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["pending"], load: () => false });
    vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); }); child.surface.close(); await deliver();
    const id = "confirmed-before-reclaim", key = JSON.stringify(["local", id]);
    const identity = (messages.find(item => item.realm === whole && item.message.type === "observe")!.message as unknown as { identity: unknown }).identity;
    for (const recipient of channels.filter(item => item.realm === main && item.name === "mvhub-canvas-coordinator")) deliveries.push({ recipient,
      message: { type: "confirmed", identity, ids: [id] } });
    await deliver(); const filter = additions.mock.contexts[additions.mock.calls.findIndex(([value]) => value === key)] as Set<string>;
    expect(filter.has(key)).toBe(true);
    const retainedDuringLoad: boolean[] = [];
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: () => { retainedDuringLoad.push(filter.has(key)); return true; } });
    crash(whole); await drive(main, 500);
    expect(retainedDuringLoad).toEqual([true]); expect(filter.size).toBe(0); expect(main.popup.isSceneCoordinator()).toBe(true);
  });

  it.each(["same", "undefined", "different", "missing", "runs", "without-context"])("L3 낡은 씬 반환은 저장본과 같은 내용일 때만 사본을 생략한다: %s", async variant => {
    const main = await realm(); await main.popup.claimSceneWriter(); const data = await import("../src/lib/scenes");
    const { child } = await childFor(main, "a"); child.surface.close(); await drive(main, 400); enter(main);
    const original = { ...baseScenes[0], cards: [{ id: "text", kind: "text" as const, x: 0, y: 0, text: "same" }] };
    expect(main.store.applySceneOp(all => { all[bucket] = [original, baseScenes[1]]; return { write: true, value: null }; }).ok).toBe(true);
    expect(await main.store.settleSceneWrites(3000)).toBe(true);
    const incoming = structuredClone(original);
    if (variant === "undefined") Object.assign(incoming, { camera: undefined }, { cards: [{ ...incoming.cards[0], w: undefined }] });
    if (variant === "different") incoming.cards[0].text = "different";
    if (variant === "runs") Object.assign(incoming.cards[0], { comfyCfg: { runId: 42 } });
    if (variant === "missing") { main.store.applySceneOp(all => { all[bucket] = [baseScenes[1]]; return { write: true, value: null }; }); await main.store.settleSceneWrites(3000); }
    expect(data.adoptCanvasSceneWrites([{ bucket, changed: [incoming], created: [], removed: [], order: null, preserve: true }],
      variant === "without-context" ? undefined : child.popup.currentSceneWindow()!)).toBe(true);
    expect(await main.store.settleSceneWrites(3000)).toBe(true);
    const saved = main.store.readConfirmedBucket(bucket), copies = saved.filter(scene => scene.localNotebookCopy === "stale_handover");
    expect(copies).toHaveLength(variant === "same" || variant === "undefined" ? 0 : 1);
    if (variant !== "missing") expect(saved.find(scene => scene.id === "a")).toEqual(original);
    if (variant === "different") expect(copies[0].cards[0].text).toBe("different");
    if (variant === "runs") expect(copies[0].backupForkOf?.comfyLegacyRuns).toEqual({ text: 42 });
  });

  it("L3 확정 알림을 잃고 통째 창이 끝나도 이미 저장된 씬 반환의 사본을 더 만들지 않는다", async () => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot"); await main.popup.findSceneWindows();
    const whole = await wholeFor(main); enter(whole); await import("../src/lib/sceneBoot");
    const sender = channels.find(item => item.realm === whole && item.name === "mvhub-canvas-coordinator")! as unknown as { postMessage: (message: { type?: string }) => void };
    const post = sender.postMessage.bind(sender); vi.spyOn(sender, "postMessage").mockImplementation(message => { if (message.type !== "confirmed") post(message); });
    const { child } = await childFor(whole, "a"); enter(child); await import("../src/lib/sceneBoot"); child.store.delaySceneStoreWritesForTest(20_000);
    expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "confirmed-return", kind: "text", x: 0, y: 0 }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); }); child.surface.close(); await drive(whole, 500);
    expect(whole.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("confirmed-return");
    crash(whole); await drive(main, 1500); expect(await main.store.settleSceneWrites(3000)).toBe(true);
    expect(main.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(main.store.readConfirmedBucket(bucket)[0].cards[0].id).toBe("confirmed-return");
  });

  it.each(["direct", "channel"])("명시적 인수 거절 뒤 같은 마감 안에서 다시 받아 창을 유지한다: %s", async route => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const take = vi.spyOn(portOf(main), "takeCoordinator").mockResolvedValueOnce(null);
    const canTransfer = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    if (route === "channel") main.popup.registerCanvasMemory("gate", { save: () => null, load: () => {}, canTransferCoordinator: canTransfer });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    if (route === "direct") Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); await drive(whole, 500);
    expect(await adoption).toBe(true); expect(route === "direct" ? take : canTransfer).toHaveBeenCalledTimes(2); expect(whole.closed).toBe(false);
    expect(whole.popup.isSceneCoordinator()).toBe(true); enter(main); expect(main.popup.isSceneCoordinator()).toBe(false);
  });

  it.each(["direct", "channel"])("인수를 계속 거절해도 첫 요청의 12초 마감은 늘리지 않는다: %s", async route => {
    const main = await realm(); await main.popup.claimSceneWriter(); const take = vi.spyOn(portOf(main), "takeCoordinator").mockResolvedValue(null);
    const canTransfer = vi.fn(() => false);
    if (route === "channel") main.popup.registerCanvasMemory("gate", { save: () => null, load: () => {}, canTransferCoordinator: canTransfer });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    if (route === "direct") Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true);
    let done: boolean | undefined; void whole.popup.adoptCanvasCoordinator().then(ok => { done = ok; if (!ok) whole.surface.close(); });
    await drive(whole, 12_000); expect(done).toBe(false); expect(whole.closed).toBe(true);
    expect((route === "direct" ? take : canTransfer).mock.calls.length).toBeGreaterThan(1); enter(main); expect(main.popup.isSceneCoordinator()).toBe(true);
  });

  it("채널 무응답은 재요청하지 않고 시간 초과 뒤 늦은 grant도 편집을 열지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const sender = channels.find(item => item.realm === main && item.name === "mvhub-canvas-coordinator")! as unknown as { postMessage: (message: { type?: string }) => void };
    const post = sender.postMessage.bind(sender), late: Array<{ type?: string }> = [];
    const blocked = vi.spyOn(sender, "postMessage").mockImplementation(message => { if (message.type === "grant") late.push(message); else post(message); });
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await drive(whole, 12_000);
    expect(await adoption).toBe(false); expect(messages.filter(item => item.realm === whole && item.message.type === "take")).toHaveLength(1);
    expect(late).toHaveLength(1); blocked.mockRestore(); late.forEach(post); await deliver(); enter(whole);
    expect(whole.popup.isSceneCoordinator()).toBe(false); expect(whole.popup.ownsTabList()).toBe(false);
    whole.surface.close(); await drive(main, 500); expect(main.popup.isSceneCoordinator()).toBe(true);
  });

  it.each(["account", "leaving"])("인수 재시도 중 %s가 바뀌면 이전 요청을 계속하지 않는다", async change => {
    const main = await realm(); await main.popup.claimSceneWriter(); const take = vi.spyOn(portOf(main), "takeCoordinator").mockResolvedValue(null);
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface }); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole);
    if (change === "account") (await import("../src/lib/accountScope")).setAccountScope("other");
    else whole.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
    await drive(whole, 500); expect(await adoption).toBe(false); expect(take).toHaveBeenCalledOnce();
  });

  it.each([false, true])("통째 창이 확정한 여러 반환은 메인 큐에 남아 강제 종료 뒤 다시 접수되지 않는다: 알림 먼저 %s", async confirmationFirst => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows(); const whole = await wholeFor(main);
    const mainLoad = vi.fn(() => true), wholeLoad = vi.fn(() => true);
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: mainLoad });
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: wholeLoad });
    for (const id of ["a", "b"]) {
      const { child } = await childFor(whole, id); enter(child);
      child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => [id], load: () => false });
      vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); }); child.surface.close();
      const heldBack = confirmationFirst ? deliveries.splice(0).filter(item => {
        if (item.recipient.realm === main && (item.message as { type?: string }).type === "memory") return true;
        deliveries.push(item); return false;
      }) : [];
      await drive(whole, 400); expect(await portOf(whole).settled()).toBe(true); await deliver();
      deliveries.push(...heldBack); await deliver();
    }
    expect(wholeLoad).toHaveBeenCalledTimes(2); expect(mainLoad).not.toHaveBeenCalled();
    crash(whole); await drive(main, 500); expect(main.popup.isCanvasFloating()).toBe(false);
    expect(mainLoad).not.toHaveBeenCalled();
    const next = await wholeFor(main); next.surface.close(); await drive(main, 500); expect(mainLoad).not.toHaveBeenCalled();
  });

  it("확정되지 않은 반환은 통째 창이 반환 없이 끝나면 메인이 즉시 접수한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows(); const whole = await wholeFor(main);
    const { child } = await childFor(whole, "a"), mainLoad = vi.fn(() => true);
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: mainLoad });
    enter(whole); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load: () => true });
    vi.spyOn(whole.store, "settleSceneWrites").mockResolvedValue(false);
    enter(child); child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["unconfirmed"], load: () => false });
    vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); });
    child.surface.close(); await deliver(); expect(mainLoad).not.toHaveBeenCalled();
    crash(whole); await drive(main, 500);
    expect(mainLoad).toHaveBeenCalledExactlyOnceWith(["unconfirmed"], child.popup.currentSceneWindow());
    expect(main.popup.isCanvasFloating()).toBe(false);
  });

  it("식별자가 없는 보류 메모리는 확정 알림으로 버리지 않고 메인 복귀 때 받는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows(); const whole = await wholeFor(main);
    const { child } = await childFor(whole, "a"), load = vi.fn(); enter(main); main.popup.registerCanvasMemory("plain", { save: () => null, load });
    for (const recipient of channels.filter(item => item.realm === main && item.name === "mvhub-canvas-scenes")) deliveries.push({ recipient,
      message: { type: "memory", context: child.popup.currentSceneWindow(), memory: { plain: "kept" } } });
    await deliver(); crash(whole); await drive(main, 500);
    expect(load).toHaveBeenCalledExactlyOnceWith("kept", child.popup.currentSceneWindow());
  });

  it("통째 창이 확정하지 못한 실제 씬 쓰기는 강제 종료 뒤 메인 저장본에 한 번 남는다", async () => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    await main.popup.findSceneWindows();
    const whole = await wholeFor(main); enter(whole); await import("../src/lib/sceneBoot");
    const { child } = await childFor(whole, "a"); enter(child); await import("../src/lib/sceneBoot");
    whole.store.failSceneStoreWritesForTest(true); child.store.delaySceneStoreWritesForTest(20_000);
    expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "pending-return", kind: "text", x: 0, y: 0 }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    vi.spyOn(portOf(whole), "load").mockImplementationOnce(() => { throw new Error("use scene channel"); });
    child.surface.close(); await deliver(); expect(whole.store.sceneStoreHasPending()).toBe(true);
    crash(whole); await drive(main, 1500);
    expect(main.popup.isCanvasFloating()).toBe(false); expect(await main.store.settleSceneWrites(3000)).toBe(true);
    expect(main.store.readConfirmedBucket(bucket).flatMap(scene => scene.cards).filter(card => card.id === "pending-return")).toHaveLength(1);
    expect(await main.store.refreshSceneStore()).toBe(true);
    expect(main.store.readConfirmedBucket(bucket).flatMap(scene => scene.cards).filter(card => card.id === "pending-return")).toHaveLength(1);
  });

  it("자동 준비 실패 간격은 두 배씩 늘고 5분에서 더 늘지 않는다", async () => {
    const value = await realm(), h = claimHarness(value); await h.client.refresh();
    for (const wait of [20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
      const before = h.claims.length; await vi.advanceTimersByTimeAsync(wait - 1); await h.client.refresh(); expect(h.claims).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1); await h.client.refresh(); expect(h.claims).toHaveLength(before + 1);
    }
  });

  it.each(["prepared", "configure"])("늘어난 자동 준비 간격은 %s 뒤 처음으로 돌아간다", async reset => {
    const value = await realm(), h = claimHarness(value); await h.client.refresh();
    for (const wait of [20_000, 40_000]) { await vi.advanceTimersByTimeAsync(wait); await h.client.refresh(); }
    if (reset === "prepared") {
      h.settle.mockResolvedValue(true); await vi.advanceTimersByTimeAsync(80_000); await h.client.refresh(); expect(h.client.view.mode).toBe("writer"); h.restart();
    } else h.account();
    h.settle.mockResolvedValue(false); await h.client.refresh(); const before = h.claims.length;
    await vi.advanceTimersByTimeAsync(19_999); await h.client.refresh(); expect(h.claims).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1); await h.client.refresh(); expect(h.claims).toHaveLength(before + 1);
  });

  it("통째 복귀 신호가 진행 중인 자동 준비 실패와 겹쳐도 긴 대기를 다시 만들지 않는다", async () => {
    const value = await realm(), h = claimHarness(value); await h.client.refresh();
    await vi.advanceTimersByTimeAsync(20_000); await h.client.refresh(); await vi.advanceTimersByTimeAsync(40_000);
    let finish!: (ok: boolean) => void; h.settle.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const preparing = h.client.refresh(); await ticks(); const before = h.claims.length;
    h.client.canvasReturned(); void h.client.refresh(); finish(false); await preparing; await ticks();
    expect(h.claims).toHaveLength(before + 1);
  });

  it("통째 창 복귀가 확정되면 긴 자동 claim 대기를 즉시 해제한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    vi.spyOn(portOf(whole), "settled").mockResolvedValue(false); enter(main); await hubFor(main); await drive(main, 1000);
    for (const wait of [40_000, 60_000]) await drive(main, wait);
    const claims = () => network.mock.calls.filter(([, init]) => JSON.parse(init.body).action === "claim").length;
    const before = claims(); expect(before).toBeGreaterThanOrEqual(3);
    let finish!: (ok: boolean) => void; main.popup.setSceneWriterRead(() => new Promise<boolean>(resolve => { finish = resolve; }));
    whole.surface.close(); await drive(main, 500); expect(claims()).toBe(before);
    finish(true); await drive(main, 200); expect(claims()).toBe(before + 1); expect(main.writer.getSceneWriterView().mode).toBe("writer");
  });
  it("opener 없는 새 메인은 발견 응답보다 빠른 자동 claim도 통째·씬 창을 유지하고 새 떼기를 연다", async () => {
    const old = await realm(); await old.popup.claimSceneWriter(); old.store.setSceneLeaseGeneration("local", "opening");
    old.session.setItem("mvhub.sceneLeaseGeneration", "opening");
    const whole = await wholeFor(old); whole.session.setItem("mvhub.sceneLeaseGeneration", "opening");
    const { child } = await childFor(whole, "a");
    for (const value of [whole, child]) { enter(value); value.features.setHubFeatures(["scene_writer_confirm_v1"]); value.writer.startSceneWriter(); }
    old.surface.close();
    const main = await realm(); expect(main.surface.opener).toBeNull(); await main.popup.claimSceneWriter();
    await Promise.all([main.popup.findFloatingCanvas(), main.popup.findSceneWindows()]);
    await hubFor(main); await ticks(); // 발견 방송은 아직 배달하지 않는다.
    await drive(main, 1000);
    expect(main.writer.getSceneWriterView().mode).toBe("writer"); expect(main.popup.isCanvasFloating()).toBe(true);
    for (const value of [whole, child]) {
      enter(value); expect(value.closed).toBe(false); expect(value.store.sceneLeaseGeneration(bucket)).toBe("new");
      expect(value.session.getItem("mvhub.sceneLeaseGeneration")).toBe("new");
      expect(value.popup.ownsScene(target(value === whole ? "b" : "a"))).toBe(true);
    }
    expect((await childFor(whole, "b")).child.closed).toBe(false);
  });

  it("자동 claim 준비 실패는 pause를 유지하고 다음 확인이 성공하면 살아 있는 창을 재개한다", async () => {
    const old = await realm(); await old.popup.claimSceneWriter(); const whole = await wholeFor(old); const { child } = await childFor(whole, "a");
    for (const value of [whole, child]) { enter(value); value.features.setHubFeatures(["scene_writer_confirm_v1"]); value.writer.startSceneWriter(); }
    old.surface.close(); const main = await realm(); await main.popup.claimSceneWriter();
    await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver(); enter(main); main.queryFails = true;
    await hubFor(main); await drive(main, 1000); expect(main.writer.getSceneWriterView().mode).toBe("away");
    enter(whole); expect(whole.popup.ownsScene(target("b"))).toBe(false);
    enter(main); main.queryFails = false; main.writer.signalSceneWriter(); await drive(main, 1000);
    expect(main.writer.getSceneWriterView().mode).toBe("away");
    await drive(main, 40_000);
    expect(main.writer.getSceneWriterView().mode).toBe("writer");
    enter(whole); expect(whole.popup.ownsScene(target("b"))).toBe(true); expect(whole.closed || child.closed).toBe(false);
  });

  it("자동 준비 재시도 중 다른 브라우저의 임대를 확인하면 자동 claim을 다시 시도하지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); main.queryFails = true;
    await hubFor(main); await drive(main, 1000); expect(main.writer.getSceneWriterView().mode).toBe("away"); main.queryFails = false;
    const claims = () => network.mock.calls.filter(([, init]) => JSON.parse(init.body).action === "claim").length;
    const before = claims();
    network.mockResolvedValue({ boot_id: "boot", account_epoch: 1,
      writer: { browser_id: "another", tab_id: "another", generation: "foreign", expires_in_ms: 90000 }, handoff: null });
    main.writer.signalSceneWriter(); await drive(main, 100);
    network.mockResolvedValue({ boot_id: "boot", account_epoch: 1, writer: null, handoff: null });
    main.writer.signalSceneWriter(); await drive(main, 21_000);
    expect(claims()).toBe(before);
  });

  it("조정 창 발견의 잠금 조회가 멈춰도 회수는 원래 한 마감 안에 실패한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); main.queryWait = new Promise<void>(() => {});
    let result: boolean | undefined;
    void main.popup.collectCanvasForWriter(4500).then(value => { result = value; });
    await drive(main, 4500); expect(result).toBe(false);
  });

  it("메인 새로 고침으로 중계 참조를 잃어도 빈 쓰기 반환의 초안·Undo·클립보드를 현재 조정 창에 보낸다", async () => {
    const old = await realm(); await old.popup.claimSceneWriter(); const { child } = await childFor(old, "a"); const whole = await wholeFor(old);
    old.surface.close(); const main = await realm(); await main.popup.claimSceneWriter();
    await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver();
    // 새로 고침은 자식이 가진 같은 WindowProxy의 문서와 포트만 교체한다.
    Object.assign(old.surface, { __mvhubCanvasMemory: portOf(main) });
    Object.defineProperty(old.surface, "closed", { configurable: true, get: () => main.closed });
    const names = ["promptView", "sceneHistories", "sceneClipboard"], received = names.map(() => vi.fn()), observed = vi.fn();
    names.forEach((name, index) => {
      enter(main); main.popup.registerCanvasMemory(name, { save: () => null, load: observed });
      enter(whole); whole.popup.registerCanvasMemory(name, { save: () => null, load: received[index] });
      enter(child); child.popup.registerCanvasMemory(name, { save: () => ({ scene: "a", name }), load: () => {} });
    });
    child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => [], load: () => false });
    child.surface.close(); await deliver();
    received.forEach((load, index) => expect(load).toHaveBeenCalledExactlyOnceWith({ scene: "a", name: names[index] }, child.popup.currentSceneWindow()));
    expect(observed).not.toHaveBeenCalled();
  });

  it("인수 마지막 잠금 조회 중 받은 반환은 기존 메인에서 확정한 뒤에만 넘겨 원본·책임을 한 번 유지한다", async () => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasFloatStart(main.store.setAsidePendingWrites);
    const { child } = await childFor(main, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(20_000); main.store.delaySceneStoreWritesForTest(1000);
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    await import("../src/lib/sceneBoot");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface }); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    let finish!: () => void; main.queryWait = new Promise<void>(resolve => { finish = resolve; });
    let adopted: boolean | undefined;
    const adoption = whole.popup.adoptCanvasCoordinator().then(ok => { adopted = ok; return ok; }); await ticks();
    enter(child); expect(child.store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "query-gap", kind: "text", x: 0, y: 0 }] } : scene);
      return { write: true, value: null };
    }).ok).toBe(true);
    child.surface.close(); expect(main.store.sceneStoreHasPending()).toBe(true);
    finish(); await ticks(); enter(whole); expect(adopted).toBeUndefined(); expect(whole.popup.ownsTabList()).toBe(false);
    enter(main); expect(main.store.sceneStoreConflicts()).toHaveLength(0); expect(main.popup.isSceneCoordinator()).toBe(true);
    await drive(whole, 3000); expect(adopted).toBe(true);
    enter(whole); expect(await adoption).toBe(true); expect(await whole.store.refreshSceneStore()).toBe(true);
    expect(whole.store.readConfirmedBucket(bucket).map(scene => scene.id)).toEqual(["a", "b"]);
    expect(whole.store.readConfirmedBucket(bucket)[0].cards.map(card => card.id)).toEqual(["query-gap"]);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0); expect(whole.store.sceneStoreConflicts()).toHaveLength(0);
  });

  it("잠금 API 없는 두 메인은 로컬 조정만 하고 허브 임대 주인·방송자로 바뀌지 않는다", async () => {
    for (let index = 0; index < 2; index++) {
      const main = await realm(); vi.stubGlobal("navigator", {}); await main.popup.claimSceneWriter();
      expect(main.popup.hasProfileSceneWriter()).toBe(false); expect(main.popup.isSceneCoordinator()).toBe(true);
      main.features.setHubFeatures(["scene_writer_confirm_v1"]); main.writer.startSceneWriter(); await ticks();
    }
    expect(network).not.toHaveBeenCalled(); expect(channels.filter(item => item.name === "mvhub-scene-lease")).toHaveLength(2);
    expect(messages.some(item => "paused" in item.message)).toBe(false);
  });

  it("bfcache 재확인이 한 번 실패해도 입력을 잠근 채 재시도하고 성공한 뒤에만 연다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    const read = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true); whole.popup.setCanvasReturnRead(read);
    whole.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    whole.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); await ticks();
    expect(read).toHaveBeenCalledOnce(); expect(whole.popup.ownsScene(target("b"))).toBe(false);
    await drive(whole, 1000); expect(read).toHaveBeenCalledTimes(2); expect(whole.popup.ownsScene(target("b"))).toBe(true);
  });

  it.each([true, false])("통째 직접 반환 실패 뒤 씬 memory가 먼저 와도 메인은 보류했다가 책임 인수 뒤 한 번 받는다: 목록 발견 %s", async known => {
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findSceneWindows();
    const whole = await wholeFor(main); const { child } = await childFor(whole, "a", known);
    const load = vi.fn(() => true), draft = vi.fn();
    enter(main); main.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => null, load });
    main.popup.registerCanvasMemory("promptView", { save: () => null, load: draft });
    vi.spyOn(portOf(main), "load").mockImplementationOnce(() => { throw new Error("direct whole return blocked"); });
    enter(child); child.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["last-scene"], load: () => false });
    child.popup.registerCanvasMemory("promptView", { save: () => "last-draft", load: () => {} });
    whole.surface.close(); child.surface.close();
    deliveries.sort((a, b) => Number((b.message as { type?: string }).type === "memory") - Number((a.message as { type?: string }).type === "memory"));
    await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    expect(load).toHaveBeenCalledExactlyOnceWith(["last-scene"], child.popup.currentSceneWindow());
    expect(draft).toHaveBeenCalledWith("last-draft", child.popup.currentSceneWindow());
    expect(main.popup.isSceneCoordinator()).toBe(true);
  });

  it("옛 통째 복귀 읽기가 끝나도 새 통째 인수 뒤에는 메인 조정 상태를 되돌리지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const old = await wholeFor(main);
    let finish!: (ok: boolean) => void; main.popup.setCanvasReturnRead(() => new Promise<boolean>(resolve => { finish = resolve; }));
    old.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350); expect(finish).toBeTypeOf("function");
    const next = await wholeFor(main); finish(true); await ticks(); enter(main);
    expect(main.popup.isSceneCoordinator()).toBe(false); expect(main.popup.isCanvasFloating()).toBe(true);
    enter(next); expect(next.popup.isSceneCoordinator()).toBe(true); expect(next.popup.ownsTabList()).toBe(true);
  });
  it("씬 창이 있어도 통째 창을 열고 인수 뒤에만 그 탭 줄과 나머지 씬을 연다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas");
    Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    enter(main); vi.mocked(main.surface.open).mockReturnValueOnce(whole.surface);
    const finish = main.popup.beginCanvasCoordinatorHandoff(); const notice = vi.fn(); main.popup.openEmbedWindow("canvas", notice); finish();
    expect(main.surface.open).toHaveBeenLastCalledWith(expect.stringContaining("?embed=canvas"), "contenthub-canvas", expect.any(String));
    expect(notice).not.toHaveBeenCalled(); expect(child.closed).toBe(false);
    enter(whole); expect(whole.popup.ownsTabList()).toBe(false); expect(await whole.popup.claimCanvasWindow()).toBe(true);
    whole.popup.announceCanvasWindow(); const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole); expect(await adoption).toBe(true);
    expect(whole.popup.getSceneWindows()[0].context).toEqual(child.popup.currentSceneWindow());
    expect(whole.popup.ownsTabList()).toBe(true); expect(whole.popup.ownsScene(target("a"))).toBe(false); expect(whole.popup.ownsScene(target("b"))).toBe(true);
    enter(main); expect(main.popup.ownsScene(target("b"))).toBe(false);
  });

  it("통째 창이 직접 빈 창을 확보해 떼고 씬 창은 다시 떼거나 통째 창을 열지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    const { child } = await childFor(whole, "a");
    expect(whole.surface.open).toHaveBeenCalledWith("about:blank", expect.stringContaining("contenthub-scene-"), expect.any(String));
    expect(main.surface.open).not.toHaveBeenCalled(); expect(child.surface.opener).toBe(whole.surface);
    enter(child); expect(await child.popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "unavailable" }); child.popup.openEmbedWindow("canvas");
    expect(child.surface.open).not.toHaveBeenCalled();
  });

  it("통째 창의 점선 탭은 넘겨받은 창을 이름으로 찾고 빈 창이면 닫은 뒤 채널로만 알린다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    enter(whole); network.mockResolvedValue({}); vi.mocked(whole.surface.open).mockReturnValueOnce(child.surface);
    const href = child.surface.location.href;
    whole.popup.bringSceneForward(target("a"));
    expect(whole.surface.open).toHaveBeenCalledExactlyOnceWith("", child.surface.name);
    expect(child.surface.location.href).toBe(href); expect(child.surface.focus).toHaveBeenCalledOnce();
    whole.popup.bringSceneForward(target("a"));
    expect(whole.surface.open).toHaveBeenCalledOnce(); expect(child.surface.focus).toHaveBeenCalledTimes(2);
    // 재인수로 참조를 잃은 새 문서에서는 이름 재획득 뒤의 채널 경로를 확인한다.
    whole.surface.close(); await deliver(); await drive(main, 350); const next = await wholeFor(main);
    const blank = { location: { href: "about:blank" }, close: vi.fn(), focus: vi.fn() };
    enter(next); vi.mocked(next.surface.open).mockReturnValueOnce(blank as unknown as Window);
    const before = messages.length; next.popup.bringSceneForward(target("a"));
    expect(blank.close).toHaveBeenCalledOnce(); expect(blank.focus).not.toHaveBeenCalled();
    expect(next.surface.open).toHaveBeenCalledExactlyOnceWith("", child.surface.name);
    expect(messages.slice(before).some(item => item.realm === next && item.message.type === "focus")).toBe(true);
    expect(child.surface.location.href).toBe(href);
  });

  it.each(["main", "whole"])("통째 탭 줄은 %s이 연 씬 창도 문맥을 확인하고 저장·재읽기 뒤 붙인다", async source => {
    sharedIndexedDB(); const main = await realm(); await main.popup.claimSceneWriter();
    const first = source === "main" ? await childFor(main, "a") : null;
    const whole = await wholeFor(main); const { child } = first ?? await childFor(whole, "a");
    const context = child.popup.currentSceneWindow()!;
    const memory = child.popup.sceneTabDragData("a");
    const data = { types: [whole.popup.SCENE_TAB_MIME], getData: () => memory } as unknown as DataTransfer;
    enter(main); expect(main.popup.readSceneTabDrag(data)).toBeNull(); enter(whole); expect(whole.popup.readSceneTabDrag(data)).toEqual(context);
    const wrong = { ...data, getData: () => JSON.stringify({ ...JSON.parse(memory), handoffId: "old" }) };
    expect(whole.popup.readSceneTabDrag(wrong)).toBeNull();
    let finish!: (ok: boolean) => void; whole.popup.setCanvasReturnRead(() => new Promise(resolve => { finish = resolve; }));
    const attach = whole.popup.requestSceneAttach(context); await drive(whole, 350);
    expect(child.closed).toBe(true); expect(whole.popup.ownsScene(target("a"))).toBe(false);
    finish(true); await drive(whole, 80); expect(await attach).toBe(true);
    expect(whole.popup.ownsScene(target("a"))).toBe(true); expect(whole.popup.getSceneWindows()).toHaveLength(0);
  });

  it("통째 창이 연 씬 창은 그 창 종료 뒤 메인의 붙이기로 닫히고 opener를 바꾸지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main); const { child } = await childFor(whole, "a");
    whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    expect(main.popup.isSceneCoordinator()).toBe(true); expect(child.surface.opener).toBe(whole.surface); expect(child.closed).toBe(false);
    const context = child.popup.currentSceneWindow()!; const memory = child.popup.sceneTabDragData("a");
    expect(main.popup.readSceneTabDrag({ types: [main.popup.SCENE_TAB_MIME], getData: () => memory } as unknown as DataTransfer)).toEqual(context);
    const attach = main.popup.requestSceneAttach(context); await drive(main, 400); expect(await attach).toBe(true);
    expect(child.closed).toBe(true); expect(main.popup.ownsScene(target("a"))).toBe(true);
  });
  it("자동 claim 준비는 통째 창과 씬 창을 닫지 않고 각 저장 큐를 확정한다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    const whole = await wholeFor(main);
    const wholeSaved = vi.spyOn(portOf(whole), "settled"), childSaved = vi.spyOn(portOf(child), "settled");
    enter(main); const collecting = main.popup.collectCanvasForWriter(4500, false); await drive(main);
    expect(await collecting).toBe(true); expect(whole.closed).toBe(false); expect(child.closed).toBe(false);
    expect(wholeSaved).toHaveBeenCalled(); expect(childSaved).toHaveBeenCalled();
    expect(main.popup.isCanvasFloating()).toBe(true); expect(main.popup.getSceneWindows()).toHaveLength(1);
  });

  it.each([false, true])("통째 창도 새 임대 세대를 저장한 뒤 재개하고 확정 실패면 멈춘다: %s", async fail => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    whole.session.setItem("mvhub.sceneLeaseGeneration", "old"); enter(whole);
    whole.features.setHubFeatures(["scene_writer_confirm_v1"]); whole.writer.startSceneWriter();
    const save = vi.spyOn(whole.store, "settleSceneWrites").mockResolvedValue(!fail);
    const sender = channels.find(item => item.realm === whole && item.name === "mvhub-scene-lease")!;
    for (const generation of ["old", "new"]) { deliveries.push({ recipient: sender, message: { account: "local", paused: generation === "old", generation } }); await deliver(); }
    enter(whole); await ticks();
    expect(save).toHaveBeenCalled(); expect(whole.store.sceneLeaseGeneration(bucket)).toBe(fail ? "old" : "new");
    expect(whole.session.getItem("mvhub.sceneLeaseGeneration")).toBe(fail ? "old" : "new");
    expect(whole.popup.ownsScene(target("b"))).toBe(!fail);
  });

  it.each(["whole", "scene"])("%s 새 세대를 sessionStorage에 기록하지 못하면 멈추고 성공 뒤 함께 재개한다", async kind => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    const value = kind === "whole" ? whole : child; enter(value); value.session.setItem("mvhub.sceneLeaseGeneration", "old");
    value.features.setHubFeatures(["scene_writer_confirm_v1"]); value.writer.startSceneWriter();
    const write = vi.spyOn(value.session, "setItem").mockImplementation(() => { throw new Error("storage blocked"); });
    const receiver = channels.find(item => item.realm === value && item.name === "mvhub-scene-lease")!;
    deliveries.push({ recipient: receiver, message: { account: "local", paused: false, generation: "new" } }); await deliver(); enter(value);
    expect(value.store.sceneLeaseGeneration(bucket)).toBe("old"); expect(value.session.getItem("mvhub.sceneLeaseGeneration")).toBe("old");
    expect(value.popup.ownsScene(target(kind === "whole" ? "b" : "a"))).toBe(false);
    write.mockRestore(); await vi.advanceTimersByTimeAsync(1000); enter(value);
    expect(value.store.sceneLeaseGeneration(bucket)).toBe("new"); expect(value.session.getItem("mvhub.sceneLeaseGeneration")).toBe("new");
    expect(value.popup.ownsScene(target(kind === "whole" ? "b" : "a"))).toBe(true);
  });

  it("새 메인의 자동 claim·재확인은 통째·씬 창을 유지하고 다음 자식까지 현재 세대를 쓴다", async () => {
    const old = await realm(); await old.popup.claimSceneWriter(); old.store.setSceneLeaseGeneration("local", "opening"); old.session.setItem("mvhub.sceneLeaseGeneration", "opening");
    const { child } = await childFor(old, "a"); const whole = await wholeFor(old); whole.session.setItem("mvhub.sceneLeaseGeneration", "opening");
    for (const value of [whole, child]) { enter(value); value.features.setHubFeatures(["scene_writer_confirm_v1"]); value.writer.startSceneWriter(); }
    old.surface.close();
    const main = await realm(); await main.popup.claimSceneWriter(); await main.popup.findFloatingCanvas(); await main.popup.findSceneWindows(); await deliver(); enter(main);
    const server = await hubFor(main); await drive(main, 800);
    for (const generation of ["new", "new-again"]) {
      expect(main.writer.getSceneWriterView().mode).toBe("writer");
      for (const value of [whole, child]) {
        enter(value); expect(value.closed).toBe(false); expect(value.store.sceneLeaseGeneration(bucket)).toBe(generation);
        expect(value.session.getItem("mvhub.sceneLeaseGeneration")).toBe(generation);
        expect(value.popup.ownsScene(target(value === whole ? "b" : "a"))).toBe(true);
      }
      if (generation === "new") { enter(main); server.restart(); main.writer.signalSceneWriter(); await drive(main, 800); }
    }
    const next = await spawnedByWhole(whole, "b"); enter(next); next.features.setHubFeatures(["scene_writer_confirm_v1"]); next.writer.startSceneWriter();
    expect(next.store.sceneLeaseGeneration(bucket)).toBe("new-again");
  });

  it("잠금 조회 실패와 문맥을 모르는 살아 있는 씬은 정상 회수가 아니다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); main.queryFails = true;
    expect(await main.popup.collectCanvasForWriter(4500)).toBe(false);
    main.queryFails = false;
    const unknown = await realm(); locks.set(`mvhub-canvas-scene:${JSON.stringify(["local", bucket, "a"])}`, unknown);
    enter(main); expect(await main.popup.collectCanvasForWriter(4500)).toBe(false);
    expect(main.popup.ownsScene(target("a"))).toBe(false);
  });

  it("bfcache 복귀는 저장본 확인이 끝날 때까지 통째 창 입력을 잠근다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    let finish!: (ok: boolean) => void;
    whole.popup.setCanvasReturnRead(() => new Promise(resolve => { finish = resolve; }));
    const accepted = vi.fn(); whole.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["not-handed"], load: () => false, accepted });
    enter(whole); whole.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    whole.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(whole.popup.ownsScene(target("b"))).toBe(false); await ticks();
    expect(accepted).not.toHaveBeenCalled(); expect(finish).toBeTypeOf("function");
    finish(true); await ticks(); enter(whole); expect(whole.popup.ownsScene(target("b"))).toBe(true);
  });

  it("회수는 통째 창의 이동을 막은 뒤 막 연 자식까지 한 요청·마감으로 거두고 통째 창이 먼저 닫혀도 반환을 잇는다", async () => {
    sharedIndexedDB();
    const main = await realm(); await main.popup.claimSceneWriter(); await import("../src/lib/sceneBoot");
    main.popup.setCanvasReturnRead(main.store.refreshSceneStore);
    const whole = await wholeFor(main); enter(whole); await import("../src/lib/sceneBoot");
    const child = await spawnedByWhole(whole, "a"); enter(child); await import("../src/lib/sceneBoot");
    child.store.delaySceneStoreWritesForTest(800);
    expect(child.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "return-card", kind: "text", x: 0, y: 0 }] } : scene); return { write: true, value: null }; }).ok).toBe(true);
    expect(main.popup.getSceneWindows()).toHaveLength(0);
    const wholePrepare = vi.spyOn(portOf(whole), "prepare"), childPrepare = vi.spyOn(portOf(child), "prepare");
    enter(main); const collecting = main.popup.collectCanvasForWriter(4500); await ticks();
    enter(whole); expect(whole.popup.ownsTabList()).toBe(false); expect(await whole.popup.requestSceneAttach(target("a"), 1)).toBe(false);
    const openCount = vi.mocked(whole.surface.open).mock.calls.length;
    expect(await whole.popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "unavailable" });
    expect(whole.surface.open).toHaveBeenCalledTimes(openCount);
    enter(main); await drive(main, 600);
    expect(whole.closed).toBe(true); expect(child.closed).toBe(false);
    await drive(main, 3500);
    expect(await collecting).toBe(true); expect(whole.closed).toBe(true); expect(child.closed).toBe(true);
    expect(wholePrepare).toHaveBeenCalledOnce();
    const prepareMessage = messages.find(item => item.realm === main && item.message.type === "prepare")!.message as { request: string; deadline: number };
    expect(wholePrepare.mock.calls[0].slice(1)).toEqual([prepareMessage.request, prepareMessage.deadline]);
    expect(childPrepare).not.toHaveBeenCalled(); // 참조 없는 자식은 채널로 한 번만 준비한다.
    expect(main.store.readConfirmedBucket(bucket)[0].cards.map(card => card.id)).toEqual(["return-card"]);
    expect(main.store.sceneStoreConflicts()).toHaveLength(0); expect(main.popup.getSceneWindows()).toHaveLength(0);
  });

  it("응답 없는 회수는 한 마감 안에 실패하고 늦은 준비·다른 요청 취소는 현재 문서를 닫거나 풀지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    let finish!: (ok: boolean) => void;
    whole.popup.shareCanvasMemory(() => new Promise(resolve => { finish = resolve; }));
    enter(main); const started = Date.now(); const collecting = main.popup.collectCanvasForWriter(4500); await ticks();
    await drive(main, 4520); expect(await collecting).toBe(false); expect(Date.now() - started).toBeLessThan(5000);
    enter(whole); finish(true); await ticks(); expect(whole.closed).toBe(false);
    whole.popup.shareCanvasMemory(async () => true);
    expect(await portOf(whole).freezeWriter("current", Date.now() + 4500)).toBeTruthy();
    portOf(whole).cancel("old"); expect(whole.popup.ownsTabList()).toBe(false);
    portOf(whole).cancel("current"); await ticks(); expect(whole.popup.ownsTabList()).toBe(true);
  });

  it("옛 통째 문서의 늦은 준비와 취소는 같은 WindowProxy의 새 문서를 닫거나 풀지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    const oldIdentity = (messages.find(item => item.realm === whole && item.message.type === "observe")!.message as { identity: { documentId: string } }).identity;
    let finish!: (ok: boolean) => void;
    portOf(whole).prepare = () => new Promise(resolve => { finish = resolve; });
    enter(main); const collecting = main.popup.collectCanvasForWriter(4500); await ticks();
    whole.surface.close(); await deliver();
    const next = await realm("contenthub-canvas", "http://localhost/?embed=canvas", whole.session);
    Object.defineProperty(next.surface, "opener", { configurable: true, value: main.surface }); expect(await next.popup.claimCanvasWindow()).toBe(true);
    Object.assign(whole.surface, { __mvhubCanvasMemory: portOf(next), close: next.surface.close });
    Object.defineProperty(whole.surface, "closed", { configurable: true, get: () => next.closed });
    enter(main); finish(true); await drive(main, 600); expect(await collecting).toBe(false); expect(next.closed).toBe(false);
    enter(next); expect(await next.popup.adoptCanvasCoordinator()).toBe(true);
    expect(await portOf(next).freezeWriter("same-request", Date.now() + 4500)).toBeTruthy();
    for (const recipient of channels.filter(item => item.realm === next && item.name === "mvhub-canvas-coordinator")) deliveries.push({ recipient,
      message: { type: "writer-cancel", identity: { account: "local", documentId: "main" }, receiver: oldIdentity.documentId, request: "same-request" } });
    await deliver(); enter(next); expect(next.popup.ownsTabList()).toBe(false);
    portOf(next).cancel("same-request"); expect(next.popup.ownsTabList()).toBe(true);
  });

  it.each(["discovery", "collection"])("%s 대기 중 계정 A→B→A의 옛 결과는 적용하지 않는다", async path => {
    const main = await realm(); await main.popup.claimSceneWriter();
    let finish!: () => void; main.queryWait = new Promise(resolve => { finish = resolve; });
    const work = path === "discovery" ? main.popup.findSceneWindows() : main.popup.collectCanvasForWriter(4500);
    await ticks(); main.session.setItem("ch.accountScope", "other"); main.surface.dispatchEvent(new Event("ch:account-updated"));
    main.session.setItem("ch.accountScope", ""); main.surface.dispatchEvent(new Event("ch:account-updated"));
    finish(); await ticks(); expect(await work).toBe(false);
    expect(main.popup.getSceneWindows()).toHaveLength(0);
  });

  it.each(["whole", "scene"])("%s bfcache 복귀는 현재 메인의 세대·저장본 확인 뒤에만 편집을 연다", async kind => {
    const main = await realm(); await main.popup.claimSceneWriter();
    const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    enter(main); await hubFor(main); await drive(main);
    expect(main.writer.getSceneWriterView().mode).toBe("writer");
    const value = kind === "whole" ? whole : child;
    enter(value); value.session.setItem("mvhub.sceneLeaseGeneration", "old"); value.features.setHubFeatures(["scene_writer_confirm_v1"]); value.writer.startSceneWriter();
    const read = vi.fn(async () => true); value.popup.setCanvasReturnRead(read);
    value.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    value.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(value.popup.ownsScene(target(kind === "whole" ? "b" : "a"))).toBe(false);
    await ticks(); expect(read).not.toHaveBeenCalled(); await deliver(); await drive(value);
    enter(value); expect(value.store.sceneLeaseGeneration(bucket)).toBe("new"); expect(read).toHaveBeenCalledOnce();
    expect(value.popup.ownsScene(target(kind === "whole" ? "b" : "a"))).toBe(true);
    expect(whole.closed || child.closed).toBe(false);
  });

  it.each(["whole", "scene"])("%s bfcache 검증 실패면 저장 입구도 잠그고 durable 반환을 반복하지 않는다", async kind => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a"); const whole = await wholeFor(main);
    const value = kind === "whole" ? whole : child, id = kind === "whole" ? "b" : "a";
    enter(value); const accepted = vi.fn(); value.popup.registerCanvasMemory("sceneWrites", { durable: true, save: () => ["pending"], accepted, load: () => false });
    value.popup.setCanvasLeaseRecheck(async () => false);
    for (let i = 0; i < 2; i++) {
      value.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      value.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); await ticks(); await deliver(); enter(value);
      expect(value.popup.ownsScene(target(id))).toBe(false);
      expect(value.store.applySceneOp(all => { all[bucket] = all[bucket].map(scene => scene.id === id ? { ...scene, name: "blocked" } : scene); return { write: true, value: null }; }).ok).toBe(false);
    }
    expect(accepted).not.toHaveBeenCalled(); expect(whole.closed || child.closed).toBe(false);
  });

  it("공책 맞추기가 쓰기를 잡은 동안에는 bfcache 재확인 응답도 통째 창을 풀지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const whole = await wholeFor(main);
    enter(whole); whole.features.setHubFeatures(["scene_writer_confirm_v1"]); whole.writer.startSceneWriter();
    enter(main); await hubFor(main); await drive(main); const release = main.store.holdNotebookWrites("local"); await deliver();
    enter(whole); const read = vi.fn(async () => true); whole.popup.setCanvasReturnRead(read);
    whole.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    whole.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); await ticks(); await deliver(); await drive(whole, 200);
    expect(whole.popup.ownsScene(target("b"))).toBe(false); expect(read).not.toHaveBeenCalled();
    enter(main); release(); await deliver(); enter(whole);
    whole.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); await ticks(); await deliver(); await drive(whole, 200);
    expect(whole.popup.ownsScene(target("b"))).toBe(true); expect(read).toHaveBeenCalledOnce();
  });

  it("계정 A→B→A 동안 끝난 옛 임대 재개는 세대·sessionStorage·멈춤을 바꾸지 않는다", async () => {
    const main = await realm(); await main.popup.claimSceneWriter(); const { child } = await childFor(main, "a");
    enter(child); child.session.setItem("mvhub.sceneLeaseGeneration", "old"); child.features.setHubFeatures(["scene_writer_confirm_v1"]); child.writer.startSceneWriter();
    let finish!: (ok: boolean) => void; vi.spyOn(child.store, "settleSceneWrites").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const receiver = channels.find(item => item.realm === child && item.name === "mvhub-scene-lease")!;
    deliveries.push({ recipient: receiver, message: { account: "local", paused: false, generation: "new" } }); await deliver();
    enter(child); child.session.setItem("ch.accountScope", "other"); child.surface.dispatchEvent(new Event("ch:account-updated"));
    child.session.setItem("ch.accountScope", ""); child.surface.dispatchEvent(new Event("ch:account-updated"));
    finish(true); await ticks();
    expect(child.store.sceneLeaseGeneration(bucket)).toBe("old"); expect(child.session.getItem("mvhub.sceneLeaseGeneration")).toBe("old");
    expect(child.popup.ownsScene(target("a"))).toBe(false);
  });

  it.each([false, true])("메인 bfcache 복귀는 사라진 프로필 잠금을 다시 확인하며 다른 주인이 있으면 관측만 한다: %s", async otherOwner => {
    const main = await realm(); await main.popup.claimSceneWriter(); await ticks();
    main.surface.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    locks.delete("mvhub-scene-writer");
    if (otherOwner) { const other = await realm(); await other.popup.claimSceneWriter(); }
    enter(main); const read = vi.fn(async () => true); main.popup.setCanvasReturnRead(read);
    main.surface.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(main.popup.ownsScene(target("b"))).toBe(false); await drive(main, 600);
    expect(main.popup.hasProfileSceneWriter()).toBe(!otherOwner); expect(main.popup.isSceneCoordinator()).toBe(!otherOwner);
    expect(main.popup.ownsScene(target("b"))).toBe(!otherOwner); expect(read).toHaveBeenCalledOnce();
  });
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

  it.each([false, true])("씬 창 복귀가 끝나 목록에서 빠져도 다른 씬을 보던 통째 창 종료가 최신 Undo를 덮지 않는다: 이후 편집 %s", async edited => {
    const history = (id: string) => ({ undo: [{ cards: [], edges: [], groups: [] }], redo: [], lastCommit: { cards: [{ id, kind: "text" as const, x: 0, y: 0 }], edges: [], groups: [] } });
    const main = await realm(); await main.popup.claimSceneWriter(); const undo = await import("../src/lib/sceneUndoStore");
    undo.noteLocalSceneEdit("a"); undo.saveSceneHistory("a", history("before")); undo.saveSceneHistory("b", history("b"));
    const { child } = await childFor(main, "a"); enter(child); const childUndo = await import("../src/lib/sceneUndoStore");
    childUndo.noteLocalSceneEdit("a"); childUndo.saveSceneHistory("a", history("newest"));
    const whole = await wholeFor(main); const wholeUndo = await import("../src/lib/sceneUndoStore");
    child.surface.close(); await deliver(); enter(whole); await vi.advanceTimersByTimeAsync(350);
    expect(whole.popup.getSceneWindows()).toHaveLength(0);
    if (edited) { wholeUndo.noteLocalSceneEdit("a"); wholeUndo.saveSceneHistory("a", history("whole-newer")); }
    whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    const expected = edited ? "whole-newer" : "newest";
    expect(undo.takeSceneHistory("a", history(expected).lastCommit)?.lastCommit.cards[0].id).toBe(expected);
    expect(undo.loadSceneHistory("b")?.lastCommit.cards[0].id).toBe("b");
  });

  it("통째 부팅 전에 돌아온 Undo 후보도 새 인계 번호를 받은 뒤 늦게 등록한 저장소에 이어진다", async () => {
    const history = (id: string) => ({ undo: [{ cards: [], edges: [], groups: [] }], redo: [], lastCommit: { cards: [{ id, kind: "text" as const, x: 0, y: 0 }], edges: [], groups: [] } });
    const main = await realm(); await main.popup.claimSceneWriter(); const undo = await import("../src/lib/sceneUndoStore");
    undo.noteLocalSceneEdit("a"); undo.saveSceneHistory("a", history("before"));
    const { child } = await childFor(main, "a"); enter(child); const childUndo = await import("../src/lib/sceneUndoStore");
    childUndo.noteLocalSceneEdit("a"); childUndo.saveSceneHistory("a", history("pending-newest"));
    child.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
    const whole = await realm("contenthub-canvas", "http://localhost/?embed=canvas"); Object.defineProperty(whole.surface, "opener", { configurable: true, value: main.surface });
    expect(await whole.popup.claimCanvasWindow()).toBe(true); whole.popup.announceCanvasWindow();
    const adoption = whole.popup.adoptCanvasCoordinator(); await ticks(); enter(whole); expect(await adoption).toBe(true);
    const wholeUndo = await import("../src/lib/sceneUndoStore");
    expect(wholeUndo.takeSceneHistory("a", history("pending-newest").lastCommit)?.lastCommit.cards[0].id).toBe("pending-newest");
  });

  it("다른 씬을 보는 동안 쌓인 초안·클립보드 후보는 통째 종료 뒤에도 해당 씬과 표식으로만 이어진다", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const mount = async (value: Realm) => {
      enter(value); const { createElement, act } = await import("react"), { createRoot } = await import("react-dom/client");
      const { useCanvasPromptReturn } = await import("../src/lib/useCanvasPromptReturn");
      const clipboard = await import("../src/lib/useSceneClipboardDrop");
      const adopt = vi.fn(), host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
      function Consumer({ id, floating }: { id: string; floating: boolean }) {
        useCanvasPromptReturn({ floating, atCanvas: true, sceneId: id, promptVisible: true, batchCount: 1,
          setPromptVisible: () => {}, setBatchCount: () => {}, prompt: { current: { shownModel: () => null, canvasDraft: () => `own-${id}`, adoptCanvasPrompt: adopt } } });
        return null;
      }
      return { adopt, clipboard, render: async (id: string, floating: boolean) => { enter(value); await act(async () => root.render(createElement(Consumer, { id, floating }))); },
        close: async () => { enter(value); await act(async () => root.unmount()); host.remove(); } };
    };
    const main = await realm(); await main.popup.claimSceneWriter(); const mainView = await mount(main); await mainView.render("b", false);
    const { child } = await childFor(main, "a"); const whole = await wholeFor(main); const wholeView = await mount(whole); await wholeView.render("b", false); await mainView.render("b", true);
    const context = child.popup.currentSceneWindow()!;
    enter(child); child.popup.registerCanvasMemory("promptView", { save: () => ({ sceneId: "a", account: "local", batchCount: 3, promptVisible: true, prompt: null, promptDraft: { key: "a:none", draft: "returned-a" } }), load: () => {} });
    child.popup.registerCanvasMemory("sceneClipboard", { save: () => ({ account: "local", marker: "copy-a", snapshot: { cards: [{ id: "copied-a", kind: "text", x: 0, y: 0 }], edges: [] } }), load: () => {} });
    try {
      child.surface.close(); await deliver(); enter(whole); await vi.advanceTimersByTimeAsync(350);
      expect(whole.popup.getSceneWindows()).toHaveLength(0); expect(wholeView.adopt).not.toHaveBeenCalled();
      expect(whole.popup.canvasHandoffId(context)).toBe(context.handoffId);
      whole.surface.close(); await deliver(); enter(main); await vi.advanceTimersByTimeAsync(350);
      await mainView.render("b", false);
      expect(mainView.adopt.mock.calls.some(([value]) => value.key === "a:none")).toBe(false);
      await mainView.render("a", false); expect(mainView.adopt).toHaveBeenLastCalledWith({ key: "a:none", draft: "returned-a", model: null });
      expect(mainView.clipboard.sceneClipboardForMarker("copy-a")?.cards[0].id).toBe("copied-a");
    } finally { await wholeView.close(); await mainView.close(); }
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
    await drive(whole, 12_000);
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

