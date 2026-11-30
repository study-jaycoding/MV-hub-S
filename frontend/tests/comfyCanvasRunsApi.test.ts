import { afterEach, expect, it, vi } from "vitest";
import { comfyApi } from "../src/lib/comfyApi";
import type { ComfyCanvasResolution } from "../src/lib/comfyRunState";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { v3ImageRefsFixture } from "./comfyDynamicFixture";
import { executeSceneComfy } from "../src/lib/sceneComfyExecutor";

it("B review 2d v3 Ref 2의 실제 run 요청은 두 번째 그림 칸과 실행 버전 1을 보낸다", async () => {
  const f = v3ImageRefsFixture(); setHubFeatures(["comfy_input_binding_v1"]);
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ outputs: [], prompt_id: "synthetic" })));
  vi.stubGlobal("fetch", fetcher);
  await executeSceneComfy({ cardId: f.card.id, cards: f.cards, edges: f.edges, genData: {}, refParents: {}, varySeed: false },
    { fetchMedia: async () => new Blob(["synthetic"]) });
  const request = fetcher.mock.calls.find(([url]) => url === "/api/comfy/run")!;
  const body = (request[1] as RequestInit).body as FormData;
  expect(body.get("input_binding_version")).toBe("1");
  const media = JSON.parse(body.get("media_meta") as string);
  expect(media).toHaveLength(1);
  expect(media[0].target).toEqual({ node_id: "2", field: "image" });
  expect(JSON.parse(body.get("content") as string)["1"].inputs.image).toBe("first.png");
  expect(JSON.parse(body.get("param_values") as string)["3|text"]).toBe("file text");
});

afterEach(() => { vi.unstubAllGlobals(); setHubFeatures([]); });

it("run_and_retry_send_protocol_2", async () => {
  vi.useFakeTimers();
  try {
    setHubFeatures(["comfy_canvas_runs_v1"]);
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError("lost response"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ outputs: [], prompt_id: "p" })));
    vi.stubGlobal("fetch", fetcher);
    const canvas_run = { attempt_id: "attempt", run_group_id: "group", group_seq: 1, copy_index: 0,
      scene_id: "s", card_id: "c", config_fp: "config", input_fp: "input" };
    const pending = comfyApi.run("{}", { "1|text": "prompt" }, [], "project", { canvas_run, save_meta: {}, isCurrent: () => true });
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(2);
    const first = fetcher.mock.calls[0][1], retry = fetcher.mock.calls[1][1];
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/comfy/run", "/api/comfy/run"]);
    for (const init of [first, retry]) expect(init.headers["X-MVHub-Comfy-Protocol"]).toBe("2");
    expect(retry.headers).toBe(first.headers); expect(retry.body).toBe(first.body);
    expect(first.body.get("run_key")).toBe(canvas_run.attempt_id);
    expect(JSON.parse(first.body.get("canvas_run"))).toEqual(canvas_run);
    expect(first.body.get("param_values")).toBe('{"1|text":"prompt"}');
  } finally { vi.useRealTimers(); }
});

it("legacy_body_is_unchanged", async () => {
  setHubFeatures([]);
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ outputs: [], prompt_id: "p" })));
  vi.stubGlobal("fetch", fetcher);
  await comfyApi.run("{}", { seed: 7 }, [], "project");
  const init = fetcher.mock.calls[0][1];
  expect(init.headers["X-MVHub-Comfy-Protocol"]).toBe("2");
  expect(Object.fromEntries(init.body.entries())).toEqual({ content: "{}", param_values: '{"seed":7}', media_meta: "[]", project_id: "project" });
});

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
