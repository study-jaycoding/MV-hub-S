// @vitest-environment jsdom
// 작업 탭 머리·필터 줄(통일 시안 v2, Jay 2026-12-16) — 머리 = [보관 기록 · 검색 | 보기 고르기],
// 필터 줄 오른쪽 = 깔때기(필터 추가·켜진 수) + 사람(내 작업만, 켜짐 = .on).
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkBoard } from "../src/components/manage/WorkBoard";
import { api } from "../src/api";
import { manageApi } from "../src/lib/manageApi";
import type { Task } from "../src/components/manage/types";

vi.mock("../src/api", () => ({ api: { autoTags: vi.fn(), projects: vi.fn() } }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: {
  taskProjects: vi.fn(), listTasksBatch: vi.fn(), localTaskPreviews: vi.fn(), updateTask: vi.fn(),
} }));

let host: HTMLDivElement, root: Root;
// '내 작업만'은 컷의 creator_uid 로 거른다(scopeTasksToCreator)
const task = (id: string, uid: string): Task => ({ id, project_id: "project", name: id, folder_path: `${id}/seq`, description: "",
  workspace_scope: "team", workspace_id: "a", status: "in_progress", created_at: "2026-12-16", gen_count: 1, credits: 0, creators: [uid],
  cuts: [{ id: `${id}-cut`, creator_uid: uid, creator_name: uid }] as Task["cuts"] });
const render = async (props: Partial<ComponentProps<typeof WorkBoard>> = {}) => {
  await act(async () => root.render(<WorkBoard viewerUid="me" workspaceId="a" contextKey="account-a" reloadSignal={0} {...props} />));
  await act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
};
const funnel = () => host.querySelector<HTMLButtonElement>(".work-filterbar .work-chip-add")!;
const mine = () => host.querySelector<HTMLButtonElement>(".work-filterbar .work-mine-toggle");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); sessionStorage.clear(); vi.clearAllMocks();
  vi.mocked(api.autoTags).mockResolvedValue({ auto_tags: [] });
  vi.mocked(manageApi.taskProjects).mockResolvedValue({ projects: [{ id: "project", name: "Project" }] });
  vi.mocked(manageApi.listTasksBatch).mockResolvedValue({ project: [task("ep1", "me"), task("ep2", "other")] });
  vi.mocked(manageApi.localTaskPreviews).mockResolvedValue({ viewer_uid: "me", items: {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("머리는 보관 기록 → 검색 → 보기 고르기 순서이고 My 글자 단추가 없다", async () => {
  await render();
  const head = host.querySelector(".work-head-ctl")!;
  expect([...head.children].map((el) => el.className)).toEqual(["work-history-toggle", "work-search", "work-head-split", "manage-toggles"]);
  expect(head.textContent).not.toContain("My");
});

it("깔때기는 필터 추가 창을 열고 켜진 필터 수를 표시한다 · 사람 단추는 내 작업만 보기를 켜고 끈다", async () => {
  await render();
  expect([funnel().getAttribute("aria-label"), funnel().querySelector(".work-icon-badge")]).toEqual(["필터 추가", null]);
  await act(async () => funnel().click());
  const first = host.querySelector<HTMLButtonElement>(".work-pop-add button")!;
  await act(async () => first.click());
  expect(funnel().querySelector(".work-icon-badge")?.textContent).toBe("1");
  expect(host.textContent).toContain("ep2");
  expect(mine()!.getAttribute("aria-pressed")).toBe("false");
  await act(async () => mine()!.click());
  expect([mine()!.classList.contains("on"), mine()!.getAttribute("aria-pressed")]).toEqual([true, "true"]);
  expect(host.textContent).not.toContain("ep2");
});

it("로그인 사용자가 없으면 사람 단추를 그리지 않는다", async () => {
  await render({ viewerUid: null });
  expect(mine()).toBeNull();
  expect(funnel()).not.toBeNull();
});
