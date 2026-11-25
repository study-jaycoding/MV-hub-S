// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { assetDrawingForProject, assetProjectScope, currentAssetProject, sameAssetProject } from "../src/lib/assetProjectNames";
import type { CommentDrawingView } from "../src/types";
import { useAssetProjectData } from "../src/components/assets/useAssetProjectData";
import { useAssetBroadcastSync } from "../src/components/assets/useAssetBroadcastSync";
import { useViewTabs } from "../src/lib/useViewTabs";

const mocks = vi.hoisted(() => ({ projects: vi.fn(), assetProjects: vi.fn(), assetTree: vi.fn(), assetMeta: vi.fn(),
  assetMounts: vi.fn(), progress: vi.fn(), refresh: vi.fn(), reload: vi.fn(), comments: vi.fn() }));
vi.mock("../src/api", () => ({ api: mocks }));
vi.mock("../src/lib/assetBroadcast", () => ({ openAssetBroadcast: () => null }));
vi.mock("../src/lib/progressSocket", () => ({ connectProgress: mocks.progress }));
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.assetProjects.mockResolvedValue({ projects: ["Before"], linked: ["Before"], default: "Before" });
  mocks.projects.mockResolvedValue({ projects: [{ id: "pid", name: "Before" }] });
  mocks.assetTree.mockResolvedValue({ children: [] });
  mocks.assetMeta.mockResolvedValue({});
  mocks.assetMounts.mockResolvedValue({ mounts: [] });
  mocks.progress.mockReturnValue(() => {});
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };

it("old saved selection resolves only through valid aliases and keeps project tab identity", async () => {
  let data!: ReturnType<typeof useAssetProjectData>;
  let tabs!: ReturnType<typeof useViewTabs<{ dir: string }>>;
  function Host() {
    data = useAssetProjectData({});
    tabs = useViewTabs({ scope: assetProjectScope(data.project, data.projectIds, data.linkedProjects, data.aliases), read: () => ({ dir: "root" }),
      apply: () => {}, canLeave: () => true, keyOf: (view) => view.dir });
    return null;
  }
  await act(async () => root.render(<Host />)); await settle();
  act(() => { tabs.open({ dir: "shots" }); });
  expect(tabs.tabs).toHaveLength(2);
  mocks.projects.mockResolvedValue({ projects: [{ id: "pid", name: "After", former_names: ["Before"] }] });
  await act(async () => data.reloadFolderInfo()); await settle();
  expect(data.projectIds.Before).toBe("pid");
  expect(data.aliases).toEqual({}); // Resolve 브라우저도 이 유효 표만 전달받는다.
  expect(tabs.tabs).toHaveLength(2);
  mocks.assetProjects.mockResolvedValue({ projects: ["After"], linked: ["After"], default: "After", aliases: { Before: "After" } });
  mocks.projects.mockResolvedValue({ projects: [{ id: "pid", name: "After", former_names: ["Before"] }] });
  await act(async () => data.reloadProjects(true)); await settle();
  expect(data.project).toBe("After");
  expect(data.projectIds.Before).toBe("pid");
  expect(data.projectIds.After).toBe("pid");
  expect(tabs.tabs).toHaveLength(2);
});

it("pending comment blocks automatic selection change while the old name still identifies the project", async () => {
  const canLeave = vi.fn(() => false);
  let data!: ReturnType<typeof useAssetProjectData>;
  function Host() { data = useAssetProjectData({ canLeaveProject: canLeave }); return null; }
  await act(async () => root.render(<Host />)); await settle();
  mocks.assetProjects.mockResolvedValue({ projects: ["After"], linked: ["After"], default: "After", aliases: { Before: "After" } });
  await act(async () => data.reloadProjects(true)); await settle();
  expect(data.project).toBe("Before");
  expect(canLeave).toHaveBeenCalledOnce();
  expect(data.projectIds.Before).toBe("pid");
});

it("old saved name is restored to the current name on initial load", async () => {
  localStorage.setItem("ch.assets.project", "Before");
  mocks.assetProjects.mockResolvedValue({ projects: ["Other", "After"], linked: ["After"], default: "Other", aliases: { Before: "After" } });
  let data!: ReturnType<typeof useAssetProjectData>;
  function Host() { data = useAssetProjectData({}); return null; }
  await act(async () => root.render(<Host />)); await settle();
  expect(data.project).toBe("After");
});

it("old watcher notifications refresh the current project and comments", async () => {
  vi.useFakeTimers();
  function Host() {
    useAssetBroadcastSync({ project: "After", aliases: { Before: "After" }, refreshProjectData: mocks.refresh,
      refreshTree: mocks.refresh, reloadProjects: mocks.reload, refreshComments: mocks.comments });
    return null;
  }
  await act(async () => root.render(<Host />));
  act(() => { mocks.progress.mock.calls[0][0]({ type: "assets_changed", projects: ["Before"] }); vi.advanceTimersByTime(200); });
  expect(mocks.refresh).toHaveBeenCalledWith("After");
  expect(mocks.comments).toHaveBeenCalledOnce();
});

it("manual names keep display IDs while only automatic mounts use ID tab scopes", async () => {
  expect(currentAssetProject("before", { Before: "After" })).toBe("before");
  expect(sameAssetProject("Before", "After", { Before: "After" })).toBe(true);
  expect(sameAssetProject("before", "After", { Before: "After" })).toBe(false);
  mocks.assetProjects.mockResolvedValue({ projects: ["Before", "After"], linked: ["After"], default: "Before", aliases: {} });
  mocks.projects.mockResolvedValue({ projects: [{ id: "pid", name: "Before" }] });
  let data!: ReturnType<typeof useAssetProjectData>;
  function Host() { data = useAssetProjectData({}); return null; }
  await act(async () => root.render(<Host />)); await settle();
  expect(data.projectIds.Before).toBe("pid");
  expect(assetProjectScope("Before", data.projectIds, data.linkedProjects, data.aliases)).toBe("Before");
  expect(assetProjectScope("toString", {}, new Set(), {})).toBe("toString");
  expect(assetProjectScope("project:pid", {}, new Set(), {})).not.toBe(assetProjectScope("After", { After: "pid" }, new Set(["After"]), {}));
});

it("project display IDs survive responses without linked mounts", async () => {
  mocks.assetProjects.mockResolvedValue({ projects: ["Before"], default: "Before" });
  mocks.projects.mockResolvedValue({ projects: [{ id: "pid", name: "Before", former_names: ["Earlier"] }] });
  let data!: ReturnType<typeof useAssetProjectData>;
  function Host() { data = useAssetProjectData({}); return null; }
  await act(async () => root.render(<Host />)); await settle();
  expect(data.projectIds).toEqual({ Before: "pid", Earlier: "pid" });
  expect(assetProjectScope("Before", data.projectIds, data.linkedProjects, data.aliases)).toBe("Before");
});

it("missing aliases behave like an empty map for every project name helper", () => {
  const view: CommentDrawingView = { target: { kind: "asset", project: "Before", path: "x.png" }, commentId: "comment",
    drawing: { id: "drawing", idx: 0, kind: "image", width: 10, height: 10, time_sec: null, has_thumb: false, content_hash: "hash", v: 1 }, author: "author" };
  for (const aliases of [undefined, null, {}]) {
    expect(currentAssetProject("Before", aliases)).toBe("Before");
    expect(currentAssetProject("toString", aliases)).toBe("toString");
    expect(sameAssetProject("Before", "Before", aliases)).toBe(true);
    expect(sameAssetProject("Before", "After", aliases)).toBe(false);
    expect(assetProjectScope("Before", { Before: "pid" }, new Set(["Before"]), aliases)).toBe("\u0000project:pid");
    expect(assetProjectScope("Before", { Before: "pid" }, new Set(), aliases)).toBe("Before");
    expect(assetDrawingForProject(view, "Before", aliases)).toEqual(view);
    expect(assetDrawingForProject(view, "After", aliases)).toBeNull();
  }
});

it("drawing preview uses the current screen token without changing the stored target", () => {
  const view: CommentDrawingView = { target: { kind: "asset", project: "Before", path: "x.png" }, commentId: "comment",
    drawing: { id: "drawing", idx: 0, kind: "image", width: 10, height: 10, time_sec: null, has_thumb: false, content_hash: "hash", v: 1 }, author: "author" };
  expect(assetDrawingForProject(view, "After", { Before: "After" })?.target).toEqual({ kind: "asset", project: "After", path: "x.png" });
  expect(view.target).toEqual({ kind: "asset", project: "Before", path: "x.png" });
  expect(assetDrawingForProject(view, "Other", { Before: "After" })).toBeNull();
  expect(assetDrawingForProject(view, "After", {})).toBeNull();
});
