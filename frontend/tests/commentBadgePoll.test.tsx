// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { useCommentBadgePoll } from "../src/lib/useCommentBadgePoll";
import type { Generation } from "../src/types";

const counts = vi.fn(), panel = vi.fn(), stats = vi.fn();
let rows: Generation[], root: Root, host: HTMLDivElement, visible: boolean;
type Props = { ready?: boolean; grid?: boolean; id?: string; scope?: string; covered?: string[]; replace?: boolean };
const card = (id: string) => ({ id, shared: true, comment_count: 1, has_unread: false }) as Generation;
function Probe({ ready = true, grid = true, id, scope, covered, replace }: Props) {
  const [gens, setGens] = useState(rows);
  useCommentBadgePoll({ generations: replace ? [...gens] : gens, setGens, teamReady: ready, scopeKey: scope,
    openCommentGenId: id, gridVisible: grid, onRefreshPanel: panel, onRefreshStats: stats,
    captureCoverage: covered ? () => async () => new Set(covered) : undefined });
  return <span>{gens[0]?.comment_count}</span>;
}
const show = (props: Props = {}) => act(() => root.render(<Probe {...props} />));
const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const signal = (reconnect = false) => act(() => dispatchAppEvent(APP_EVENTS.teamCommentsChanged, { reconnect }));
const result = (n: number) => ({ g: { comment_count: n, has_unread: true } });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  visible = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  counts.mockReset().mockResolvedValue(result(2));
  vi.spyOn(api, "commentCounts").mockImplementation(counts);
  panel.mockReset(); stats.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
  rows = [card("g")];
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it.each([
  { comment_count: 0, has_unread: false },
  { comment_count: 2, has_unread: false },
  { comment_count: 1, has_unread: true },
])("refreshes on the opening check for a changed count or new unread: %o", async badge => {
  counts.mockResolvedValue({ g: badge });
  show();
  await pass(11000);
  show({ id: "g" });
  await pass(0);
  expect(panel).toHaveBeenCalledOnce();
});

it("refreshes a same-count edit signaled before the first periodic check", async () => {
  counts.mockResolvedValue({ g: { comment_count: 1, has_unread: false } });
  show({ id: "g" });
  signal(); await pass(400);
  expect(panel).toHaveBeenCalledOnce();
});

it("skips only the opening check when the grid is due a second later", async () => {
  counts.mockResolvedValue({ g: { comment_count: 1, has_unread: false } });
  show();
  await pass(59000);
  show({ id: "g" });
  await pass(0);
  expect(panel).not.toHaveBeenCalled();
  await pass(1000);
  expect(panel).toHaveBeenCalledOnce();
});

it("uses a 60s grid and 10s single off-grid panel without duplicate targets", async () => {
  show({ id: "outside" });
  await pass(60000);
  expect(counts.mock.calls.map(c => c[0])).toEqual([...Array(5).fill(["outside"]), ["g", "outside"]]);
  expect(panel).toHaveBeenCalledTimes(6);
  show({ ready: false }); await pass(10000);
  expect(counts.mock.calls.at(-1)?.[0]).toEqual(["g"]);
});

it("refreshes stats only on a signal when the visible grid has no shared cards", async () => {
  rows = [{ ...card("private"), shared: false }];
  show();
  await pass(60000);
  expect(stats).not.toHaveBeenCalled();
  signal(); signal(); await pass(400);
  expect(stats).toHaveBeenCalledTimes(1);
  await pass(60000);
  expect(stats).toHaveBeenCalledTimes(1);
  expect(counts).not.toHaveBeenCalled();
});

it("does not poll an invisible grid, still polls a panel and keeps old counts through failure", async () => {
  show({ grid: false }); await pass(60000); signal(); await pass(1000);
  expect(stats).toHaveBeenCalledTimes(1);
  expect(counts).not.toHaveBeenCalled();
  show({ grid: false, id: "outside" }); await pass(500);
  expect(counts.mock.calls[0][0]).toEqual(["outside"]);
  expect(stats).toHaveBeenCalledTimes(1);
  show();
  counts.mockRejectedValueOnce(new Error("offline"));
  signal(); await pass(400);
  expect(host.textContent).toBe("1");
  await pass(10000);
  expect(host.textContent).toBe("2");
});

it("limits list replacement retries to one per external change, including a signal during retry", async () => {
  show();
  let finish!: (value: unknown) => void;
  counts.mockImplementation(() => new Promise(done => { finish = done; }));
  const replace = async () => {
    await act(async () => root.render(<Probe replace />));
    await act(async () => finish(result(99)));
  };
  signal();
  await pass(400); await replace();
  await pass(400); await replace();
  await pass(59999);
  expect(counts).toHaveBeenCalledTimes(2);
  expect(stats).toHaveBeenCalledTimes(1);
  await pass(1); await replace();
  signal(true); await pass(0); await replace();
  await pass(400); signal(); await replace();
  await pass(400); await replace();
  await pass(400); await replace();
  await pass(400);
  expect(counts).toHaveBeenCalledTimes(7);
  expect(host.textContent).toBe("1");
});

it.each(["focus", "visibilitychange"])("retries a replaced list once on %s without refreshing stats twice", async event => {
  show();
  let finish!: (value: unknown) => void;
  counts.mockImplementation(() => new Promise(done => { finish = done; }));
  (event === "focus" ? window : document).dispatchEvent(new Event(event));
  await pass(0);
  for (const attempt of [1, 2]) {
    expect(counts).toHaveBeenCalledTimes(attempt);
    show({ replace: true });
    await act(async () => finish(result(99)));
    await pass(400);
  }
  await pass(59000);
  expect(counts).toHaveBeenCalledTimes(2);
  expect(stats).toHaveBeenCalledOnce();
});

it("coalesces signals and asks again after changes during a request", async () => {
  show({ id: "g" });
  let finish!: (value: unknown) => void;
  counts.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  for (let i = 0; i < 20; i++) signal();
  await pass(399);
  expect(counts).not.toHaveBeenCalled();
  await pass(1);
  for (let i = 0; i < 20; i++) signal();
  await pass(500);
  expect(counts).toHaveBeenCalledTimes(1);
  await act(async () => finish(result(1)));
  await pass(400);
  expect(counts).toHaveBeenCalledTimes(2);
  expect(panel).toHaveBeenCalledTimes(2);
  expect(stats).toHaveBeenCalledTimes(2);
});

it("excludes only proven list rows, preserving the outside panel and immediate reconnect", async () => {
  show({ id: "outside", covered: ["g"] });
  signal(); await pass(400);
  expect(counts.mock.calls[0][0]).toEqual(["outside"]);
  signal(true); await pass(0);
  expect(counts).toHaveBeenCalledTimes(2);
});

it("sleeps while hidden and handles coincident visibility and focus once", async () => {
  show();
  visible = false;
  document.dispatchEvent(new Event("visibilitychange"));
  signal(); await pass(120000);
  expect(stats).not.toHaveBeenCalled();
  expect(counts).not.toHaveBeenCalled();
  visible = true;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  await pass(0);
  expect(counts).toHaveBeenCalledTimes(1);
});

it("rejects an old panel across A-B-A and an old connection across a scope round trip", async () => {
  show({ id: "a", scope: "1" });
  let finish!: (value: unknown) => void;
  const delay = () => counts.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  delay(); signal(); await pass(400);
  show({ id: "b", scope: "1" }); show({ id: "a", scope: "1" });
  await act(async () => finish(result(2)));
  expect(panel).not.toHaveBeenCalled();
  delay(); signal(); await pass(400);
  show({ id: "a", scope: "2" }); show({ id: "a", scope: "1" });
  await act(async () => finish(result(99)));
  expect(host.textContent).toBe("2");
  expect(panel).not.toHaveBeenCalled();
});
