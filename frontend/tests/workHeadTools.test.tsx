// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkBoard } from "../src/components/manage/WorkBoard";
import { api } from "../src/api";
import { HttpError } from "../src/lib/http";
import { manageApi } from "../src/lib/manageApi";
import type { Task } from "../src/components/manage/types";
import type { Generation } from "../src/types";

vi.mock("../src/api", () => ({ api: {
  autoTags: vi.fn(), projects: vi.fn(), getGenerationsBatch: vi.fn(),
  thumbOrRaw: (path: string) => path, mediaUrl: (path: string) => path,
} }));
vi.mock("../src/lib/modelCatalog", () => ({ useModelDisplayName: () => (model: string) => model }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: {
  taskProjects: vi.fn(), listTasksBatch: vi.fn(), localTaskPreviews: vi.fn(), updateTask: vi.fn(),
  updateTaskOrderSnapshot: vi.fn(),
} }));

let host: HTMLDivElement, root: Root;
// '내 작업만'은 컷의 creator_uid 로 거른다(scopeTasksToCreator)
const task = (id: string, uid: string): Task => ({ id, project_id: "project", name: id, folder_path: `${id}/seq`, description: "",
  workspace_scope: "team", workspace_id: "a", status: "in_progress", created_at: "2026-12-16", gen_count: 1, credits: 0, creators: [uid],
  cuts: [{ id: `${id}-cut`, creator_uid: uid, creator_name: uid }] as Task["cuts"] });
const render = async (props: Partial<ComponentProps<typeof WorkBoard>> = {}) => {
  await act(async () => root.render(<WorkBoard viewerUid="me" workspaceId="a" contextKey="account-a" reloadSignal={0} canManage {...props} />));
  await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
};
const filter = () => host.querySelector<HTMLButtonElement>(".work-head-icons .work-chip-add")!;
const mine = () => host.querySelector<HTMLButtonElement>(".work-head-icons .work-mine-toggle");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks();
  vi.mocked(api.autoTags).mockResolvedValue({ auto_tags: [] });
  vi.mocked(manageApi.taskProjects).mockResolvedValue({ projects: [{ id: "project", name: "Project" }] });
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [task("ep1", "me"), task("ep2", "other")] });
  vi.mocked(manageApi.localTaskPreviews).mockResolvedValue({ viewer_uid: "me", items: {} });
  vi.mocked(api.getGenerationsBatch).mockReset().mockImplementation(async (ids) => cardBatch(ids));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: HTMLElement) {
      queueMicrotask(() => {
        if (target.isConnected) this.callback([{
          target, contentRect: { width: 900, height: target.classList.contains("gen-grid") ? 560 : 180 },
        } as ResizeObserverEntry], this as unknown as ResizeObserver);
      });
    }
    unobserve() {}
    disconnect() {}
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("세 보기의 공통 머리는 검색 한 줄과 필터·내 작업·보관 기록 | 보기 선택 한 줄이다", async () => {
  await render();
  const head = host.querySelector(".work-head-ctl")!;
  const search = head.querySelector(".work-search")!;
  const row = head.querySelector(".work-head-row")!;
  const icons = row.querySelector(".work-head-icons")!;
  const views = row.querySelector(".manage-toggles")!;
  expect([...head.children]).toEqual([search, row]);
  expect(search.querySelector("input")?.placeholder).toBe("검색");
  expect([...row.children]).toEqual([icons, row.querySelector(".work-head-split"), views]);
  const iconButtons = [...icons.querySelectorAll("button")];
  expect(iconButtons.map((button) => button.getAttribute("aria-label"))).toEqual(["필터 추가", "내 작업만 보기", "보관 기록"]);
  expect(iconButtons.map((button) => button.title)).toEqual([
    "필터 추가", "내 작업만 보기", expect.stringContaining("보관된 작업"),
  ]);
  expect(filter().querySelector("path")?.getAttribute("d")).toBe("M3 6h18M6.5 12h11M10 18h4");
  expect(iconButtons[2].querySelector("circle + polyline")).not.toBeNull();
  const viewButtons = [...views.querySelectorAll("button")];
  expect(viewButtons.map((button) => button.textContent?.trim())).toEqual(["테이블", "보드", "캘린더"]);
  expect(viewButtons[0].getAttribute("aria-pressed")).toBe("true");
  for (const selected of viewButtons) {
    await act(async () => selected.click());
    expect(host.querySelector(".work-head-row")).toBe(row);
    expect(viewButtons.filter((button) => button.classList.contains("on"))).toEqual([selected]);
    expect(viewButtons.filter((button) => button.getAttribute("aria-pressed") === "true")).toEqual([selected]);
  }
  expect(host.querySelector(".work-filterbar")).toBeNull();
  const history = iconButtons[2];
  expect(history.getAttribute("aria-pressed")).toBe("false");
  await act(async () => history.click());
  expect([history.classList.contains("on"), history.getAttribute("aria-pressed")]).toEqual([true, "true"]);
  expect(host.querySelector(".manage-head + .work-readonly-notice")).not.toBeNull();
  await act(async () => history.click());
  expect([history.classList.contains("on"), history.getAttribute("aria-pressed")]).toEqual([false, "false"]);
});

it("필터 단추는 추가 창을 열고 켜진 필터 수를 표시한다 · 사람 단추는 내 작업만 보기를 켜고 끈다", async () => {
  await render();
  expect([filter().getAttribute("aria-expanded"), filter().querySelector(".work-icon-badge")]).toEqual(["false", null]);
  await act(async () => filter().click());
  expect(filter().getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".work-filterbar")).toBeNull();
  const episode = [...host.querySelectorAll<HTMLButtonElement>(".work-pop-add button")]
    .find((button) => button.textContent?.trim() === "에피소드")!;
  await act(async () => episode.click());
  expect(filter().getAttribute("aria-expanded")).toBe("false");
  expect(filter().classList.contains("has")).toBe(true);
  expect(filter().querySelector(".work-icon-badge")?.textContent).toBe("1");
  expect(host.querySelector(".manage-head + .work-filterbar .work-pop-search")).not.toBeNull();
  const ep1 = [...host.querySelectorAll<HTMLLabelElement>(".work-pop-opt")]
    .find((option) => option.textContent?.trim() === "ep1")!;
  await act(async () => ep1.querySelector("input")!.click());
  expect([...host.querySelectorAll(".work-name-static")].map((name) => name.textContent)).toEqual(["ep1"]);
  await act(async () => host.querySelector<HTMLButtonElement>(".work-chip-x")!.click());
  expect(host.querySelector(".work-filterbar")).toBeNull();
  expect(filter().querySelector(".work-icon-badge")).toBeNull();
  expect(host.textContent).toContain("ep2");
  expect(mine()!.getAttribute("aria-pressed")).toBe("false");
  await act(async () => mine()!.click());
  expect([mine()!.classList.contains("on"), mine()!.getAttribute("aria-pressed")]).toEqual([true, "true"]);
  expect(mine()!.title).toBe("내 작업만 보는 중 — 누르면 모두 보기");
  expect(host.textContent).not.toContain("ep2");
  await act(async () => mine()!.click());
  expect(mine()!.getAttribute("aria-pressed")).toBe("false");
  expect(host.textContent).toContain("ep2");
});

it("로그인 사용자가 없으면 사람 단추를 그리지 않는다", async () => {
  await render({ viewerUid: null });
  expect(mine()).toBeNull();
  expect(filter()).not.toBeNull();
});

it("기존 갱신 신호 뒤 작업표가 다시 받은 미확인 수를 표시한다", async () => {
  const before = { ...task("ep1", "me"), comment_count: 3, comment_unread: 2 };
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [before] });
  await render();
  expect(host.querySelector(".work-comment-count.unread")?.getAttribute("title")).toBe("코멘트 3개 · 미확인 2개");
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [{ ...before, comment_unread: 0 }] });
  await render({ reloadSignal: 1 });
  expect(host.querySelector(".work-comment-count.read")?.getAttribute("title")).toBe("코멘트 3개 · 미확인 0개");
});

function folderTask(folder = true, count = 5): Task {
  return {
    ...task("ep1", "me"), folder_path: folder ? "ep1/102" : null, sequence: "102", gen_count: count + 1,
    cuts: [
      ...Array.from({ length: count }, (_, index) => ({
        id: `cut-${index}`, status: "done", creator_uid: "me", shared: true,
        is_final: index === 0, is_held: index === 1,
        media_type: index === 1 ? "video" : "image",
        file_path: index === 1 ? "/media/video.mp4" : `/media/cut-${index}.png`,
        thumb: `/media/thumb-${index}.png`,
      })),
      { id: "private", status: "done", metadata_only: true, creator_uid: "other" },
    ],
  };
}

const peek = () => document.querySelector(".work-folder-peek");
const key = (name: string) => act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
  key: name, bubbles: true, cancelable: true,
})));
const escape = () => key("Escape");
const tiles = () => [...(peek()?.querySelectorAll<HTMLElement>(".gen-cell") ?? [])];
const mouse = (target: EventTarget, type: string) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
const pick = (tile: HTMLElement) => act(() => { mouse(tile, "mousedown"); mouse(window, "mouseup"); });
const enlarge = (tile: HTMLElement) => act(() => mouse(tile, "dblclick"));
const cardBatch = (ids: string[]) => ({
  items: Object.fromEntries([...ids].reverse().map(id => {
    const isVideo = id === "cut-1";
    return [id, {
      id, prompt: id, model: "Kling", status: "done", tags: [], auto_tags: [], references: [],
      created_at: "2026-12-09T00:00:00Z", folder_path: "ep1/102", project_name: "Project",
      is_mine: true, shared: true, is_final: id === "cut-0", is_held: isVideo, comment_count: 3, has_unread: true,
      assets: [{ id: `asset-${id}`, type: isVideo ? "video" : "image",
        file_path: isVideo ? "/media/video.mp4" : `/media/${id}.png`, thumbnail_path: `/media/thumb-${id}.png` }],
    } as Generation];
  })),
  materials: {}, missing: [],
});

it("테이블·보드의 폴더 단추로 열리고 Esc는 크게 보기부터 닫으며 초점과 보드 스크롤을 돌려준다", async () => {
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [folderTask()] });
  await render();
  const tableButton = host.querySelector<HTMLButtonElement>(".work-table button.work-folder-button")!;
  expect(tableButton.getAttribute("aria-label")).toBe("폴더 102 열기");
  await act(async () => tableButton.click());
  expect(peek()!.querySelector(".work-folder-title")?.textContent).toBe("Project / ep1 / 102");
  escape();
  expect(document.activeElement).toBe(tableButton);

  act(() => [...host.querySelectorAll<HTMLButtonElement>(".manage-toggles button")].find((button) => button.textContent?.trim() === "보드")!.click());
  const boardButton = host.querySelector<HTMLButtonElement>(".kanban-card button.work-folder-button")!;
  const column = boardButton.closest<HTMLElement>(".kanban-col")!;
  column.scrollTop = 45;
  const readsBefore = vi.mocked(manageApi.listTasksBatch).mock.calls.length;
  await act(async () => boardButton.click());
  expect(document.activeElement).toBe(peek());
  expect(peek()!.querySelector(".folder-review-count")?.textContent).toBe("★1 · R1 · 6개");
  expect(peek()!.querySelector(".work-folder-unavailable")?.textContent).toBe("미공유 1개");
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-0", "cut-1", "cut-2", "cut-3", "cut-4"]);
  expect(peek()!.querySelectorAll(".play-badge")).toHaveLength(1);
  expect(tiles()[1].querySelector("span.card-sf.held")?.textContent).toBe("R");
  expect(tiles()[0].querySelector("span.card-cm")?.getAttribute("title")).toBe("코멘트 3개");
  expect(peek()!.querySelector("button.card-sf, button.card-cm, .card-drag-grip, .ov-info, .ov-ref, .ov-import, [draggable=true]")).toBeNull();
  expect(vi.mocked(api.getGenerationsBatch).mock.calls.every(([ids]) => !ids.includes("private"))).toBe(true);
  const tile = tiles()[0];
  pick(tile);
  expect(tile.querySelector(".card.selected")).not.toBeNull();
  expect(document.querySelector(".media-preview")).toBeNull();
  key("#"); key("c"); key("Delete"); key("s");
  expect(peek()!.querySelector(".card-status, .s-picking, [contenteditable]")).toBeNull();
  enlarge(tile);
  expect(document.querySelector(".media-preview img")?.getAttribute("src")).toBe("/media/cut-0.png");
  expect(document.querySelector(".media-preview .preview-edit-btn, .media-preview .preview-upscale-btn")).toBeNull();
  key("ArrowRight");
  expect(document.querySelector(".media-preview video")?.getAttribute("src")).toBe("/media/video.mp4");
  escape();
  expect(document.querySelector(".media-preview")).toBeNull();
  expect(peek()).not.toBeNull();
  expect(document.activeElement).toBe(peek()!.querySelector(".gen-grid"));
  escape();
  expect(peek()).not.toBeNull();
  expect(peek()!.querySelector(".card.selected")).toBeNull();
  escape();
  expect(peek()).toBeNull();
  expect(document.activeElement).toBe(boardButton);
  expect(column.scrollTop).toBe(45);
  expect(manageApi.listTasksBatch).toHaveBeenCalledTimes(readsBefore);
});

it("수동 작업은 시퀀스를 고르고 +N으로 열며 바깥과 닫기 단추로 닫는다", async () => {
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [folderTask(false)] });
  await render();
  expect(host.querySelector(".work-folder-button")).toBeNull();
  expect(host.querySelector(".work-cell-sel")).not.toBeNull();
  const more = host.querySelector<HTMLButtonElement>("button.work-cut-more")!;
  expect(more.textContent?.trim()).toBe("+2");
  await act(async () => more.click());
  expect(tiles()).toHaveLength(5);
  act(() => peek()!.querySelector<HTMLButtonElement>(".folder-peek-x")!.click());
  expect(peek()).toBeNull();
  expect(document.activeElement).toBe(more);
  await act(async () => more.click());
  act(() => document.querySelector(".folder-peek-catcher")!.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
  ));
  expect(peek()).toBeNull();
  expect(document.activeElement).toBe(more);
});

it("월간 수동 작업과 생성자 날짜에서 폴더를 열고 Esc와 스크롤·초점을 복원한다", async () => {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const date = `${now.getFullYear()}-${month}-09`;
  const row = folderTask(false, 3);
  const cuts = row.cuts!.map((cut, index) => ({
    ...cut,
    creator_name: cut.creator_uid === "me" ? "제이" : "리버",
    created_at: index === 2 ? `${now.getFullYear()}-${month}-10T04:00:00+09:00` : `${date}T04:00:00+09:00`,
  }));
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [
    { ...row, start_date: date, due_date: date, cuts },
    { ...row, id: "another", cuts: [cuts[0]] },
  ] });
  await render();
  act(() => [...host.querySelectorAll<HTMLButtonElement>(".manage-toggles button")]
    .find((button) => button.textContent?.trim() === "캘린더")!.click());
  const readsBefore = vi.mocked(manageApi.listTasksBatch).mock.calls.length;
  const bar = host.querySelector<HTMLButtonElement>("button.mcal-bar")!;
  const monthScroll = bar.closest<HTMLElement>(".mcal-grid")!;
  monthScroll.scrollTop = 60;
  await act(async () => bar.click());
  expect(peek()!.querySelector(".work-folder-title")?.textContent).toBe("Project / ep1 / 102");
  expect(tiles()).toHaveLength(3);
  escape();
  expect(peek()).toBeNull();
  expect(document.activeElement).toBe(bar);
  expect(monthScroll.scrollTop).toBe(60);

  act(() => [...host.querySelectorAll<HTMLButtonElement>(".work-cal-modes button")]
    .find((button) => button.textContent === "생성자별")!.click());
  const day = host.querySelector<HTMLButtonElement>(`[aria-label="제이 · ${now.getMonth() + 1}월 9일 · 2개"]`)!;
  const creatorScroll = day.closest<HTMLElement>(".work-cal-scroll")!;
  creatorScroll.scrollLeft = 200;
  await act(async () => day.click());
  expect(peek()!.querySelector(".work-folder-title")?.textContent).toBe(`제이 · ${now.getMonth() + 1}월 9일`);
  expect(peek()!.querySelector(".folder-review-count")?.textContent).toBe("★1 · R1 · 2개");
  expect(tiles()).toHaveLength(2);
  pick(tiles()[0]);
  key("Enter");
  expect(document.querySelector(".media-preview img")?.getAttribute("src")).toBe("/media/cut-0.png");
  escape();
  expect(document.querySelector(".media-preview")).toBeNull();
  expect(document.activeElement).toBe(peek()!.querySelector(".gen-grid"));
  key("ArrowRight");
  expect(tiles()[1].querySelector(".card.selected")).not.toBeNull();
  key(" ");
  expect(peek()!.querySelector(".card.selected")).toBeNull();
  escape();
  expect(peek()).toBeNull();
  expect(document.activeElement).toBe(day);
  expect(creatorScroll.scrollLeft).toBe(200);
  expect(manageApi.listTasksBatch).toHaveBeenCalledTimes(readsBefore);
});

it("500장 폴더에서 보이는 컷만 원본·포스터의 읽기를 시작한다", async () => {
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [folderTask(true, 500)] });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  expect(vi.mocked(api.getGenerationsBatch).mock.calls.map(([ids]) => ids.length)).toEqual([100, 100, 100, 100, 100]);
  expect(tiles().length).toBeGreaterThan(0);
  expect(tiles().length).toBeLessThan(50);
  expect(peek()!.querySelector(".gen-grid [src*=499]")).toBeNull();
});

it("워크스페이스에서 기억한 폴더의 리스트·크기·채움과 컷 순서를 쓴다", async () => {
  localStorage.setItem("ch.lib.placeViews", JSON.stringify({
    '["my","project","ep1/102"]': { layout: "list", scale: 1.4, fill: false, group: false },
  }));
  const row = folderTask(true, 3);
  row.cuts!.reverse();
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [row] });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  expect(peek()!.querySelector(".gen-grid.as-list.fit-contain")).not.toBeNull();
  expect(tiles().map(tile => [tile.dataset.id, tile.style.height])).toEqual([
    ["cut-2", "420px"], ["cut-1", "420px"], ["cut-0", "420px"],
  ]);
  pick(tiles()[0]);
  mouse(tiles()[0].querySelector(".card-thumb")!, "click");
  expect(document.querySelector(".media-preview")).toBeNull();
});

it("카드 조회의 일부 누락과 전체 실패를 구분하고 다시 시도한다", async () => {
  vi.mocked(api.getGenerationsBatch)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...cardBatch(["cut-1"]), missing: ["cut-0", "cut-2"] });
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [folderTask(true, 3)] });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  expect(peek()!.textContent).toContain("생성물 카드 조회 실패 3개");
  expect(peek()!.textContent).not.toContain("항목이 없습니다");
  expect(tiles()).toHaveLength(0);
  await act(async () => peek()!.querySelector<HTMLButtonElement>(".work-folder-unavailable button")!.click());
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-1"]);
  expect(peek()!.textContent).toContain("생성물 카드 정보 없음 2개");
  expect(peek()!.textContent).toContain("미공유 1개");
});

it("한 출처의 요청이 실패해도 확인된 다른 출처의 카드를 보여 준다", async () => {
  const row = folderTask(true, 3);
  row.cuts![1] = { ...row.cuts![1], shared: false };
  row.cuts!.push({ id: "hidden", status: "done", shared: false, creator_uid: "other", file_path: "/private.png" });
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [row] });
  vi.mocked(api.getGenerationsBatch).mockImplementation(async (ids, _, options) => {
    if (options?.authority === "team") throw new Error("offline");
    return cardBatch(ids);
  });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-1"]);
  expect(peek()!.textContent).toContain("생성물 카드 조회 실패 2개");
  expect(peek()!.textContent).toContain("미공유 2개");
  expect(vi.mocked(api.getGenerationsBatch).mock.calls.map(([ids]) => ids)).toEqual([["cut-1"], ["cut-0", "cut-2"]]);
});

it("계정 전환 시 앞 코멘트 수와 늦은 응답을 폐기하고 옛 응답은 회색으로 표시한다", async () => {
  const first = { ...task("ep1", "me"), comment_count: 3, comment_unread: 2 };
  const second = { ...task("ep1", "other"), comment_count: 3 };
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [first] });
  await render();
  expect(host.querySelector(".work-comment-count.unread")).not.toBeNull();
  let late!: (value: Record<string, Task[]>) => void;
  vi.mocked(manageApi.listTasksBatch).mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  await render({ reloadSignal: 1 });
  expect(late).toBeTypeOf("function");
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [second] });
  await render({ reloadSignal: 1, viewerUid: "other", contextKey: "account-b" });
  await act(async () => late({ project: [first] }));
  expect(host.querySelector(".work-comment-count.unread")).toBeNull();
  expect(host.querySelector(".work-comment-count.read")?.getAttribute("title")).toBe("코멘트 3개");
});

it("폴더를 닫아 다른 작업을 열면 이전 카드 응답을 폐기한다", async () => {
  let respond!: (value: ReturnType<typeof cardBatch>) => void;
  vi.mocked(api.getGenerationsBatch).mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  const second = { ...folderTask(true, 1), id: "next", cuts: [{ ...folderTask().cuts![0], id: "next-cut" }] };
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [folderTask(), second] });
  await render();
  const open = [...host.querySelectorAll<HTMLButtonElement>(".work-folder-button")];
  await act(async () => open[0].click());
  const signal = vi.mocked(api.getGenerationsBatch).mock.calls[0][2]?.signal;
  escape();
  expect(signal?.aborted).toBe(true);
  await act(async () => open[1].click());
  await act(async () => respond(cardBatch(["cut-0"])));
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["next-cut"]);
});

it("내 미공유 컷 재확인 중에도 폴더 격자·스크롤·선택을 보존하고 카드를 다시 요청하지 않는다", async () => {
  const initial = folderTask(true, 1);
  initial.cuts![0] = { ...initial.cuts![0], id: "fact:mine", local_gen_id: "cut-0", shared: false, metadata_only: true };
  const preview = { viewer_uid: "me", items: { "fact:mine": {
    local_gen_id: "cut-0", file_path: "/media/cut-0.png", thumb: null, media_type: "image",
  } } };
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [initial] });
  vi.mocked(manageApi.localTaskPreviews).mockResolvedValue(preview);
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  const grid = peek()!.querySelector<HTMLElement>(".gen-grid")!;
  pick(tiles()[0]);
  grid.scrollTop = 145;
  let finish!: (value: typeof preview) => void;
  vi.mocked(manageApi.localTaskPreviews).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render({ reloadSignal: 1 });
  const verify = () => {
    expect(peek()!.querySelector(".gen-grid")).toBe(grid);
    expect(grid.scrollTop).toBe(145);
    expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-0"]);
    expect(grid.querySelector(".card.selected")).not.toBeNull();
    expect(api.getGenerationsBatch).toHaveBeenCalledTimes(1);
  };
  verify();
  await act(async () => finish(preview));
  verify();
});

it("목록이 바뀌면 새 컷만 요청하고 빠지거나 공유가 풀린 남의 컷은 즉시 뺀다", async () => {
  const initial = folderTask(true, 3);
  initial.cuts![2] = { ...initial.cuts![2], creator_uid: "other" };
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [initial] });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  const grid = peek()!.querySelector(".gen-grid");
  pick(tiles()[2]);
  enlarge(tiles()[2]);
  let finish!: (value: ReturnType<typeof cardBatch>) => void;
  vi.mocked(api.getGenerationsBatch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [{ ...initial, cuts: [
    initial.cuts![1], { ...initial.cuts![2], shared: false, metadata_only: true },
    { ...initial.cuts![0], id: "added" },
  ] }] });
  await render({ reloadSignal: 1 });
  expect(peek()!.querySelector(".gen-grid")).toBe(grid);
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-1"]);
  expect(document.querySelector(".media-preview")).toBeNull();
  expect(peek()!.textContent).toContain("미공유 1개");
  expect(vi.mocked(api.getGenerationsBatch).mock.calls.map(([ids]) => ids)).toEqual([["cut-0", "cut-1", "cut-2"], ["added"]]);
  await act(async () => finish(cardBatch(["added"])));
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-1", "added"]);
});

it("검수 상태·코멘트가 바뀐 카드만 다시 받고 조회가 실패하면 이전 카드를 남긴다", async () => {
  const initial = folderTask(true, 2);
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [initial] });
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>(".work-folder-button")!.click());
  const grid = peek()!.querySelector(".gen-grid");
  const changed = { ...initial.cuts![0], is_final: false, is_held: true, comment_count: 4, comment_unread: 0 };
  let finish!: (value: ReturnType<typeof cardBatch>) => void;
  vi.mocked(api.getGenerationsBatch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [{ ...initial, cuts: [changed, initial.cuts![1]] }] });
  await render({ reloadSignal: 1 });
  expect(peek()!.querySelector(".gen-grid")).toBe(grid);
  expect(tiles()[0].querySelector(".card-sf.final")).not.toBeNull();
  const fresh = cardBatch(["cut-0"]);
  Object.assign(fresh.items["cut-0"], { is_final: false, is_held: true, comment_count: 4, has_unread: false });
  await act(async () => finish(fresh));
  expect(tiles()[0].querySelector(".card-sf.held")?.textContent).toBe("R");
  expect(tiles()[0].querySelector(".card-cm")?.textContent).toBe("4");
  vi.mocked(api.getGenerationsBatch).mockRejectedValueOnce(new Error("offline"));
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [{ ...initial, cuts: [
    { ...changed, comment_count: 5 }, initial.cuts![1],
  ] }] });
  await render({ reloadSignal: 2 });
  expect(tiles()[0].querySelector(".card-cm")?.textContent).toBe("4");
  expect(peek()!.querySelector(".gen-grid")).toBe(grid);
  expect(vi.mocked(api.getGenerationsBatch).mock.calls.map(([ids]) => ids)).toEqual([["cut-0", "cut-1"], ["cut-0"], ["cut-0"]]);
  vi.mocked(api.getGenerationsBatch).mockRejectedValueOnce(new HttpError(403, "denied"));
  await act(async () => peek()!.querySelector<HTMLButtonElement>(".work-folder-unavailable button")!.click());
  expect(tiles().map(tile => tile.dataset.id)).toEqual(["cut-1"]);
  expect(peek()!.querySelector(".gen-grid")).toBe(grid);
});

it("상세 줄을 펼치거나 순서와 필터를 바꿔도 현재 첫 작업부터 색이 번갈아 나온다", async () => {
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({
    project: [task("ep1", "other"), task("ep2", "me"), task("ep3", "me")],
  });
  await render();
  const stripeOrder = () => [...host.querySelectorAll(".work-row")].map((row) => [
    row.querySelector(".work-name-static")!.textContent,
    row.classList.contains("odd") ? "odd" : row.classList.contains("even") ? "even" : null,
  ]);
  await act(async () => host.querySelector<HTMLButtonElement>(".work-mobile-detail-btn")!.click());
  expect(host.querySelector(".work-row + .work-mobile-detail-row")).not.toBeNull();
  expect(stripeOrder()).toEqual([["ep1", "odd"], ["ep2", "even"], ["ep3", "odd"]]);

  const drop = new Event("drop", { bubbles: true });
  Object.assign(drop, { dataTransfer: { types: ["application/x-work-row"], getData: () => "ep3" } });
  await act(async () => host.querySelector(".work-row")!.dispatchEvent(drop));
  expect(manageApi.updateTaskOrderSnapshot).toHaveBeenCalledWith(["ep3", "ep1", "ep2"]);
  expect(stripeOrder()).toEqual([["ep3", "odd"], ["ep1", "even"], ["ep2", "odd"]]);
  await act(async () => mine()!.click());
  expect(stripeOrder()).toEqual([["ep3", "odd"], ["ep2", "even"]]);
});

const css = readFileSync(new NodeURL("../src/styles/composition-manage.css", import.meta.url), "utf8");

it("제목과 검색, 설명과 단추를 각각 같은 줄 가운데에 맞추고 두 줄을 10px 띄운다", () => {
  expect(css).toMatch(/\.work-root > \.manage-head\s*\{[^}]*grid-template:\s*"title search" auto "source tools" auto[^}]*align-items:\s*center;\s*gap:\s*10px;/);
  expect(css).toMatch(/\.work-root > \.manage-head > div\s*\{\s*display:\s*contents;/);
  expect(css).toMatch(/\.manage-head h1\s*\{\s*grid-area:\s*title;/);
  expect(css).toMatch(/\.manage-head \.work-source-label\s*\{\s*grid-area:\s*source;/);
  expect(css).toMatch(/\.work-head-ctl > \.work-search\s*\{\s*grid-area:\s*search;/);
  expect(css).toMatch(/\.work-head-row\s*\{\s*grid-area:\s*tools;/);
  expect(css).toMatch(/@media \(max-width: 460px\)\s*\{\s*\.work-root > \.manage-head\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/);
  expect(css).toMatch(/\.work-head-row\s*\{\s*flex-wrap:\s*wrap;/);
});

it("머리와 표 사이를 8px 띄우고 칩과 안내 줄이 들어와도 각 줄 아래 여백만 둔다", () => {
  expect(css).toMatch(/\.work-root > \.manage-head,\s*\.work-root > \.work-filterbar,\s*\.work-root > \.work-readonly-notice\s*\{\s*margin:\s*0 0 8px;/);
  const tableWrap = css.match(/\.work-root > \.manage-table-wrap:has\(> \.work-table\)\s*\{([^}]*)\}/)?.[1];
  expect(tableWrap).toBeDefined();
  expect(tableWrap).not.toContain("margin");
});

it("색을 첫 데이터 줄부터 적용하고 긴 표 안에서 합계 줄을 바닥에 고정한다", () => {
  expect(css).toContain(".work-row.odd > td { background: #151719;");
  expect(css).toContain(".work-row.even > td { background: #1f2123;");
  expect(css).toMatch(/\.work-root > \.manage-table-wrap:has\(> \.work-table\)\s*\{[^}]*overflow:\s*auto/);
  expect(css).toMatch(/\.work-calc-row > td\s*\{[^}]*position:\s*sticky;\s*bottom:\s*0;/);
});

it("필터 추가·값 메뉴는 화면 안에 열리고 초점 이탈로 닫히며 Esc는 연 단추로 돌아간다", async () => {
  await render();
  const outside = mine()!;
  const pop = () => host.querySelector<HTMLElement>(".work-pop");
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".work-chip-wrap, .work-chip-add, .work-chip, .work-pop"))
      return new DOMRect(innerWidth - 30, innerHeight - 32, this.matches(".work-pop") ? 220 : 30, 30);
    return original.call(this);
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
  const check = async (trigger: HTMLButtonElement) => {
    expect(pop()!.style.top).toBe("auto");
    expect(parseFloat(pop()!.style.left)).toBeLessThan(0);
    await act(async () => { pop()!.querySelector<HTMLElement>("button, input")!.focus(); outside.focus(); });
    expect(pop()).toBeNull();
    await act(async () => trigger.click());
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  };
  await act(async () => filter().click());
  await check(filter());
  await act(async () => filter().click());
  await act(async () => pop()!.querySelector("button")!.click());
  await check(host.querySelector<HTMLButtonElement>(".work-chip")!);
});
