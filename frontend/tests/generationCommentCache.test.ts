import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../src/api";
import { setAccountScope } from "../src/lib/accountScope";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("generation comment hover and open", () => {
  const reply = (text: string) => ({ ok: true, json: async () => [{ text }] });

  it("shares a pending hover with the initial open only", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply("hover")).mockResolvedValue(reply("next"));
    vi.stubGlobal("fetch", fetch);
    api.prefetchGenComments("pending-hover");
    const open = api.genComments("pending-hover");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await open)[0].text).toBe("hover");
    expect((await api.genComments("pending-hover"))[0].text).toBe("next");
  });

  it.each([999, 1000])("opens %i ms after hover completion, reusing a fresh result once", async age => {
    const now = vi.spyOn(Date, "now").mockReturnValue(5000);
    const id = "finished-" + age;
    const fetch = vi.fn().mockResolvedValueOnce(reply("hover")).mockResolvedValue(reply("next"));
    vi.stubGlobal("fetch", fetch);
    api.prefetchGenComments(id);
    await vi.waitFor(() => expect(api.genCommentsCached(id)?.[0].text).toBe("hover"));
    now.mockReturnValue(5000 + age);
    expect((await api.genComments(id))[0].text).toBe(age < 1000 ? "hover" : "next");
    expect(fetch).toHaveBeenCalledTimes(age < 1000 ? 1 : 2);
    expect((await api.genComments(id))[0].text).toBe("next");
    expect(fetch).toHaveBeenCalledTimes(age < 1000 ? 2 : 3);
  });

  it("drops both pending and completed hovers on an account round trip", async () => {
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("localStorage", memoryStorage());
    setAccountScope("first");
    const fetch = vi.fn().mockResolvedValueOnce(reply("old")).mockResolvedValueOnce(reply("late"))
      .mockResolvedValue(reply("new"));
    vi.stubGlobal("fetch", fetch);
    api.prefetchGenComments("completed-trip");
    await vi.waitFor(() => expect(api.genCommentsCached("completed-trip")).toBeDefined());
    api.prefetchGenComments("pending-trip");
    setAccountScope("second");
    setAccountScope("first");
    expect(api.genCommentsCached("completed-trip")).toBeUndefined();
    expect((await api.genComments("pending-trip"))[0].text).toBe("new");
    expect((await api.genComments("completed-trip"))[0].text).toBe("new");
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe("generation comment cache account boundary", () => {
  it("같은 생성물 id라도 다른 로그인 계정의 캐시를 보여주지 않는다", async () => {
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue([
        { id: "c1", author: "u1", author_name: "A", text: "private-a", created_at: "", parent_id: null },
      ]),
    }));

    setAccountScope("a@example.com");
    await api.genComments("same-gen");
    expect(api.genCommentsCached("same-gen")?.[0]?.text).toBe("private-a");

    setAccountScope("b@example.com");
    expect(api.genCommentsCached("same-gen")).toBeUndefined();
  });
});

it("discards a pending thread before caching it or updating the panel in another account", async () => {
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("localStorage", memoryStorage());
  setAccountScope("first@example.test");
  let done!: (response: unknown) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise(resolve => { done = resolve; })));
  const old = api.genComments("pending");
  setAccountScope("second@example.test");
  done({ ok: true, json: async () => [{ text: "stale" }] });
  await expect(old).rejects.toThrow();
  expect(api.genCommentsCached("pending")).toBeUndefined();
  setAccountScope("first@example.test");
  expect(api.genCommentsCached("pending")).toBeUndefined();
});

it("stops before chunk two on a server/epoch round trip", async () => {
  const { configureOperationContext } = await import("../src/app/operationContext");
  const scope = (key: string) => configureOperationContext({ key, ready: true, serverOrigin: key, authority: "team" });
  scope("a");
  const fetch = vi.fn(async () => {
    scope("b"); scope("a");
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetch);
  await expect(api.commentCounts(Array.from({ length: 501 }, (_, i) => String(i)))).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["first", "shared", "revision"])("only cancels the %s stats waiter", async which => {
  api.invalidateGenerationStats();
  const controller = new AbortController();
  let done!: (response: unknown) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { done = resolve; }))
    .mockResolvedValue({ ok: true, json: async () => ({ unread_count: 2 }) });
  vi.stubGlobal("fetch", fetch);
  const first = api.generationStats(which === "first" ? controller.signal : undefined).catch(e => e.name);
  if (which === "revision") api.invalidateGenerationStats();
  const second = api.generationStats(which === "first" ? undefined : controller.signal).catch(e => e.name);
  controller.abort();
  const cancelled = which === "first" ? first : second;
  const early = await Promise.race([cancelled, new Promise(resolve => setTimeout(resolve, 0))]);
  done({ ok: true, json: async () => ({ unread_count: 1 }) });
  const other = await (which === "first" ? second : first);
  await cancelled;
  api.invalidateGenerationStats();
  expect(early).toBe("AbortError");
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
  if (which !== "revision") expect(other.unread_count).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("a late failure on a previous connection cannot evict the new stats", async () => {
  const { configureOperationContext } = await import("../src/app/operationContext");
  const scope = (key: string) => configureOperationContext({ key, ready: true, serverOrigin: key, authority: "team" });
  let fail!: (error: Error) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValue({ ok: true, json: async () => ({ unread_count: 3 }) });
  vi.stubGlobal("fetch", fetch);
  scope("old");
  const old = api.generationStats().catch(e => e.message);
  scope("new");
  expect((await api.generationStats()).unread_count).toBe(3);
  fail(new Error("offline"));
  expect(await old).toBe("offline");
  expect((await api.generationStats()).unread_count).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(2);
  api.invalidateGenerationStats();
});

it("shares stats and queues a single read after a change during a request", async () => {
  let done!: (response: unknown) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { done = resolve; }))
    .mockResolvedValue({ ok: true, json: async () => ({ unread_count: 2 }) });
  vi.stubGlobal("fetch", fetch);
  const old = api.generationStats().catch(() => null);
  api.invalidateGenerationStats();
  const next = [api.generationStats(), api.generationStats()];
  expect(fetch).toHaveBeenCalledTimes(1);
  done({ ok: true, json: async () => ({ unread_count: 1 }) });
  expect(await old).toBeNull();
  expect((await Promise.all(next)).map(s => s.unread_count)).toEqual([2, 2]);
  expect((await api.generationStats()).unread_count).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(2);
});
