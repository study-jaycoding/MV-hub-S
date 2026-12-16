import { afterEach, expect, it, vi } from "vitest";
import { blobOf } from "../src/features/canvas/gpu/gpuImage";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["headers", "body"])("공유 요청 %s 정지 시 취소, 늦은 응답 무시, 재시도", async stage => {
  vi.useFakeTimers();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const fetcher = vi.fn(async (_url: string, _options?: RequestInit) => {
    if (stage === "headers") await gate;
    return { ok: true, blob: async () => { await gate; return new Blob(["old"]); } };
  });
  vi.stubGlobal("fetch", fetcher);
  const url = "/stalled/" + stage;
  const first = blobOf(url);
  expect(blobOf(url)).toBe(first);
  await vi.advanceTimersByTimeAsync(30001);
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(await first).toBeNull();
  const fresh = new Blob(["new"]);
  fetcher.mockResolvedValueOnce({ ok: true, blob: async () => fresh });
  expect(await blobOf(url)).toBe(fresh);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(await blobOf(url)).toBe(fresh);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
