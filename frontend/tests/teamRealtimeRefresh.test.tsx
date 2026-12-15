// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, connectProgress } from "../src/api";
import { useCommentBadgePoll } from "../src/lib/useCommentBadgePoll";
import { APP_EVENTS, dispatchAppEvent } from "../src/lib/appEvents";
import { NotificationCenter } from "../src/components/NotificationCenter";
import { GenCommentPanel } from "../src/components/GenCommentPanel";
import { useGenerationAutoRefresh } from "../src/lib/useGenerationAutoRefresh";
import { useGenerationProgress } from "../src/lib/useGenerationProgress";
import { useGenerationLibraryData } from "../src/lib/useGenerationLibraryData";
import type { Generation, ProgressMessage } from "../src/types";

vi.mock("../src/api", () => ({ GEN_PAGE: 200, connectProgress: vi.fn(() => () => {}), api: {
  listGenerations: vi.fn(), projects: vi.fn(), facets: vi.fn(), generationStats: vi.fn(),
  notificationComments: vi.fn().mockResolvedValue([]), markAllNotificationCommentsSeen: vi.fn().mockResolvedValue({ ok: true, seen: 3 }),
  commentCounts: vi.fn(), genComments: vi.fn(), genCommentsCached: vi.fn(), invalidateGenerationStats: vi.fn(),
} }));

vi.mock("../src/lib/releaseUpdate", () => ({ getReleaseBellStatus: vi.fn().mockRejectedValue(new Error("offline")) }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: { sharedServerRelocation: vi.fn().mockRejectedValue(new Error("offline")) } }));
vi.mock("../src/lib/updateNotices", () => ({ updateNoticeApi: { list: vi.fn().mockResolvedValue([]) } }));

let root: Root, host: HTMLDivElement, visible: boolean;
let rows: Generation[], project: string;
const card = (id: string, is_final = false) => ({
  id, shared: true, is_final, status: "done", comment_count: 0, has_unread: false, sort_ts: 1,
}) as Generation;
const noop = () => {};
function Screen({ scope, panel = false, bell = false }: { scope: string; panel?: boolean; bell?: boolean }) {
  const data = useGenerationLibraryData({ authReady: true, authKey: scope, workspaceScopeKey: scope,
    filters: { tab: "team" }, genQuery: { tab: "team" }, flash: noop });
  const [tick, setTick] = useState(0);
  const ready = useGenerationProgress({ enabled: true, connectionKey: scope, teamTab: true, badgePoll: true,
    scopeKey: scope, gens: data.gens, setGens: data.setGens, reload: data.reload, setSyncTick: setTick,
    bumpBoard: noop, historyBoardVisible: false, commentsVisible: false });
  useGenerationAutoRefresh({ generations: data.gens, tab: "team", reload: data.autoReload,
    scopeKey: scope, teamReady: ready, loadError: data.loadError });
  useCommentBadgePoll({ generations: data.gens, setGens: data.setGens, teamReady: ready, scopeKey: scope,
    captureCoverage: data.captureBadgeCoverage, openCommentGenId: panel ? "g" : null,
    onRefreshPanel: () => setTick(t => t + 1), onRefreshStats: data.refreshCommentStats });
  if (bell) return <NotificationCenter commentUnreadCount={data.stats.unread_count} hasUnreadComments={data.stats.has_unread}
    onOpenComment={noop} onChanged={() => dispatchAppEvent(APP_EVENTS.teamCommentsChanged)} />;
  if (panel) return <>
    <output>{data.gens[0]?.comment_count}</output>
    <GenCommentPanel embedded genId="g" label="g" myId="b" syncTick={tick} onClose={noop} onChanged={noop} />
  </>;
  return <div data-tick={tick}>{data.projects[0]?.name}/{data.gens.map(g => g.id + (g.is_final ? "*" : ""))}</div>;
}
const show = (scope = "a") => act(() => root.render(<Screen scope={scope} />));
const socket = () => vi.mocked(connectProgress).mock.calls.at(-1)!;
const signal = (type: ProgressMessage["type"] = "team_changed") => act(() => socket()[0]({ type }));
const ready = (value = true) => act(() => socket()[3]?.(value));
const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.clearAllMocks();
  visible = true;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible ? "visible" : "hidden");
  rows = [card("g")];
  project = "p";
  vi.mocked(api.listGenerations).mockImplementation(async () => rows);
  vi.mocked(api.commentCounts).mockResolvedValue({});
  vi.mocked(api.genComments).mockResolvedValue([]);
  vi.mocked(api.projects).mockImplementation(async () => ({ projects: [{ name: project }], unassigned: 0 } as Awaited<ReturnType<typeof api.projects>>));
  vi.mocked(api.facets).mockResolvedValue({} as Awaited<ReturnType<typeof api.facets>>);
  vi.mocked(api.generationStats).mockResolvedValue({ failed_count: 0, has_unread: false });
  host = document.createElement("div");
  root = createRoot(host);
  show();
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("uses the 60s safety net only after support and restores 15s on disconnect", async () => {
  await pass(15000);
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  ready();
  rows = [card("missed")];
  await pass(59999);
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(host.textContent).toContain("missed");
  ready(false);
  await pass(15000);
  expect(api.listGenerations).toHaveBeenCalledTimes(3);
});

it("applies share, gold, rename and unshare to the other screen in under 3s each, ten rounds", async () => {
  ready();
  for (let i = 0; i < 10; i++) {
    for (const [list, name, expected] of [
      [[card("g")], "p", "p/g"], [[card("g", true)], "p", "p/g*"],
      [[card("g", true)], "next", "next/g*"], [[card("g")], "next", "next/g"], [[], "next", "next/"],
    ] as const) {
      rows = [...list]; project = name;
      signal(); await pass(400);
      expect(host.textContent).toBe(expected);
    }
  }
  expect(api.projects).toHaveBeenCalledTimes(50);
});

it.each([25, 110])("coalesces reconnect, synced and changes spaced %i ms apart into one follow-up", async spacing => {
  ready();
  let resolve!: (value: Generation[]) => void;
  vi.mocked(api.listGenerations).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  act(() => socket()[1]?.());
  signal("synced");
  for (let i = 0; i < 20; i++) { signal(); await pass(19); }
  expect(api.listGenerations).not.toHaveBeenCalled();
  await pass(20);
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 20; i++) { signal(); await pass(spacing); }
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  await act(async () => resolve([card("first")]));
  await pass(400);
  expect(api.listGenerations).toHaveBeenCalledTimes(2);
});

it.each([100, 500])("remembers hidden changes after %i ms even inside the focus guard and retries a caught failure", async delay => {
  ready();
  visible = false;
  signal(); await pass(delay);
  expect(api.listGenerations).not.toHaveBeenCalled();
  visible = true;
  vi.mocked(api.listGenerations).mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  await pass(14999);
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
  await pass(1);
  expect(host.textContent).toBe("p/g");
});

it("discards responses across A-B-A connection and workspace switches", async () => {
  let resolve!: (value: Generation[]) => void;
  vi.mocked(api.listGenerations).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  signal(); await pass(400);
  show("b"); show("a");
  await act(async () => resolve([card("stale")]));
  expect(host.textContent).not.toContain("stale");
});

it("keeps the bell clear after marking all read and reopening with no badge targets", async () => {
  rows = [];
  vi.mocked(api.generationStats).mockResolvedValue({ failed_count: 0, has_unread: true, unread_count: 3 });
  ready(); signal(); await pass(400);
  await act(async () => root.render(<Screen scope="a" bell />));
  const bell = host.querySelector<HTMLButtonElement>(".notification-bell")!;
  expect(bell.textContent).toBe("3");
  await act(async () => bell.click());
  vi.mocked(api.generationStats).mockClear().mockResolvedValue({ failed_count: 0, has_unread: false, unread_count: 0 });
  await act(async () => document.querySelector<HTMLButtonElement>(".notification-read-all")!.click());
  expect(bell.textContent).toBe("");
  await pass(400);
  await act(async () => bell.click());
  await act(async () => bell.click());
  expect(bell.textContent).toBe("");
  expect(api.generationStats).toHaveBeenCalledTimes(1);
  expect(api.commentCounts).not.toHaveBeenCalled();
  expect(api.listGenerations).toHaveBeenCalledTimes(1);
});

it("renders ten rounds of add, same-count edit and deletion in the badge and open panel without a list reload", async () => {
  ready();
  signal(); await pass(400);
  await act(async () => root.render(<Screen scope="a" panel />));
  const baseline = vi.mocked(api.listGenerations).mock.calls.length;
  for (let i = 0; i < 10; i++) {
    for (const text of ["first-" + i, "edit-" + i, ""]) {
      vi.mocked(api.commentCounts).mockResolvedValue({ g: { comment_count: text ? 1 : 0, has_unread: !!text } });
      vi.mocked(api.genComments).mockResolvedValue(text ? [{
        id: "c", author: "a", text, created_at: "2026-12-01", parent_id: null,
      }] as Awaited<ReturnType<typeof api.genComments>> : []);
      signal("team_comments_changed");
      await pass(500);
      expect(host.querySelector("output")?.textContent).toBe(text ? "1" : "0");
      if (text) expect(host.textContent).toContain(text);
      else expect(host.textContent).not.toContain("edit-");
    }
  }
  expect(api.listGenerations).toHaveBeenCalledTimes(baseline);
  expect(api.commentCounts).toHaveBeenCalledTimes(30);
});

it("covers only a post-signal applied list, retries a discarded badge within 2s, and catches up on reconnect", async () => {
  ready(); signal(); await pass(400);
  signal(); signal("team_comments_changed"); await pass(800);
  signal("team_comments_changed"); signal(); await pass(800);
  signal("synced"); signal(); signal("team_comments_changed"); await pass(800);
  expect(api.commentCounts).not.toHaveBeenCalled();
  let resolve!: (value: {}) => void;
  vi.mocked(api.commentCounts).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  signal("team_comments_changed"); await pass(400);
  rows = [card("replacement")]; signal(); await pass(400);
  await act(async () => resolve({}));
  await pass(500);
  expect(api.commentCounts).toHaveBeenCalledTimes(2);
  expect(vi.mocked(api.commentCounts).mock.calls.at(-1)?.[0]).toEqual(["replacement"]);
  act(() => socket()[1]?.()); await pass(0);
  expect(api.commentCounts).toHaveBeenCalledTimes(3);
  signal("synced"); await pass(800);
  expect(api.commentCounts).toHaveBeenCalledTimes(3); // 보정 조회에서 확인한 행
});
