import { afterEach, expect, it, vi } from "vitest";
import { api, MergeTimingUnsupportedError } from "../src/api";

const timing = { durs: [1, null], total: 4, loop: true };
afterEach(() => { vi.unstubAllGlobals(); });

it.each([null, "0"])("rejects edited video without timing confirmation (%s) before reading the blob", async value => {
  const response = new Response("old", { headers: value ? { "X-MVHub-Merge-Timing": value } : {} });
  const cancel = vi.spyOn(response.body!, "cancel");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  const result = api.mergeVideos(["a", "b"], "cut", timing);
  await expect(result).rejects.toMatchObject({ name: "MergeTimingUnsupportedError" });
  await expect(result).rejects.toBeInstanceOf(MergeTimingUnsupportedError);
  expect(cancel).toHaveBeenCalledOnce();
  expect(response.bodyUsed).toBe(true);
});

it("accepts confirmed edits and unmarked plain merges", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response("edited", { headers: { "x-mvhub-merge-timing": "1" } }))
    .mockResolvedValueOnce(new Response("plain"));
  vi.stubGlobal("fetch", fetch);
  expect(await (await api.mergeVideos(["a", "b"], "cut", timing)).text()).toBe("edited");
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject(timing);
  expect(await (await api.mergeVideos(["a"], "full")).text()).toBe("plain");
});

it("preserves HTTP failure details for edited merges", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"detail":"invalid"}', { status: 422 })));
  await expect(api.mergeVideos(["a", "b"], "cut", timing)).rejects.toMatchObject({ status: 422, detail: "invalid" });
});
