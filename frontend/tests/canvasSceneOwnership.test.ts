// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scene } from "../src/lib/scenes";

const bucket = "local::_none";
const scene = (id: string): Scene => ({ id, name: id, cards: [], edges: [], created_at: 1 });
const target = (sceneId: string) => ({ account: "local", bucket, sceneId });
let store: typeof import("../src/lib/sceneStore");
let popup: typeof import("../src/lib/popupWindows");
let held: string[];

beforeEach(async () => {
  vi.resetModules(); localStorage.clear(); sessionStorage.clear(); window.name = "";
  held = [];
  vi.stubGlobal("BroadcastChannel", undefined);
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    query: async () => ({ held: held.map(name => ({ name })), pending: [] }),
    request: () => new Promise(() => {}),
  } });
  store = await import("../src/lib/sceneStore");
  popup = await import("../src/lib/popupWindows");
  await store.initSceneStore(() => ({ [bucket]: [scene("a"), scene("b")] }), null, () => true);
  store.setSceneOwnershipGate(popup.allowsSceneChanges, popup.sceneOwnershipToken);
  store.setSceneManagementGate(full => popup.ownsTabList() && (!full || !popup.getSceneWindows().length));
});
afterEach(() => { store.resetSceneStoreForTest(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, "locks"); });

async function detach(id = "a") { held.push(popup.sceneWindowLock(target(id))); expect(await popup.findSceneWindows()).toBe(true); }
const edit = (id: string, name: string) => store.applySceneOp(all => {
  all[bucket] = all[bucket].map(item => item.id === id ? { ...item, name } : item);
  return { write: true, value: name };
});

describe("씬 소유권의 접수·재생·직접 저장", () => {
  it("메인은 뗀 씬을 못 고치고 다른 씬과 순수 순서는 고친다", async () => {
    await detach();
    expect(edit("a", "거절")).toMatchObject({ ok: false, paused: true });
    expect(edit("b", "허용").ok).toBe(true);
    expect(store.applySceneOp(all => { all[bucket] = [...all[bucket]].reverse(); return { write: true, value: null }; }).ok).toBe(true);
    await store.settleSceneStoreForTest();
    expect(store.readConfirmedBucket(bucket).map(item => item.name)).toEqual(["허용", "a"]);
  });
  it("접수 거절은 대기열·앞 merge·working·저장 장애 알림을 바꾸지 않는다", async () => {
    await detach();
    const notify = vi.fn(); store.setSceneFlushListener(notify);
    const first = store.captureSceneOps(() => edit("b", "남김"));
    const before = store.readWorkingBucket(bucket), pending = store.sceneStoreLoadForTest().pending;
    const refused = store.captureSceneOps(() => edit("a", "거절"));
    expect(await refused.confirmed).toBe(false);
    expect(store.sceneStoreLoadForTest().pending).toBe(pending);
    expect(store.readWorkingBucket(bucket)).toEqual(before);
    expect(notify).not.toHaveBeenCalledWith(false);
    expect(await first.confirmed).toBe(true);
  });
  it("최신 저장본에서 새로 생긴 비소유 씬을 건드리면 연산 전체를 비켜 둔다", async () => {
    store.delaySceneStoreWritesForTest(20);
    const editAll = store.captureSceneOps(() => store.applySceneOp(all => {
      all[bucket] = all[bucket].map(item => ({ ...item, name: item.name + "!" }));
      return { write: true, value: null };
    }));
    held.push(popup.sceneWindowLock(target("c")));
    await popup.findSceneWindows();
    store.writeSceneStoreAsOtherWindowForTest(all => { all[bucket] = [...all[bucket], scene("c")]; });
    await store.settleSceneStoreForTest();
    expect(await editAll.confirmed).toBe(false);
    expect(store.readConfirmedBucket(bucket).map(item => item.name)).toEqual(["a", "b", "c"]);
    expect(store.sceneStoreConflicts().map(item => item.theirs?.name)).toEqual(["a!", "b!", "c!"]);
    expect(store.sceneStoreHasPending()).toBe(false);
  });
  it("소유권 접수 거절은 같은 슬롯의 앞 merge 입력을 오염시키지 않는다", async () => {
    const mutate = (all: Record<string, Scene[]>, name: string) => {
      all[bucket] = all[bucket].map(item => item.id === "b" ? { ...item, name } : item);
    };
    const patch = (name: string) => store.applySceneOp(all => { mutate(all, name); return { write: true, value: null }; }, {
      merge: { slot: "body-b", family: "b", patch: name, replay: mutate, join: (_old, next) => next },
    });
    const first = store.captureSceneOps(() => patch("good"));
    popup.setHubCanvasPaused(true);
    const refused = store.captureSceneOps(() => patch("bad"));
    expect(refused.value).toMatchObject({ ok: false, paused: true });
    expect(await refused.confirmed).toBe(false);
    expect(store.readWorkingBucket(bucket)[1].name).toBe("good");
    popup.setHubCanvasPaused(false);
    await store.settleSceneStoreForTest(); expect(await first.confirmed).toBe(true);
    expect(store.readConfirmedBucket(bucket)[1].name).toBe("good");
  });
  it("A·B 묶음은 통째로 보존하고 뒤의 허용된 B 연산은 유지한다", async () => {
    store.delaySceneStoreWritesForTest(20);
    store.applySceneOp(all => { all[bucket] = all[bucket].map(item => ({ ...item, name: item.name + "1" })); return { write: true, value: null }; });
    edit("b", "b2");
    await detach(); store.setAsidePendingWrites(true);
    await store.settleSceneStoreForTest();
    expect(store.readWorkingBucket(bucket).map(item => item.name)).toEqual(["a", "b2"]);
    expect(store.sceneStoreConflicts().map(item => item.theirs?.name)).toEqual(["a1", "b1"]);
  });
  it("공책의 뗀 씬 본문과 d/r/ob·기준·복원 표식은 함께 보류한다", async () => {
    await detach();
    const result = await store.sceneNotebookTransaction(["restore"], (all, meta) => {
      all[bucket] = all[bucket].filter(item => item.id !== "a");
      meta.restore = "앞당기면 안 됨"; meta[store.notebookKey("d", bucket, "a")] = { intentId: "bad" };
      return { changed: true, value: "wrong" };
    });
    expect(result.ok).toBe(false);
    expect(store.readConfirmedBucket(bucket).map(item => item.id)).toEqual(["a", "b"]);
    expect(await store.readSceneStoreMeta("restore", () => true)).toMatchObject({ ok: true, value: undefined });
  });
  it("비켜 둔 생성 연산에 의존하는 뒤 편집도 원래 순서의 차이로 보존한다", async () => {
    store.delaySceneStoreWritesForTest(20);
    store.applySceneOp(all => { all[bucket] = [...all[bucket].map(item => ({ ...item, name: item.name + "1" })), scene("new")]; return { write: true, value: null }; });
    edit("new", "마지막 입력");
    await detach(); store.setAsidePendingWrites(true);
    await store.settleSceneStoreForTest();
    expect(store.readWorkingBucket(bucket).map(item => item.id)).toEqual(["a", "b"]);
    expect(store.sceneStoreConflicts().some(item => item.sceneId === "new" && item.theirs?.name === "마지막 입력")).toBe(true);
  });
  it("재생 함수가 소유권 변경 뒤 자체적으로 no-op이 되어도 접수한 효과를 보존한다", async () => {
    store.delaySceneStoreWritesForTest(20);
    let current = true;
    store.applySceneOp(all => {
      if (!current) return { write: false, value: false };
      all[bucket] = all[bucket].map(item => item.id === "a" ? { ...item, name: "received" } : item);
      return { write: true, value: true };
    });
    current = false; await detach(); store.setAsidePendingWrites(true);
    await store.settleSceneStoreForTest();
    expect(store.readWorkingBucket(bucket)[0].name).toBe("a");
    expect(store.sceneStoreConflicts().some(item => item.sceneId === "a" && item.theirs?.name === "received")).toBe(true);
  });
  it("정확히 같은 공책 본문은 메타만 진행하고 창을 회수하지 않는다", async () => {
    await detach();
    const result = await store.sceneNotebookTransaction(["base"], (all, meta) => {
      all[bucket] = structuredClone(all[bucket]); meta.base = "ok";
      return { changed: false, value: true };
    });
    expect(result).toEqual({ ok: true, value: true });
    expect(popup.getSceneWindows()).toHaveLength(1);
  });
  it("전체 가져오기·옛 자료 흡수는 기준 표식까지 보호한다", async () => {
    await detach();
    expect(await store.mergeSceneStoreDump({ buckets: { [bucket]: [scene("new")] }, conflicts: [] }, (local, incoming) => ({ next: [...local, ...incoming], added: 1, recovered: 0 }))).toBeNull();
    expect(await store.absorbLegacyScenes({ [bucket]: [{ ...scene("a"), name: "legacy" }] })).toBeNull();
    expect(store.readConfirmedBucket(bucket)[0].name).toBe("a");
  });
  it("새 임대 세대의 입력은 실패한 옛 merge와 합치지 않는다", async () => {
    store.setSceneLeaseGeneration("local", "old");
    store.failSceneStoreWritesForTest(true);
    const data = await import("../src/lib/scenes");
    const first = store.captureSceneOps(() => data.updateScene(null, "a", { camera: { x: 1, y: 0, z: 1 } }));
    await store.settleSceneStoreForTest();
    store.setSceneLeaseGeneration("local", "new");
    data.updateScene(null, "a", { camera: { x: 2, y: 0, z: 1 } });
    expect(store.sceneStoreLoadForTest().pending).toBe(2);
    store.failSceneStoreWritesForTest(false);
    await store.settleSceneStoreForTest();
    expect(await first.settled).toBe(true);
    expect(store.readConfirmedBucket(bucket)[0].camera?.x).toBe(2);
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
  it("confirmedOnly 귀속은 접수한 목적 키를 유지하고 다른 계정의 선행 귀속을 재판정한다", async () => {
    const account = await import("../src/lib/accountScope"); account.setAccountScope("first");
    store.writeSceneStoreAsOtherWindowForTest(all => { all._none = [scene("legacy")]; });
    await store.refreshSceneStoreForTest();
    const destination = "acct:first::_none";
    const assigned = store.captureSceneOps(() => store.applySceneOp(all => {
      if (!all._none?.length || all[destination]?.length) return { write: false, value: false };
      all[destination] = all._none; delete all._none;
      return { write: true, value: true };
    }, { confirmedOnly: true }));
    account.setAccountScope("second");
    store.writeSceneStoreAsOtherWindowForTest(all => { all["acct:winner::_none"] = all._none; delete all._none; });
    await store.settleSceneStoreForTest(); expect(await assigned.confirmed).toBe(true);
    expect(store.readConfirmedBucket(destination)).toEqual([]);
    expect(store.readConfirmedBucket("acct:second::_none")).toEqual([]);
    expect(store.readConfirmedBucket("acct:winner::_none")[0].id).toBe("legacy");
    expect(store.sceneStoreConflicts()).toEqual([]);
  });
});

it.each(["trashedAt", "trashBatch", "trashRoot"])("handover cannot replace a coordinator's Trash metadata: %s", async field => {
  const scenes = await import("../src/lib/scenes");
  const current = scene("a"), changed = { ...current, [field]: field === "trashedAt" ? 123 : "a" };
  const context = { account: "local", bucket, sceneId: "a", windowId: "window", documentId: "document", handoffId: "handoff" };
  expect(scenes.adoptCanvasSceneWrites([{ bucket, changed: [changed], created: [], removed: [] }], context)).toBe(true);
  await store.settleSceneStoreForTest();
  expect(store.readConfirmedBucket(bucket).find(s => s.id === "a")).toEqual(current);
  expect(store.readConfirmedBucket(bucket).some(s => s.id !== "a" && s.localNotebookCopy === "stale_handover")).toBe(true);
});
