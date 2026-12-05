// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scene, ScenesByProject } from "../src/lib/scenes";
import type { SceneUnloadJournal } from "../src/lib/sceneStore";

const KEY = "mvhub.sceneUnloadJournal", BUCKET = "local::_none";
const scene = (id = "s", name = id): Scene => ({ id, name, created_at: 1, edges: [],
  cards: [{ id: "a", kind: "text", x: 0, y: 0 }, { id: "b", kind: "text", x: 100, y: 0 }] });
let store: typeof import("../src/lib/sceneStore");
let boot: typeof import("../src/lib/sceneBoot");
let popup: typeof import("../src/lib/popupWindows");
let features: typeof import("../src/lib/hubFeatures");
let removeListeners: Array<() => void> = [];
let navigation = "reload";

async function modules(saved?: Map<string, unknown>) {
  vi.resetModules();
  store = await import("../src/lib/sceneStore");
  features = await import("../src/lib/hubFeatures");
  features.setHubFeatures([]);
  if (saved) await store.reloadSceneStoreForTest(saved);
  await store.initSceneStore(() => null, null, () => true);
  boot = await import("../src/lib/sceneBoot");
  popup = await import("../src/lib/popupWindows");
  await popup.claimSceneWriter();
  await popup.findSceneWindows();
  expect((await boot.bootSceneStore()).kind).toBe("ready");
}
async function reload() {
  const saved = await store.reloadSceneStoreForTest(); // 먼저 옛 실행을 실패·종료시킨다.
  removeListeners.splice(0).forEach(remove => remove());
  await modules(saved);
}
function edit(mutate: (all: ScenesByProject) => void) {
  return store.applySceneOp(all => { mutate(all); return { write: true, value: null }; });
}
function hide() { window.dispatchEvent(new Event("pagehide")); }
function journal(): SceneUnloadJournal { return JSON.parse(sessionStorage.getItem(KEY)!); }
async function captured(mutate = (all: ScenesByProject) => { all[BUCKET] = [{ ...all[BUCKET][0], cards: [all[BUCKET][0].cards[1]] }]; }) {
  store.delaySceneStoreWritesForTest(5);
  expect(edit(mutate).ok).toBe(true);
  hide();
  expect(sessionStorage.getItem(KEY)).not.toBeNull();
  const value = journal();
  await reload();
  return value;
}
async function meta() {
  const keys = [store.notebookKey("uj", "local"), store.notebookKey("nj", "local")];
  const result = await store.sceneNotebookTransaction(keys, (_all, values) => ({ value: structuredClone(values), changed: false }));
  if (!result.ok) throw new Error("metadata read failed");
  return result.value;
}
async function join() {
  const key = store.notebookKey("nj", "local");
  await store.sceneNotebookTransaction([key], (_all, values) => {
    values[key] = { notebookId: "book", history: "h", restoreGeneration: "g1" };
    return { value: true, changed: true };
  });
}

beforeEach(async () => {
  localStorage.clear(); sessionStorage.clear(); navigation = "reload";
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.spyOn(performance, "getEntriesByType").mockImplementation(() => [{ type: navigation }] as PerformanceEntry[]);
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: (_name: string, run: () => unknown) => Promise.resolve().then(run),
    query: async () => ({ held: [], pending: [] }),
  } });
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((...args: Parameters<typeof add>) => {
      add(...args);
      removeListeners.push(() => target.removeEventListener(args[0], args[1], args[2]));
    });
  }
  await modules();
  expect(await store.writeScenesStore({ [BUCKET]: [scene()] })).toBe(true);
});
afterEach(async () => {
  await store.reloadSceneStoreForTest();
  removeListeners.splice(0).forEach(remove => remove());
  Reflect.deleteProperty(navigator, "locks");
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  vi.doUnmock("react-dom/client");
  vi.doUnmock("../src/lib/sceneWriter");
  vi.doUnmock("../src/lib/sceneBoot");
});

describe("basic / idempotent", () => {
  it("카드 삭제 직후 문서가 끝나도 새 문서에서 원본만 복구한다", async () => {
    await captured();
    expect(store.readConfirmedBucket(BUCKET)[0].cards.map(card => card.id)).toEqual(["a", "b"]);
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)[0].cards.map(card => card.id)).toEqual(["b"]);
    expect(store.sceneStoreConflicts()).toEqual([]);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
  it("이미 저장된 결과는 처리 기록만 쓰고 씬 저장 통지는 내지 않는다", async () => {
    const value = await captured();
    store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = value.buckets[0].write.changed; });
    await store.refreshSceneStore();
    const persisted = vi.fn();
    const off = (await import("../src/lib/scenes")).subscribeScenesPersisted(persisted);
    const before = store.readConfirmedBucket(BUCKET);
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)).toEqual(before);
    expect(persisted).not.toHaveBeenCalled();
    expect((await meta())[store.notebookKey("uj", "local")]).toEqual({ [value.id]: value.createdAt + 120_000 });
    off();
  });
  it("충돌 확정 후 일지 삭제 실패·재부팅에도 충돌은 한 번만 쓴다", async () => {
    await captured();
    store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = [scene("s", "다른 창")]; });
    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("blocked"); });
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreConflicts()).toHaveLength(1);
    remove.mockRestore();
    await reload();
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreConflicts()).toHaveLength(1);
    expect(store.readConfirmedBucket(BUCKET)[0].name).toBe("다른 창");
  });
  it("처리 기록 만료분만 정리하고 실패한 트랜잭션에는 기록을 남기지 않는다", async () => {
    const value = await captured();
    store.abortSceneStoreWritesForTest(true);
    await expect(boot.recoverSceneUnloadJournal()).rejects.toThrow("복구하지 못했습니다");
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
    expect(store.sceneStoreKeysForTest()).not.toContain(store.notebookKey("uj", "local"));
    store.abortSceneStoreWritesForTest(false);
    const saved = await store.reloadSceneStoreForTest();
    saved.set(store.notebookKey("uj", "local"), { old: Date.now() - 1, recent: Date.now() + 5000 });
    await modules(saved);
    await boot.recoverSceneUnloadJournal();
    expect((await meta())[store.notebookKey("uj", "local")]).toEqual({ recent: expect.any(Number), [value.id]: value.createdAt + 120_000 });
  });
});

describe("conflict / order", () => {
  it("기존 미해결 충돌을 덮지 않고 삭제 충돌은 theirs:null로 보존한다", async () => {
    await captured(all => { all[BUCKET] = []; });
    const saved = await store.reloadSceneStoreForTest();
    const previous = { bucket: BUCKET, sceneId: "s", mine: scene(), theirs: scene("s", "먼저 남긴 편집") };
    saved.set("conflicts", [previous]);
    await modules(saved);
    store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = [scene("s", "다른 창")]; });
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreConflicts()).toEqual([previous, { bucket: BUCKET, sceneId: "s", mine: scene("s", "다른 창"), theirs: null }]);
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene("s", "다른 창")]);
  });
  it("한 대상의 소유권 거절은 나머지 대상의 복구를 막지 않는다", async () => {
    await store.writeScenesStore({ [BUCKET]: [scene(), scene("t")] });
    await captured(all => { all[BUCKET] = all[BUCKET].map(s => ({ ...s, name: "복구" })); });
    store.setSceneOwnershipGate((changes, ...args) => !changes.changed.some(item => item.target.sceneId === "s") && popup.allowsSceneChanges(changes, ...args));
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET).map(s => s.name)).toEqual(["s", "복구"]);
    expect(store.sceneStoreConflicts()).toHaveLength(1);
  });
  it.each([false, true])("순서만 바뀐 일지는 기준 순서가 같을 때만 적용한다(외부 변경=%s)", async external => {
    await store.writeScenesStore({ [BUCKET]: [scene("a"), scene("b"), scene("c")] });
    await captured(all => { all[BUCKET] = [all[BUCKET][2], all[BUCKET][0], all[BUCKET][1]]; });
    if (external) store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = [all[BUCKET][1], all[BUCKET][0], all[BUCKET][2]]; });
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET).map(s => s.id)).toEqual(external ? ["b", "a", "c"] : ["c", "a", "b"]);
  });
  it("생성·삭제와 순서 복구 중 외부 추가 씬을 없애지 않는다", async () => {
    await store.writeScenesStore({ [BUCKET]: [scene("a"), scene("b")] });
    await captured(all => { all[BUCKET] = [scene("c"), all[BUCKET][1]]; });
    store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = [...all[BUCKET], scene("outside")]; });
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET).map(s => s.id)).toEqual(["b", "outside", "c"]);
  });
  it("같은 씬의 복수 preserve 항목도 원본에 쓰지 않고 모두 보존한다", async () => {
    const value = await captured();
    const item = value.buckets[0];
    item.write.preserve = true;
    value.buckets.push({ ...item, write: { ...item.write, changed: [{ ...item.write.changed[0], name: "두 번째 보존" }] } });
    sessionStorage.setItem(KEY, JSON.stringify(value));
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
    expect(store.sceneStoreConflicts()).toHaveLength(2);
  });
});

describe("invalid", () => {
  it.each(["missing", "json", "account", "bucket", "future", "expired", "large", "navigate", "back_forward", "duplicate", "base", "shape", "version", "flyingShape", "flyingHash", "flyingTarget"])("무효 일지(%s)는 제품 데이터 변경 없이 버린다", async kind => {
    const value = await captured();
    if (kind === "account") value.account = "other";
    if (kind === "bucket") value.buckets[0].write.bucket = "other::_none";
    if (kind === "future") value.createdAt = Date.now() + 60_000;
    if (kind === "expired") value.createdAt = Date.now() - 120_001;
    if (kind === "navigate" || kind === "back_forward") navigation = kind;
    if (kind === "duplicate") value.buckets[0].write.removed = ["s"];
    if (kind === "base") delete value.buckets[0].bases.s;
    if (kind === "flyingShape") value.buckets[0].flyingBases = null as never;
    if (kind === "flyingHash") value.buckets[0].flyingBases = { s: "invalid" };
    if (kind === "flyingTarget") value.buckets[0].flyingBases = { other: "a".repeat(64) };
    if (kind === "shape") {
      value.buckets[0].write.created = [{ ...scene("new"), cards: [{}] as never }];
      value.buckets[0].bases.new = null;
    }
    if (kind === "version") value.v = 2 as never;
    sessionStorage.setItem(KEY, kind === "json" ? "{" : kind === "large" ? "x".repeat(2_000_001) : JSON.stringify(value));
    if (kind === "missing") sessionStorage.removeItem(KEY);
    await expect(boot.recoverSceneUnloadJournal()).resolves.toBeUndefined();
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
    expect(store.sceneStoreKeysForTest()).not.toContain(store.notebookKey("uj", "local"));
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
  it("sessionStorage 접근 예외는 부팅을 막지 않는다", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    await expect(boot.recoverSceneUnloadJournal()).resolves.toBeUndefined();
    expect(() => hide()).not.toThrow();
  });
  it("유효 일지의 첫 부팅 재생 실패는 실제 main의 저장소 오류 화면으로 이어진다", async () => {
    await captured();
    const raw = sessionStorage.getItem(KEY);
    store.abortSceneStoreWritesForTest(true);
    document.body.innerHTML = '<div id="root"></div>';
    const render = vi.fn(), start = vi.fn(), undo = vi.fn();
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render }) }));
    vi.doMock("../src/lib/sceneWriter", () => ({ flushSceneWriterInput: vi.fn(), startSceneWriter: start }));
    vi.doMock("../src/lib/sceneBoot", () => ({ ...boot, restoreUndoHistories: undo }));
    await import("../src/main");
    await vi.waitFor(() => expect(document.body.textContent).toContain("캔버스 저장소를 열지 못했습니다"));
    expect(render).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(KEY)).toBe(raw);
  });
});

describe("fix1 리뷰 회귀", () => {
  it.each([undefined, "g1"])("M1 공책 시작 전 빈 notebookId 일지를 재생한다(세대=%s)", async restoreGeneration => {
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    const joined = { notebookId: "", history: "h", beforeStart: true, ...(restoreGeneration ? { restoreGeneration } : {}) };
    await store.sceneNotebookTransaction([], (_all, values) => {
      values[store.notebookKey("nj", "local")] = joined;
      return { value: true, changed: true };
    });
    await captured();
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)[0].cards.map(card => card.id)).toEqual(["b"]);
    expect(store.sceneStoreConflicts()).toEqual([]);
    expect((await meta())[store.notebookKey("nj", "local")]).toEqual(joined);
  });

  it("M2a 저장본과 같은 preserve는 건너뛴다", async () => {
    const value = await captured();
    value.buckets[0].write.preserve = true;
    store.writeSceneStoreAsOtherWindowForTest(all => { all[BUCKET] = value.buckets[0].write.changed; });
    sessionStorage.setItem(KEY, JSON.stringify(value));
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("M2a 서로 다른 일지의 동일 preserve도 기존 충돌 한 건만 유지한다", async () => {
    const value = await captured();
    value.buckets[0].write.preserve = true;
    sessionStorage.setItem(KEY, JSON.stringify(value));
    await boot.recoverSceneUnloadJournal();
    const first = store.sceneStoreConflicts();
    value.id = store.newSceneIntentId(); // uj가 아니라 충돌 내용으로 중복을 막아야 한다.
    sessionStorage.setItem(KEY, JSON.stringify(value));
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreConflicts()).toHaveLength(1);
    expect(store.sceneStoreConflicts()).toEqual(first);
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
  });
  it.each([false, true])("M2b 허브 일시 정지 중 정상 편집 일지는 preserve가 아니다(hold=%s)", async held => {
    store.delaySceneStoreWritesForTest(5);
    edit(all => { all[BUCKET] = [{ ...scene(), name: "마지막 입력" }]; });
    const release = held ? store.holdNotebookWrites("local") : () => {};
    popup.setHubCanvasPaused(true);
    hide();
    expect(journal().buckets[0].write.preserve).not.toBe(true);
    expect(popup.isCanvasFloating()).toBe(true); // 일지 작성 뒤에도 일반 쓰기는 잠겨 있다.
    release();
    await reload();
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)[0].name).toBe("마지막 입력");
    expect(store.sceneStoreConflicts()).toEqual([]);
  });

  it("L1 출발한 A만 확정되고 B는 중단돼도 원본에 A+B를 복구한다", async () => {
    store.delaySceneStoreWritesForTest(30);
    const starts = store.sceneStoreLoadForTest().txStarts;
    const a = store.captureSceneOps(() => edit(all => { all[BUCKET] = [{ ...all[BUCKET][0], name: "A" }]; }));
    store.flushSceneStoreNow();
    await vi.waitFor(() => expect(store.sceneStoreLoadForTest().txStarts).toBeGreaterThan(starts), { interval: 1 });
    edit(all => { all[BUCKET] = [{ ...all[BUCKET][0], cards: [all[BUCKET][0].cards[1]] }]; });
    hide();
    expect(await a.confirmed).toBe(true);
    store.failSceneStoreWritesForTest(true);
    expect(store.readConfirmedBucket(BUCKET)[0]).toMatchObject({ name: "A", cards: [{ id: "a" }, { id: "b" }] });
    await reload();
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)[0]).toMatchObject({ name: "A", cards: [{ id: "b" }] });
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("L2 이미 깨진 씬이 섞여도 나빠지지 않은 편집과 다른 씬을 복구한다", async () => {
    await store.writeScenesStore({ [BUCKET]: [scene(), { ...scene("broken"), cards: [{}] as never }] });
    await captured(all => { all[BUCKET] = all[BUCKET].map(item => ({ ...item, name: "편집" })); });
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET).map(item => item.name)).toEqual(["편집", "편집"]);
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("L2 모양이 나빠진 변경 항목은 원본과 충돌에 쓰지 않고 나머지만 복구한다", async () => {
    await store.writeScenesStore({ [BUCKET]: [scene(), scene("t")] });
    const value = await captured(all => { all[BUCKET] = all[BUCKET].map(item => ({ ...item, name: "편집" })); });
    value.buckets[0].write.changed[0].cards = [{}] as never;
    sessionStorage.setItem(KEY, JSON.stringify(value));
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET).map(item => item.name)).toEqual(["s", "편집"]);
    expect(store.sceneStoreConflicts()).toEqual([]);
  });

  it.each(["expired", "invalid"])("L3 미룬 이전 일지가 %s면 현재 문서 일지를 쓴다", async kind => {
    const value = await captured();
    value.createdAt = Date.now() - 120_001;
    sessionStorage.setItem(KEY, kind === "expired" ? JSON.stringify(value) : "{");
    store.delaySceneStoreWritesForTest(5);
    edit(all => { all[BUCKET] = [{ ...scene(), name: "현재 문서 편집" }]; });
    hide();
    expect(journal().id).not.toBe(value.id);
    expect(journal().buckets[0].write.changed[0].name).toBe("현재 문서 편집");
  });
  it("L5 재생 대기 중 만료되면 일지를 지우고 정상 진행한다", async () => {
    const value = await captured();
    const now = Date.now();
    value.createdAt = now - 119_999;
    sessionStorage.setItem(KEY, JSON.stringify(value));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const replay = boot.recoverSceneUnloadJournal();
    clock.mockReturnValue(now + 2);
    await expect(replay).resolves.toBeUndefined();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
    expect(store.sceneStoreKeysForTest()).not.toContain(store.notebookKey("uj", "local"));
  });
});

describe("notebook", () => {
  it.each([false, true])("표식 없는 새 부팅에서도 삭제 의도·순서를 같은 확정에 남긴다(합류=%s)", async joined => {
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    if (joined) await join();
    else await store.sceneNotebookTransaction([], () => ({ value: true, changed: false }));
    // 확정된 공책 메타가 있어야 닫는 순간 기준을 알 수 있다.
    await store.refreshSceneStore();
    await captured(all => { all[BUCKET] = []; });
    await boot.recoverSceneUnloadJournal();
    const values = await meta();
    expect(values[store.notebookKey("d", BUCKET, "s")]).toMatchObject({ base: null, intentId: expect.any(String) });
    expect(values[store.notebookKey("ob", BUCKET)]).toMatchObject({ base: null, dirty: expect.any(String) });
    expect(!!values[store.notebookKey("nj", "local")]).toBe(joined);
  });
  it.each([false, true].flatMap(joined => ["new", "base", "deletion"].map(kind => ({ joined, kind }))))("생성 의도는 기존 함수와 같다: $kind / 합류=$joined", async ({ joined, kind }) => {
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    if (joined) await join();
    await store.sceneNotebookTransaction([], (_all, values) => {
      if (kind === "base") values[store.notebookKey("b", BUCKET, "new")] = { history: "h", rev: 1, hash: "hash" };
      if (kind === "deletion") values[store.notebookKey("d", BUCKET, "new")] = { intentId: "delete", base: null };
      return { value: true, changed: kind !== "new" };
    });
    await captured(all => { all[BUCKET] = [...all[BUCKET], scene("new")]; });
    await boot.recoverSceneUnloadJournal();
    const values = await meta();
    expect(store.readConfirmedBucket(BUCKET).map(s => s.id)).toEqual(["s", "new"]);
    expect(values[store.notebookKey("ob", BUCKET)]).toMatchObject({ dirty: expect.any(String) });
    expect(!!values[store.notebookKey("r", BUCKET, "new")]).toBe(kind !== "new");
    expect(values[store.notebookKey("d", BUCKET, "new")]).toBeUndefined();
    expect(!!values[store.notebookKey("nj", "local")]).toBe(joined);
  });
  it("옛 문서가 이미 확정한 공책 삭제·순서 의도는 재생 때 바뀌지 않는다", async () => {
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    await join();
    store.delaySceneStoreWritesForTest(5);
    edit(all => { all[BUCKET] = []; }); hide();
    const raw = sessionStorage.getItem(KEY)!;
    await store.settleSceneStoreForTest();
    const before = await meta();
    sessionStorage.setItem(KEY, raw);
    await reload();
    await boot.recoverSceneUnloadJournal();
    const after = await meta();
    for (const kind of ["d", "r", "ob"]) {
      const key = kind === "ob" ? store.notebookKey(kind, BUCKET) : store.notebookKey(kind, BUCKET, "s");
      expect(after[key]).toEqual(before[key]);
    }
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("공책 꺼짐은 의도 키를 만들지 않는다", async () => {
    await captured(all => { all[BUCKET] = []; });
    await boot.recoverSceneUnloadJournal();
    expect(store.sceneStoreKeysForTest().filter(key => /^\["(?:b|d|r|ob|nj)",/.test(key))).toEqual([]);
  });
  it.each(["generation", "history", "book", "leave", "join"])("합류 기준 변경(%s)은 현재 합류와 본문을 유지한다", async kind => {
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    if (kind !== "join") await join();
    else await store.sceneNotebookTransaction([], () => ({ value: true, changed: false }));
    await captured();
    const saved = await store.reloadSceneStoreForTest();
    const changed = { notebookId: kind === "book" ? "new-book" : "book", history: kind === "history" ? "h2" : "h", restoreGeneration: kind === "generation" ? "g2" : "g1" };
    if (kind === "leave") saved.delete(store.notebookKey("nj", "local"));
    else saved.set(store.notebookKey("nj", "local"), changed);
    await modules(saved);
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
    expect(store.sceneStoreConflicts()).toHaveLength(1);
    expect((await meta())[store.notebookKey("nj", "local")]).toEqual(kind === "leave" ? undefined : changed);
  });
});

describe("lifecycle", () => {
  it("main은 복구 확정 → Undo → 렌더 → writer 순서로 연다", async () => {
    await captured();
    document.body.innerHTML = '<div id="root"></div>';
    const order: string[] = [];
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render: () => { order.push("render"); } }) }));
    vi.doMock("../src/lib/sceneWriter", () => ({ flushSceneWriterInput: vi.fn(), startSceneWriter: () => { order.push("writer"); } }));
    vi.doMock("../src/lib/sceneBoot", () => ({ ...boot, restoreUndoHistories: async () => {
      expect(store.readConfirmedBucket(BUCKET)[0].cards.map(card => card.id)).toEqual(["b"]);
      expect(sessionStorage.getItem(KEY)).toBeNull();
      order.push("undo");
    } }));
    await import("../src/main");
    await vi.waitFor(() => expect(order).toEqual(["undo", "render", "writer"]));
  });
  it("일반 flush·pagehide는 이전 문서의 미처리 일지를 지우지 않는다", async () => {
    await captured();
    const raw = sessionStorage.getItem(KEY);
    expect(edit(all => { all[BUCKET] = [...all[BUCKET], scene("other")]; }).ok).toBe(true);
    await store.settleSceneStoreForTest();
    hide();
    expect(sessionStorage.getItem(KEY)).toBe(raw);
  });
  it("재생 실패 뒤 pagehide·재새로고침에서도 일지가 남고 다음 시도에 복구된다", async () => {
    await captured();
    const raw = sessionStorage.getItem(KEY);
    store.failSceneStoreWritesForTest(true);
    await expect(boot.recoverSceneUnloadJournal()).rejects.toThrow();
    hide();
    expect(sessionStorage.getItem(KEY)).toBe(raw);
    await reload();
    await boot.recoverSceneUnloadJournal();
    expect(store.readConfirmedBucket(BUCKET)[0].cards.map(card => card.id)).toEqual(["b"]);
  });
  it("pagehide는 밀린 입력을 먼저 접수하고 중복 호출은 입력을 중복 접수하지 않는다", async () => {
    const writer = await import("../src/lib/sceneWriter");
    let waiting = true;
    const off = writer.setSceneWriterFlush(() => {
      if (waiting) { waiting = false; edit(all => { all[BUCKET] = [{ ...all[BUCKET][0], name: "마지막 입력" }]; }); }
    });
    boot.setSceneUnloadInputFlush(writer.flushSceneWriterInput);
    store.delaySceneStoreWritesForTest(5);
    hide(); writer.flushSceneWriterInput();
    expect(journal().buckets[0].write.changed[0].name).toBe("마지막 입력");
    await store.settleSceneStoreForTest();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    off();
  });
  it("BFCache 복귀 뒤 자기 스냅샷을 교체하고 저장 실패 시 낡은 것은 지운다", async () => {
    store.delaySceneStoreWritesForTest(5);
    edit(all => { all[BUCKET] = [{ ...scene(), name: "첫 편집" }]; }); hide();
    const first = sessionStorage.getItem(KEY);
    window.dispatchEvent(new Event("pageshow"));
    edit(all => { all[BUCKET] = [{ ...scene(), name: "다음 편집" }]; }); hide();
    expect(sessionStorage.getItem(KEY)).not.toBe(first);
    expect(journal().buckets[0].write.changed[0].name).toBe("다음 편집");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    hide();
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
  it("첫 부팅·승격 호출이 겹쳐도 같은 Promise를 공유한다", async () => {
    await captured();
    store.delaySceneStoreWritesForTest(10);
    const first = boot.recoverSceneUnloadJournal();
    expect(boot.recoverSceneUnloadJournal()).toBe(first);
    await first;
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("트랜잭션 대기 중 계정·잠금 권한이 바뀌면 일지를 소비하지 않는다", async () => {
    const value = await captured();
    store.delaySceneStoreWritesForTest(5);
    let allowed = true;
    const replay = store.adoptUnloadJournal(value, () => allowed);
    allowed = false;
    expect((await replay).ok).toBe(false);
    expect(store.readConfirmedBucket(BUCKET)).toEqual([scene()]);
    expect(store.sceneStoreKeysForTest()).not.toContain(store.notebookKey("uj", "local"));
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
  });
});

it("close-journal recovery preserves Trash metadata for each page", async () => {
  await captured(all => { all[BUCKET] = all[BUCKET].map(s => ({ ...s, trashedAt: 123, trashBatch: "batch", trashRoot: s.id })); });
  await boot.recoverSceneUnloadJournal();
  expect(store.readConfirmedBucket(BUCKET)[0]).toMatchObject({ trashedAt: 123, trashBatch: "batch", trashRoot: "s" });
});
