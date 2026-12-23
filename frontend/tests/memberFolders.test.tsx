// @vitest-environment jsdom
// 멤버 사용량의 나눈 막대 — 고른 곳의 바로 아래 칸으로 나뉘고, 올리면 어디에 얼마인지 나온다(Jay 2026-12-23 시안).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceUsageDashboard } from "../src/components/manage/WorkspaceUsageDashboard";
import { setLang } from "../src/lib/i18n";
import type { TeamWorkerRow, WorkerFolderRow } from "../src/lib/manageApi";
import { folderCardLines, memberFolderView } from "../src/lib/memberFolders";

const mocks = vi.hoisted(() => ({ workspaces: vi.fn(), teamOverview: vi.fn(), teamTimeseries: vi.fn(), creditPlan: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks }));

const line = (creator_uid: string | null, project_id: string | null, folder_path: string, credits: number, shared_count = 0): WorkerFolderRow =>
  ({ creator_uid, project_id, folder_path, count: 1, final_count: 0, shared_count, credits });
const worker = (creator_uid: string | null, credits: number): TeamWorkerRow =>
  ({ creator_uid, creator_name: creator_uid, count: 9, credits, elapsed_seconds: 0, final_count: 9, shared_count: 9 });
const data = (by_worker: TeamWorkerRow[], worker_folders?: WorkerFolderRow[]) => ({ by_worker, worker_folders,
  by_project: [...new Set(worker_folders?.map((row) => row.project_id))].map((project_id) => ({ project_id, project_name: project_id && `프로젝트 ${project_id}`, count: 1, credits: 1, elapsed_seconds: 0, final_count: 0 })) });
const ALL = { project: "", folder: "" };
const brief = (view: ReturnType<typeof memberFolderView>, uid: string | null) => view!.parts.get(uid)?.map((part) => [part.name, part.value]);

const ONE = [
  line("a", "p", "EP10/S01", 10), line("a", "p", "EP2\\S01", 30, 1), line("a", "p", "EP2/S02", 5), line("a", "p", "EP2", 4),
  line("a", "p", "", 3), line("a", null, "EP2", 2), line("b", "p", "EP10/S01", 20),
];

it("프로젝트가 하나면 고르기 없이 폴더별 — 이름 순, 폴더 없음·프로젝트 없음은 회색으로 맨 뒤, 합은 그 사람 크레딧", () => {
  const view = memberFolderView(data([worker("a", 54), worker("b", 20)], ONE), ALL)!;
  expect([view.projects, view.folders, view.narrowed]).toEqual([[], ["EP2", "EP10"], false]);
  expect(brief(view, "a")).toEqual([["EP2", 39], ["EP10", 10], ["폴더 없음", 3], ["프로젝트 없음", 2]]);
  const color = (uid: string, name: string) => view.parts.get(uid)!.find((part) => part.name === name)!.color;
  expect(color("a", "EP10")).toBe(color("b", "EP10"));
  expect([color("a", "폴더 없음"), color("a", "프로젝트 없음")]).toEqual(["#7d838e", "#7d838e"]);
});

it("폴더를 고르면 그 안의 하위 폴더별 — 숫자도 그 안의 값, 쓰지 않은 사람은 빠진다", () => {
  const view = memberFolderView(data([worker("a", 54), worker("b", 20)], ONE), { project: "p", folder: "EP2" })!;
  expect(brief(view, "a")).toEqual([["S01", 30], ["S02", 5], ["하위 폴더 없음", 4]]);
  expect(view.workers.map((row) => [row.creator_uid, row.count, row.credits, row.shared_count, row.final_count])).toEqual([["a", 3, 39, 1, 0]]);
});

it("프로젝트가 여럿이면 프로젝트별, 고르면 그 폴더별·많이 쓴 순 — 자료에 없는 고르기는 전체로 본다", () => {
  const rows = [line("a", "p", "EP1", 10), line("a", "q", "EP1", 50), line("b", "p", "EP1", 20), line(null, null, "", 7)];
  const workers = [worker("a", 60), worker("b", 20), worker(null, 7)];
  const all = memberFolderView(data(workers, rows), ALL)!;
  expect(all.projects.map((item) => item.id)).toEqual(["p", "q"]);
  expect(all.folders).toEqual([]);
  expect(brief(all, "a")).toEqual([["프로젝트 p", 10], ["프로젝트 q", 50]]);
  expect(brief(all, null)).toEqual([["프로젝트 없음", 7]]);
  const picked = memberFolderView(data(workers, rows), { project: "p", folder: "" })!;
  expect(picked.workers.map((row) => [row.creator_uid, row.credits])).toEqual([["b", 20], ["a", 10]]);
  expect(brief(picked, "a")).toEqual([["EP1", 10]]);
  expect(memberFolderView(data(workers, rows), { project: "gone", folder: "EP1" })).toEqual(all);
  expect(memberFolderView(data(workers), ALL)).toBeNull();
  const onlyQ = [line("a", "q", "EP1", 1), line("b", "q", "EP2", 2)];
  expect(memberFolderView(data(workers, onlyQ), { project: "p", folder: "EP1" })!.folder).toBe(""); // p 에서 고른 EP1 이 q 로 옮겨 가지 않는다
});

it("정보 창 — 일곱까지 모두, 여덟부터 여섯 줄 + 그 외, 작은 조각에 올리면 마지막 줄이 그 조각", () => {
  const parts = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `=${i}`, name: `EP${i}`, value: i + 1, color: "red" }));
  expect(folderCardLines(parts(7), null)).toHaveLength(7);
  expect(folderCardLines(parts(8), null).map((part) => [part.name, part.value])).toEqual(
    [["EP7", 8], ["EP6", 7], ["EP5", 6], ["EP4", 5], ["EP3", 4], ["EP2", 3], ["그 외 2개", 3]]);
  expect(folderCardLines(parts(8), "=0").at(-1)!.name).toBe("EP0");
  expect(folderCardLines(parts(8), "=7").at(-1)!.name).toBe("그 외 2개");
  const refund = { key: "=r", name: "환불", value: -5, color: "red" }; // 막대에 없으니 묶으면 볼 길이 없다 — 마지막 줄은 올린 조각의 자리다
  expect(folderCardLines([refund, ...parts(8)], null).slice(-2).map((part) => part.name)).toEqual(["환불", "그 외 2개"]);
  expect(folderCardLines([refund, ...parts(8)], "=0").at(-1)!.name).toBe("EP0");
});

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLang("ko");
  mocks.workspaces.mockResolvedValue({ workspaces: [{ id: "a", name: "A", member_count: 2 }, { id: "z", name: "Z", member_count: 2 }] });
  mocks.teamTimeseries.mockResolvedValue({ buckets: [] });
  mocks.creditPlan.mockResolvedValue({ month: "2026-12", configured: false });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const serve = (worker_folders?: WorkerFolderRow[]) => mocks.teamOverview.mockResolvedValue({
  totals: { count: 18, credits: 74, workers: 2, projects: 1, models: 1, final_count: 0, shared_count: 0, estimated_count: 0, elapsed_seconds: 0, features: 0 },
  ...data([worker("a", 54), worker("b", 20)], worker_folders), by_model: [{ model: "m1", count: 18, credits: 74, final_count: 0 }],
  by_output_type: [], output_models: [], worker_models: [{ creator_uid: "a", model: "m1", count: 9, credits: 54, final_count: 0 }],
  project_models: [], folder_efficiency: [], matrix: [],
});
const render = async (workspaceId = "a") => {
  await act(async () => root.render(<WorkspaceUsageDashboard workspaceId={workspaceId} />));
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};
const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="멤버 사용량 ${label}"]`);
const pick = (label: string, value: string) => act(async () => {
  const element = select(label)!;
  element.value = value; element.dispatchEvent(new Event("change", { bubbles: true }));
});
const names = () => [...host.querySelectorAll(".uv-members tbody .mtable-name")].map((item) => item.textContent);
const card = () => [...document.querySelectorAll<HTMLElement>(".uv-tip p")];

it("표 — 막대에 올리면 어디에 얼마, 조각에 올리면 그 줄만 또렷하고, 폴더를 고르면 표가 좁아진다", async () => {
  serve(ONE);
  await render();
  expect(select("프로젝트")).toBeNull();
  expect([...select("폴더")!.options].map((item) => item.textContent)).toEqual(["전체 폴더", "EP2", "EP10"]);
  const bar = host.querySelector<HTMLElement>(".uv-members .uv-split")!;
  expect([...bar.querySelectorAll("u")].map((item) => Math.round(Number(item.style.flexGrow) * 0.54))).toEqual([39, 10, 3, 2]);
  await act(async () => { bar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  expect(document.querySelector(".uv-tip-value")!.textContent).toBe("54 크레딧");
  expect(card().map((item) => item.textContent)).toEqual(["EP23972.2%", "EP101018.5%", "폴더 없음35.6%", "프로젝트 없음23.7%"]);
  bar.querySelector("b")!.getBoundingClientRect = () => new DOMRect(0, 0, 100, 6);
  bar.querySelectorAll("u").forEach((item, index) => { item.getBoundingClientRect = () => new DOMRect(index * 25, 0, 24, 6); });
  const move = (clientX: number) => act(async () => { bar.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX })); });
  await move(30);
  expect(card().map((item) => item.className)).toEqual(["uv-dim", "", "uv-dim", "uv-dim"]);
  await move(150); // 막대 오른쪽 빈 자리 — 전체 목록 그대로
  expect(card().every((item) => !item.className)).toBe(true);
  await act(async () => { bar.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
  expect(card()).toHaveLength(0);
  expect(host.querySelector(".uv-members .usage-hover-metric:not(.no-detail)")).not.toBeNull();

  await pick("폴더", "EP2");
  expect(names()).toEqual(["a"]);
  expect(host.querySelector(".uv-members tbody tr")!.lastElementChild!.textContent).toBe("39");
  expect(host.querySelector(".uv-members .usage-hover-metric:not(.no-detail)")).toBeNull(); // 폴더 안의 모델별 값은 모른다
  await render("z");
  expect(select("폴더")!.value).toBe(""); // 워크스페이스를 바꾸면 이름이 같은 폴더로 이어지지 않는다
});

it("크레딧이 1보다 작아도 1등 막대는 100%이고 조각이 그 막대를 채운다", async () => {
  serve([line("a", "p", "EP1/S01", 0.3), line("a", "p", "EP1/S02", 0.2), line("b", "p", "EP2", 9)]);
  await render();
  await pick("폴더", "EP1");
  const fill = host.querySelector<HTMLElement>(".uv-members .uv-split b")!;
  expect(fill.style.width).toBe("100%");
  expect([...fill.children].reduce((sum, item) => sum + Number((item as HTMLElement).style.flexGrow), 0)).toBeCloseTo(100);
});

it("프로젝트가 여럿이면 프로젝트 고르기부터 · 옛 서버면 고르기 없이 지금 막대", async () => {
  serve([...ONE, line("b", "q", "EP1", 1)]);
  await render();
  expect(select("폴더")).toBeNull();
  await pick("프로젝트", "q");
  expect(names()).toEqual(["b"]);
  expect(select("폴더")).not.toBeNull();
  serve(undefined);
  await render("z");
  expect([select("프로젝트"), select("폴더"), host.querySelector(".uv-members .uv-split")]).toEqual([null, null, null]);
  expect(host.querySelector<HTMLElement>(".uv-members .uv-rate b")!.style.width).toBe("100%");
});
