// @vitest-environment jsdom
import { act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as writer from "../src/lib/sceneWriter";
import { useResolveUsage, useResolveUsageKeys } from "../src/lib/resolveUsage";
import { APP_EVENTS } from "../src/lib/appEvents";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { dropAuthIfCurrent, forgetAuthToken, getAuthToken, setApiPause, setAuthToken } from "../src/lib/http";
import { connectProgress, resetProgressSocketForTests } from "../src/lib/progressSocket";

const sockets: Socket[] = [];
class Socket {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; reason: string }) => void;
  constructor(readonly url: string) { sockets.push(this); }
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });
  open() { this.readyState = 1; this.onopen?.(); }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
  end(code = 1006, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
}
const noop = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setAuthToken("test");
});
afterEach(() => {
  resetProgressSocketForTests();
  setAuthToken(null);
  setAccountScope(null);
  setConnectionKey("");
  setApiPause(null);
  sockets.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("모든 카드가 내려간 뒤 다시 조회가 실패해도 마지막 사용 표시를 유지한다", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ keys: [["p", "id"]] })))
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", (url: string) => url === "/api/share/capabilities"
    ? Promise.resolve(new Response("{}")) : fetch(url));
  function Consumer() {
    return <span>{String(useResolveUsage('["p","id"]'))}</span>;
  }
  try {
    await act(async () => root.render(<Consumer />));
    expect(host.textContent).toBe("true");
    act(() => root.render(null));
    await act(async () => root.render(<Consumer />));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(host.textContent).toBe("true");
  } finally {
    act(() => root.unmount());
  }
});

it("사용 신호는 목록을 건드리지 않고 늦은 조회가 계정 전환을 넘지 않는다", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const progress = vi.fn();
  const reply = (used: boolean) => new Response(JSON.stringify({ keys: used ? [["p", "id"]] : [], reports: [] }));
  let finish!: (response: Response) => void;
  const fetch = vi.fn(async (_url: string) => reply(false));
  vi.stubGlobal("fetch", (url: string) => url === "/api/share/capabilities"
    ? Promise.resolve(new Response("{}")) : fetch(url));
  function Consumer() {
    return <span>{String(useResolveUsage('["p","id"]'))}</span>;
  }
  const stop = connectProgress(progress);
  sockets[0].open();
  try {
    await act(async () => root.render(<Consumer />));
    expect(host.textContent).toBe("false");
    fetch.mockResolvedValueOnce(reply(true));
    await act(async () => sockets[0].receive({ type: "resolve_usage" }));
    expect(fetch.mock.calls[0][0]).toBe("/api/resolve/usage");
    expect(host.textContent).toBe("true");
    expect(progress).not.toHaveBeenCalled();
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    sockets[0].receive({ type: "resolve_usage" });
    act(() => { setAccountScope("other"); vi.advanceTimersByTime(0); });
    await act(async () => finish(reply(true)));
    expect(host.textContent).toBe("false");
    sockets[1].open();
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    act(() => root.unmount());
  }
});

it.each(["account", "server"])("팀 기록과 내 기록을 합치고 %s 전환 후 늦은 응답을 버린다", async change => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const reply = (keys: string[][]) => new Response(JSON.stringify({ keys }));
  const remote = vi.fn(async () => reply([["p", "team"], ["p", "local"]]));
  const capabilities = vi.fn(async () => new Response(JSON.stringify({ resolve_usage_v1: 1 })));
  vi.stubGlobal("fetch", (url: string) => {
    if (url === "/api/share/capabilities") return capabilities();
    if (url === "/api/share/resolve-usage") return remote();
    return reply([["p", "local"]]);
  });
  function Consumer() {
    return <span>{[useResolveUsage('["p","local"]'), useResolveUsage('["p","team"]'),
      useResolveUsage('["q","team"]'), useResolveUsageKeys().size].join("/")}</span>;
  }
  const stop = connectProgress(noop, undefined, undefined, noop);
  sockets[0].open();
  try {
    await act(async () => root.render(<Consumer />));
    expect(host.textContent).toBe("true/true/false/2");
    remote.mockResolvedValueOnce(reply([]));
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("true/false/false/1");
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("true/true/false/2");
    remote.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("true/false/false/1");
    expect(capabilities).toHaveBeenCalledTimes(1);
    let finish!: (response: Response) => void;
    remote.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    act(() => {
      if (change === "account") setAccountScope("other");
      else setConnectionKey("another");
      vi.advanceTimersByTime(0);
    });
    await act(async () => finish(reply([["p", "team"]])));
    expect(host.textContent).toBe("false/false/false/0");
    capabilities.mockResolvedValueOnce(new Response("{}"));
    await act(async () => sockets[1].open());
    await act(async () => sockets[1].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("true/false/false/1");
    expect(remote).toHaveBeenCalledTimes(5);
    expect(capabilities).toHaveBeenCalledTimes(3);
  } finally {
    stop();
    act(() => root.unmount());
  }
});

it("팀 기록은 일시 오류와 구독 공백에서 유지하고 권한 거절에서 지운다", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const remote = vi.fn(async () => new Response(JSON.stringify({ keys: [["p", "id"]] })));
  vi.stubGlobal("fetch", (url: string) => url === "/api/share/resolve-usage" ? remote()
    : new Response(JSON.stringify({ keys: [], resolve_usage_v1: 1 })));
  function Consumer() {
    return <span>{String(useResolveUsage('["p","id"]'))}</span>;
  }
  const stop = connectProgress(noop, undefined, undefined, noop);
  sockets[0].open();
  try {
    await act(async () => root.render(<Consumer />));
    remote.mockResolvedValueOnce(new Response("{}", { status: 502 }));
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("true");
    act(() => root.render(null));
    remote.mockRejectedValueOnce(new Error("timeout"));
    await act(async () => root.render(<Consumer />));
    expect(host.textContent).toBe("true");
    remote.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(host.textContent).toBe("false");
  } finally {
    stop();
    act(() => root.unmount());
  }
});

it("처음 읽기가 이미 끝났어도 연결과 감시 준비가 연달아 오면 중복 조회하지 않는다", async () => {
  const root = createRoot(document.createElement("div"));
  const remote = vi.fn(async () => new Response('{"keys":[]}'));
  vi.stubGlobal("fetch", (url: string) => url === "/api/share/resolve-usage" ? remote()
    : new Response(JSON.stringify({ keys: [], resolve_usage_v1: 1 })));
  function Consumer() {
    useResolveUsageKeys();
    return null;
  }
  const stop = connectProgress(noop, undefined, undefined, noop);
  try {
    await act(async () => root.render(<Consumer />));
    await act(async () => sockets[0].open());
    await act(async () => sockets[0].receive({ type: "team_watch_status", ready: true, version: 1 }));
    expect(remote).toHaveBeenCalledTimes(1);
    await act(async () => sockets[0].receive({ type: "team_changed" }));
    expect(remote).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    act(() => root.unmount());
  }
});

it("첫 연결은 진행 중인 조회를 쓰고 변경 신호가 몰려도 한 번만 따라잡는다", async () => {
  const root = createRoot(document.createElement("div"));
  let finish!: (response: Response) => void;
  const remote = vi.fn(async () => new Response('{"keys":[]}'))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", (url: string) => url === "/api/share/resolve-usage" ? remote()
    : new Response(JSON.stringify({ keys: [], resolve_usage_v1: 1 })));
  function Consumer() {
    useResolveUsageKeys();
    return null;
  }
  const stop = connectProgress(noop, undefined, undefined, noop);
  try {
    await act(async () => root.render(<Consumer />));
    await act(async () => sockets[0].open());
    await act(async () => sockets[0].receive({ type: "team_watch_status", ready: true, version: 1 }));
    expect(remote).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 4; i++) sockets[0].receive({ type: "team_changed" });
    await act(async () => finish(new Response('{"keys":[]}')));
    expect(remote).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    act(() => root.unmount());
  }
});

it("shares one socket across six subscriptions and StrictMode effect replay", () => {
  const root = createRoot(document.createElement("div"));
  const message = vi.fn();
  function Consumer() {
    useEffect(() => connectProgress(message), []);
    return null;
  }
  act(() => root.render(<StrictMode>{Array.from({ length: 6 }, (_, i) => <Consumer key={i} />)}</StrictMode>));
  vi.advanceTimersByTime(0);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].url).toBe(`ws://${location.host}/ws`);
  sockets[0].open();
  sockets[0].receive({ type: "synced" });
  expect(message).toHaveBeenCalledTimes(6);
  act(() => root.unmount());
  expect(sockets[0].close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(0);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("reuses CONNECTING, OPEN and pending retry and ignores late callbacks while empty", () => {
  const receive = vi.fn(), flash = vi.fn();
  window.addEventListener(APP_EVENTS.flash, flash);
  const off = connectProgress(receive);
  off(); off();
  const next = connectProgress(receive);
  const [first] = sockets;
  first.open();
  next();
  first.receive({ type: "flash", message: "late" });
  expect(receive).not.toHaveBeenCalled();
  expect(flash).not.toHaveBeenCalled();
  const again = connectProgress(receive);
  vi.advanceTimersByTime(25000);
  expect(first.send).toHaveBeenCalledExactlyOnceWith("ping");
  first.end();
  again();
  const last = connectProgress(receive);
  vi.advanceTimersByTime(999);
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(2);
  last();
  sockets[1].end(1008);
  vi.advanceTimersByTime(60000);
  expect(sockets).toHaveLength(2);
  expect(flash).not.toHaveBeenCalled();
  window.removeEventListener(APP_EVENTS.flash, flash);
  connectProgress(noop);
  expect(sockets).toHaveLength(3);
});

it("delivers a snapshot, isolating exceptions, duplicate callbacks and mid-message changes", () => {
  const same = vi.fn(), removed = vi.fn(), added = vi.fn();
  let off = noop;
  connectProgress(() => { off(); connectProgress(added); throw Error("subscriber"); });
  connectProgress(same);
  off = connectProgress(removed);
  const once = connectProgress(same);
  sockets[0].open();
  sockets[0].receive({ type: "synced" });
  expect(same).toHaveBeenCalledTimes(2);
  expect(removed).not.toHaveBeenCalled();
  expect(added).not.toHaveBeenCalled();
  once(); once();
  sockets[0].receive({ type: "synced" });
  expect(same).toHaveBeenCalledTimes(3);
  expect(added).toHaveBeenCalledOnce();
});

it("dispatches each global event once, preserving ordinary delivery except MCP", () => {
  const receive = vi.fn();
  connectProgress(receive);
  connectProgress(receive);
  sockets[0].open();
  const cases = [
    [APP_EVENTS.creditsChanged, { type: "credits_changed" }],
    [APP_EVENTS.creditsChanged, { type: "progress", status: "done" }],
    [APP_EVENTS.flash, { type: "flash", message: "hello" }],
    [APP_EVENTS.resolveSelection, { type: "resolve_selection", generation_id: "g" }],
    [APP_EVENTS.openGeneration, { type: "open_generation", generation_id: "g", comment_id: "c", open_id: "o" }],
    [APP_EVENTS.mcpScreenAction, { type: "mcp_screen_action", receiver_id: "r", action_id: "a" }],
  ] as const;
  for (const [name, message] of cases) {
    const event = vi.fn();
    window.addEventListener(name, event);
    receive.mockClear();
    sockets[0].receive(message);
    window.removeEventListener(name, event);
    expect(event).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledTimes(message.type === "mcp_screen_action" ? 0 : 2);
  }
});

it("recovers once per live subscription including arrivals during initial failure", () => {
  const early = vi.fn(), late = vi.fn(), removed = vi.fn(), nested = vi.fn();
  connectProgress(noop, () => { early(); connectProgress(noop, nested); throw Error("consumer"); });
  const off = connectProgress(noop, removed);
  sockets[0].end();
  connectProgress(noop, late);
  off();
  vi.advanceTimersByTime(1000);
  sockets[1].open();
  sockets[1].open();
  expect(early).toHaveBeenCalledOnce();
  expect(late).toHaveBeenCalledOnce();
  expect(removed).not.toHaveBeenCalled();
  expect(nested).not.toHaveBeenCalled();
});

it("backs off repeated 1013 opens with one timer, resetting after five stable seconds", () => {
  const recover = vi.fn();
  connectProgress(noop, recover);
  connectProgress(noop);
  vi.advanceTimersByTime(0); // jsdom 초기 작업을 비운 뒤 연결 타이머만 센다.
  for (const [index, delay] of [1000, 1600, 2560, 1000].entries()) {
    const current = sockets[index];
    current.open();
    expect(recover).toHaveBeenCalledTimes(index);
    if (index === 3) vi.advanceTimersByTime(5000);
    current.end(1013);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(delay - 1);
    expect(sockets).toHaveLength(index + 1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(index + 2);
    expect(vi.getTimerCount()).toBe(1);
  }
  sockets[4].open();
  sockets[0].end();
  vi.advanceTimersByTime(50000);
  expect(sockets[4].send.mock.calls).toEqual([["ping"], ["ping"]]);
});

it("negotiates once even with late team joins, replays the latest status and clears it on reconnect", () => {
  const ordinary = vi.fn(), team = vi.fn(), ready = vi.fn();
  connectProgress(ordinary);
  const [first] = sockets;
  first.open();
  expect(first.send).not.toHaveBeenCalled();
  const join = () => connectProgress(team, undefined, undefined, ready);
  const a = join(), b = join();
  expect(ready).not.toHaveBeenCalled();
  const status = { type: "team_watch_status", version: 1, ready: true };
  first.receive(status);
  expect(ready.mock.calls).toEqual([[true], [true]]);
  const c = join();
  expect(ready).toHaveBeenCalledTimes(3);
  first.receive({ type: "team_changed" });
  first.receive({ type: "team_comments_changed" });
  expect(team).toHaveBeenCalledTimes(6);
  a(); b(); c();
  ready.mockClear();
  first.receive({ ...status, version: 2 });
  first.receive({ type: "team_changed" });
  expect(team).toHaveBeenCalledTimes(6);
  expect(ready).not.toHaveBeenCalled();
  join();
  expect(ready).toHaveBeenCalledExactlyOnceWith(false);
  first.receive(status);
  expect(ready).toHaveBeenLastCalledWith(true);
  expect(first.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "team_watch", version: 1 }));
  first.end();
  expect(ready).toHaveBeenLastCalledWith(false);
  vi.advanceTimersByTime(1000);
  sockets[1].open();
  ready.mockClear();
  join();
  first.receive(status);
  expect(ready).not.toHaveBeenCalled();
  expect(sockets[1].send).toHaveBeenCalledOnce();
  expect(ordinary).not.toHaveBeenCalled();
});

it("attaches once per adapter and detaches only the last board subscriber", () => {
  const board = { open: vi.fn(), close: vi.fn(), change: vi.fn() };
  const ordinary = vi.fn();
  connectProgress(ordinary);
  const [socket] = sockets;
  socket.open();
  const join = () => connectProgress(noop, undefined, board);
  const a = join(), b = join();
  expect(board.open).toHaveBeenCalledExactlyOnceWith(socket);
  const event = { type: "mvboard_running_changed", seq: 5, running: true };
  socket.receive(event);
  expect(board.change).toHaveBeenCalledExactlyOnceWith(socket, event);
  a();
  expect(board.close).not.toHaveBeenCalled();
  b(); b();
  expect(board.close).toHaveBeenCalledExactlyOnceWith(socket);
  socket.receive(event);
  expect(board.change).toHaveBeenCalledOnce();
  join();
  expect(board.open).toHaveBeenCalledTimes(2);
  expect(socket.close).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});

const config = (enabled: boolean) => new Response(JSON.stringify({ auth_enabled: enabled }));
const tick = () => vi.advanceTimersByTimeAsync(0);
const teamStatus = { type: "team_watch_status", version: 1, ready: true };

it("coalesces credentials and context changes, dropping all stale events even before the next task", async () => {
  const progress = vi.fn(), ready = vi.fn(), recover = vi.fn(), event = vi.fn();
  const board = { open: vi.fn(), close: vi.fn(), change: vi.fn() };
  const events = [APP_EVENTS.creditsChanged, APP_EVENTS.flash, APP_EVENTS.openGeneration,
    APP_EVENTS.resolveSelection, APP_EVENTS.mcpScreenAction, APP_EVENTS.authRequired];
  events.forEach(name => window.addEventListener(name, event));
  connectProgress(progress, recover, board, ready);
  const [old] = sockets;
  old.open();
  old.receive(teamStatus);
  expect(ready).toHaveBeenLastCalledWith(true);
  setAuthToken("test");
  setConnectionKey("temporary");
  setConnectionKey("");
  window.dispatchEvent(new Event(APP_EVENTS.accountUpdated));
  await tick();
  expect(sockets).toHaveLength(1);
  expect(old.close).not.toHaveBeenCalled();
  setAuthToken("second");
  setAccountScope("second");
  setConnectionKey("hub");
  const late = vi.fn();
  connectProgress(noop, undefined, undefined, late);
  expect(late).not.toHaveBeenCalledWith(true);
  const stale = () => {
    for (const msg of [
      { type: "progress", status: "done" }, { type: "flash", message: "old" },
      { type: "resolve_selection", generation_id: "g" },
      { type: "open_generation", open_id: "o", comment_id: "c", generation_id: "g" },
      { type: "mcp_screen_action", receiver_id: "r", action_id: "a" },
      teamStatus, { type: "team_changed" }, { type: "mvboard_running_changed", running: true, seq: 1 },
    ]) old.receive(msg);
  };
  stale();
  expect(sockets).toHaveLength(1);
  await tick();
  expect(old.close).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(2);
  expect(ready).toHaveBeenLastCalledWith(false);
  sockets[1].open();
  expect(recover).toHaveBeenCalledOnce();
  old.open();
  stale();
  old.end(1008);
  old.end(1006);
  await vi.advanceTimersByTimeAsync(25000);
  expect(sockets).toHaveLength(2);
  expect(sockets[1].send).toHaveBeenLastCalledWith("ping");
  expect(ready).toHaveBeenLastCalledWith(false);
  expect(board.open).toHaveBeenCalledTimes(2);
  expect(board.close).toHaveBeenCalledExactlyOnceWith(old);
  expect(board.change).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
  expect(event).not.toHaveBeenCalled();
  expect(getAuthToken()).toBe("second");
  events.forEach(name => window.removeEventListener(name, event));
});

it("rechecks AUTH off once per context including an initially unresolved independent window", async () => {
  setAuthToken(null);
  const fetch = vi.fn(async () => config(false));
  vi.stubGlobal("fetch", fetch);
  const ready = vi.fn(), recover = vi.fn(), late = vi.fn();
  connectProgress(noop, recover, undefined, ready);
  connectProgress(noop);
  expect(sockets).toHaveLength(0);
  await tick();
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe("/api/auth/config");
  sockets[0].open();
  sockets[0].receive(teamStatus);
  setConnectionKey("confirmed");
  connectProgress(noop, undefined, undefined, late);
  expect(late).not.toHaveBeenCalledWith(true);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(ready).toHaveBeenLastCalledWith(false);
  sockets[1].open();
  expect(recover).toHaveBeenCalledOnce();
  sockets[1].end();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(2);
  sockets[2].open();
  setAccountScope("account");
  await tick();
  expect(sockets).toHaveLength(4);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("reschedules a context mismatch detected only by the message filter", async () => {
  const progress = vi.fn();
  connectProgress(progress);
  sockets[0].open();
  sessionStorage.setItem("ch.accountScope", "new");
  sockets[0].receive({ type: "synced" });
  expect(progress).not.toHaveBeenCalled();
  await tick();
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(2);
});

it("waits for credentials on an AUTH enabled server, including forget + pause + resume", async () => {
  setAuthToken(null);
  const fetch = vi.fn(async () => config(true));
  vi.stubGlobal("fetch", fetch);
  const recover = vi.fn(), flash = vi.fn();
  window.addEventListener(APP_EVENTS.flash, flash);
  connectProgress(noop, recover);
  await vi.advanceTimersByTimeAsync(60000);
  connectProgress(noop);
  expect(fetch).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(0);
  expect(recover).not.toHaveBeenCalled();
  setAuthToken("signed-in");
  await tick();
  sockets[0].open();
  recover.mockClear();
  forgetAuthToken();
  setApiPause("shared");
  sockets[0].end(1008);
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(1);
  setApiPause(null);
  setAccountScope(null);
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(sockets).toHaveLength(1);
  expect(recover).not.toHaveBeenCalled();
  expect(flash).not.toHaveBeenCalled();
  setAuthToken("new-login");
  await tick();
  sockets[1].open();
  expect(recover).toHaveBeenCalledOnce();
  window.removeEventListener(APP_EVENTS.flash, flash);
});

it.each([1006, 1013])("pauses before close and during a scheduled %i retry", async code => {
  const recover = vi.fn();
  connectProgress(noop, recover);
  sockets[0].open();
  sockets[0].end(code);
  setApiPause("hub");
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(1);
  setApiPause(null);
  await tick();
  sockets[1].open();
  expect(recover).toHaveBeenCalledOnce();
  setApiPause("shared");
  sockets[1].end(code);
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(2);
  expect(recover).toHaveBeenCalledOnce();
});

it("rechecks config and reconnects after an obsolete token disappears on AUTH off", async () => {
  const fetch = vi.fn(async () => config(false));
  vi.stubGlobal("fetch", fetch);
  connectProgress(noop);
  sockets[0].open();
  expect(fetch).not.toHaveBeenCalled();
  expect(dropAuthIfCurrent("test")).toBe(true);
  await tick();
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(2);
});

it("ignores late config responses after credentials change", async () => {
  setAuthToken(null);
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  connectProgress(noop);
  setAuthToken("new");
  await tick();
  sockets[0].open();
  finish(config(false));
  await tick();
  expect(sockets).toHaveLength(1);
  expect(sockets[0].close).not.toHaveBeenCalled();
});

it("backs off non-policy 403 and bad config, stopping only on a verified local-only denial", async () => {
  setAuthToken(null);
  const denied = (detail: string) => new Response(JSON.stringify({ detail }), { status: 403 });
  const fetch = vi.fn().mockResolvedValueOnce(denied("proxy")).mockResolvedValueOnce(new Response("{}"))
    .mockResolvedValueOnce(denied("AUTH off 모드는 로컬에서만 접근할 수 있습니다"));
  vi.stubGlobal("fetch", fetch);
  const flash = vi.fn(), auth = vi.fn();
  window.addEventListener(APP_EVENTS.flash, flash);
  window.addEventListener(APP_EVENTS.authRequired, auth);
  const off = connectProgress(noop);
  await vi.advanceTimersByTimeAsync(999);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1600);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(flash).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  off();
  await tick();
  connectProgress(noop);
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(flash).toHaveBeenCalledOnce();
  expect(auth).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
  expect(getAuthToken()).toBeNull();
  window.removeEventListener(APP_EVENTS.flash, flash);
  window.removeEventListener(APP_EVENTS.authRequired, auth);
});

it.each(["", "authentication required", "auth-off-local-only"])("stops 1008 once without looping: %s", async reason => {
  const local = reason === "auth-off-local-only";
  const fetch = vi.fn(async () => config(true));
  vi.stubGlobal("fetch", fetch);
  const flash = vi.fn(), auth = vi.fn();
  window.addEventListener(APP_EVENTS.flash, flash);
  window.addEventListener(APP_EVENTS.authRequired, auth);
  const a = connectProgress(noop), b = connectProgress(noop);
  sockets[0].end(1008, reason);
  sockets[0].end(1008, reason);
  await tick();
  a(); b();
  await tick();
  connectProgress(noop);
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(local ? 0 : 1);
  expect(flash).toHaveBeenCalledOnce();
  expect(auth).toHaveBeenCalledTimes(local ? 0 : 1);
  expect(getAuthToken()).toBe(local ? "test" : null);
  window.removeEventListener(APP_EVENTS.flash, flash);
  window.removeEventListener(APP_EVENTS.authRequired, auth);
});

it("suspends the actual writer once and requires a server renewal after recovery", async () => {
  const status: writer.WriterStatus = { boot_id: "boot", account_epoch: 1, handoff: null, writer: null };
  const lease = { ...status, token: "lease", writer: { tab_id: "tab", browser_id: "browser", generation: "g", expires_in_ms: 90000 } };
  let confirm!: () => void;
  const send = vi.fn(async (_account: string, { action }: Record<string, unknown>) => {
    if (action === "renew") await new Promise<void>(resolve => { confirm = resolve; });
    return action === "status" ? status : lease;
  });
  const client = new writer.SceneWriterClient({
    account: () => "account", eligible: () => true, send,
    sync: async () => ({ status: "ready", changed: false }), settle: async () => true,
    lost: noop, generation: noop, changed: noop, notice: noop, names: () => "", localCount: () => 0,
  }, "browser", "tab");
  client.configure(true);
  const signal = vi.spyOn(writer, "signalSceneWriter").mockImplementation(() => { void client.refresh(); });
  const suspend = vi.spyOn(writer, "sceneWriterSuspended").mockImplementation(() => client.uncertain());
  const first = connectProgress(noop), second = connectProgress(noop);
  sockets[0].open();
  await tick();
  expect(signal).toHaveBeenCalledOnce();
  expect(client.token()?.generation).toBe("g");
  first(); second();
  const off = connectProgress(noop);
  expect(suspend).not.toHaveBeenCalled();
  sockets[0].end();
  expect(suspend).toHaveBeenCalledOnce();
  expect(client.token()).toBeNull();
  vi.advanceTimersByTime(1000);
  sockets[1].open();
  expect(signal).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith("account", expect.objectContaining({ action: "renew" }));
  expect(client.token()).toBeNull();
  confirm();
  await tick();
  expect(client.token()?.generation).toBe("g");
  sockets[0].end();
  setAuthToken("next");
  await tick();
  sockets[1].end();
  off();
  await tick();
  sockets[2].end();
  expect(suspend).toHaveBeenCalledOnce();
  expect(signal).toHaveBeenCalledTimes(2);
});

it("invalidates even captured shutdown and retry callbacks before the next test", () => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  const signal = vi.spyOn(writer, "signalSceneWriter");
  const suspend = vi.spyOn(writer, "sceneWriterSuspended");
  const off = connectProgress(noop);
  sockets[0].end();
  const retry = timers.mock.calls.find(([, ms]) => ms === 1000)![0] as () => void;
  off();
  const shutdown = timers.mock.calls.at(-1)![0] as () => void;
  resetProgressSocketForTests();
  expect(suspend).toHaveBeenCalledOnce();
  const progress = vi.fn();
  const stop = connectProgress(progress);
  sockets[1].open();
  sockets[0].open();
  sockets[0].end(1008);
  retry();
  sockets[1].receive({ type: "synced" });
  expect(progress).toHaveBeenCalledOnce();
  stop();
  shutdown();
  expect(sockets[1].close).not.toHaveBeenCalled();
  resetProgressSocketForTests();
  retry();
  vi.advanceTimersByTime(60000);
  expect(sockets).toHaveLength(2);
  expect(signal).toHaveBeenCalledOnce();
  expect(suspend).toHaveBeenCalledOnce();
  expect(sockets[1].close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("attaches late watches if open arrived while the last unsubscribe was pending", () => {
  const signal = vi.spyOn(writer, "signalSceneWriter");
  const board = { open: vi.fn(), close: vi.fn(), change: vi.fn() };
  const stop = connectProgress(noop);
  stop();
  sockets[0].open();
  expect(signal).not.toHaveBeenCalled();
  connectProgress(noop, undefined, board, noop);
  vi.advanceTimersByTime(0);
  expect(sockets).toHaveLength(1);
  expect(board.open).toHaveBeenCalledExactlyOnceWith(sockets[0]);
  expect(sockets[0].send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "team_watch", version: 1 }));
});

it("stops dispatch when an earlier consumer pauses or changes credentials", () => {
  const next = vi.fn();
  connectProgress(() => setApiPause("shared"));
  connectProgress(next);
  sockets[0].open();
  sockets[0].receive({ type: "synced" });
  expect(next).not.toHaveBeenCalled();
});

it("retries a constructor failure without starting a second retry chain", () => {
  let failed = false;
  vi.stubGlobal("WebSocket", class extends Socket {
    constructor(url: string) {
      if (!failed) { failed = true; throw Error("offline"); }
      super(url);
    }
  });
  const recover = vi.fn();
  connectProgress(noop, recover);
  connectProgress(noop);
  vi.advanceTimersByTime(1000);
  expect(sockets).toHaveLength(1);
  sockets[0].open();
  expect(recover).toHaveBeenCalledOnce();
});
