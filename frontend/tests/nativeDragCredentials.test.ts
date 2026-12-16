// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { assetsApi, nativeDragTraceEnabled, traceNativeDragEdge } from "../src/lib/assetsApi";
import { getAuthToken, setAuthToken } from "../src/lib/http";

const originalToken = getAuthToken();
afterEach(() => {
  setAuthToken(originalToken);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["fixture-bearer", null])("sends credentials according to Bearer availability: %s", async token => {
  setAuthToken(token);
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ dropped: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetcher);
  const signal = new AbortController().signal;
  await assetsApi.nativeGenerationDrag(["g"], false, 100, signal);
  await assetsApi.nativeGenerationDrag(["g"], true, 100, signal);
  await assetsApi.nativeAssetDrag("P", ["a.png"], 100, signal);
  for (const [, init] of vi.mocked(fetch).mock.calls) {
    if (token) {
      expect(init?.credentials).toBe("omit");
      expect(init?.headers).toHaveProperty("Authorization", `Bearer ${token}`);
    } else {
      expect(init).not.toHaveProperty("credentials");
      expect(init?.headers).not.toHaveProperty("Authorization");
    }
    expect(init?.headers).toHaveProperty("X-MVHub-Expect-Account");
    expect(init?.signal).toBe(signal);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("leaves other asset requests on their existing credentials behavior", async () => {
  setAuthToken("fixture-bearer");
  vi.stubGlobal("fetch", vi.fn(async () => new Response('{"supported":true}', { status: 200 })));
  await assetsApi.nativeAssetDragCapabilities();
  expect(vi.mocked(fetch).mock.calls[0][1]).not.toHaveProperty("credentials");
});

it("trace off performs no timing or trace formatting for a native start", async () => {
  expect(nativeDragTraceEnabled()).toBe(false);
  vi.stubGlobal("fetch", vi.fn(async () => new Response('{"dropped":false}', { status: 200 })));
  const now = vi.spyOn(performance, "now");
  const origin = vi.spyOn(performance, "timeOrigin", "get");
  const output = vi.spyOn(console, "info").mockImplementation(() => {});
  await assetsApi.nativeGenerationDrag(["private-generation"], false, 100, new AbortController().signal);
  expect(now).not.toHaveBeenCalled();
  expect(origin).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls[0][1]?.headers).not.toHaveProperty("X-MVHub-Drag-Trace-Request");
});

it("trace on measures the edge scope immediately before actual fetch and clears it", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__", true);
  expect(nativeDragTraceEnabled()).toBe(true);
  const order: string[] = [];
  const output = vi.spyOn(console, "info").mockImplementation(() => { order.push("trace"); });
  vi.spyOn(performance, "now").mockReturnValue(37);
  vi.stubGlobal("fetch", vi.fn(async () => {
    order.push("fetch"); return new Response('{"dropped":false}', { status:200 });
  }));
  const finish = traceNativeDragEdge(12, 100, 8);
  try {
    await assetsApi.nativeGenerationDrag(["private-generation"], true, 1000, new AbortController().signal);
    await assetsApi.nativeGenerationDrag(["private-generation"], false, 1001, new AbortController().signal);
  } finally { finish(); }
  await assetsApi.nativeGenerationDrag(["private-generation"], false, 1002, new AbortController().signal);
  expect(order).toEqual(["fetch", "fetch", "trace", "fetch"]);
  expect(output).toHaveBeenCalledTimes(1);
  expect(output).toHaveBeenCalledWith("native_drag", expect.objectContaining({
    stage:"frontend_edge_to_fetch", cards:100, started_at_ms:1001, elapsed_ms:25,
    request_id: expect.stringMatching(/^\d+:\d+$/),
  }));
  const entry = output.mock.calls[0][1];
  expect(entry.segments.map((segment: { stage: string }) => segment.stage))
    .toEqual(["pointer_event", "callback_enter", "json_begin", "json_end", "fetch"]);
  expect(entry.segments[0]).toEqual({ stage:"pointer_event", at_ms:8, elapsed_ms:-4 });
  expect(vi.mocked(fetch).mock.calls[1][1]?.headers).toHaveProperty("X-MVHub-Drag-Trace-Request", entry.request_id);
  expect(vi.mocked(fetch).mock.calls[0][1]?.headers).not.toHaveProperty("X-MVHub-Drag-Trace-Request");
  expect(vi.mocked(fetch).mock.calls[2][1]?.headers).not.toHaveProperty("X-MVHub-Drag-Trace-Request");
  expect(JSON.stringify(entry)).not.toContain("private-generation");
});

it("trace output failures neither prevent fetch nor retain an abandoned edge scope", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__", true);
  vi.spyOn(console, "info").mockImplementation(() => { throw new Error("diagnostic sink closed"); });
  vi.stubGlobal("fetch", vi.fn(async () => new Response('{"dropped":false}', {status:200})));
  const abandoned = traceNativeDragEdge(10, 1);
  abandoned();
  await Promise.resolve();
  await assetsApi.nativeGenerationDrag(["g"], false, 100, new AbortController().signal);
  expect(vi.mocked(fetch).mock.calls[0][1]?.headers).not.toHaveProperty("X-MVHub-Drag-Trace-Request");
  const finish = traceNativeDragEdge(12, 1);
  try { await assetsApi.nativeGenerationDrag(["g"], false, 101, new AbortController().signal); }
  finally { finish(); }
  expect(fetch).toHaveBeenCalledTimes(2);
});
