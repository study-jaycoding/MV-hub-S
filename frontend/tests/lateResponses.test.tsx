// @vitest-environment jsdom
// 늦게 온 조회 응답은 지금 대상의 것일 때만 화면에 넣는다(조작 규칙 40).
// 2026-10-12(조작 점검 13회차, Codex 전수 검토): 대상을 바꾸는 조작(프로젝트·팀·필터)이 조회를 새로 보내는데, 앞 조회의 응답이 뒤늦게 와서
//  새 대상의 화면에 옛 대상의 자료를 넣는 곳들. 응답 순서를 시험이 바꿔서 본다(앞의 것을 쥐고 있다가 나중에 끝낸다).
//  같은 규칙의 다른 자리: 관리자 창(tests/adminWindowTabs — 프로젝트 설정 창·'숨긴 계정 보기') · 히스토리 열기(tests/reentryGuards) ·
//  Assets 타일의 복사용 그림(tests/sourceLocationFeedback).
import * as dialogs from "../src/lib/askConfirm";
import { act, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssetComment, AssetMeta, AssetNode } from "../src/types";

const mocks = vi.hoisted(() => ({
  assetComments: vi.fn(), markCommentsRead: vi.fn(), assetProjects: vi.fn(), assetTree: vi.fn(), assetMeta: vi.fn(), setAssetColorsBatch: vi.fn(), assetMounts: vi.fn(),
  addAssetMount: vi.fn(), delAssetMount: vi.fn(), addAssetComment: vi.fn(), projects: vi.fn(),
  relinkBrokenSources: vi.fn(), pruneBrokenSources: vi.fn(),
}));
vi.mock("../src/api", () => ({ api: mocks }));

import { getAssetVersion } from "../src/lib/assetVersions";
import { MountManager } from "../src/components/assets/MountManager";
import { useAssetMetaActions } from "../src/components/assets/useAssetMetaActions";
import { useAssetCommentActions } from "../src/components/assets/useAssetCommentActions";
import { useAssetProjectData } from "../src/components/assets/useAssetProjectData";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.markCommentsRead.mockResolvedValue(undefined);
  mocks.assetMeta.mockResolvedValue({});
  mocks.projects.mockResolvedValue({ projects: [], unassigned: 0 });
  mocks.assetMounts.mockResolvedValue({ mounts: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

/** 시험이 쥐고 있는 응답들 — 부를 때마다 하나씩 쌓이고, 시험이 골라서 끝낸다. */
function held<T>() {
  const waiting: Array<{ resolve: (value: T) => void; reject: (reason: unknown) => void }> = [];
  return { waiting, next: () => new Promise<T>((resolve, reject) => { waiting.push({ resolve, reject }); }) };
}
const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
const comment = (id: string) => ({ id, text: id }) as unknown as AssetComment;

it("Assets 코멘트 — 대상은 프로젝트와 경로다: 프로젝트를 바꿔 같은 경로의 파일을 열면 앞 프로젝트의 늦은 응답이 섞이지 않는다", async () => {
  const lookups = held<AssetComment[]>();
  mocks.assetComments.mockImplementation(() => lookups.next());
  let panel!: { path: string | null; comments: AssetComment[] } & ReturnType<typeof useAssetCommentActions>;
  function Host({ project }: { project: string }) {
    const [path, setPath] = useState<string | null>(null);
    const [comments, setComments] = useState<AssetComment[]>([]);
    panel = { path, comments, ...useAssetCommentActions({ project, commentPath: path, setCommentPath: setPath, setComments, reconcile: async () => {} }) };
    return null;
  }
  act(() => root.render(<Host project="A" />));
  await act(async () => panel.openComments("shots/cut01.png")); // A 의 파일 — 응답이 안 온다
  expect(panel.path).toBe("shots/cut01.png");
  act(() => root.render(<Host project="B" />));
  expect(panel.path).toBeNull(); // 프로젝트를 바꾸면 패널이 닫힌다 — 열어 두면 새 코멘트가 새 프로젝트의 같은 경로에 달린다
  await act(async () => panel.openComments("shots/cut01.png")); // B 의, 경로가 같은 파일
  lookups.waiting[1].resolve([comment("b1")]);
  await settle();
  expect(panel.comments.map((item) => item.id)).toEqual(["b1"]);
  lookups.waiting[0].resolve([comment("a1"), comment("a2")]); // A 의 응답이 이제 왔다
  await settle();
  expect(panel.comments.map((item) => item.id)).toEqual(["b1"]); // 전엔 경로만 견줘 A 의 코멘트가 B 의 파일 아래에 붙었다
  // 늦은 실패도 지금 목록을 비우지 않는다
  await act(async () => panel.openComments("shots/cut02.png"));
  await act(async () => panel.openComments("shots/cut01.png"));
  lookups.waiting[3].resolve([comment("b1")]);
  await settle();
  lookups.waiting[2].reject(new Error("offline"));
  await settle();
  expect(panel.comments.map((item) => item.id)).toEqual(["b1"]);
});

// 2026-12-26 전체 점검: 같은 파일의 조회끼리도 뒤집힌다 — 코멘트를 단 뒤 받은 새 목록을 처음 연 조회의 늦은 응답이 덮었고, 목록을 못
//  받았는데도 읽음 표시가 나갔다.
it("Assets 코멘트 — 새로 받은 목록을 처음 연 조회의 늦은 응답이 덮지 않고, 읽음 표시는 목록을 받은 뒤에만 나간다", async () => {
  const lookups = held<AssetComment[]>();
  mocks.assetComments.mockImplementation(() => lookups.next());
  mocks.addAssetComment.mockResolvedValue(undefined);
  let panel!: { comments: AssetComment[]; close: () => void } & ReturnType<typeof useAssetCommentActions>;
  function Host() {
    const [path, setPath] = useState<string | null>(null);
    const [comments, setComments] = useState<AssetComment[]>([]);
    panel = { comments, close: () => setPath(null), ...useAssetCommentActions({ project: "A", commentPath: path, setCommentPath: setPath, setComments, reconcile: async () => {} }) };
    return null;
  }
  act(() => root.render(<Host />));
  await act(async () => panel.openComments("a.png"));
  expect(mocks.markCommentsRead).not.toHaveBeenCalled();
  await act(async () => { await panel.sendComment("새 글", null, false); });
  lookups.waiting[1].resolve([comment("old"), comment("new")]);
  await settle();
  lookups.waiting[0].resolve([comment("old")]); // 처음 연 조회가 이제 왔다
  await settle();
  expect(panel.comments.map((item) => item.id)).toEqual(["old", "new"]);
  expect(mocks.markCommentsRead).toHaveBeenCalledTimes(1); // 먼저 온 목록이 무엇이든 처음 보여 줄 때 한 번

  mocks.markCommentsRead.mockClear();
  await act(async () => panel.openComments("b.png"));
  lookups.waiting[2].reject(new Error("offline"));
  await settle();
  expect(mocks.markCommentsRead).not.toHaveBeenCalled(); // 못 본 코멘트는 읽음이 아니다
  await act(async () => panel.openComments("b.png"));
  lookups.waiting[3].resolve([comment("b1")]);
  await settle();
  expect(mocks.markCommentsRead).toHaveBeenCalledWith("A", "b.png");

  // 닫은 창의 늦은 응답은 읽음도 안내도 남기지 않고, 같은 파일을 다시 열어도 앞서 나간 조회가 끼어들지 않는다
  mocks.markCommentsRead.mockClear();
  await act(async () => panel.openComments("c.png"));
  act(() => panel.close());
  await act(async () => panel.openComments("c.png"));
  lookups.waiting[4].resolve([comment("stale")]);
  await settle();
  expect(panel.comments).toEqual([]);
  expect(mocks.markCommentsRead).not.toHaveBeenCalled();
  act(() => panel.close());
  lookups.waiting[5].resolve([comment("c1")]);
  await settle();
  expect(mocks.markCommentsRead).not.toHaveBeenCalled();
});

// 2026-10-12 조작 점검 18회차(Codex 코드 리뷰): 패널을 닫는 일이 '그린 뒤'에 돌면, 새 프로젝트는 그려졌는데 패널은 아직 앞 프로젝트의 파일을
//  쥔 한 박자가 생긴다 — 그때의 전송이 새 프로젝트의 같은 경로로 나갔다. 닫는 일은 그리기 전에 끝낸다(useLayoutEffect).
it("Assets 코멘트 — 프로젝트를 바꾼 바로 그 순간의 전송도 새 프로젝트의 같은 경로로 나가지 않는다", async () => {
  mocks.assetComments.mockResolvedValue([]);
  mocks.addAssetComment.mockResolvedValue(undefined);
  let panel!: { path: string | null } & ReturnType<typeof useAssetCommentActions>;
  function Host({ project }: { project: string }) {
    const [path, setPath] = useState<string | null>(null);
    const [, setComments] = useState<AssetComment[]>([]);
    panel = { path, ...useAssetCommentActions({ project, commentPath: path, setCommentPath: setPath, setComments, reconcile: async () => {} }) };
    return null;
  }
  act(() => root.render(<Host project="A" />));
  await act(async () => panel.openComments("shots/cut01.png"));
  await settle();
  let sent!: Promise<boolean>;
  act(() => {
    flushSync(() => root.render(<Host project="B" />)); // 프로젝트가 바뀌어 그려졌다
    sent = panel.sendComment("쓰던 글", null, false); // 간격 0 — 지금 그려진 패널의 전송
  });
  expect(await sent).toBe(false);
  expect(mocks.addAssetComment).not.toHaveBeenCalled(); // 전엔 ("B", "shots/cut01.png") 로 나갔다
  expect(panel.path).toBeNull();
});

const projectList = (projects: string[]) => ({ projects, linked: [], default: projects[0] ?? "" });
const treeOf = (name: string) => ({ children: [{ name, path: name, type: "image" } as AssetNode] });
function mountProjectData(canLeaveProject?: () => boolean) {
  let data!: ReturnType<typeof useAssetProjectData>;
  function Host({ workspaceId }: { workspaceId: string }) { data = useAssetProjectData({ workspaceId, canLeaveProject }); return null; }
  const show = (workspaceId: string) => act(() => root.render(<Host workspaceId={workspaceId} />));
  return { show, data: () => data };
}

it("Assets 색 조회 — 이름 그대로인 어셋 변경 알림은 1분이 지나기 전에는 묻지 않고, 공간·등록·폴더 이름 목록이 바뀌면 바로 받는다", async () => {
  mocks.assetProjects.mockResolvedValue(projectList(["a-folder"]));
  mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
  const view = mountProjectData();
  view.show("team-a");
  await settle();
  expect(mocks.projects).toHaveBeenCalledTimes(1);
  act(() => view.data().reloadProjects(true)); // 어셋 변경 알림이 부르는 길
  await settle();
  expect(mocks.assetProjects).toHaveBeenCalledTimes(2);
  expect(mocks.projects).toHaveBeenCalledTimes(1);
  expect(mocks.assetMounts).toHaveBeenCalledTimes(1); // 있음 여부도 같다 — 응답 없는 NAS 를 알림마다 묻지 않는다
  act(() => view.data().reloadFolderInfo()); // 폴더 등록 창의 변경
  await settle();
  expect(mocks.projects).toHaveBeenCalledTimes(2);
  view.show("team-b");
  await settle();
  expect(mocks.projects).toHaveBeenCalledTimes(3);
  expect(mocks.projects).toHaveBeenLastCalledWith("my", false, "team-b");
  // 다른 창·다른 사람이 프로젝트를 더했다 — 알림으로 받은 목록에 새 이름이 있으면 마크 색도 맞춘다(독립 리뷰 P2)
  mocks.assetProjects.mockResolvedValue(projectList(["a-folder", "c-folder"]));
  mocks.projects.mockResolvedValue({ projects: [{ name: "c-folder", id: "p-c" }], unassigned: 0 });
  act(() => view.data().reloadProjects(true));
  await settle();
  expect(mocks.projects).toHaveBeenCalledTimes(4);
  expect(view.data().projectIds).toEqual({ "c-folder": "p-c" });
  act(() => view.data().reloadProjects(true)); // 그 목록을 다시 받으면 더 묻지 않는다
  await settle();
  expect(mocks.projects).toHaveBeenCalledTimes(4);
});

it("Assets 색 조회 — 알림이 없어도 보이는 창은 5분마다 묻고, 가려진 창은 안 묻고, 화면을 떠나면 타이머가 사라진다", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  try {
    mocks.projects.mockResolvedValue({ projects: [{ name: "a-folder", id: "old" }], unassigned: 0 });
    mocks.assetProjects.mockResolvedValue(projectList(["a-folder"]));
    mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
    const view = mountProjectData();
    view.show("team-a");
    await tick(0);
    expect([mocks.projects.mock.calls.length, mocks.assetMounts.mock.calls.length]).toEqual([1, 1]);
    mocks.projects.mockResolvedValue({ projects: [{ name: "a-folder", id: "new" }], unassigned: 0 });
    await tick(4 * 60_000 + 59_000);
    expect(mocks.projects).toHaveBeenCalledTimes(1);
    await tick(1_000);
    expect([mocks.projects.mock.calls.length, mocks.assetMounts.mock.calls.length]).toEqual([2, 2]);
    expect(view.data().projectIds).toEqual({ "a-folder": "new" });
    await tick(60_000); // 복귀와 겹쳐도 1분 간격이 지킨다 — 타이머가 돈 뒤 1분 안의 복귀는 안 묻는다
    await tick(3 * 60_000 + 30_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await tick(0);
    expect(mocks.projects).toHaveBeenCalledTimes(3); // 복귀 한 번
    await tick(30_000); // 타이머 차례지만 복귀에서 30초밖에 안 지났다
    expect(mocks.projects).toHaveBeenCalledTimes(3);
    hidden.mockReturnValue(true);
    await tick(10 * 60_000);
    expect(mocks.projects).toHaveBeenCalledTimes(3);
    hidden.mockReturnValue(false);
    act(() => root.unmount());
    await tick(10 * 60_000);
    expect(mocks.projects).toHaveBeenCalledTimes(3);
    root = createRoot(host);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it("Assets 색 조회 — 같은 이름으로 다시 만든 프로젝트는 1분이 지난 뒤의 복귀·알림 때 맞춰지고, 그 안에는 어느 길로도 더 묻지 않는다", async () => {
  let now = 1_000_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const answer = (id: string) => mocks.projects.mockResolvedValue({ projects: [{ name: "a-folder", id }], unassigned: 0 });
  const back = async () => { act(() => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange")); }); await settle(); };
  try {
    answer("old");
    mocks.assetProjects.mockResolvedValue(projectList(["a-folder"]));
    mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
    const view = mountProjectData();
    view.show("team-a");
    await settle();
    expect(mocks.projects).toHaveBeenCalledTimes(1); // 들어올 때 한 번
    answer("new");
    now += 59_000; // 1분 안 — 복귀도 알림도 안 묻는다
    await back();
    act(() => view.data().reloadProjects(true));
    await settle();
    expect(mocks.projects).toHaveBeenCalledTimes(1);
    now += 2_000; // 가려진 창은 묻지 않는다
    hidden.mockReturnValue(true);
    await back();
    expect(mocks.projects).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await back(); // focus·visibilitychange 가 같이 와도 한 번
    expect([mocks.projects.mock.calls.length, mocks.assetMounts.mock.calls.length]).toEqual([2, 2]);
    expect(view.data().projectIds).toEqual({ "a-folder": "new" });
    answer("newer");
    now += 61_000; // 알림의 길 — 이름이 그대로라 아래 effect 가 안 돌아도 묻는다
    act(() => view.data().reloadProjects(true));
    await settle();
    expect(mocks.projects).toHaveBeenCalledTimes(3);
    expect(view.data().projectIds).toEqual({ "a-folder": "newer" });
    now += 61_000; // 알림이 아닌 길은 지금처럼 묻지 않는다
    act(() => view.data().reloadProjects());
    await settle();
    expect(mocks.projects).toHaveBeenCalledTimes(3);
    mocks.assetProjects.mockResolvedValue(projectList(["a-folder", "c-folder"])); // 이름이 바뀐 알림은 effect 가 한 번만 묻는다
    act(() => view.data().reloadProjects(true));
    await settle();
    expect(mocks.projects).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
    hidden.mockRestore();
  }
});

it("Assets 색 조회 — 코멘트를 쓰느라 프로젝트를 안 옮겨도 바뀐 이름 목록의 색을 받는다", async () => {
  mocks.assetProjects.mockResolvedValue(projectList(["a-folder"]));
  mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
  const view = mountProjectData(() => false);
  view.show("team-a");
  await settle();
  expect(view.data().project).toBe("a-folder");
  expect(mocks.projects).toHaveBeenCalledTimes(1);
  mocks.assetProjects.mockResolvedValue(projectList(["b-folder"]));
  act(() => view.data().reloadProjects(true));
  await settle();
  expect(view.data().project).toBe("a-folder");
  expect(mocks.projects).toHaveBeenCalledTimes(2);
});

it("Assets 폴더 목록 — 팀을 잇달아 바꾸면 가장 나중에 물은 팀의 목록만 받는다(늦게 온 앞 팀의 목록이 선택까지 옮기지 않는다)", async () => {
  const lists = held<ReturnType<typeof projectList>>();
  mocks.assetProjects.mockImplementation(() => lists.next());
  mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
  const view = mountProjectData();
  view.show("team-b"); // 조회 [0]
  view.show("team-c"); // 조회 [1]
  lists.waiting[1].resolve(projectList(["c-folder"]));
  await settle();
  expect([view.data().projects, view.data().project]).toEqual([["c-folder"], "c-folder"]);
  lists.waiting[0].resolve(projectList(["b-folder"])); // 앞 팀의 응답이 이제 왔다
  await settle();
  expect([view.data().projects, view.data().project]).toEqual([["c-folder"], "c-folder"]); // 전엔 b-folder 로 바뀌고 그 파일을 다시 열었다
  expect(view.data().tree.map((node) => node.name)).toEqual(["c-folder.png"]);
  // 늦은 실패도 지금 화면에 오류를 띄우지 않는다
  view.show("team-d"); // [2]
  view.show("team-c"); // [3]
  lists.waiting[3].resolve(projectList(["c-folder"]));
  await settle();
  lists.waiting[2].reject(new Error("offline"));
  await settle();
  expect(view.data().error).toBeNull();
});

// 60회차(Codex): 폴더 목록 조회와 파일 트리 조회가 오류 칸 하나를 같이 써, 트리가 성공하면 풀리지 않은 목록 오류까지 지웠다(목록이 다시 성공해도
//  자기 오류는 지우지 않았다).
it("Assets — 폴더 목록 오류는 파일 트리가 성공해도 남고, 목록이 다시 성공해야 걷힌다", async () => {
  mocks.assetProjects.mockResolvedValueOnce(projectList(["a-folder"]));
  mocks.assetTree.mockImplementation(async (project: string) => treeOf(`${project}.png`));
  const view = mountProjectData();
  view.show("team-a");
  await settle();
  expect(view.data().error).toBeNull();
  mocks.assetProjects.mockRejectedValueOnce(new Error("offline"));
  act(() => view.data().reloadProjects(true));
  await settle();
  expect(view.data().error).toContain("offline");
  await act(async () => { await view.data().reloadTree("a-folder", true); });
  expect(view.data().error).toContain("offline"); // 전엔 트리 성공이 지웠다
  mocks.assetProjects.mockResolvedValueOnce(projectList(["a-folder"]));
  act(() => view.data().reloadProjects(true));
  await settle();
  expect(view.data().error).toBeNull();
});

it("Assets — 폴더가 하나도 없는 팀으로 옮기면 앞 팀의 화면을 비우고 '로딩…'이 남지 않는다", async () => {
  const trees = held<ReturnType<typeof treeOf>>();
  mocks.assetProjects.mockImplementation(async (workspaceId: string) => projectList(workspaceId === "team-a" ? ["a-folder"] : []));
  mocks.assetTree.mockImplementation(() => trees.next());
  const view = mountProjectData();
  view.show("team-a");
  await settle();
  expect([view.data().project, view.data().loading]).toEqual(["a-folder", true]); // 처음 여는 폴더 — 트리를 받는 중
  view.show("team-none");
  await settle();
  expect([view.data().project, view.data().loading, view.data().tree]).toEqual(["", false, []]); // 전엔 loading 이 true 로 남았다
  trees.waiting[0].resolve(treeOf("a.png")); // 앞 팀 폴더의 트리가 이제 왔다
  await settle();
  expect([view.data().loading, view.data().tree]).toEqual([false, []]);

  // 파일·메타가 보이던 폴더에서 옮겨도 비운다 — 그리고 비운 값이 앞 폴더의 캐시에 적히지 않는다(돌아가면 받아 둔 것이 바로 보인다)
  mocks.assetMeta.mockResolvedValue({ "a.png": { tags: ["keep"] } });
  view.show("team-a"); // trees.waiting[1]
  await settle();
  trees.waiting[1].resolve(treeOf("a.png"));
  await settle();
  expect([view.data().tree.map((node) => node.name), Object.keys(view.data().meta)]).toEqual([["a.png"], ["a.png"]]);
  view.show("team-none");
  await settle();
  expect([view.data().tree, view.data().meta]).toEqual([[], {}]);
  mocks.assetMeta.mockReturnValue(new Promise(() => {})); // 돌아가서 새로 받는 것은 안 끝난다 — 캐시만으로 보인다
  view.show("team-a"); // trees.waiting[2]
  await settle();
  expect([view.data().tree.map((node) => node.name), Object.keys(view.data().meta), view.data().loading]).toEqual([["a.png"], ["a.png"], false]);

  // 앞 폴더의 오류 글도 남기지 않는다
  trees.waiting[2].reject(new Error("offline"));
  await settle();
  expect(view.data().error).toContain("offline");
  view.show("team-none");
  await settle();
  expect(view.data().error).toBeNull();
});

// 2026-10-12 조작 점검 18회차(Codex 코드 리뷰, 조작 규칙 45): 폴더를 바꾸면 화면의 셀·저장은 곧바로 새 폴더로 나가는데, 파일·메타는 새
//  폴더의 응답이 올 때까지(받아 둔 것이 없으면 몇 초) 앞 폴더의 것이 남아 있었다 — 두 폴더에 같은 경로가 있으면 앞 폴더의 태그에 새 태그를
//  더한 목록이 새 폴더에 저장돼 그 폴더의 태그를 덮는다. 받아 둔 것이 있어도 '그린 뒤'에 갈아 끼워 한 박자 섞여 보였다.
it("Assets — 폴더를 바꾸는 순간 화면은 그 폴더의 것이다: 처음 여는 폴더면 앞 폴더의 파일·메타를 걷고, 받아 둔 폴더면 그것을 바로 보인다", async () => {
  const trees = held<ReturnType<typeof treeOf>>();
  const metas = held<Record<string, unknown>>();
  mocks.assetProjects.mockResolvedValue(projectList(["a-folder", "b-folder"]));
  mocks.assetTree.mockImplementation(() => trees.next());
  mocks.assetMeta.mockImplementation(() => metas.next());
  const view = mountProjectData();
  view.show("team");
  await settle(); // a-folder — 조회 [0]
  trees.waiting[0].resolve(treeOf("shot.png"));
  metas.waiting[0].resolve({ "shot.png": { tags: ["a-tag"] } });
  await settle();
  const seen = () => [view.data().project, view.data().tree.map((node) => node.name), view.data().meta];
  expect(seen()).toEqual(["a-folder", ["shot.png"], { "shot.png": { tags: ["a-tag"] } }]);
  expect(view.data().metaReady).toBe(true);

  act(() => {
    flushSync(() => view.data().setProject("b-folder")); // 처음 여는 폴더 — 조회 [1]은 아직 안 온다
    // 지금 그려진 화면 — 전엔 앞 폴더의 shot.png 와 그 태그(a-tag)가 b-folder 의 것처럼 남아 있었다
    expect(seen()).toEqual(["b-folder", [], {}]);
    expect([view.data().loading, view.data().metaReady]).toEqual([true, false]);
  });
  trees.waiting[1].resolve(treeOf("shot.png")); // 같은 경로의 파일이 b-folder 에도 있다 — 파일 목록이 메타보다 먼저 왔다
  await settle();
  // 파일은 보이지만 이 폴더의 메타는 아직 모른다 — 빈 메타와 '못 받음'을 가른다(이때 태그를 고치면 기존 태그가 지워진다)
  expect([seen(), view.data().metaReady]).toEqual([["b-folder", ["shot.png"], {}], false]);
  metas.waiting[1].resolve({ "shot.png": { tags: ["b-tag"] } });
  await settle();
  expect([seen(), view.data().metaReady]).toEqual([["b-folder", ["shot.png"], { "shot.png": { tags: ["b-tag"] } }], true]);

  act(() => {
    flushSync(() => view.data().setProject("a-folder")); // 받아 둔 폴더 — 다시 받는 조회 [2]는 안 끝난다
    // 걷은 빈 값이 앞 폴더의 캐시에 적히지 않았다(받아 둔 것이 그대로 보인다) · 그리기 전에 갈아 끼운다(b-tag 가 한 박자도 안 보인다)
    expect(seen()).toEqual(["a-folder", ["shot.png"], { "shot.png": { tags: ["a-tag"] } }]);
    expect([view.data().loading, view.data().metaReady]).toEqual([false, true]); // 받아 둔 메타로도 고칠 수 있다
  });
});
it("폴더 등록 창 — 찾을 수 없는 폴더는 프로젝트든 직접 등록이든 빨강이고 이유를 글로 쓴다, 정상은 초록·파랑, 프로젝트 줄에는 해제 단추가 없다(Jay 2026-11-02)", async () => {
  mocks.assetMounts.mockResolvedValue({ mounts: [
    { name: "P", path: "Z:/p", exists: true, auto: true },
    { name: "옛 프로젝트", path: "Z:/old", exists: false, auto: true },
    { name: "mine", path: "D:/mine", exists: true },
    { name: "옛 납품본", path: "E:/old", exists: false },
  ] });
  await act(async () => { root.render(<MountManager onClose={() => {}} onChanged={() => {}} workspaceId="team-b" />); });
  const rows = [...document.querySelectorAll<HTMLElement>(".mount-item")];
  expect(rows.map((row) => row.querySelector("svg path")?.getAttribute("fill"))).toEqual(["#4c9260", "#a8424a", "#3f73b5", "#a8424a"]);
  expect(rows.map((row) => row.classList.contains("missing"))).toEqual([false, true, false, true]);
  expect(rows.map((row) => row.querySelector(".mount-item-path")?.textContent)).toEqual(["Z:/p", "폴더를 찾을 수 없음 · Z:/old", "D:/mine", "폴더를 찾을 수 없음 · E:/old"]);
  expect(rows.map((row) => !!row.querySelector(".mount-del"))).toEqual([false, false, true, true]);
  expect(document.querySelector(".mount-float")?.textContent).not.toContain("모든 팀원"); // 직접 등록은 계정별 목록이다
});

it("폴더 등록 창 — 탭을 옮겨도 쓰던 글이 남고, 깨진 소스 탭에서 다시 연결·소스 해제를 부른다(Jay 2026-11-02 C안)", async () => {
  mocks.assetMounts.mockResolvedValue({ mounts: [{ name: "mine", path: "D:/mine", exists: true }] });
  mocks.relinkBrokenSources.mockResolvedValue({ relinked: 1 });
  mocks.pruneBrokenSources.mockResolvedValue({ pruned: 2, relinked: 0 });
  vi.spyOn(dialogs, "askNotice").mockResolvedValue(undefined);
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await act(async () => { root.render(<MountManager onClose={() => {}} onChanged={() => {}} workspaceId="team-b" />); });
  const tab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".mount-tabs button")].find((button) => button.textContent?.startsWith(label))!;
  expect(document.querySelector(".admin-title")?.textContent).toContain("어셋 폴더 등록");
  expect(tab("어셋 등록").textContent).toBe("어셋 등록 1");
  const path = document.querySelector<HTMLInputElement>(".mount-input:not(.mount-name)")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(path, "C:/쓰던 글");
    path.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => tab("깨진 소스").click());
  expect(document.querySelector(".mount-form")).toBeNull();
  const actions = [...document.querySelectorAll<HTMLButtonElement>(".mount-act-btn")];
  expect(actions.map((button) => button.textContent)).toEqual(["다시 연결", "소스 해제"]);
  await act(async () => actions[0].click());
  expect(mocks.relinkBrokenSources).toHaveBeenCalledTimes(1);
  await act(async () => actions[1].click());
  expect(mocks.pruneBrokenSources).toHaveBeenCalledTimes(1);
  act(() => tab("어셋 등록").click());
  expect(document.querySelector<HTMLInputElement>(".mount-input:not(.mount-name)")?.value).toBe("C:/쓰던 글");
});

it("폴더 등록 창 — 팀을 잇달아 바꾸면 가장 나중에 물은 팀의 등록 목록만 받는다", async () => {
  const lists = held<{ mounts: Array<{ name: string; path: string; exists: boolean; auto: boolean }> }>();
  mocks.assetMounts.mockImplementation(() => lists.next());
  const show = (workspaceId: string) => act(() => root.render(<MountManager onClose={() => {}} onChanged={() => {}} workspaceId={workspaceId} />));
  const names = () => [...document.querySelectorAll(".mount-item-name")].map((item) => item.textContent);
  show("team-b");
  show("team-c");
  lists.waiting[1].resolve({ mounts: [{ name: "c-mount", path: "C:/c", exists: true, auto: false }] });
  await settle();
  expect(names()).toEqual(["c-mount"]);
  lists.waiting[0].resolve({ mounts: [{ name: "b-mount", path: "C:/b", exists: true, auto: false }] });
  await settle();
  expect(names()).toEqual(["c-mount"]);
});

it("폴더 등록 창 — 등록·해제 뒤에도 지금 팀의 목록만 보인다(그 응답은 팀으로 좁히지 않은 전체다 — 다시 묻는다)", async () => {
  // Codex 코드 리뷰: 등록·해제의 응답을 그대로 넣어, B 팀을 보는 중에 A 팀의 프로젝트 폴더(자동)까지 목록에 나타났다(늦은 응답이 아니어도).
  const mount = (name: string, auto = false) => ({ name, path: `C:/${name}`, exists: true, auto });
  const everything = { mounts: [mount("a-auto", true), mount("b-auto", true), mount("mine")] }; // 서버의 등록·해제 응답 = 모든 팀
  let teamB = [mount("b-auto", true)];
  mocks.assetMounts.mockImplementation(async (workspaceId: string) => ({ mounts: workspaceId === "team-b" ? teamB : [] }));
  mocks.addAssetMount.mockImplementation(async () => { teamB = [mount("b-auto", true), mount("mine")]; return everything; });
  mocks.delAssetMount.mockImplementation(async () => { teamB = [mount("b-auto", true)]; return { mounts: [mount("a-auto", true), mount("b-auto", true)] }; });
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  const onChanged = vi.fn();
  act(() => root.render(<MountManager onClose={() => {}} onChanged={onChanged} workspaceId="team-b" />));
  await settle();
  const names = () => [...document.querySelectorAll(".mount-item-name")].map((item) => item.firstChild?.textContent);
  expect(names()).toEqual(["b-auto"]);
  const type = (selector: string, text: string) => act(() => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  type(".mount-input:not(.mount-name)", "C:/mine");
  type(".mount-input.mount-name", "mine");
  await act(async () => { document.querySelector<HTMLButtonElement>(".mount-form .settings-action")!.click(); });
  await settle();
  expect(names()).toEqual(["b-auto", "mine"]); // a-auto 가 끼지 않는다
  expect(mocks.assetMounts).toHaveBeenLastCalledWith("team-b");
  expect(onChanged).toHaveBeenCalledTimes(1);
  await act(async () => { document.querySelector<HTMLButtonElement>(".mount-del")!.click(); });
  await settle();
  expect(names()).toEqual(["b-auto"]);
  expect(onChanged).toHaveBeenCalledTimes(2);

  // 등록이 끝나기를 기다리는 사이 팀이 바뀌었다 — 끝난 뒤에는 지금 팀으로 묻고 지금의 onChanged 를 부른다(옛 팀의 조회를 새로 시작하지 않는다)
  let finishAdd!: (value: unknown) => void;
  mocks.addAssetMount.mockReturnValue(new Promise((resolve) => { finishAdd = resolve; }));
  type(".mount-input:not(.mount-name)", "C:/later");
  type(".mount-input.mount-name", "later");
  await act(async () => { document.querySelector<HTMLButtonElement>(".mount-form .settings-action")!.click(); });
  // 16회차(조작 규칙 43): 등록 중에는 두 칸이 잠긴다 — 끝나면 칸을 비우는데, 그사이 다음 폴더를 치고 있었으면 그 글까지 지워졌다
  const fields = () => [...document.querySelectorAll<HTMLInputElement>(".mount-input")].map((field) => field.readOnly);
  expect(fields()).toEqual([true, true]);
  const onChangedNow = vi.fn();
  act(() => root.render(<MountManager onClose={() => {}} onChanged={onChangedNow} workspaceId="team-c" />));
  await settle();
  await act(async () => { finishAdd(everything); });
  await settle();
  expect(fields()).toEqual([false, false]);
  expect(mocks.assetMounts).toHaveBeenLastCalledWith("team-c");
  expect([onChanged.mock.calls.length, onChangedNow.mock.calls.length]).toEqual([2, 1]);
  expect(names()).toEqual([]); // team-c 의 목록(비어 있다)
});

it.each(["늦은 성공", "늦은 실패", "새 요청 실패"])("같은 프로젝트의 트리·메타는 최신 성공을 보존한다 (%s)", async mode => {
  const trees = held<ReturnType<typeof treeOf>>(), metas = held<object>();
  mocks.assetProjects.mockResolvedValue(projectList(["same"]));
  mocks.assetTree.mockImplementation(trees.next);
  mocks.assetMeta.mockImplementation(metas.next);
  const { show, data } = mountProjectData();
  show("w");
  await settle();
  act(() => { void data().refreshProjectData(); });
  const finish = async (i: number, version?: string) => {
    if (version) {
      const tree = treeOf("shot");
      tree.children[0].version = version;
      trees.waiting[i].resolve(tree);
      metas.waiting[i].resolve({ shot: { color: version } });
    } else {
      trees.waiting[i].reject(new Error("offline"));
      metas.waiting[i].reject(new Error("offline"));
    }
    await settle();
  };
  await finish(1, mode === "새 요청 실패" ? undefined : "new");
  await finish(0, mode === "늦은 실패" ? undefined : "old");
  const expected = mode === "새 요청 실패" ? "old" : "new";
  expect(data().error).toBeNull();
  expect(data().tree[0].version).toBe(expected);
  expect(data().meta.shot.color).toBe(expected);
  expect(getAssetVersion("same", "shot")).toBe(expected);
  expect(JSON.parse(localStorage.getItem("ch.assets.treecache.same")!)[0].version).toBe(expected);
  expect(JSON.parse(localStorage.getItem("ch.assets.metacache.same")!).shot.color).toBe(expected);
  act(() => { void data().refreshProjectData(); });
  expect([data().tree[0].version, data().meta.shot.color]).toEqual([expected, expected]);
});

it("직접 고친 메타를 앞 조회가 되돌리지 않는다", async () => {
  mocks.assetProjects.mockResolvedValue(projectList(["edit"]));
  mocks.assetTree.mockResolvedValue(treeOf("shot"));
  const { show, data } = mountProjectData();
  show("w");
  await settle();
  const metas = held<object>();
  mocks.assetMeta.mockImplementation(metas.next);
  act(() => { void data().reloadMeta(); });
  act(() => data().setMeta({ shot: { color: "new" } as AssetMeta }));
  metas.waiting[0].resolve({ shot: { color: "old" } });
  await settle();
  expect(data().meta.shot.color).toBe("new");
  expect(localStorage.getItem("ch.assets.metacache.edit")).not.toContain("old");
  act(() => { void data().reloadMeta(); });
  expect(data().meta.shot.color).toBe("new");
});

it("저장 도중 시작한 메타 조회도 방금 저장한 색을 되돌리지 않는다", async () => {
  mocks.assetProjects.mockResolvedValue(projectList(["paint"]));
  mocks.assetTree.mockResolvedValue(treeOf("shot"));
  const saves = held<object>(), reads = held<object>();
  mocks.setAssetColorsBatch.mockImplementation(saves.next);
  let data!: ReturnType<typeof useAssetProjectData>;
  let actions!: ReturnType<typeof useAssetMetaActions>;
  function Host() {
    data = useAssetProjectData({});
    const metaRef = useRef(data.meta);
    metaRef.current = data.meta;
    actions = useAssetMetaActions({ ...data, filesRef: { current: data.tree }, metaRef,
      selected: new Set(), activeTags: new Set(), setActiveTags: vi.fn() });
    return null;
  }
  act(() => root.render(<Host />));
  await settle();
  mocks.assetMeta.mockImplementation(reads.next);
  act(() => actions.colorAssets(["shot"], "blue"));
  await settle();
  act(() => { void data.reloadMeta(); });
  expect(reads.waiting).toHaveLength(0);
  saves.waiting[0].resolve({});
  await settle();
  expect(data.meta.shot.color).toBe("blue");
  expect(JSON.parse(localStorage.getItem("ch.assets.metacache.paint")!).shot.color).toBe("blue");
  reads.waiting[0].resolve({ shot: { color: "blue", tags: ["team"] } });
  await settle();
  expect(data.meta.shot.tags).toEqual(["team"]);
  act(() => actions.colorAssets(["shot"], "red"));
  await settle();
  saves.waiting[1].reject(new Error("failed"));
  await settle();
  reads.waiting[1].resolve({ shot: { color: "blue" } });
  await settle();
  expect(data.meta.shot.color).toBe("blue");
  expect(actions.restoreEpoch).toBe(1);
});

it("저장도 되돌리기도 실패한 값은 다음 저장 때 디스크 캐시에 적지 않고 서버 값을 다시 받는다", async () => {
  mocks.assetProjects.mockResolvedValue(projectList(["owed"]));
  mocks.assetTree.mockResolvedValue(treeOf("a"));
  mocks.assetMeta.mockResolvedValue({ a: { color: "old" } });
  let data!: ReturnType<typeof useAssetProjectData>;
  let actions!: ReturnType<typeof useAssetMetaActions>;
  function Host() {
    data = useAssetProjectData({});
    const metaRef = useRef(data.meta);
    metaRef.current = data.meta;
    actions = useAssetMetaActions({ ...data, filesRef: { current: data.tree }, metaRef,
      selected: new Set(), activeTags: new Set(), setActiveTags: vi.fn() });
    return null;
  }
  act(() => root.render(<Host />));
  await settle();
  mocks.setAssetColorsBatch.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
  mocks.assetMeta.mockRejectedValueOnce(new Error("offline"));
  act(() => actions.colorAssets(["a"], "red"));
  await settle();
  expect(data.meta.a.color).toBe("red"); // 되돌리지 못했다
  const reads = held<object>();
  mocks.assetMeta.mockImplementation(reads.next);
  act(() => actions.colorAssets(["b"], "blue"));
  await settle();
  expect(localStorage.getItem("ch.assets.metacache.owed")).not.toContain("red");
  reads.waiting[0].resolve({ a: { color: "old" }, b: { color: "blue" } });
  await settle();
  expect([data.meta.a.color, data.meta.b.color]).toEqual(["old", "blue"]);
  expect(JSON.parse(localStorage.getItem("ch.assets.metacache.owed")!).a.color).toBe("old");
});

it("완료본 진행률 조회는 답이 없으면 끊는다 — 뒤의 조회를 막지 않게", async () => {
  const { manageApi } = await import("../src/lib/manageApi");
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_done, reject) => {
    init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  try {
    const answer = expect(manageApi.saveFinalsProgress("p")).rejects.toThrow("저장 진행률을 받지 못했습니다");
    await vi.advanceTimersByTimeAsync(10_000);
    await answer;
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});
