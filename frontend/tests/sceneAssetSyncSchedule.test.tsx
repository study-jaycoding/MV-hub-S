// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureOperationContext, configureOperationContext } from "../src/app/operationContext";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { startAssetSyncSchedule } from "../src/lib/useSceneCoordination";
import { syncSceneAssetReferences } from "../src/lib/sceneAssetRelink";
import { loadSceneHistory, saveSceneHistory, noteLocalSceneEdit } from "../src/lib/sceneUndoStore";
import type { Scene } from "../src/lib/scenes";
import { saveStoredWorkspaceContext } from "../src/lib/workspaceContext";
import { STORAGE_KEYS } from "../src/lib/storageKeys";

const mock = vi.hoisted(() => ({
  status: vi.fn(), register: vi.fn(), resolve: vi.fn(), scenes: [] as Scene[], token: "main",
}));
vi.mock("../src/api", () => ({ api: {
  assetSyncStatus: mock.status, registerAssetReference: mock.register, resolveManagedAssets: mock.resolve,
} }));
vi.mock("../src/lib/scenes", async original => ({
  ...await original<typeof import("../src/lib/scenes")>(), listScenes: () => mock.scenes,
}));
vi.mock("../src/lib/popupWindows", async original => ({
  ...await original<typeof import("../src/lib/popupWindows")>(), ownsScene: () => true, sceneOwnershipToken: () => mock.token,
}));

const workspace = { scope: "team" as const, name: null, id: "a" };
const config = { key: "hub", serverOrigin: "https://server", authority: "local" as const, ready: true };
const source = { file_path: "asset:imports|cap.png", type: "image", target_project_id: "p" };
const cid = "sha256:" + "a".repeat(64);
const row = { project_id: "p", asset_content_id: cid, server_origin: config.serverOrigin, state: "retrying" };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let stop: () => void;
let scene: Scene;
let count = 0;
const start = () => { stop = startAssetSyncSchedule(() => ({}), () => false); };
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  configureOperationContext(config);
  saveStoredWorkspaceContext(workspace);
  mock.status.mockReset().mockResolvedValue({ items: [] });
  mock.register.mockReset().mockRejectedValue(new Error("offline"));
  mock.resolve.mockReset().mockResolvedValue({ items: [] });
  mock.token = "main";
  scene = { id: "schedule" + count++, name: "", edges: [], cards: [{ id: "c", kind: "reference", x: 0, y: 0 }] };
  mock.scenes = [scene];
});
afterEach(() => { stop?.(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("checks local fields only until 120 seconds, including position-only edits", async () => {
  start();
  await advance(1);
  scene.cards[0].x++;
  noteLocalSceneEdit(scene.id);
  await advance(119998);
  expect(mock.status).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(mock.status).toHaveBeenCalledTimes(2);
  expect(mock.status).toHaveBeenCalledWith("items");
});

it("detects a new reference within a tick and backs off failed registration", async () => {
  start();
  await advance(5001);
  scene.cards[0].refs = [source];
  await advance(4999);
  let calls = 1;
  for (const wait of [5000, 10000, 20000, 40000, 60000, 60000]) {
    await advance(wait - 1);
    expect(mock.register).toHaveBeenCalledTimes(calls++);
    await advance(1);
  }
  expect(mock.register).toHaveBeenCalledTimes(calls);
});

it("detects references added only to redo", async () => {
  start();
  await advance(1);
  const snap = { cards: scene.cards, edges: [], groups: [] };
  saveSceneHistory(scene.id, { undo: [], redo: [{ ...snap, cards: [{ ...scene.cards[0], refs: [source] }] }], lastCommit: snap });
  await advance(5000);
  expect(mock.register).toHaveBeenCalledTimes(1);
});

it("ignores unadoptable undo until it matches, with only the 120 second safety check", async () => {
  const lastCommit = { cards: [{ ...scene.cards[0], x: 1 }], edges: [], groups: [] };
  const undo = [{ ...lastCommit, cards: [{ ...scene.cards[0], refs: [source] }] }];
  const history = { lastCommit, undo, redo: [] };
  saveSceneHistory(scene.id, history);
  mock.register.mockResolvedValue({ asset_content_id: cid });
  expect(await syncSceneAssetReferences()).toMatchObject({
    pendingRegistration: 0, pendingResolve: 0, transferring: 0, pendingKey: "[]",
  });
  mock.status.mockClear();
  start();
  await advance(119999);
  expect(mock.status).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(mock.status).toHaveBeenCalledTimes(2);
  expect(mock.register).not.toHaveBeenCalled();
  expect(loadSceneHistory(scene.id)).toBe(history);
  mock.scenes = [{ ...scene, cards: lastCommit.cards }];
  await advance(5000);
  expect(mock.register).toHaveBeenCalledTimes(1);
  expect(loadSceneHistory(scene.id)?.undo[0].cards[0].refs?.[0].asset_content_id).toBe(cid);
});

it("a stale undo entry cannot mask a changed reference at the same path in the current scene", async () => {
  const snap = { cards: [{ ...scene.cards[0], refs: [source] }], edges: [], groups: [] };
  saveSceneHistory(scene.id, { lastCommit: snap, undo: [snap], redo: [] });
  start();
  await advance(1);
  expect(mock.register).not.toHaveBeenCalled();
  const changed = { ...source, content_sha: "b".repeat(64), bytes: 12 };
  mock.scenes = [{ ...scene, cards: [{ ...scene.cards[0], refs: [changed] }] }];
  await advance(5000);
  expect(mock.register).toHaveBeenCalledTimes(1);
  expect(mock.register.mock.calls[0][0]).toBe(source.file_path);
  expect(loadSceneHistory(scene.id)?.undo[0]).toBe(snap);
});

it("only counts related transfers and detects state changes and stable pending keys", async () => {
  scene.cards[0].refs = [{ ...source, asset_content_id: cid }];
  mock.status.mockResolvedValue({ items: [row, { ...row, project_id: "other", state: "queued" }] });
  const a = await syncSceneAssetReferences();
  expect(a).toMatchObject({ progress: false, pendingResolve: 1, pendingRegistration: 0, transferring: 0 });
  const b = await syncSceneAssetReferences({}, undefined, { previousKey: a.pendingKey });
  expect(b).toEqual(a);
  mock.status.mockResolvedValue({ items: [{ ...row, state: "uploading" }] });
  const c = await syncSceneAssetReferences({}, undefined, { previousKey: b.pendingKey });
  expect(c).toMatchObject({ progress: true, transferring: 1 });
  scene.cards[0].refs = [];
  expect(await syncSceneAssetReferences({}, undefined, { previousKey: c.pendingKey })).toMatchObject({ progress: true });
  expect(await syncSceneAssetReferences()).toMatchObject({ progress: false, saved: true });
});

it("hides without requests and coalesces focus, visibility and wake", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  start();
  dispatchAppEvent(APP_EVENTS.assetSyncWake);
  await advance(125000);
  expect(mock.status).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  dispatchAppEvent(APP_EVENTS.assetSyncWake);
  await advance(250);
  expect(mock.status).toHaveBeenCalledTimes(1);
});

it("retries a failed status at 5 seconds", async () => {
  mock.status.mockRejectedValueOnce(new Error("offline"));
  start();
  await advance(4999);
  expect(mock.status).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(mock.status).toHaveBeenCalledTimes(2);
});

it.each(["workspace", "ownership", "server"])("discards a late %s result and runs deferred work once", async kind => {
  scene.cards[0].refs = [source];
  let finish!: (value: unknown) => void;
  mock.status.mockReturnValueOnce(new Promise(done => { finish = done; }));
  start();
  if (kind === "workspace") {
    for (const id of ["b", "a"]) {
      saveStoredWorkspaceContext({ ...workspace, id });
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEYS.workspaceContext }));
    }
  } else if (kind === "ownership") mock.token = "new";
  else configureOperationContext({ ...config, serverOrigin: "https://new" });
  dispatchAppEvent(APP_EVENTS.assetSyncWake);
  dispatchAppEvent(APP_EVENTS.assetSyncWake);
  await advance(1000);
  expect(mock.status).toHaveBeenCalledTimes(1);
  finish({ items: [] });
  await advance(1);
  expect(mock.status).toHaveBeenCalledTimes(2);
  expect(mock.register).toHaveBeenCalledTimes(1);
});

it.each([false, true])("delivers prompt-only demand without writing scenes (floating %s)", async following => {
  if (!following) mock.scenes = [];
  scene.cards[0].refs = [source];
  const ready = vi.fn();
  window.addEventListener(APP_EVENTS.assetSyncReady, ready);
  try {
    stop = startAssetSyncSchedule(() => ({}), () => following);
    await advance(2);
    expect(mock.status).not.toHaveBeenCalled();
    dispatchAppEvent(APP_EVENTS.assetSyncDemand, { source: "prompt", operation: captureOperationContext(workspace),
      fingerprint: "tray", pending: true, progress: false });
    await advance(250);
    expect(mock.status).toHaveBeenCalledWith("items");
    expect(mock.register).not.toHaveBeenCalled();
    expect(Object.keys(ready.mock.calls[0][0].detail).sort()).toEqual(["items", "operation", "receipts"]);
  } finally {
    window.removeEventListener(APP_EVENTS.assetSyncReady, ready);
  }
});

it("keeps 5s for active transfers, resets after a state change, then backs off", async () => {
  scene.cards[0].refs = [{ ...source, asset_content_id: cid }];
  mock.status.mockResolvedValue({ items: [row] });
  start();
  await advance(5000);
  mock.status.mockResolvedValue({ items: [{ ...row, state: "queued" }] });
  await advance(10000);
  await advance(10000);
  expect(mock.status).toHaveBeenCalledTimes(5);
  mock.status.mockResolvedValue({ items: [{ ...row, state: "uploading" }] });
  await advance(5000);
  mock.status.mockResolvedValue({ items: [row] });
  await advance(10000);
  expect(mock.status).toHaveBeenCalledTimes(8);
  await advance(9999);
  expect(mock.status).toHaveBeenCalledTimes(8);
});

it("does not absorb a reference added during a read into the completed baseline", async () => {
  let finish!: (reply: unknown) => void;
  mock.status.mockReturnValueOnce(new Promise(done => { finish = done; }));
  start();
  scene.cards[0].refs = [source];
  finish({ items: [] });
  await advance(1);
  expect(mock.status).toHaveBeenCalledTimes(2);
  expect(mock.register).toHaveBeenCalled();
});
