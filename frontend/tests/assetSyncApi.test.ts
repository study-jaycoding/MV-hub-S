// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { assetsApi as api } from "../src/lib/assetsApi";
import { invalidateOperationContext } from "../src/app/operationContext";
import { indexAssetReceipts, type AssetSyncReceipt } from "../src/shared/contracts/assets";

afterEach(() => vi.unstubAllGlobals());
const ok = () => new Response('{"items":[]}', { headers: { "Content-Type": "application/json" } });

it("shares only pending reads of the same view and operation", async () => {
  const fetcher = vi.fn(async () => ok());
  vi.stubGlobal("fetch", fetcher);
  const first = api.assetSyncStatus();
  expect(api.assetSyncStatus("full")).toBe(first);
  const items = api.assetSyncStatus("items");
  expect(items).not.toBe(first);
  expect(api.assetSyncStatus("items")).toBe(items);
  invalidateOperationContext();
  const next = api.assetSyncStatus();
  expect(next).not.toBe(first);
  await Promise.all([first, items, next]);
  await api.assetSyncStatus();
  await api.resolveManagedAssets([], "p");
  expect(fetcher.mock.calls.map(c => (c as unknown[])[0])).toEqual(
    ["status?view=full", "status?view=items", "status?view=full", "status?view=full",
      "resolve?view=items"].map(p => "/api/local-asset-sync/" + p));
});

it("failed reads and reads preceding mutations are never reused", async () => {
  let finish!: (response: Response) => void;
  const fetcher = vi.fn(async () => ok()).mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", fetcher);
  await expect(api.assetSyncStatus()).rejects.toThrow();
  for (const mutate of [() => api.registerAssetReference("a", {}), () => api.retryAssetSync(),
    () => api.controlAssetDestinations("remove", "", []), () => api.importAssetGenerations("a", "", [])]) {
    fetcher.mockImplementationOnce(() => new Promise<Response>(done => { finish = done; }));
    const old = api.assetSyncStatus();
    await mutate();
    const fresh = api.assetSyncStatus();
    expect(fresh).not.toBe(old);
    finish(ok());
    await Promise.all([old, fresh]);
  }
});

it("keeps every proof for a SHA-only reference", () => {
  const row = { asset_content_id: "sha256:x", project_id: "p", owner_uid: "u", storage_id: "s",
    state: "ready", server_origin: "https://a/" } as AssetSyncReceipt;
  const rows = ["a", "b"].map(id => ({ ...row, supersedes_location_id: id }));
  const index = indexAssetReceipts([...rows, { ...row, server_origin: "https://b" }], "https://a");
  expect(index({ content_sha: "x", target_project_id: "p" }).ready).toEqual(rows);
});
