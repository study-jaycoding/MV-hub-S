import { afterEach, expect, it, vi } from "vitest";
import { comfyApi } from "../src/lib/comfyApi";
import type { ComfyCanvasResolution } from "../src/lib/comfyRunState";
import { setHubFeatures } from "../src/lib/hubFeatures";

afterEach(() => { vi.unstubAllGlobals(); setHubFeatures([]); });

it("blocks_set_without_destination_capability", async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ outputs: [], prompt_id: "fake" })));
  vi.stubGlobal("fetch", fetcher);
  const context = { workspace: { scope: "unknown" as const, id: null, name: null }, editedKeys: [],
    destination: { project_id: null, folder_path: null, tags: [] } };
  setHubFeatures([]);
  await expect(comfyApi.run("{}", {}, [], undefined, undefined, undefined, context)).rejects.toThrow("SET");
  expect(fetcher).not.toHaveBeenCalled();
  setHubFeatures(["comfy_set_destination_v1"]);
  await comfyApi.run("{}", {}, [], undefined, undefined, undefined, context);
  const form = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
  expect(form.get("folder_path")).toBe(""); expect(form.get("tags")).toBe("[]");
  await comfyApi.run("{}", {}, []);
  const legacy = (fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body as FormData;
  expect(legacy.has("folder_path")).toBe(false); expect(legacy.has("tags")).toBe(false);
});
it("set_destination_is_frozen_and_fingerprinted sends the fallback project separately from its SET origin", async () => {
  setHubFeatures(["comfy_set_destination_v1"]);
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ outputs: [], prompt_id: "fake" })));
  vi.stubGlobal("fetch", fetcher);
  await comfyApi.run("{}", {}, [], "changed", undefined, undefined, {
    workspace: { scope: "personal", id: null, name: null }, editedKeys: [],
    destination: { project_id: "P", folder_path: null, tags: ["start"], project_from_set: false },
  });
  const form = (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
  expect(form.get("project_id")).toBe("P");
  expect(form.get("project_from_set")).toBe("false");
});

it("resolve와 반복 ACK가 백엔드 필드 이름과 linked 응답을 보존한다", async () => {
  const result: ComfyCanvasResolution = { attempt_id: "attempt", state: "saved", result_revision: 7,
    outputs: [{ output_key: "text:1", kind: "text", text: "hello", state: "text" }], origin: { hub_id: "hub", device_id: "pc" } };
  const linked = { ...result, state: "linked", disposition: "attached", outputs: [] };
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ runs: [result] })))
    .mockImplementation(() => Promise.resolve(new Response(JSON.stringify(linked))));
  vi.stubGlobal("fetch", fetcher);
  expect(await comfyApi.resolveCanvasRuns(["attempt"])).toEqual({ runs: [result] });
  const receipt = { attempt_id: "attempt", result_revision: 7, disposition: "attached" as const };
  expect(await comfyApi.ackCanvasRun(receipt)).toEqual(linked);
  expect(await comfyApi.ackCanvasRun(receipt)).toEqual(linked);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/api/comfy/canvas-runs/resolve", "/api/comfy/canvas-runs/ack", "/api/comfy/canvas-runs/ack",
  ]);
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ attempt_ids: ["attempt"] });
  expect(fetcher.mock.calls.slice(1).map(([, request]) => JSON.parse(request.body))).toEqual([receipt, receipt]);
});

it("없는 UUID의 resolve 응답에서 원본을 얻고 식별자가 없으면 제출 준비를 거절한다", async () => {
  const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ runs: [{
    state: "not_found", origin: { hub_id: "hub", device_id: "pc" },
  }] }))));
  vi.stubGlobal("fetch", fetcher);
  expect(await comfyApi.canvasOrigin()).toEqual({ hub_id: "hub", device_id: "pc" });
  expect(JSON.parse(fetcher.mock.calls[0][1].body).attempt_ids[0]).toMatch(/^[\da-f-]{36}$/);
  fetcher.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ runs: [] }))));
  await expect(comfyApi.canvasOrigin()).rejects.toThrow("원본");
});
