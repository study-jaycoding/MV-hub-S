// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { CutInfoPopup } from "../src/components/CutInfoPopup";
import { setConnectionKey } from "../src/lib/accountScope";
import { connectProgress, resetProgressSocketForTests } from "../src/lib/progressSocket";
import { clearResolveUsage, readResolveUsage, refreshResolveUsage, refreshTeamUsage, setResolveUsage, useResolveUsageKeys } from "../src/lib/resolveUsage";
import type { GenQuery, Generation } from "../src/types";

type Keys = [string, string][];
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const keys = (...used: string[]): Keys => used.map(key => ["p", key]);
const encoded = (...used: string[]) => new Set(keys(...used).map(pair => JSON.stringify(pair)));
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}
const fetch = vi.fn<(url: string) => Promise<Response>>();

beforeEach(() => {
  clearResolveUsage();
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
// 앱처럼 연결해 둔다 — 계정이 바뀌는 신호는 이 연결이 듣는다.
function connectLikeApp() {
  vi.stubGlobal("WebSocket", class { readyState = 0; send() {} close() {} });
  connectProgress(() => {});
}
afterEach(() => {
  resetProgressSocketForTests();
  setConnectionKey("");
  clearResolveUsage();
  vi.unstubAllGlobals();
});

it("reads with zero subscribers and joins simultaneous reads of local and team usage", async () => {
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({ resolve_usage_v1: 1 })
    : reply({ keys: path.startsWith("/api/share") ? keys("team", "duplicate") : keys("local", "duplicate") }));
  const results = await Promise.all([readResolveUsage(true), readResolveUsage(true)]);
  expect(results).toEqual([encoded("local", "duplicate", "team"), encoded("local", "duplicate", "team")]);
  expect(fetch.mock.calls.map(([path]) => path).sort()).toEqual([
    "/api/resolve/usage", "/api/share/capabilities", "/api/share/resolve-usage",
  ]);
});

it("coalesces overlapping notifications into one follow-up per record source", async () => {
  const local = deferred(), team = deferred();
  let localCalls = 0, teamCalls = 0;
  fetch.mockImplementation(async path => {
    if (path.endsWith("/capabilities")) return reply({ resolve_usage_v1: 1 });
    if (path.startsWith("/api/share")) return ++teamCalls === 1 ? team.promise : reply({ keys: keys("team-new") });
    return ++localCalls === 1 ? local.promise : reply({ keys: keys("local-new") });
  });
  const root = createRoot(document.createElement("div"));
  function Subscriber() { useResolveUsageKeys(); return null; }
  try {
    await act(async () => root.render(<Subscriber />));
    const read = readResolveUsage(true);
    await act(async () => {
      refreshResolveUsage(); refreshResolveUsage();
      refreshTeamUsage(true); refreshTeamUsage(true);
      local.resolve(reply({ keys: keys("local-old") }));
      team.resolve(reply({ keys: keys("team-old") }));
      expect(await read).toEqual(encoded("local-new", "team-new"));
    });
    expect([localCalls, teamCalls]).toEqual([2, 2]);
  } finally {
    act(() => root.unmount());
  }
});

it("does not wait for team usage on the local tab", async () => {
  const remote = deferred();
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? remote.promise : reply({ keys: keys("local") }));
  expect(await readResolveUsage(false)).toEqual(encoded("local"));
  const waiting = readResolveUsage(true);
  remote.resolve(reply({}));
  expect(await waiting).toEqual(encoded("local"));
});

it("account transition rejects an old read and sends no list POST", async () => {
  connectLikeApp();
  const old = deferred();
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({}) : old.promise);
  const result = api.listGenerations({ tab: "my", review_filter: "resolve" });
  setConnectionKey("other");
  old.resolve(reply({ keys: keys("old") }));
  await expect(result).rejects.toThrow("계정이 바뀌었습니다");
  expect(fetch.mock.calls.every(([path]) => !path.includes("resolve-used"))).toBe(true);
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({}) : reply({ keys: keys("new") }));
  expect(await readResolveUsage(false)).toEqual(encoded("new"));
});

it("account transition invalidates the snapshot of an already accepted first page", async () => {
  connectLikeApp();
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({}) : reply({ keys: [] }));
  const resolveUsed = await readResolveUsage(false);
  setConnectionKey("next");
  await readResolveUsage(false);
  fetch.mockClear();
  await expect(api.listGenerations({ tab: "my", review_filter: "resolve" }, { ts: 5, id: "old" }, 200, { resolveUsed }))
    .rejects.toThrow();
  expect(fetch.mock.calls.every(([path]) => !path.includes("resolve-used"))).toBe(true);
});

it("an account signal that keeps the connection still brings the marks back", async () => {
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({})
    : path === "/api/resolve/usage" ? reply({ keys: keys("used") }) : reply({}));
  connectLikeApp();
  const root = createRoot(document.createElement("div"));
  let shown: ReadonlySet<string> = new Set();
  function Subscriber() { shown = useResolveUsageKeys(); return null; }
  const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
  try {
    await act(async () => root.render(<Subscriber />));
    await settle();
    expect(shown).toEqual(encoded("used"));
    act(() => setConnectionKey("", true));
    expect(shown.size).toBe(0);
    await settle();
    expect(shown).toEqual(encoded("used"));
  } finally {
    act(() => root.unmount());
  }
});

it("a change announced while nobody subscribes is not lost to a read already in flight", async () => {
  const local = deferred(), team = deferred();
  let localCalls = 0, teamCalls = 0;
  fetch.mockImplementation(async path => {
    if (path.endsWith("/capabilities")) return reply({ resolve_usage_v1: 1 });
    if (path.startsWith("/api/share")) return ++teamCalls === 1 ? team.promise : reply({ keys: keys("team-new") });
    return ++localCalls === 1 ? local.promise : reply({ keys: keys("local-new") });
  });
  const read = readResolveUsage(true);
  await vi.waitFor(() => expect(teamCalls).toBe(1));
  refreshResolveUsage();
  refreshTeamUsage(true);
  local.resolve(reply({ keys: keys("local-old") }));
  team.resolve(reply({ keys: keys("team-old") }));
  expect(await read).toEqual(encoded("local-new", "team-new"));
});

it.each(["이 PC의 로컬 허브에서만 사용할 수 있습니다", "DaVinci Resolve 연동은 이 PC의 로컬 MV Hub에서만 사용할 수 있습니다"])(
  "the shared server opened in a browser filters with team usage only (%s)", async (detail) => {
    fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({ resolve_usage_v1: 1 })
      : path.startsWith("/api/share") ? reply({ keys: keys("team") }) : reply({ detail }, 403));
    expect(await readResolveUsage(true)).toEqual(encoded("team"));
  });

it("a team change announced while nobody subscribes makes the next read fresh", async () => {
  let used = "before";
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({ resolve_usage_v1: 1 })
    : reply({ keys: path.startsWith("/api/share") ? keys(used) : [] }));
  expect(await readResolveUsage(true)).toEqual(encoded("before"));
  used = "after";
  refreshTeamUsage(true);
  expect(await readResolveUsage(true)).toEqual(encoded("after"));
});

it.each([["local", 503], ["local", 403], ["team", 503]] as const)(
  "keeps the mark but rejects a stale filter after a failed %s refresh (%s) until recovery", async (source, status) => {
    let phase = "before";
    fetch.mockImplementation(async path => {
      if (path.endsWith("/capabilities")) return reply({ resolve_usage_v1: 1 });
      if (path.startsWith("/api/share") !== (source === "team")) return reply({ keys: [] });
      return phase === "error" ? reply({ detail: "연결한 계정이 다릅니다" }, status) : reply({ keys: keys(phase) });
    });
    const root = createRoot(document.createElement("div"));
    let shown: ReadonlySet<string> = new Set();
    function Subscriber() { shown = useResolveUsageKeys(); return null; }
    try {
      await act(async () => root.render(<Subscriber />));
      expect(await readResolveUsage(true)).toEqual(encoded("before"));
      phase = "error";
      await act(async () => {
        if (source === "team") await refreshTeamUsage(true);
        else await refreshResolveUsage();
      });
      await expect(readResolveUsage(source === "team")).rejects.toThrow("사용 기록을 읽지 못했습니다");
      expect(shown).toEqual(encoded("before"));
      phase = "after";
      await act(async () => { expect(await readResolveUsage(true)).toEqual(encoded("after")); });
      expect(shown).toEqual(encoded("after"));
    } finally {
      act(() => root.unmount());
    }
  });

it.each(["local", "team"])("a change during a read whose follow-up fails is not reported as read (%s)", async (source) => {
  const first = deferred();
  let calls = 0;
  fetch.mockImplementation(async path => {
    if (path.endsWith("/capabilities")) return reply({ resolve_usage_v1: 1 });
    if (path.startsWith("/api/share") !== (source === "team")) return reply({ keys: [] });
    return ++calls === 1 ? first.promise : reply({}, 503);
  });
  const read = readResolveUsage(true);
  await vi.waitFor(() => expect(calls).toBe(1));
  if (source === "team") refreshTeamUsage(true);
  else refreshResolveUsage();
  first.resolve(reply({ keys: keys("old") }));
  await expect(read).rejects.toThrow("사용 기록을 읽지 못했습니다");
  expect(calls).toBe(2);
});

it("the first socket open rereads a change made after the first read", async () => {
  let used = "before";
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({})
    : path === "/api/resolve/usage" ? reply({ keys: keys(used) }) : reply({ auth_enabled: false }));
  let socket: { readyState: number; onopen?: () => void } | undefined;
  vi.stubGlobal("WebSocket", class { static OPEN = 1; readyState = 0; constructor() { socket = this; } send() {} close() {} });
  const root = createRoot(document.createElement("div"));
  let shown: ReadonlySet<string> = new Set();
  function Subscriber() { shown = useResolveUsageKeys(); return null; }
  const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
  try {
    connectProgress(() => {});
    await act(async () => root.render(<Subscriber />));
    await settle();
    expect(shown).toEqual(encoded("before"));
    used = "after";
    socket!.readyState = 1;
    socket!.onopen!();
    await settle();
    expect(shown).toEqual(encoded("after"));
  } finally {
    act(() => root.unmount());
  }
});

it.each([403, 404])("local first-read failure %s is not an empty result", async (status) => {
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({}) : reply({}, status));
  await expect(readResolveUsage(false)).rejects.toThrow("사용 기록을 읽지 못했습니다");
});

it.each([404, 405, 503])("distinguishes missing team usage from a failing team read (%s)", async (status) => {
  fetch.mockImplementation(async path => path.endsWith("/capabilities") ? reply({ resolve_usage_v1: 1 })
    : path.startsWith("/api/share") ? reply({}, status) : reply({ keys: keys("local") }));
  if (status === 503) await expect(readResolveUsage(true)).rejects.toThrow("사용 기록을 읽지 못했습니다");
  else expect(await readResolveUsage(true)).toEqual(encoded("local"));
});

it("a disabled subscription neither fetches nor renders when records change", () => {
  const renders = vi.fn();
  const root = createRoot(document.createElement("div"));
  function Subscriber() { renders(useResolveUsageKeys(false)); return null; }
  try {
    act(() => root.render(<Subscriber />));
    act(() => setResolveUsage(keys("local")));
    expect(renders).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("an open cut info window uses updated keys and hides removed cards before its next response", async () => {
  const old = {
    id: "old", prompt: "old", folder_path: "episode/cut", project_id: "p", is_final: false, is_held: false,
    assets: [{ type: "image", file_path: "/media/old.jpg" }], tags: [], status: "done", created_at: "2026-12-23",
  } as Generation;
  const added = { ...old, id: "new", prompt: "new" };
  const posts = vi.fn();
  const latest = deferred();
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path === "/api/resolve/usage") return Promise.resolve(reply({ keys: keys("old") }));
    if (path === "/api/share/capabilities") return Promise.resolve(reply({}));
    if (path.startsWith("/api/generations/resolve-used?")) {
      posts(JSON.parse(String(init?.body)));
      return posts.mock.calls.length === 1
        ? Promise.resolve(new Response(JSON.stringify([old]), { headers: { "X-MVHub-Review-Filter": "resolve" } }))
        : latest.promise;
    }
    return Promise.resolve(reply({}));
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const noop = () => {};
  const query: GenQuery = { tab: "team", review_filter: "resolve", folder_path: "episode/cut" };
  try {
    await act(async () => root.render(<CutInfoPopup folder={{ name: "cut", path: "episode/cut", count: 1, rep: false, cover: old }}
      x={0} y={0} query={query} savingRep={false} previewOpen={false} onClose={noop} onOpen={noop} onPreview={noop} onPickCover={noop} />));
    expect(posts.mock.calls).toEqual([[{ used: keys("old") }]]);
    expect(host.querySelector(".cutinfo-cover img")).not.toBeNull();
    await act(async () => setResolveUsage(keys("new")));
    expect(posts.mock.calls).toEqual([[{ used: keys("old") }], [{ used: keys("new") }]]);
    expect(host.querySelector(".cutinfo-cover img")).toBeNull();
    expect(host.querySelector(".info-sources")).toBeNull();
    await act(async () => latest.resolve(new Response(JSON.stringify([added]), { headers: { "X-MVHub-Review-Filter": "resolve" } })));
    expect(host.querySelector(".info-sources")).not.toBeNull();
    expect(posts).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
  }
});
