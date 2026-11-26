// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scene } from "../src/lib/scenes";
import type { CanvasDocumentPort } from "../src/features/canvas/session";
const io = vi.hoisted(() => ({ get: vi.fn(), locate: vi.fn() }));
vi.mock("../src/api", () => ({ api: { getGeneration: io.get, locateAssets: io.locate } }));
const bucket = "local::_none", origin = { hub_id: "hub", device_id: "device" };
const target = (sceneId: string) => ({ account: "local", bucket, sceneId });
let store: typeof import("../src/lib/sceneStore"), popup: typeof import("../src/lib/popupWindows");
let held: string[];
beforeEach(async () => {
  vi.resetModules(); vi.resetAllMocks(); localStorage.clear(); sessionStorage.clear(); window.name = "";
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.spyOn(window, "open").mockReturnValue(null);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected network"); }));
  held = [];
  Object.defineProperty(navigator, "locks", { configurable: true, value: { query: async () => ({ held: held.map(name => ({ name })) }), request: () => new Promise(() => {}) } });
  store = await import("../src/lib/sceneStore"); popup = await import("../src/lib/popupWindows");
  const { comfySceneFingerprints } = await import("../src/lib/sceneComfyInputs");
  const scenes: Scene[] = ["a", "b"].map(id => {
    const value: Scene = { id, name: id, created_at: 1, cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}" } }], edges: [],
      workspace: { id: "w", name: "w" }, comfyCardRuns: { c: { groupId: `group-${id}`, groupSeq: 1 } } };
    value.comfyRuns = [{ version: 1, attemptId: `run-${id}`, cardId: "c", copyIndex: 0, runGroupId: `group-${id}`, groupSeq: 1,
      originHubId: origin.hub_id, originDeviceId: origin.device_id, localState: "submitted", ...comfySceneFingerprints(value, "c")! }];
    return value;
  });
  await store.initSceneStore(() => ({ [bucket]: scenes }), null, () => true);
  store.setSceneOwnershipGate(popup.allowsSceneChanges, popup.sceneOwnershipToken);
});
afterEach(() => { store.resetSceneStoreForTest(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, "locks"); });
async function detach(id: string) { held.push(popup.sceneWindowLock(target(id))); await popup.findSceneWindows(); }
async function port() { return (await import("../src/features/canvas/session")).createCanvasDocumentPort({ flushPending: () => {} }); }
const resolution = (id: string) => ({ attempt_id: `run-${id}`, state: "saved" as const, result_revision: 1, origin,
  outputs: [{ output_key: "out", kind: "image" as const, generation_id: `gen-${id}`, state: "saved" }] });
const api = () => ({ canvasOrigin: vi.fn(async () => origin),
  resolveCanvasRuns: vi.fn(async (ids: string[]) => ({ runs: ids.map(id => resolution(id.slice(4))) })),
  ackCanvasRun: vi.fn(async request => ({ ...request, state: "linked" as const, origin, outputs: [] })),
});

describe("배경 작업의 조회·저장·ACK/complete 경계", () => {
  it.each(["success", "failure", "abort"])("레퍼런스 찾기는 %s 뒤 씬 이동 제한을 푼다", async outcome => {
    store.applySceneOp(all => {
      all[bucket] = all[bucket].map(scene => scene.id === "a" ? { ...scene, cards: [{ id: "ref", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "asset:imports|a.png" }] }] } : scene);
      return { write: true, value: null };
    });
    await store.settleSceneStoreForTest();
    let resolve!: (reply: unknown) => void, reject!: (reason: unknown) => void;
    io.locate.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
    const controller = new AbortController();
    const { findSceneAssetRefs } = await import("../src/lib/sceneAssetRelink");
    const result = findSceneAssetRefs("a", {}, controller.signal).then(value => value, error => error);
    await Promise.resolve();
    expect(io.locate).toHaveBeenCalledOnce();
    expect(await popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "busy" });
    if (outcome === "success") resolve({ fixed: [], unresolved: [], missing: [], local: [] });
    else { if (outcome === "abort") controller.abort(); reject(new Error("locate failed")); }
    const finished = await result;
    if (outcome === "failure") expect(finished).toBeInstanceOf(Error);
    else expect(finished.aborted).toBe(outcome === "abort");
    expect(await popup.openSceneWindow(target("a"))).toEqual({ ok: false, reason: "blocked" });
  });
  it("다른 창에 있는 씬의 레퍼런스 찾기는 읽을 수 있는 안내로 거절한다", async () => {
    await detach("a");
    const { findSceneAssetRefs } = await import("../src/lib/sceneAssetRelink");
    await expect(findSceneAssetRefs("a", {})).rejects.toThrow("씬이 다른 창에 열려 있습니다");
    expect(io.locate).not.toHaveBeenCalled();
  });
  it.each(["held", "absent", "failed"] as const)("부모가 닫힌 통째 창도 현재 메인 잠금을 확인한 뒤 pause를 푼다: %s", async state => {
    vi.useFakeTimers();
    window.name = "contenthub-canvas";
    vi.stubGlobal("opener", { closed: true });
    const query = vi.spyOn(navigator.locks, "query").mockImplementation(async () => {
      if (state === "failed") throw new Error("query denied");
      return { held: state === "held" ? [{ name: "mvhub-scene-writer" }] : [], pending: [] };
    });
    const features = await import("../src/lib/hubFeatures");
    features.setHubFeatures(["scene_writer_confirm_v1"]);
    const writer = await import("../src/lib/sceneWriter");
    try {
      writer.startSceneWriter(); popup.setHubCanvasPaused(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(query).toHaveBeenCalledOnce();
      expect(popup.isCanvasFloating()).toBe(state !== "absent");
    } finally {
      features.setHubFeatures([]); vi.clearAllTimers(); vi.useRealTimers();
    }
  });
  it("자기 씬 실행만 조회하고 로컬 확정 뒤 ACK한다", async () => {
    await detach("a");
    const service = api();
    service.ackCanvasRun.mockImplementation(async request => {
      const saved = store.readConfirmedBucket(bucket).find(scene => scene.id === "b")!;
      expect(saved.cards[0].genId).toBe("gen-b"); expect(saved.comfyRuns![0].localState).toBe("applied");
      return { ...request, state: "linked", origin, outputs: [] };
    });
    await (await import("../src/lib/useCanvasComfyRuns")).recoverCanvasComfyRuns({ canvasDocument: await port(), api: service, canWrite: () => true });
    expect(service.resolveCanvasRuns).toHaveBeenCalledExactlyOnceWith(["run-b"]);
    expect(service.ackCanvasRun).toHaveBeenCalledOnce();
    expect(store.readConfirmedBucket(bucket).find(scene => scene.id === "a")!.comfyRuns![0].localState).toBe("submitted");
  });
  it("조회 중 소유권을 잃으면 결과를 저장하거나 ACK하지 않는다", async () => {
    const service = api();
    service.resolveCanvasRuns.mockImplementation(async ids => { await detach("a"); return { runs: ids.map(id => resolution(id.slice(4))) }; });
    await (await import("../src/lib/useCanvasComfyRuns")).recoverCanvasComfyRuns({ canvasDocument: await port(), api: service, canWrite: () => true });
    expect(service.ackCanvasRun).not.toHaveBeenCalled();
    expect(store.readConfirmedBucket(bucket)[0].cards[0].genId).toBeUndefined();
  });
  it("저장 응답 직전에 소유권이 바뀌면 ACK를 금지한다", async () => {
    const document = await port(), commit = document.commit;
    document.commit = (at, command) => {
      const write = commit(at, command);
      return { ...write, confirmed: write.confirmed.then(async ok => { await detach(at.sceneId); return ok; }) };
    };
    const service = api();
    await (await import("../src/lib/useCanvasComfyRuns")).recoverCanvasComfyRuns({ canvasDocument: document, api: service, canWrite: () => true });
    expect(service.ackCanvasRun).not.toHaveBeenCalled();
  });
  it("MCP 결과 조회 뒤 소유권 거절은 부착 성공·complete가 아니다", async () => {
    const workspace = { scope: "team" as const, id: "w", name: "w" };
    io.get.mockImplementation(async id => { await detach("a"); return { id, workspace_scope: "team", workspace_id: "w", status: "done" }; });
    const refresh = vi.fn();
    const result = await (await import("../src/lib/mcpCanvasTasks")).attachMcpCanvasTask({ id: "task", scene_id: "a", workspace, generation_ids: ["g"], status: "pending" }, workspace,
      { flushScenePending: () => {}, refreshSceneById: refresh }, () => true);
    expect(result).toBe(false); expect(refresh).not.toHaveBeenCalled();
    expect(store.readWorkingBucket(bucket)[0].mcpAttachmentReceipts).toBeUndefined();
  });
  it("잘못된 창은 한 번짜리를 접수하지 않고 정상 접수는 끝날 때까지 그 씬만 붙잡는다", async () => {
    await detach("a"); expect(popup.beginSceneWork(target("a"))).toBeNull();
    const one = popup.beginSceneWork(target("b"))!, two = popup.beginSceneWork(target("b"))!;
    expect(await popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "busy" });
    one(); one(); expect(await popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "busy" });
    two(); vi.spyOn(window, "open").mockReturnValue(null);
    expect(await popup.openSceneWindow(target("b"))).toEqual({ ok: false, reason: "blocked" });
  });
  it("문서 포트는 비소유 씬 읽기를 허용하고 그 씬 쓰기는 거절한다", async () => {
    await detach("a"); const document: CanvasDocumentPort = await port();
    expect(document.snapshot({ accountNamespace: "local", sceneId: "a" })?.id).toBe("a");
    const write = document.commit({ accountNamespace: "local", sceneId: "a" }, { type: "recordCamera", camera: { x: 3, y: 2, z: 1 } });
    expect(write.queued).toBe(false); expect(await write.confirmed).toBe(false);
  });
});
