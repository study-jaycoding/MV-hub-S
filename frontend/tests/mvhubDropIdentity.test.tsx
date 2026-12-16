// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mvboardApi, readMvboardDropIdentity, useMvboardDropIdentity, useMvboardStatus } from "../src/lib/mvboard";
import { jsonFetch } from "../src/lib/http";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { APP_EVENTS } from "../src/lib/appEvents";
vi.mock("../src/lib/http", () => ({ jsonBody: JSON.stringify, jsonFetch: vi.fn(), withRequestTimeout: (fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal) }));
const status = (hub_id = "fixturehub", account_id = "") => ({ hub_id, account_id, state: "installed", server: null, local: null, running: false });
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); setAccountScope(""); setConnectionKey(""); vi.mocked(jsonFetch).mockReset().mockResolvedValue(status()); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("only the current account/connection's status can supply identity; empty hub is never usable", async () => {
  await mvboardApi.status("local"); expect(readMvboardDropIdentity()).toEqual({ hub_id: "fixturehub", account_id: "" });
  setAccountScope("other@example.test"); expect(readMvboardDropIdentity()).toBeNull();
  let finish!: (v: unknown) => void;
  vi.mocked(jsonFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = mvboardApi.status("local");
  setConnectionKey("new-server"); finish(status("oldhubxx", "other@example.test")); await pending;
  expect(readMvboardDropIdentity()).toBeNull();
  vi.mocked(jsonFetch).mockResolvedValueOnce(status("", "other@example.test")); await mvboardApi.status("local");
  expect(readMvboardDropIdentity()).toBeNull();
});

it("two mounted receivers share preparation and acknowledge independently of its completion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { hostname: "127.0.0.1" }); vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows Chrome/135");
  setConnectionKey("popup");
  let finish!: (v: unknown) => void;
  vi.mocked(jsonFetch).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  function Receiver() { useMvboardDropIdentity(); return null; }
  const host = document.createElement("div"), root = createRoot(host);
  try {
    act(() => root.render(<><Receiver /><Receiver /></>));
    expect(jsonFetch).toHaveBeenCalledTimes(1); expect(readMvboardDropIdentity()).toBeNull();
    await act(async () => { finish(status()); });
    expect(readMvboardDropIdentity()?.hub_id).toBe("fixturehub");
    setAccountScope("changed@example.test");
    act(() => { window.dispatchEvent(new Event(APP_EVENTS.accountUpdated)); });
    expect(readMvboardDropIdentity()).toBeNull(); expect(jsonFetch).toHaveBeenCalledTimes(2);
    await act(async () => { finish(status("fixturehub", "changed@example.test")); });
    expect(readMvboardDropIdentity()?.account_id).toBe("changed@example.test");
  } finally { act(() => root.unmount()); }
});
it("a popup retries a failed identity lookup in the background without focus or dragover", async () => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { hostname:"127.0.0.1" }); vi.spyOn(navigator,"userAgent","get").mockReturnValue("Windows Chrome/135");
  setConnectionKey("retry-popup");
  vi.mocked(jsonFetch).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(status());
  function Receiver() { useMvboardDropIdentity(); return null; }
  const host = document.createElement("div"), root = createRoot(host);
  try {
    await act(async () => { root.render(<Receiver />); });
    expect(readMvboardDropIdentity()).toBeNull(); expect(jsonFetch).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
    expect(jsonFetch).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(jsonFetch).toHaveBeenCalledTimes(2); expect(readMvboardDropIdentity()?.hub_id).toBe("fixturehub");
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(jsonFetch).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); }
});

it("드롭 수신기가 먼저 마운트되어도 탭 표시와 최초 조회를 공유한다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { hostname: "localhost" });
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
  setConnectionKey("drop-first");
  function Drop() { useMvboardDropIdentity(); return null; }
  function Board() { useMvboardStatus("local"); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => { root.render(<><Drop /><Board /></>); });
    expect(jsonFetch).toHaveBeenCalledTimes(1);
    expect(readMvboardDropIdentity()?.hub_id).toBe("fixturehub");
  } finally { act(() => root.unmount()); }
});
