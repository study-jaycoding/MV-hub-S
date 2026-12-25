// @vitest-environment jsdom
// 대시보드 판(2026-10-03 점검) —
// L3-1: 요약(summary) 로딩·오류는 '상세' 판 안에서만 보인다. 바깥에서 조기 반환하면 워크스페이스를 고를 때마다 서브스페이스가
//       통째로 내려갔다 다시 올라와 '서브로 연결했지만…' 안내가 사라지고 화면이 깜빡였다.
// L3-4: 요약은 상세 판에서만 쓰인다 — 판이 닫혀 있으면 읽지 않고, 열 때 읽는다.
import * as dialogs from "../src/lib/askConfirm";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardView } from "../src/components/manage/DashboardView";
import { holdUnload } from "../src/lib/unloadGuard";
import type { ManageCaps } from "../src/lib/useManageCaps";

const mocks = vi.hoisted(() => ({ summary: vi.fn(), projectSummary: vi.fn(), allProjectMembers: vi.fn(), visibleProjectMembers: vi.fn(), mounts: { count: 0 } }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: { summary: mocks.summary, projectSummary: mocks.projectSummary } }));
vi.mock("../src/lib/projectApi", () => ({ projectApi: { allProjectMembers: mocks.allProjectMembers, visibleProjectMembers: mocks.visibleProjectMembers } }));
vi.mock("../src/components/manage/WorkspaceUsageDashboard", () => ({
  HoverMetric: ({ value, metric }: { value: number; metric: string }) =>
    <span>{Number(value.toFixed(1))}{metric.endsWith("duration") ? "s" : ""}</span>,
  HoverDetail: ({ children, detail }: { children: React.ReactNode; detail: React.ReactNode }) => <span>{children}<span data-hover-detail>{detail}</span></span>,
  WorkspaceUsageDashboard: ({ contextKey, scope, tableSlot, onToggleConsole, onToggleDetail, onWorkspaceIdChange }: { onWorkspaceIdChange?: (id: string) => void; contextKey?: string; scope: string; tableSlot?: React.ReactNode; onToggleConsole?: () => void; onToggleDetail?: () => void }) => (
    <div data-context={contextKey} data-scope={scope}><button type="button" data-console onClick={onToggleConsole} /><button type="button" data-detail onClick={onToggleDetail} /><button type="button" data-workspace onClick={() => onWorkspaceIdChange?.("b")} />{tableSlot}</div>
  ),
}));
vi.mock("../src/components/manage/console/WorkspaceConsole", () => ({
  WorkspaceConsole: ({ onSelectedChange }: { onSelectedChange: (id: string) => void }) => {
    useEffect(() => { mocks.mounts.count += 1; }, []);
    return <button data-console-view onClick={() => onSelectedChange("b")} />;
  },
}));
vi.mock("../src/components/manage/MemberTable", () => ({ MemberTable: () => null }));

const caps = { loaded: true, authOff: true, system: false, viewerUid: null, createProject: false, grantRole: false, readAll: true } as ManageCaps;
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  [mocks.summary, mocks.projectSummary, mocks.allProjectMembers, mocks.visibleProjectMembers].forEach((mock) => mock.mockReset());
  mocks.mounts.count = 0;
  mocks.summary.mockReturnValue(new Promise(() => {})); // 요약이 늦게 온다(끝나지 않음)
  mocks.allProjectMembers.mockResolvedValue({});
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const render = async (workspaceId: string, reloadSignal = 0) => {
  await act(async () => { root.render(<DashboardView caps={caps} workspaceId={workspaceId} reloadSignal={reloadSignal} />); });
  await settle();
};
const click = async (selector: string) => { await act(async () => { host.querySelector<HTMLElement>(selector)!.click(); }); await settle(); };

it("L3-1 요약이 오기 전에도 워크스페이스 판을 그리고, 워크스페이스를 바꿔도 다시 마운트하지 않는다", async () => {
  await render("a");
  await click("[data-console]");
  expect(host.querySelector("[data-console-view]")).not.toBeNull();
  await render("b");
  expect(host.querySelector("[data-console-view]")).not.toBeNull();
  expect(mocks.mounts.count).toBe(1);
});

it.each(["member-credit", "member-planning"])("invalid_planning_blocks_navigation — 미저장 %s 이탈을 취소하면 그대로 있다", async (holder) => {
  const confirm = vi.fn(() => false), moved = vi.fn();
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await act(async () => { root.render(<DashboardView caps={caps} workspaceId="a" reloadSignal={0} onWorkspaceIdChange={moved} />); });
  await settle();
  await click("[data-console]");
  holdUnload(holder, true);
  try {
    await click("[data-detail]");
    await click("[data-workspace]");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[data-console-view]")).not.toBeNull();
    expect(moved).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await click("[data-workspace]");
    expect(moved).toHaveBeenCalledWith("b");
  } finally { holdUnload(holder, false); }
});

it("L3-4 상세를 읽는 중에 예약된 재조회는 그 사이 판을 닫으면 버린다(Codex 2라운드 A-4)", async () => {
  let answer: (value: { projects: [] }) => void = () => {};
  mocks.summary.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  await render("a");
  await click("[data-detail]");
  expect(mocks.summary).toHaveBeenCalledTimes(1);
  await render("a", 1); // 읽는 중에 변경 신호 → 다음 재조회가 예약된다
  await click("[data-detail]"); // 닫기
  await act(async () => answer({ projects: [] }));
  await settle();
  expect(mocks.summary).toHaveBeenCalledTimes(1);
});

it("에피소드·시퀀스 검색 — Enter 로 알약을 쌓고, 알약이 모두 맞는 시퀀스만 보인다(Jay B안 2026-11-05)", async () => {
  const folder = (path: string, name: string) => ({
    folder_path: path, count: 1, final_count: 0, credits: 1, elapsed_seconds: 0, created_start: "2026-08-01", created_end: "2026-08-01",
    models: [], members: [{ uid: name, name, count: 1, final_count: 0, credits: 1 }],
  });
  mocks.summary.mockResolvedValue({ projects: [{ pid: "p1", name: "뻘뻘뻘", folders: [folder("e001/c0010", "제이"), folder("e020/c0010", "리버"), folder("e020/c0030", "리버")] }] });
  await render("a");
  await click("[data-detail]");
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="에피소드·시퀀스 검색"]')!;
  const rows = () => [...host.querySelectorAll("tbody tr")].map((row) => row.querySelector(".dash-episode-toggle span[title]")?.textContent ?? row.querySelector(".dash-sequence-path")?.textContent).filter(Boolean);
  const pills = () => [...host.querySelectorAll(".dash-seq-pills .usage-drill-chip")].map((pill) => pill.textContent);
  const type = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = async (name: string, init: KeyboardEventInit = {}) => {
    await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })); });
  };

  expect(rows()).toEqual(["e001", "c0010", "e020", "c0010", "c0030"]);
  await type("c0010");
  await key("Enter");
  expect(pills()).toEqual(["c0010×"]);
  expect(input().value).toBe("");
  expect(rows()).toEqual(["e001", "c0010", "e020", "c0010"]);
  await type("리버");
  await key("Enter");
  expect(pills()).toEqual(["c0010×", "리버×"]);
  expect(rows()).toEqual(["e020", "c0010"]); // c0010 이면서 리버
  await type("C0010");
  await key("Enter"); // 같은 글(대소문자 무시)은 다시 쌓지 않는다
  expect(pills()).toEqual(["c0010×", "리버×"]);
  await type("제");
  await key("Enter", { isComposing: true }); // 한글 조합 중 Enter 는 글자 확정만
  expect(pills()).toEqual(["c0010×", "리버×"]);
  expect(input().value).toBe("제");
  expect(rows()).toEqual([]); // 치고 있는 글도 함께 맞아야 한다
  await type("");
  await key("Backspace"); // 빈 칸 Backspace = 마지막 알약 빼기
  expect(pills()).toEqual(["c0010×"]);
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="검색어 c0010 빼기"]')!.click(); });
  expect(pills()).toEqual([]);
  expect(rows()).toEqual(["e001", "c0010", "e020", "c0010", "c0030"]);
});

it("안 C 표 — 묶음 머리글 · 멤버 알약 둘 + '+N' · 번갈아 회색 줄 · 옛 서버의 공유 칸과 길이 칸은 '—'(Jay 2026-12-16)", async () => {
  const member = (uid: string, name: string) => ({ uid, name, count: 1, final_count: 0, credits: 1, shared_count: 1 });
  const fresh = {
    folder_path: "e001/c0010", count: 3, final_count: 1, credits: 3, elapsed_seconds: 90, created_start: "2026-08-01", created_end: "2026-08-02",
    shared_count: 3, shared_credits: 3, final_credits: 1,
    models: [{ model: "seedance", count: 3, credits: 3, final_count: 1, elapsed_seconds: 0, shared_count: 3, shared_credits: 3, final_credits: 1, output_type: "video" }],
    members: [member("u1", "제이"), member("u2", "리버"), member("u3", "개미")],
  };
  const old = { // 옛 서버 — 공유 값이 아예 없다
    folder_path: "e001/c0020", count: 1, final_count: 0, credits: 1, elapsed_seconds: 0, created_start: null, created_end: null,
    models: [{ model: "seedance", count: 1, credits: 1, final_count: 0, elapsed_seconds: 0 }],
    members: [{ uid: "u1", name: "제이", count: 1, final_count: 0, credits: 1 }],
  };
  const empty = { // 옛 서버의 빈 시퀀스 — 생성 0 이면 공유도 확정 0(프로젝트 줄과 같은 규칙)
    folder_path: "e001/c0030", count: 0, final_count: 0, credits: 0, elapsed_seconds: 0, created_start: null, created_end: null, models: [], members: [],
  };
  mocks.summary.mockResolvedValue({ projects: [
    { pid: "p1", name: "뻘뻘뻘", gen_count: 3, final_count: 1, credits: 3, models: fresh.models, folders: [fresh, old, empty] },
    { pid: "p2", name: "옛것", gen_count: 2, final_count: 0, credits: 2, models: [], folders: [] }, // 생성은 있는데 모델 줄이 없다
    { pid: "p3", name: "빈것", gen_count: 0, final_count: 0, credits: 0, models: [], folders: [] }, // 생성 0 = 공유도 확정 0(옛 서버여도)
  ] });
  await render("a");
  await click("[data-detail]");

  const groups = (table: string) => [...host.querySelectorAll(`${table} thead th.dash-group`)].map((th) => th.textContent);
  expect(groups(".dash-summary")).toEqual(["크레딧(사용)", "개수", "YIELD", "시간"]);
  expect(groups(".dash-sequence-table")).toEqual(["개수", "YIELD", "크레딧(사용)", "시간"]);
  expect(host.querySelector(".dash-summary colgroup")!.children.length).toBe(15);
  expect(host.querySelector(".dash-sequence-table colgroup")!.children.length).toBe(14);

  const sequences = [...host.querySelectorAll<HTMLTableRowElement>("tr.dash-sequence-usage-row")];
  expect([...sequences[0].querySelectorAll(".dash-member-pill")].map((pill) => pill.textContent)).toEqual(["제이", "리버", "+1"]);
  expect(sequences.map((row) => row.classList.contains("dash-zebra"))).toEqual([false, true, false]); // 폴더 아래 첫 줄은 어둡게
  const cells = (row: Element) => [...row.children].map((td) => td.textContent); // 바로 아래 칸만(멤버 정보 창 표의 칸 제외)
  // 0 이름 · 1 멤버 · 2~4 개수 · 5~6 YIELD(%) · 7~9 크레딧 · 10~12 시간 · 13 기간
  // 길이 필드가 없는 옛 서버의 렌더 값은 그대로 표시한다.
  expect(cells(sequences[0]).slice(2, 13)).toEqual(["3", "3", "1", "100", "33.3", "3", "3", "1", "—", "—", "1m30s"]);
  expect(cells(sequences[1]).slice(2, 13)).toEqual(["1", "—", "0", "—", "0", "1", "—", "—", "—", "—", "—"]);
  expect(cells(sequences[2]).slice(2, 13)).toEqual(["0", "0", "0", "0", "0", "0", "0", "0", "—", "—", "—"]);

  // 멤버 정보 창 — 끝에 합계 줄(한 명이어도), 옛 서버면 공유 '—'
  const memberRows = (row: Element) => [...row.querySelectorAll(".dash-member-table tbody tr")].map((tr) => cells(tr).join(" "));
  expect(memberRows(sequences[0])).toEqual(["제이 1 1 0 1", "리버 1 1 0 1", "개미 1 1 0 1", "합계 3 3 0 3"]);
  expect(memberRows(sequences[1])).toEqual(["제이 1 — 0 1", "합계 1 — 0 1"]);

  const projects = [...host.querySelectorAll<HTMLTableRowElement>(".dash-summary tbody tr.dash-row")];
  // 0 프로젝트 · 1 상태 · 2 멤버 · 3 한도 · 4~6 크레딧 · 7~9 개수 · 10~11 YIELD(%) · 12~14 시간
  expect(cells(projects[0]).slice(4, 12)).toEqual(["3", "3", "1", "3", "3", "1", "100", "33.3"]); // 공유 = 모델 줄 합
  expect(cells(projects[1]).slice(4, 12)).toEqual(["2", "—", "—", "2", "—", "0", "—", "0"]);
  expect(cells(projects[2]).slice(4, 12)).toEqual(["0", "0", "0", "0", "0", "0", "0", "0"]);
});

it("멤버 정보 창 — 12명이 넘으면 앞 11명 + '외 N명' 한 줄 + 합계(정보 창 안은 스크롤할 수 없다 — Codex 리뷰 3)", async () => {
  const members = Array.from({ length: 14 }, (_, i) => ({ uid: `u${i}`, name: `m${i}`, count: 1, final_count: 0, credits: 2, shared_count: 1 }));
  const row = {
    folder_path: "e001/c0010", count: 14, final_count: 0, credits: 28, elapsed_seconds: 0, created_start: null, created_end: null,
    shared_count: 14, shared_credits: 0, final_credits: 0, models: [], members,
  };
  mocks.summary.mockResolvedValue({ projects: [{ pid: "p1", name: "뻘뻘뻘", gen_count: 14, final_count: 0, credits: 28, models: [], folders: [row] }] });
  await render("a");
  await click("[data-detail]");
  const sequence = host.querySelector("tr.dash-sequence-usage-row")!;
  expect(sequence.querySelector(".usage-tooltip-title")!.textContent).toBe("멤버별 생성 · 14명");
  const names = [...sequence.querySelectorAll(".dash-member-table tbody tr")].map((tr) => tr.querySelector("td")!.textContent);
  expect(names).toEqual([...Array.from({ length: 11 }, (_, i) => `m${i}`), "외 3명", "합계"]);
  expect([...sequence.querySelectorAll(".dash-member-table tbody tr")].slice(-2).map((tr) => tr.textContent)).toEqual(["외 3명3306", "합계1414028"]);
});

it("L3-4 상세 판이 닫혀 있으면 요약을 읽지 않고, 열면 읽고 그 안에서 로딩을 보인다", async () => {
  await render("a");
  await render("a", 1);
  expect(mocks.summary).not.toHaveBeenCalled();
  await click("[data-detail]");
  expect(mocks.summary).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("불러오는 중");
  await click("[data-detail]"); // 닫기
  await render("a", 2);
  expect(mocks.summary).toHaveBeenCalledTimes(1);
});


it("생성·공유 길이는 알려진 모델 합이며 생성 길이를 알 때만 공유 0s를 표시한다", async () => {
  const video = { model: "v", count: 2, credits: 2, duration_seconds: 10, shared_count: 0, shared_duration_seconds: null };
  const image = { model: "i", count: 1, credits: 1, duration_seconds: null, shared_count: 1, shared_duration_seconds: null };
  const sets = [[image], [video], [video, image], [video, { ...video, model: "v2", duration_seconds: 4, shared_count: 1, shared_duration_seconds: 4 }], [{ model: "old", count: 1, credits: 1 }]];
  mocks.summary.mockResolvedValue({ projects: sets.map((models, i) => ({
    pid: String(i), name: "p" + i, gen_count: models.reduce((sum, m) => sum + m.count, 0),
    final_count: 0, credits: 1, elapsed_total: 90, models, folders: [],
  })) });
  await render("a");
  await click("[data-detail]");
  const times = Object.fromEntries([...host.querySelectorAll(".dash-summary tbody tr.dash-row")].map((row) => [
    row.querySelector(".dash-name")!.textContent, [...row.children].slice(12).map((td) => td.textContent),
  ]));
  expect(times).toEqual({
    p0: ["—", "—", "1m30s"], p1: ["10s", "0s", "1m30s"], p2: ["10s", "0s", "1m30s"],
    p3: ["14s", "4s", "1m30s"], p4: ["—", "—", "1m30s"],
  });
});

it("사용량에 실제 권한 범위와 문맥을 함께 전달한다", async () => {
  await act(async () => root.render(<DashboardView workspaceId="a" caps={{ ...caps, readAll: false, authOff: false, contextKey: "personal" }} />));
  expect(host.querySelector('[data-scope="mine"]')?.getAttribute("data-context")).toBe("personal");
});

it("왼쪽 목록의 선택도 부모의 공간 변경 경로로 보낸다", async () => {
  const changed = vi.fn();
  await act(async () => root.render(<DashboardView workspaceId="a" caps={caps} onWorkspaceIdChange={changed} />));
  await click("[data-console]");
  await click("[data-console-view]");
  expect(changed).toHaveBeenCalledExactlyOnceWith("b");
});
