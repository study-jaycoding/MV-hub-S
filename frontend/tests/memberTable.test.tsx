// @vitest-environment jsdom
// 관리 표(docs/MEMBER_TABLE_DESIGN.md) — 표에는 자기만의 쓰기 API 가 없다. 칸마다 기존 API 를 부르고, 큐가 비면 표를 다시 읽는다.
import * as dialogs from "../src/lib/askConfirm";
import { setAuthToken } from "../src/lib/http";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConsoleFolderDialog } from "../src/components/manage/console/ConsoleFolderDialog";
import { MemberTable } from "../src/components/manage/MemberTable";
import { draftFromSettings, GROUP_COLOR_PALETTE, newDraftGroup, todayLocal, type CreditPlanSettings } from "../src/lib/creditPlan";
import { HttpError } from "../src/lib/http";
import { editedBaseline, mainMembers, fillReorder, groupAssignBody, groupColorBody, groupDeleteBody, groupEditBody, groupTermsBody, mainPeople, memberQuotaBody, type MemberTableData, type MemberTableRow } from "../src/lib/memberTable";
import { recurringEditBody } from "../src/lib/workspaceConsole";
import { manageConnection, setManageConnection } from "../src/lib/useManageCaps";
import { confirmLeaveCredits, creditsUnsaved, unloadHeld, unsavedPlaces } from "../src/lib/unloadGuard";
import { creditAccessors } from "../src/lib/memberTable";
import { unknownUsageLabel, usagePeriodText, usageBasisText } from "../src/lib/creditUsage";

const mocks = vi.hoisted(() => ({ taskProjects: vi.fn(), memberTable: vi.fn(), saveCreditPlan: vi.fn(), setPlanning: vi.fn(), members: vi.fn(), setProjectRoles: vi.fn(), removeProjectMember: vi.fn(), projectMembers: vi.fn(), models: vi.fn(),
  consoleSetStatus: vi.fn(), getPlanning: vi.fn(), updateProject: vi.fn(), projects: vi.fn(), reorderProjects: vi.fn(), projectFolder: vi.fn(), setProjectFolder: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: { taskProjects: mocks.taskProjects, memberTable: mocks.memberTable, saveCreditPlan: mocks.saveCreditPlan, setPlanning: mocks.setPlanning, consoleSetStatus: mocks.consoleSetStatus, getPlanning: mocks.getPlanning } }));
vi.mock("../src/api", () => ({ api: { members: mocks.members, setProjectRoles: mocks.setProjectRoles, removeProjectMember: mocks.removeProjectMember, projectMembers: mocks.projectMembers, models: mocks.models,
  updateProject: mocks.updateProject, projects: mocks.projects, reorderProjects: mocks.reorderProjects, projectFolder: mocks.projectFolder, setProjectFolder: mocks.setProjectFolder } }));

const group = (id: string, name: string) => ({ id, name, monthly_limit: 5000, limit_period: "month" as const, remaining: 3480, quota_total: 5000, member_count: 1, used_month: 0, unknown_month: 0, unknown_since_base: 0, estimated: false, allowed_models: ["seedance"], color: id === "g1" ? "#3b82f6" : "#f59e0b" });
const credit = (revision: number): CreditPlanSettings => ({ workspace_id: "ws1", month: "2026-09", plan: { monthly_topup: null, note: "메모", revision, updated_at: null }, groups: [group("g1", "2nd floor"), group("g2", "3rd floor")], members: [], topups: [] });
const row = (email: string, extra: Partial<MemberTableRow> = {}): MemberTableRow => ({ email, name: email.split("@")[0], status: "approved", global_roles: ["member"], uid: "u_" + email[0], project_editable: true, linked_accounts: 1, workspace_role: "member", is_available: true, last_seen_at: null, hf_plan: null, group_id: null, projects: {}, usage: { credits: 0, count: 0, unknown: 0 }, ...extra });
const table = (revision: number, rows: MemberTableRow[]): MemberTableData => ({ workspace_id: "ws1", cycle_start: "2026-09-01", cycle_end: "2026-09-30", rows, projects: [{ id: "p1", name: "본편", planning: { status: "active", start_date: null, due_date: null, budget_credits: null, budget_period: "month", archive_after_days: 30, note: null } }], groups: credit(revision).groups, credit: credit(revision), caps: { account: false, credit: true, project_roles: true, planning: true } });
// 가짜 서버의 역할("프로젝트|uid" → 역할) — 저장은 여기에 쓰고, 보내기 직전 확인은 여기서 읽는다
let serverRoles: Record<string, string[]> = {};
const storeRoles = async (pid: string, uid: string, roles: string[]) => { serverRoles[`${pid}|${uid}`] = roles; return []; };
let root: Root, host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.models.mockResolvedValue([]);
  mocks.members.mockResolvedValue([]);
  serverRoles = {};
  mocks.projectMembers.mockImplementation(async (pid: string) => Object.entries(serverRoles).filter(([key]) => key.startsWith(`${pid}|`)).map(([key, roles]) => ({ uid: key.split("|")[1], name: null, roles })));
  mocks.setProjectRoles.mockImplementation(storeRoles);
  mocks.removeProjectMember.mockImplementation(async (pid: string, uid: string) => { delete serverRoles[`${pid}|${uid}`]; return []; });
  mocks.projectFolder.mockResolvedValue({ root_path: "", selected_path: "" });
  host =document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const mount = async (workspaceId = "ws1") => { await act(async () => { root.render(<MemberTable workspaceId={workspaceId} />); }); await act(async () => {}); };
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const tab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent?.startsWith(label))!;
const openSheet = async (label: string) => { await act(async () => { tab(label).click(); }); };
const typeInput = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** 표 아래 [N명 저장] — 크레딧 칸은 이 단추를 눌러야 저장된다 */
const saveButton = () => host.querySelector<HTMLButtonElement>(".credit-grid-bar .go");
const saveCells = async () => { await act(async () => { saveButton()!.click(); }); await settle(); };
const openGroupColor = async (name = "2nd floor") => {
  const trigger = host.querySelector<HTMLButtonElement>(`[aria-label^="${name} 색상 선택"]`)!;
  await act(async () => { trigger.click(); });
  return host.querySelector<HTMLInputElement>(`[aria-label="${name} 커스텀 색상"]`)!;
};
const conflictError = (latest: CreditPlanSettings) => new HttpError(409, "conflict", JSON.stringify({
  kind: "manage_edit_conflict", latest, latest_revision: latest.plan.revision,
  changes: [
    { revision: latest.plan.revision - 1, actor_uid: "a", actor_name: "Manager A", fields: ["topups.t1.credits"], created_at: "2026-09-28 01:00" },
    { revision: latest.plan.revision, actor_uid: "b", actor_name: "Manager B", fields: ["note"], created_at: "2026-09-28 01:01" },
  ], history_complete: false,
}));
const confirmMerge = async () => { await act(async () => { host.querySelector<HTMLButtonElement>(".manage-conflict .admin-confirm-yes")!.click(); }); await settle(); };
const chooseMerge = async (value: "mine" | "remote") => {
  await act(async () => {
    for (const select of host.querySelectorAll<HTMLSelectElement>(".manage-conflict select")) { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); }
  });
};

it("그룹 저장 본문은 받은 그룹을 전부 되보내고 허용 모델 키는 싣지 않는다", () => {
  const body = groupAssignBody(credit(7), "b@x", "g2");
  expect(body).toEqual({ revision: 7, note: "메모", groups: [{ id: "g1", name: "2nd floor", monthly_limit: 5000, limit_period: "month" }, { id: "g2", name: "3rd floor", monthly_limit: 5000, limit_period: "month" }], members: [{ email: "b@x", group_id: "g2" }] });

  const settings = credit(7);
  settings.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1" },
    { email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: "g2" },
  ];
  const added = { ...newDraftGroup(), name: "Producer", limitInput: "3000", allowedModels: ["seedance"] };
  const editBody = groupEditBody(settings, added, ["b@x"]);
  expect(editBody.groups).toHaveLength(3);
  expect(editBody.groups?.[0]).not.toHaveProperty("allowed_models");
  expect(editBody.groups?.[2]).toMatchObject({ id: added.id, name: "Producer", monthly_limit: 3000, allowed_models: ["seedance"] });
  expect(editBody.members).toEqual([{ email: "b@x", group_id: added.id }]);

  const existing = { ...draftFromSettings(settings).groups[0], allowedModels: ["veo3"] };
  const existingBody = groupEditBody(settings, existing, []);
  expect(existingBody.groups).toHaveLength(2);
  expect(existingBody.groups?.[0]).toMatchObject({ id: "g1", allowed_models: ["veo3"] });
  expect(existingBody.groups?.[1]).not.toHaveProperty("allowed_models");
  expect(existingBody.members).toEqual([{ email: "a@x", group_id: null }]);

  const colorBody = groupColorBody(settings, "g1", "#06b6d4");
  expect(colorBody.groups?.[0]).toMatchObject({ id: "g1", color: "#06b6d4" });
  expect(colorBody.groups?.[1]).not.toHaveProperty("color");
  expect(colorBody).not.toHaveProperty("members");
  expect(colorBody.groups?.[0]).not.toHaveProperty("allowed_models");

  const termsBody = groupTermsBody(settings, "g1", 4000, "week");
  expect(termsBody.groups?.[0]).toMatchObject({ id: "g1", monthly_limit: 4000, limit_period: "week" });
  expect(termsBody.groups?.[1]).toMatchObject({ id: "g2", monthly_limit: 5000, limit_period: "month" });
  expect(termsBody).not.toHaveProperty("members");
  expect(termsBody.groups?.[0]).not.toHaveProperty("color");
  expect(termsBody.groups?.[0]).not.toHaveProperty("allowed_models");
});

it("그룹 칸을 바꾸면 기존 크레딧 설정 API 로 저장하고 표를 다시 읽는다", async () => {
  mocks.memberTable.mockResolvedValueOnce(table(3, [row("b@x")])).mockResolvedValue(table(4, [row("b@x", { group_id: "g2" })]));
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!;
  await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledWith("ws1", expect.objectContaining({ revision: 3, members: [{ email: "b@x", group_id: "g2" }] }));
  expect(mocks.memberTable).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".mtable-notice.ok")!.textContent).toContain("3rd floor");
});

it("맨 윗줄에 탭(멤버·크레딧 관리·프로젝트)과 표 단추·검색칸이 함께 있다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("b@x")]));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" headAction={<button type="button" aria-label="관리 표" />} />); });
  await settle();
  const top = host.querySelector(".mtable-top")!;
  expect([...top.querySelectorAll('[role="tablist"] > [role="tab"]')].map((el) => el.textContent!.replace(/ \d+$/, ""))).toEqual(["멤버", "크레딧 관리", "프로젝트"]);
  expect(top.querySelector('[aria-label="관리 표"]')).not.toBeNull();
  expect(top.querySelector(".work-search input")).not.toBeNull();
  expect(top.nextElementSibling!.textContent).toContain("그룹 현황"); // 멤버 시트 맨 위 = 그룹 현황
});

it("엑셀 시트처럼 멤버(그룹 포함)·프로젝트·크레딧 정보가 서로 섞이지 않고 전환된다", async () => {
  const data = table(3, [row("b@x", { group_id: "g1", usage: { credits: 321, count: 8, unknown: 2 } })]);
  data.credit = {
    ...data.credit!,
    plan: { ...data.credit!.plan, monthly_topup: 20000, topup_day: 15 },
    topups: [{ id: "t1", day: "2026-09-18", credits: 1250, note: "추가 제작" }],
  };
  mocks.memberTable.mockResolvedValue(data);
  await mount();

  // 그룹 탭은 멤버 탭에 합쳐졌다(Jay 2026-12-22) — 위 = 그룹 현황, 아래 = 멤버 표의 배정 칸
  expect(tab("그룹")).toBeUndefined();
  expect(host.querySelector('table[aria-label="크레딧 그룹 현황"]')!.textContent).toContain("3,480");
  const memberTable = host.querySelector('table[aria-label="멤버 관리"]')!;
  expect(memberTable.textContent).toContain("프로젝트 참여");
  expect(memberTable.textContent).toContain("2nd floor");
  expect([...memberTable.querySelectorAll("thead tr:last-child th")].map((cell) => cell.textContent)).toEqual(["이름", "이메일", "MV Hub", "힉스필드", "전역 역할", "본편", "배정", "그룹 크레딧"]);
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toBe("멤버1명MV Hub 승인1명힉스필드 확인1명프로젝트 참여0명그룹 배정1명");
  expect(memberTable.textContent).not.toContain("사용 크레딧");

  await openSheet("프로젝트");
  expect(tab("프로젝트").getAttribute("aria-selected")).toBe("true");
  const projectTable = host.querySelector('table[aria-label="프로젝트 일정 예산 관리"]')!;
  expect(projectTable.textContent).toContain("본편");
  expect([...projectTable.querySelectorAll("th")].map((cell) => cell.textContent)).toEqual(["프로젝트", "기간", "크레딧", "설정", "이름", "상태", "시작일", "종료일", "주기", "예산", "작업 자동 보관(일)", "메모", "렌더 폴더 (이 PC)"]);
  expect(host.textContent).not.toContain("프로젝트 참여");

  await openSheet("크레딧 관리");
  expect(tab("크레딧 관리").getAttribute("aria-selected")).toBe("true");
  const chargeSummary = host.querySelector('[aria-label="충전 요약"]')!;
  expect(chargeSummary.textContent).toContain("20,000");
  expect(chargeSummary.textContent).toContain("2026-09-01 ~ 2026-09-30");
  expect(chargeSummary.textContent).not.toContain("충전 기준일");
  expect(host.querySelector('table[aria-label="개인별 크레딧 사용량"]')!.textContent).toContain("321");
  expect(host.querySelector('table[aria-label="개인별 크레딧 사용량"]')!.textContent).toContain("2건");
  const chargeTable = host.querySelector('table[aria-label="크레딧 기록"]')!;
  expect([...chargeTable.querySelectorAll("th")].map((cell) => cell.textContent)).toEqual(["날짜", "구분", "충전일", "크레딧", "메모", "관리"]);
  expect(chargeTable.textContent).toContain("정기 크레딧");
  expect(chargeTable.textContent).toContain("프로젝트 월 예산 합계와 자동 동기화");
  expect(chargeTable.textContent).toContain("2026-09-18");
  const daySelect = chargeTable.querySelector<HTMLSelectElement>('[aria-label="충전일"]')!;
  expect(daySelect.options).toHaveLength(32);
  expect(daySelect.options[0].textContent).toBe("오늘");
  expect(daySelect.options[31].textContent).toBe("매월 31일");
  expect(host.textContent).toContain("+1,250");
  expect(host.textContent).toContain("추가 제작");
  expect(host.textContent).not.toContain("프로젝트 참여");

  await openSheet("멤버");
  expect(host.textContent).toContain("b@x");
});

it("시스템 부트스트랩 계정은 표·멤버 수에서 빠진다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x"), row("admin@millionvolt.com")]));
  await mount();

  expect(host.textContent).not.toContain("admin@millionvolt.com");
  expect(tab("멤버").textContent).toBe("멤버 1");
});

it("전역 역할과 프로젝트 역할은 행마다 같은 고정 슬롯 순서로 보인다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", {
    global_roles: ["member", "product_manager", "admin", "production_director"],
    projects: { p1: ["creator", "project_manager"] },
  })]));
  await mount();

  const global = host.querySelector(".mtable-role-grid-global")!;
  expect([...global.querySelectorAll(".mtable-chip")].map((chip) => chip.textContent)).toEqual(["Admin", "Director", "Manager", "Member"]);
  expect(global.querySelectorAll(".mtable-role-slot")).toHaveLength(4);
  const project = host.querySelector(".mtable-role-grid-project")!;
  expect([...project.querySelectorAll(".mtable-chip")].map((chip) => chip.textContent)).toEqual(["PM", "Supervisor", "Creator"]);
  expect(project.querySelectorAll(".mtable-role-slot")).toHaveLength(3);
});

it("탭별 필터는 표시만 거르고 다른 시트 필터와 독립적이다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [
    row("a@x", { status: "approved", global_roles: ["member"], group_id: "g1", projects: { p1: ["creator"] }, usage: { credits: 20, count: 1, unknown: 0 } }),
    row("b@x", { status: "pending", global_roles: ["admin"], group_id: null, usage: { credits: 0, count: 0, unknown: 1 } }),
  ]));
  await mount();

  const status = host.querySelector<HTMLSelectElement>('[aria-label="MV Hub 상태 필터"]')!;
  await act(async () => { status.value = "pending"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  const members = () => host.querySelector('table[aria-label="멤버 관리"]')!.textContent;
  expect(members()).toContain("b@x");
  expect(members()).not.toContain("a@x");
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toContain("멤버2명"); // 합계는 필터와 무관
  await act(async () => { status.value = ""; status.dispatchEvent(new Event("change", { bubbles: true })); });

  const groupFilter = host.querySelector<HTMLSelectElement>('[aria-label="그룹 필터"]')!;
  await act(async () => { groupFilter.value = "g1"; groupFilter.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(members()).toContain("a@x");
  expect(members()).not.toContain("b@x");

  await openSheet("크레딧 관리");
  expect(host.querySelector<HTMLSelectElement>('[aria-label="그룹 필터"]')!.value).toBe(""); // 크레딧 시트 필터는 따로
  await openSheet("멤버");
  expect(host.querySelector<HTMLSelectElement>('[aria-label="그룹 필터"]')!.value).toBe("g1");
});

it("그룹 추가는 기존 그룹을 보존하고 같은 크레딧 설정 API 로 바로 저장한다", async () => {
  const data = table(3, [row("a@x")]);
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 새 그룹")!;
  expect(add.closest("table")?.getAttribute("aria-label")).toBe("크레딧 그룹 현황");
  await act(async () => { add.click(); });
  const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="그룹 추가"]')!;
  const name = dialog.querySelector<HTMLInputElement>('input[placeholder="예: Producer"]')!;
  const limit = dialog.querySelector<HTMLInputElement>('input[placeholder="예: 5,000"]')!;
  await typeInput(name, "Producer");
  await typeInput(limit, "3000");
  await act(async () => { dialog.querySelector<HTMLButtonElement>("button.admin-confirm-yes")!.click(); });
  await settle();
  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body.revision).toBe(3);
  expect(body.groups).toHaveLength(3);
  expect(body.groups).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Producer", monthly_limit: 3000 })]));
  expect(body).not.toHaveProperty("topups");
});

it("그룹 편집은 창을 연 revision으로 저장해 다른 관리자의 변경을 조용히 덮지 않는다", async () => {
  const initial = table(3, [row("a@x", { group_id: "g1" }), row("b@x")]);
  initial.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1" },
    { email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: null },
  ];
  const external = table(4, [row("a@x", { group_id: "g1" }), row("b@x", { group_id: "g1" })]);
  external.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1" },
    { email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: "g1" },
  ];
  external.credit!.groups[0].allowed_models = ["veo3"];
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  mocks.saveCreditPlan.mockRejectedValue(new HttpError(409, "conflict"));
  await mount();
  const edit = [...host.querySelectorAll<HTMLButtonElement>('button[title="그룹 편집"]')]
    .find((button) => button.textContent === "2nd floor")!;
  await act(async () => { edit.click(); });

  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="그룹 편집"]')!;
  await typeInput(dialog.querySelector<HTMLInputElement>('input[placeholder="예: Producer"]')!, "2nd floor edit");
  await act(async () => { dialog.querySelector<HTMLButtonElement>("button.admin-confirm-yes")!.click(); });
  await settle();

  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body.revision).toBe(3);
  expect(body.members).toEqual([]);
  expect(body.groups[0].allowed_models).toEqual(["seedance"]);
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="dialog"] .login-error')!.textContent).toContain("입력은 유지");
});

it("그룹 탭에서 고른 색은 대상 그룹만 기존 크레딧 설정 API 로 저장한다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  const saved = credit(4);
  saved.groups[0].color = "#06b6d4";
  mocks.saveCreditPlan.mockResolvedValue(saved);
  await mount();

  const headers = [...host.querySelectorAll('table[aria-label="크레딧 그룹 현황"] th')].map((cell) => cell.textContent);
  expect(headers).toEqual(["그룹", "인원", "기간", "그룹 크레딧", "이번 기간 사용", "남음", "관리"]);
  expect(host.querySelector(".mtable-group-dot")).toBeNull();
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label^="2nd floor 색상 선택"]')!;
  expect(trigger.getAttribute("aria-label")).toContain("현재 파랑");
  const groupCell = host.querySelector('table[aria-label="크레딧 그룹 현황"] tbody td')!;
  expect(trigger.closest("td")).toBe(groupCell);
  expect(groupCell.querySelector(".mtable-group-main")?.firstElementChild).toBe(trigger.closest(".mtable-color-picker"));
  const groupChip = groupCell.querySelector<HTMLElement>(".mtable-chip.mtable-group-chip")!;
  expect(groupChip.textContent).toBe("2nd floor");
  expect(groupChip.style.getPropertyValue("--mtable-group-color")).toBe("#3b82f6");
  const input = await openGroupColor();
  expect(host.querySelectorAll(".mtable-color-presets button")).toHaveLength(12);
  expect(GROUP_COLOR_PALETTE).toHaveLength(12);
  expect(input.value).toBe("#3b82f6");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, "#06b6d4");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();

  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body.groups[0]).toMatchObject({ id: "g1", color: "#06b6d4" });
  expect(body.groups[1]).not.toHaveProperty("color");
  expect(body).not.toHaveProperty("members");
  expect(body).not.toHaveProperty("topups");
});

it("그룹 삭제 본문은 그 그룹만 빼고, 남은 그룹의 허용 모델·색과 배정 키는 싣지 않는다", () => {
  const settings = credit(7);
  settings.members = [{ email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1" }];
  expect(groupDeleteBody(settings, "g1")).toEqual({ revision: 7, note: "메모", groups: [{ id: "g2", name: "3rd floor", monthly_limit: 5000, limit_period: "month" }] });
  expect(groupDeleteBody(settings, "없는 그룹").groups).toHaveLength(2);
});

it("그룹 현황 '관리' 칸 — [수정]은 그 그룹 편집 창, [삭제]는 확인 창을 거쳐 그 그룹만 뺀 목록을 저장한다(Jay 2026-11-05)", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

  await act(async () => { button("3rd floor 그룹 수정").click(); });
  const editor = host.querySelector<HTMLElement>('[role="dialog"][aria-label="그룹 편집"]')!;
  expect(editor.querySelector<HTMLInputElement>('input[placeholder="예: Producer"]')!.value).toBe("3rd floor");
  await act(async () => { editor.querySelector<HTMLButtonElement>("button.credit-modal-delete")!.click(); }); // [닫기]
  expect(host.querySelector('[role="dialog"][aria-label="그룹 편집"]')).toBeNull();

  await act(async () => { button("2nd floor 그룹 삭제").click(); });
  const confirm = () => document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="그룹 삭제"]');
  expect(confirm()!.textContent).toContain("2nd floor 그룹을 삭제하시겠습니까?");
  expect(confirm()!.textContent).toContain("참가자 1명의 배정도 함께 풀립니다");
  expect(confirm()!.querySelector("button.danger")).not.toBeNull(); // 빨간 [삭제] 규칙이 걸리는 자리
  await act(async () => { confirm()!.querySelector<HTMLButtonElement>("button.ghost")!.click(); });
  expect(confirm()).toBeNull();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();

  await act(async () => { button("2nd floor 그룹 삭제").click(); });
  await act(async () => { confirm()!.querySelector<HTMLButtonElement>("button.danger")!.click(); });
  await settle();
  expect(confirm()).toBeNull();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  const [workspace, body] = mocks.saveCreditPlan.mock.calls[0];
  expect(workspace).toBe("ws1");
  expect(body).toEqual({ revision: 3, note: "메모", groups: [{ id: "g2", name: "3rd floor", monthly_limit: 5000, limit_period: "month" }] });
  expect(host.querySelector(".mtable-notice.ok")!.textContent).toContain("삭제됨 · 그룹 (2nd floor)");
});

it("그룹 삭제 확인 창이 열린 사이 표가 다시 읽혀도 연 때의 revision 으로 보낸다 — 그 사이 바뀌었으면 서버가 409(Codex 리뷰 P1)", async () => {
  const later = table(4, [row("a@x", { group_id: "g1" }), row("b@x", { group_id: "g1" })]);
  later.credit!.groups = [...later.credit!.groups, group("g3", "4th floor")];
  later.groups = later.credit!.groups;
  mocks.memberTable.mockResolvedValueOnce(table(3, [row("a@x", { group_id: "g1" })])).mockResolvedValue(later);
  mocks.saveCreditPlan.mockResolvedValue(credit(5));
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2nd floor 그룹 삭제"]')!.click(); });
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  expect(host.querySelector('[aria-label="4th floor 그룹 삭제"]')).not.toBeNull(); // 표는 새 판(g3 추가)
  const confirm = document.querySelector<HTMLElement>('[role="alertdialog"][aria-label="그룹 삭제"]')!;
  expect(confirm.textContent).toContain("참가자 1명"); // 본 것 그대로
  await act(async () => { confirm.querySelector<HTMLButtonElement>("button.danger")!.click(); });
  await settle();
  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body.revision).toBe(3);
  expect(body.groups).toEqual([{ id: "g2", name: "3rd floor", monthly_limit: 5000, limit_period: "month" }]);
});

it("그룹 삭제가 409(그 사이 다른 관리자 변경)를 받으면 조용히 덮지 않고 충돌 창으로 묻는다(Codex 2차 리뷰)", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  const latest = credit(4);
  latest.groups = [...latest.groups, group("g3", "4th floor")];
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(latest));
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2nd floor 그룹 삭제"]')!.click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>('[role="alertdialog"][aria-label="그룹 삭제"] button.danger')!.click(); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1); // 자동으로 다시 보내지 않는다
  expect(mocks.saveCreditPlan.mock.calls[0][1].revision).toBe(3);
  expect(host.querySelector(".manage-conflict")).not.toBeNull();
});

it("그 사이 지우려는 그룹에 사람이 배정됐어도 409 뒤 충돌 창으로 묻는다(Codex 3차 '확인 불가' 확인)", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  const latest = credit(4);
  latest.members = [{ email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: "g1" }];
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(latest));
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2nd floor 그룹 삭제"]')!.click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>('[role="alertdialog"][aria-label="그룹 삭제"] button.danger')!.click(); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(host.querySelector(".manage-conflict")).not.toBeNull();
});

it("그룹을 고칠 수 없으면 그룹 현황에 '관리' 칸이 없다", async () => {
  const data = table(3, [row("a@x")]);
  data.caps = { ...data.caps, credit: false };
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  const headers = [...host.querySelectorAll('table[aria-label="크레딧 그룹 현황"] th')].map((cell) => cell.textContent);
  expect(headers).not.toContain("관리");
  expect(host.querySelector('[aria-label="2nd floor 그룹 삭제"]')).toBeNull();
});

it("멤버 배정은 행 배경 없이 선택된 그룹만 멤버 탭 형식의 색상 태그로 보여준다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" }), row("b@x")]));
  await mount();

  const rows = host.querySelectorAll<HTMLTableRowElement>('table[aria-label="멤버 관리"] tbody tr');
  expect(rows[0].classList.contains("mtable-group-member-row")).toBe(false);
  expect(rows[0].getAttribute("style")).toBeNull();
  const assignedGroup = rows[0].querySelector<HTMLElement>(".mtable-pick.mtable-group-chip")!;
  expect(assignedGroup.querySelector("select")!.value).toBe("g1");
  expect(assignedGroup.style.getPropertyValue("--mtable-group-color")).toBe("#3b82f6");
  expect(rows[1].classList.contains("mtable-group-member-row")).toBe(false);
  expect(rows[1].querySelector(".mtable-group-chip")).toBeNull();
});

it("그룹 색상 저장 중 들어온 추가 확정은 저장값으로 즉시 되돌린다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  mocks.saveCreditPlan.mockReturnValue(new Promise(() => {}));
  await mount();

  const trigger = host.querySelector<HTMLButtonElement>('[aria-label^="2nd floor 색상 선택"]')!;
  const input = await openGroupColor();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, "#06b6d4");
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(trigger.disabled).toBe(true);
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll<HTMLButtonElement>('[title="그룹 편집"]')].every((button) => button.disabled)).toBe(true);
  expect([...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 새 그룹")!.disabled).toBe(true);
});

it("그룹 색상 저장 실패는 그룹 탭에 알리고 서버 색으로 되돌린다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  mocks.saveCreditPlan.mockRejectedValue(new Error("network down"));
  await mount();

  const input = await openGroupColor();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, "#06b6d4");
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();

  const restored = await openGroupColor();
  expect(restored.value).toBe("#3b82f6");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("그룹 색상을 저장하지 못했습니다");
  await openSheet("크레딧 관리");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("그룹 한도 주기와 한도를 행에서 저장하고 한도에는 cr만 표시한다", async () => {
  const initial = table(3, [row("a@x")]);
  const weekly = table(4, [row("a@x")]);
  weekly.groups[0].limit_period = "week";
  weekly.credit!.groups[0].limit_period = "week";
  const limited = table(5, [row("a@x")]);
  limited.groups[0] = { ...limited.groups[0], limit_period: "week", monthly_limit: 4000 };
  limited.credit!.groups[0] = { ...limited.credit!.groups[0], limit_period: "week", monthly_limit: 4000 };
  const savedWeekly = credit(4);
  savedWeekly.groups[0].limit_period = "week";
  const savedLimited = credit(5);
  savedLimited.groups[0] = { ...savedLimited.groups[0], limit_period: "week", monthly_limit: 4000 };
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValueOnce(weekly).mockResolvedValue(limited);
  mocks.saveCreditPlan.mockResolvedValueOnce(savedWeekly).mockResolvedValueOnce(savedLimited);
  await mount();

  const period = host.querySelector<HTMLSelectElement>('[aria-label="2nd floor 기간"]')!;
  await act(async () => { period.value = "week"; period.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan.mock.calls[0][1].groups[0]).toMatchObject({ monthly_limit: 5000, limit_period: "week" });

  const limit = host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  expect(limit.maxLength).toBe(-1);
  await act(async () => { limit.focus(); });
  await typeInput(limit, "4000");
  await act(async () => { limit.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!.value).toBe("5,000");

  const limitAfterCancel = host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await typeInput(limitAfterCancel, "4000");
  await act(async () => { limitAfterCancel.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1); // 칸을 나가는 것만으로는 저장하지 않는다
  await saveCells();
  expect(mocks.saveCreditPlan.mock.calls[1][1].groups[0]).toMatchObject({ monthly_limit: 4000, limit_period: "week" });
  expect(host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!.value).toBe("4,000");
});

// 16회차(조작 규칙 43): 거르개가 숫자 아닌 글자를 지워서 받아, 붙여 넣은 "1.5" 가 15 로·"-100" 이 100 으로 저장됐다(지우면 다른 수가 된다).
it("그룹 한도 칸은 받을 수 없는 입력(소수점·부호·글자)을 받지 않는다 — 지워서 다른 수로 저장하지 않는다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x")]));
  await mount();
  const limit = () => host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await act(async () => { limit().focus(); });
  for (const pasted of ["-100", "12abc"]) {
    await typeInput(limit(), pasted);
    expect(limit().value).toBe("5,000"); // 칸이 그대로다 — 받지 않았다
  }
  for (const typed of ["1.5", "1,500.50"]) { // 소수는 친 그대로 보이고, 칸을 나가면 통째로 버린다
    await act(async () => { limit().focus(); });
    await typeInput(limit(), typed);
    expect(limit().value).toBe(typed);
    await act(async () => { limit().blur(); });
    expect(limit().value).toBe("5,000");
  }
  await act(async () => { limit().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled(); // 전엔 15·100·150050·12 로 저장됐다
});

it("크레딧 추가는 필터와 표시 범위에 상관없이 전 기간 충전 기록을 보존한다", async () => {
  const data = table(3, [row("a@x")]);
  data.credit = {
    ...data.credit!,
    topups: [{ id: "old", day: "2025-01-10", credits: 500, note: "과거 기록" }],
  };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  await openSheet("크레딧 관리");
  const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 추가 크레딧")!;
  expect(add.closest("table")?.getAttribute("aria-label")).toBe("크레딧 기록");
  await act(async () => { add.click(); });
  const form = host.querySelector<HTMLTableRowElement>('tr[aria-label="새 추가 크레딧"]')!;
  expect(form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧 날짜"]')!.type).toBe("date");
  expect(form.querySelector(".mtable-charge-kind.emergency")?.textContent).toBe("추가 크레딧");
  const amount = form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!;
  const note = form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧 메모"]')!;
  await typeInput(amount, "1250");
  await typeInput(note, "추가 제작");
  await act(async () => { [...form.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "저장")!.click(); });
  await settle();
  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body.topups).toEqual(expect.arrayContaining([
    expect.objectContaining({ credits: 1250, note: "추가 제작" }),
    { id: "old", day: "2025-01-10", credits: 500, note: "과거 기록" },
  ]));
  expect(body).not.toHaveProperty("groups");
  expect(body).not.toHaveProperty("members");
  expect(body).not.toHaveProperty("topup_day");
});

it("추가 크레딧은 날짜·크레딧·메모를 수정하면서 다른 기록을 보존한다", async () => {
  const data = table(3, [row("a@x")]);
  data.credit = {
    ...data.credit!,
    topups: [
      { id: "edit", day: "2026-09-18", credits: 1250, note: "수정 전" },
      { id: "keep", day: "2025-01-10", credits: 500, note: "보존" },
    ],
  };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  await openSheet("크레딧 관리");

  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2026-09-18 추가 크레딧 수정"]')!.click(); });
  const form = host.querySelector<HTMLTableRowElement>('tr[aria-label="추가 크레딧 수정"]')!;
  const day = form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧 날짜"]')!;
  expect(day.type).toBe("date");
  expect(day.value).toBe("2026-09-18");
  await typeInput(day, "2026-09-22");
  await typeInput(form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!, "2500");
  await typeInput(form.querySelector<HTMLInputElement>('[aria-label="추가 크레딧 메모"]')!, "수정 후");
  await act(async () => { [...form.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "저장")!.click(); });
  await settle();

  expect(mocks.saveCreditPlan.mock.calls[0][1].topups).toEqual([
    { id: "edit", day: "2026-09-22", credits: 2500, note: "수정 후" },
    { id: "keep", day: "2025-01-10", credits: 500, note: "보존" },
  ]);
});

it("추가 크레딧 삭제는 확인 뒤 선택한 기록만 빼고 저장한다", async () => {
  const data = table(3, [row("a@x")]);
  data.credit = {
    ...data.credit!,
    topups: [
      { id: "delete", day: "2026-09-18", credits: 1250, note: "삭제" },
      { id: "keep", day: "2025-01-10", credits: 500, note: "보존" },
    ],
  };
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  await openSheet("크레딧 관리");

  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2026-09-18 추가 크레딧 삭제"]')!.click(); });
  await settle();

  expect(confirm).toHaveBeenCalledWith("2026-09-18 추가 크레딧 1,250을 삭제할까요?");
  expect(mocks.saveCreditPlan.mock.calls[0][1].topups).toEqual([
    { id: "keep", day: "2025-01-10", credits: 500, note: "보존" },
  ]);
});

it("409 는 자동으로 다시 보내지 않고 최신 값으로 다시 읽은 뒤 알린다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("b@x")]));
  mocks.saveCreditPlan.mockRejectedValue(new HttpError(409, "conflict"));
  await mount();
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!;
  await act(async () => { select.value = "g1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(mocks.memberTable).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("다른 사람이 먼저");
  expect(host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!.value).toBe(""); // 서버 값으로 돌아왔다
});

it("에이전트가 연결되지 않은 계정은 프로젝트 칸이 닫히고, 마지막 역할을 빼면 확인 뒤 제거 API 를 부른다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } }), row("c@x", { uid: null, project_editable: false })]));
  serverRoles = { "p1|u_a": ["creator"] };
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await mount();
  const rows = [...host.querySelectorAll('table[aria-label="멤버 관리"] tbody tr')];
  expect(rows[1].querySelector(".mtable-off")!.textContent).toContain("에이전트가 아직 연결되지 않아");
  expect(rows[1].querySelectorAll("button.mtable-chip").length).toBe(0);
  const chip = (label: string) => [...rows[0].querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find((button) => button.textContent === label)!;
  const notJoined = () => rows[0].querySelector(".mtable-project-role-cell")!.classList.contains("mtable-not-joined");
  expect(notJoined()).toBe(false);
  await act(async () => { chip("Creator").click(); });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(mocks.removeProjectMember).not.toHaveBeenCalled(); // 취소하면 아무것도 안 한다
  confirm.mockResolvedValue(true);
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x"), row("c@x", { uid: null, project_editable: false })])); // 저장 뒤 재조회 = 빠진 상태
  await act(async () => { chip("Creator").click(); });
  await settle();
  expect(mocks.removeProjectMember).toHaveBeenCalledWith("p1", "u_a", ["creator"]);
  expect(notJoined()).toBe(true); // 역할을 다 빼면 '참여 안 함'(역할 안 고른 것과 구분)
  expect(rows[0].querySelector(".mtable-not-joined-label")!.textContent).toBe("참여 안 함");
  await act(async () => { chip("Supervisor").click(); }); // 참여 안 함 칸에서 역할을 누르면 그 역할로 참여
  await settle();
  expect(mocks.setProjectRoles).toHaveBeenCalledWith("p1", "u_a", ["supervisor"], null); // null = 참여 안 함으로 보였다
});

it("워크스페이스를 바꾼 직후에는 이전 표로 새 워크스페이스에 저장하지 않는다", async () => {
  mocks.memberTable.mockResolvedValueOnce(table(3, [row("b@x")])).mockReturnValue(new Promise(() => {})); // 새 워크스페이스 조회는 아직 안 끝났다
  await mount();
  await act(async () => { root.render(<MemberTable workspaceId="ws2" />); });
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select');
  if (select) await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
});

it("저장 도중에 떠난 조회가 늦게 와도 낡은 revision 으로 다음 저장을 보내지 않는다", async () => {
  let finishSave!: (value: CreditPlanSettings) => void, finishStaleLoad!: (value: MemberTableData) => void;
  mocks.memberTable
    .mockResolvedValueOnce(table(3, [row("b@x")]))
    .mockReturnValueOnce(new Promise<MemberTableData>((resolve) => { finishStaleLoad = resolve; })) // reloadSignal 로 떠난 조회(저장 전 값)
    .mockResolvedValue(table(4, [row("b@x", { group_id: "g2" })]));
  mocks.saveCreditPlan.mockReturnValueOnce(new Promise<CreditPlanSettings>((resolve) => { finishSave = resolve; })).mockResolvedValue(credit(5));
  await mount();
  const pick = async (value: string) => { const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!; await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); }); };
  await pick("g2");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await act(async () => { finishSave(credit(4)); });
  await settle();
  await act(async () => { finishStaleLoad(table(3, [row("b@x")])); }); // 저장이 끝난 뒤에 도착한 낡은 응답
  await settle();
  expect(host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!.value).toBe("g2"); // 낡은 값으로 되돌아가지 않는다
  await pick("g1");
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ revision: 4 }));
});

it("멤버 추가는 승인된 실제 가입 계정만 프로젝트 후보로 보여주고 기존 역할 API 를 쓴다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { uid: "u_a", projects: { p1: ["creator"] } })]));
  mocks.members.mockResolvedValue([
    { uid: "u_a", name: "기존", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 },
    { uid: "u_new", name: "새 멤버", email: "new@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 },
    { uid: "acct:ghost@x", name: "합성", email: "ghost@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 },
    { uid: "u_wait", name: "대기", email: "wait@x", status: "pending", global_roles: ["member"], is_mine: false, count: 0 },
  ]);
  mocks.setProjectRoles.mockResolvedValue([]);
  await mount();

  const add = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 멤버 추가")!;
  expect(add.closest("table")).toBeTruthy();
  await act(async () => { add.click(); });
  await settle();

  const form = host.querySelector<HTMLTableRowElement>('tr[aria-label="프로젝트 멤버 추가"]')!;
  expect([...form.cells].map((cell) => cell.colSpan)).toEqual([2, 3, 3]); // 이름·이메일 | 계정 3칸 | 프로젝트 1칸 + 그룹 2칸
  const account = form.querySelector<HTMLSelectElement>('[aria-label="추가할 가입 계정"]')!;
  expect(account.textContent).toContain("새 멤버");
  expect(account.textContent).not.toContain("기존");
  expect(account.textContent).not.toContain("합성");
  expect(account.textContent).not.toContain("대기");
  const actions = form.querySelectorAll<HTMLButtonElement>(".mtable-member-add-action");
  expect(actions).toHaveLength(2);
  expect(actions[0].className).toContain("mtable-member-add-action");
  expect(actions[1].className).toContain("mtable-member-add-action");
  await act(async () => { form.querySelector<HTMLButtonElement>("button.mtable-add")!.click(); });
  await settle();
  expect(mocks.setProjectRoles).toHaveBeenCalledWith("p1", "u_new", ["creator"], null);
});

const blurInput = async (input: HTMLInputElement) => { await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); };

it("프로젝트 설정은 적용 단추 없이 칸마다 저장한다 — 날짜·선택은 바로, 글자·숫자 칸은 나갈 때, 틀린 조합은 고칠 때까지 보류", async () => {
  // 서버처럼: 저장할 때마다 revision 을 올려 돌려주고, 다시 읽으면 저장된 값을 준다 — 다음 저장이 새 기준을 쓰는지 본다
  let saved = table(1, [row("a@x")]).projects[0].planning;
  mocks.memberTable.mockImplementation(async () => { const t = table(1, [row("a@x")]); t.projects[0].planning = saved; return t; });
  mocks.setPlanning.mockImplementation(async (_pid: string, body: { revision?: number }) => {
    saved = { ...body, revision: (body.revision ?? 0) + 1 } as typeof saved;
    return saved;
  });
  await mount();
  await openSheet("프로젝트");
  const q = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="본편 ${label}"]`)!;
  expect(host.querySelector('table[aria-label="프로젝트 일정 예산 관리"] button.mtable-add')).toBeNull(); // 적용 단추 없음

  const status = host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!;
  expect(status.parentElement!.classList.contains("mtable-status-active")).toBe(true); // 색은 알약(바깥 span)이 낸다
  await act(async () => { status.value = "hold"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ revision: 0, status: "hold" })); // 고르는 순간 저장

  // 연달아 두 날짜 — 둘 다 저장되고, 둘째는 첫 저장이 돌려준 revision 으로(409 없음)
  await typeInput(q("시작일"), "2026-09-10");
  await typeInput(q("종료일"), "2026-10-20");
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ start_date: "2026-09-10", due_date: "2026-10-20" }));
  const afterDates = mocks.setPlanning.mock.calls.length;
  expect(mocks.setPlanning.mock.calls[afterDates - 1][1].revision).toBe(afterDates - 1);

  // 틀린 조합(종료 < 시작) — 저장하지 않고 줄을 빨갛게, 고치면 바로 저장
  await typeInput(q("종료일"), "2026-09-01");
  await settle();
  expect(mocks.setPlanning.mock.calls.length).toBe(afterDates);
  expect(q("종료일").closest("tr")!.classList.contains("mtable-invalid")).toBe(true);
  expect(host.querySelector(".mtable-notice.bad")!.textContent).toContain("고치면 바로 저장");
  await typeInput(q("종료일"), "2026-11-20");
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ due_date: "2026-11-20" }));
  expect(q("종료일").closest("tr")!.classList.contains("mtable-invalid")).toBe(false);

  // 글자·숫자 칸은 치는 동안 저장하지 않고, 칸을 나갈 때 저장
  const before = mocks.setPlanning.mock.calls.length;
  await typeInput(q("메모"), "후반 작업");
  await typeInput(q("예산 크레딧"), "25000");
  await typeInput(q("작업 자동 보관 일수"), "45");
  await settle();
  expect(mocks.setPlanning.mock.calls.length).toBe(before);
  await blurInput(q("작업 자동 보관 일수"));
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({
    status: "hold", start_date: "2026-09-10", due_date: "2026-11-20", budget_credits: null, budget_period: "month", archive_after_days: 45, note: "후반 작업",
  }));
  // 예산 크레딧은 [저장]을 눌러야 — 같은 줄의 다른 칸 저장에 딸려 가지 않고, 방금 내가 저장한 줄을 충돌로 묻지도 않는다
  expect(q("예산 크레딧").value).toBe("25,000");
  await saveCells();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ budget_credits: 25000, archive_after_days: 45, note: "후반 작업", revision: before + 1 }));
  expect(saveButton()).toBeNull();
});

it.each(["success", "failure", "edited", "timeout"])("successful_planning_blur_does_not_prompt — %s", async (outcome) => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  let finish!: () => void;
  mocks.setPlanning.mockImplementationOnce(async (_id, body) => {
    await new Promise<void>(resolve => { finish = resolve; });
    if (outcome === "failure") throw new Error("offline");
    return { ...body, revision: 1 };
  });
  await mount();
  await openSheet("프로젝트");
  const note = host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!;
  await typeInput(note, "저장할 메모");
  await blurInput(note);
  const ask = vi.fn(async () => false);
  const leave = confirmLeaveCredits(ask);
  expect(creditsUnsaved()).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  if (outcome === "edited") await typeInput(note, "추가 메모");
  if (outcome !== "timeout") await act(async () => finish());
  expect(await leave).toBe(outcome === "success");
  expect(ask).toHaveBeenCalledTimes(outcome === "success" ? 0 : 1);
  if (outcome === "timeout") await act(async () => finish());
});

// 57회차(Codex) — 아직 저장하지 못한 프로젝트 설정 칸(치는 중 · 틀린 조합으로 보류 · 저장 실패)은 이 표의 메모리에만 있다.
//  그동안 창을 닫거나 새로고침하면 브라우저가 묻는다(작업표 설명 칸과 같게 — 56회차).
it("저장하지 못한 프로젝트 설정 칸이 있는 동안만 나갈 때 묻는다", async () => {
  let saved = table(1, [row("a@x")]).projects[0].planning;
  mocks.memberTable.mockImplementation(async () => { const t = table(1, [row("a@x")]); t.projects[0].planning = saved; return t; });
  mocks.setPlanning.mockImplementation(async (_pid: string, body: { revision?: number }) => {
    saved = { ...body, revision: (body.revision ?? 0) + 1 } as typeof saved;
    return saved;
  });
  await mount();
  await openSheet("프로젝트");
  const q = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="본편 ${label}"]`)!;
  expect(unloadHeld()).toBe(false);
  await typeInput(q("메모"), "후반 작업"); // 치는 중 — 칸을 나가야 저장된다
  expect(unsavedPlaces()).toBe("PM 관리 표");
  await blurInput(q("메모"));
  await settle();
  expect(unloadHeld()).toBe(false);
  await typeInput(q("시작일"), "2026-09-10");
  await typeInput(q("종료일"), "2026-09-01"); // 틀린 조합 — 저장하지 않고 보류
  await settle();
  expect(unloadHeld()).toBe(true);
  const ask = vi.fn(async () => false);
  expect(await confirmLeaveCredits(ask)).toBe(false);
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("프로젝트"), expect.anything());
  await typeInput(q("종료일"), "2026-11-20");
  await settle();
  expect(unloadHeld()).toBe(false);
});

it("프로젝트 편집 중 재조회는 기준을 바꾸지 않고 409 선택 후 손대지 않은 서버 값을 보존한다", async () => {
  const initial = table(1, [row("a@x")]);
  const external = table(1, [row("a@x")]);
  external.projects[0].planning = { ...external.projects[0].planning, revision: 2, due_date: "2026-12-01", budget_credits: 9999 };
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  mocks.setPlanning.mockRejectedValueOnce(new HttpError(409, "conflict", JSON.stringify({ kind: "manage_edit_conflict", latest: external.projects[0].planning, latest_revision: 2, changes: [], history_complete: false })))
    .mockResolvedValue({ ...external.projects[0].planning, budget_credits: 25000, revision: 3 });
  await mount();
  await openSheet("프로젝트");

  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "내 메모");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!, "25000");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 종료일"]')!.value).toBe("");
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!.value).toBe("25,000");
  await saveCells();
  expect(mocks.setPlanning.mock.calls[0][1]).toMatchObject({ revision: 0, due_date: null });
  const choice = host.querySelector<HTMLSelectElement>('[aria-label="예산 충돌 선택"]')!;
  await act(async () => { choice.value = "mine"; choice.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { host.querySelector<HTMLButtonElement>('.manage-conflict .admin-confirm-yes')!.click(); });
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ revision: 2, due_date: "2026-12-01", budget_credits: 25000 }));
  // 치던 메모는 남아 있고, 방금 저장한 예산 위에서 이어 저장된다
  await blurInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!);
  await settle();
  expect(mocks.setPlanning).toHaveBeenLastCalledWith("p1", expect.objectContaining({ revision: 3, budget_credits: 25000, note: "내 메모", due_date: "2026-12-01" })); // 남이 넣은 종료일을 지우지 않는다
});

it("메모를 먼저 저장해도 그사이 남이 바꾼 예산은 묻지 않고 덮지 않는다", async () => {
  const initial = table(1, [row("a@x")]);
  const theirs = { ...initial.projects[0].planning, revision: 2, budget_credits: 999 };
  let server: Record<string, unknown> = theirs;
  mocks.memberTable.mockResolvedValueOnce(initial).mockImplementation(async () => { const next = table(1, [row("a@x")]); next.projects[0].planning = server as typeof theirs; return next; });
  mocks.setPlanning.mockImplementation(async (_id: string, body: { revision: number }) => {
    if (body.revision !== server.revision) throw new HttpError(409, "conflict", JSON.stringify({ kind: "manage_edit_conflict", latest: server, latest_revision: server.revision, changes: [], history_complete: false }));
    return (server = { ...body, revision: body.revision + 1 });
  });
  await mount();
  await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!, "250");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "내 메모");
  await blurInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!);
  await settle();
  await confirmMerge(); // 겹친 칸이 없다 — 서버 예산을 보존하고 메모만
  expect(server).toMatchObject({ budget_credits: 999, note: "내 메모" });
  await saveCells();
  expect(host.querySelector('[aria-label="예산 충돌 선택"]')).not.toBeNull();
  await chooseMerge("mine");
  await confirmMerge();
  expect(server).toMatchObject({ budget_credits: 250, note: "내 메모" });
});

it("예산 세 줄 가운데 하나만 실패하면 그 칸만 남고, 다시 누르면 그것만 보낸다 — 걸러서 안 보여도 저장 줄은 남는다", async () => {
  const data = table(1, [row("a@x")]);
  data.projects = ["p1", "p2", "p3"].map((id) => ({ ...data.projects[0], id, name: id }));
  mocks.memberTable.mockResolvedValue(data);
  let broken = true;
  mocks.setPlanning.mockImplementation(async (id: string, body: object) => { if (id === "p2" && broken) throw new HttpError(500, "fail"); return { ...body, revision: 1 }; });
  await mount();
  await openSheet("프로젝트");
  for (const id of ["p1", "p2", "p3"]) await typeInput(host.querySelector<HTMLInputElement>(`[aria-label="${id} 예산 크레딧"]`)!, "70");
  await saveCells();
  await settle();
  expect(mocks.setPlanning.mock.calls.map(([id]) => id)).toEqual(["p1", "p2", "p3"]);
  expect([...host.querySelectorAll<HTMLInputElement>(".credit-cell.failed input")].map((input) => input.getAttribute("aria-label"))).toEqual(["p2 예산 크레딧"]);
  await typeInput(host.querySelector<HTMLInputElement>(".work-search input")!, "없는 이름");
  expect(host.querySelector(".credit-grid-bar")!.textContent).toContain("안 보이는 1개 포함");
  broken = false;
  await saveCells();
  await settle();
  expect(mocks.setPlanning.mock.calls.slice(3).map(([id]) => id)).toEqual(["p2"]);
  expect(saveButton()).toBeNull();
});

it("고치기 시작한 때가 다른 그룹 한도를 함께 저장해도 칸마다 제 시작값과 견준다 — 빠지거나 말없이 덮는 칸이 없다", async () => {
  const first = table(1, [row("a@x")]);
  const second = table(2, [row("a@x")]);
  for (const groups of [second.groups, second.credit!.groups]) { groups[1] = { ...groups[1], monthly_limit: 200 }; groups.push(group("g3", "new")); }
  mocks.memberTable.mockResolvedValueOnce(first).mockResolvedValue(second);
  const latest = { ...second.credit!, plan: { ...second.credit!.plan, revision: 3 }, groups: second.credit!.groups.map((item) => (item.id === "g2" ? { ...item, monthly_limit: 300 } : item)) };
  const bodies: { revision: number; groups: { id: string; monthly_limit: number | null }[] }[] = [];
  mocks.saveCreditPlan.mockImplementation(async (_ws: string, body: (typeof bodies)[number]) => {
    bodies.push(structuredClone(body));
    if (body.revision !== 3) throw conflictError(latest);
    return { ...latest, plan: { ...latest.plan, revision: 4 } };
  });
  await mount();
  const limit = (name: string) => host.querySelector<HTMLInputElement>(`[aria-label="${name} 크레딧 한도"]`)!;
  await typeInput(limit("2nd floor"), "150");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  await typeInput(limit("3rd floor"), "5000"); // 처음 읽은 값과 같지만 200 을 보고 고친 것이다
  await typeInput(limit("new"), "70");
  await saveCells();
  expect(bodies[0].revision).toBe(1); // 그사이 바뀌었으니 반드시 충돌을 거친다
  const asked = [...host.querySelectorAll(".manage-conflict tbody tr")].find((line) => line.querySelector("select"))!;
  expect([...asked.querySelectorAll("td")].slice(0, 3).map((cell) => cell.textContent)).toEqual(["200", "300", "5000"]);
  expect(host.querySelectorAll(".manage-conflict select")).toHaveLength(1);
  await chooseMerge("mine");
  await confirmMerge();
  expect(bodies[1].groups.map((item) => [item.id, item.monthly_limit])).toEqual([["g1", 150], ["g2", 5000], ["g3", 70]]);
});

const quotaCredit = (revision: number, quotas: Record<string, number>, groups = credit(revision).groups): CreditPlanSettings => ({ ...credit(revision), groups,
  members: Object.entries(quotas).map(([email, quota]) => ({ email, name: email, workspace_role: "member", is_available: true, group_id: "g1", quota, quota_source: "manual" as const, quota_effective: quota, used_period: 0, unknown_period: 0, remaining: quota })) });

it("내 앞선 저장(색상)의 응답이 있어도, 그 뒤 본 남의 값을 고친 칸은 빠지지 않는다", async () => {
  const at = (settings: CreditPlanSettings) => ({ ...table(settings.plan.revision, ["a@x", "b@x"].map((email) => row(email, { group_id: "g1" }))), groups: settings.groups, credit: settings });
  const latest = quotaCredit(3, { "a@x": 100, "b@x": 200 });
  let server = quotaCredit(1, { "a@x": 100, "b@x": 100 });
  mocks.memberTable.mockImplementation(async () => at(server));
  const bodies: { revision: number; members?: unknown }[] = [];
  mocks.saveCreditPlan.mockImplementation(async (_ws: string, body: { revision: number; members?: unknown }) => {
    bodies.push(structuredClone(body));
    if (body.revision !== server.plan.revision) throw conflictError(server);
    return (server = { ...server, plan: { ...server.plan, revision: server.plan.revision + 1 } });
  });
  await mount();
  await openSheet("크레딧 관리");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!, "150");
  await openSheet("멤버");
  const color = await openGroupColor();
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(color, "#112233"); color.dispatchEvent(new Event("input", { bubbles: true })); color.dispatchEvent(new Event("change", { bubbles: true })); });
  await blurInput(color);
  await settle();
  expect(server.plan.revision).toBe(2);
  server = latest;
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  await openSheet("크레딧 관리");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="b 할당 크레딧"]')!, "100");
  await saveCells();
  if (host.querySelector(".manage-conflict")) await confirmMerge();
  expect(bodies[bodies.length - 1]).toMatchObject({ revision: 3, members: [{ email: "a@x", quota: 150 }, { email: "b@x", quota: 100 }] });
});

it("고치던 그룹이 지워졌으면 다른 그룹과 함께 저장할 때 말없이 빼지 않고 되살릴지 묻는다", async () => {
  const first = table(1, [row("a@x")]), second = table(2, [row("a@x")]);
  second.groups = second.groups.slice(1); second.credit!.groups = second.credit!.groups.slice(1);
  mocks.memberTable.mockResolvedValueOnce(first).mockResolvedValue(second);
  const bodies: { revision: number; groups: { id: string; monthly_limit: number | null }[] }[] = [];
  mocks.saveCreditPlan.mockImplementation(async (_ws: string, body: (typeof bodies)[number]) => {
    bodies.push(structuredClone(body));
    if (body.revision !== 2) throw conflictError(second.credit!);
    return { ...second.credit!, plan: { ...second.credit!.plan, revision: 3 } };
  });
  await mount();
  const limit = (name: string) => host.querySelector<HTMLInputElement>(`[aria-label="${name} 크레딧 한도"]`)!;
  await typeInput(limit("2nd floor"), "150");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  await typeInput(limit("3rd floor"), "70");
  await saveCells();
  expect(host.querySelector(".manage-conflict select option[value=mine]")!.textContent).toBe("내 입력으로 복원");
  await chooseMerge("mine");
  await confirmMerge();
  expect(bodies[1].groups.map((item) => [item.id, item.monthly_limit]).sort()).toEqual([["g1", 150], ["g2", 70]]);
});

it("내 메모가 충돌한 채 남아 있어도, 손대지 않은 종료일·예산의 그 뒤 변경을 되돌리지 않는다", async () => {
  const base = { ...table(1, []).projects[0].planning, revision: 1, note: "start", budget_credits: 100 };
  let server: typeof base = base;
  mocks.memberTable.mockImplementation(async () => { const next = table(1, [row("a@x")]); next.projects[0].planning = server; return next; });
  mocks.setPlanning.mockImplementation(async (_id: string, body: typeof base) => {
    if (body.revision !== server.revision) throw new HttpError(409, "conflict", JSON.stringify({ kind: "manage_edit_conflict", latest: server, latest_revision: server.revision, changes: [], history_complete: false }));
    return (server = { ...body, revision: body.revision + 1 });
  });
  await mount();
  await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "mine"); // 아직 안 보냄
  server = { ...base, revision: 2, note: "theirs", due_date: "2026-12-01" };
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!, "250");
  await saveCells();
  await confirmMerge();
  expect(server).toMatchObject({ note: "theirs", due_date: "2026-12-01", budget_credits: 250 });
  server = { ...server, revision: server.revision + 1, due_date: null, budget_credits: 100 };
  await blurInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!);
  await settle();
  expect(host.querySelectorAll(".manage-conflict select")).toHaveLength(1); // 메모만 묻는다
  await chooseMerge("mine");
  await confirmMerge();
  expect(server).toMatchObject({ note: "mine", due_date: null, budget_credits: 100 });
});

it("서버 연결을 확인하지 못한 동안·다른 서버로 바뀐 뒤에는 보내지 않고 입력을 남긴다 — 충돌을 고른 뒤 다시 보낼 때도", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  mocks.saveCreditPlan.mockRejectedValue(conflictError({ ...credit(2), groups: credit(2).groups.map((item) => ({ ...item, monthly_limit: 9 })) }));
  const before = { ...manageConnection };
  try {
    await mount();
    const limit = () => host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
    await typeInput(limit(), "150");
    await act(async () => setManageConnection({ verified: false }));
    expect(saveButton()!.disabled).toBe(true);
    expect(host.querySelector(".credit-grid-bar .wait")!.textContent).toBe("서버 연결 확인 중 · 입력 1개는 그대로 있습니다. 연결되면 저장할 수 있습니다");
    await saveCells(); await settle();
    expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
    expect(limit().value).toBe("150");
    await act(async () => setManageConnection({ verified: true })); await settle();
    await saveCells(); await settle();
    expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
    setManageConnection({ identity: "다른 서버" });
    await chooseMerge("mine");
    await confirmMerge(); await settle();
    expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
    expect(limit().value).toBe("150");
  } finally { Object.assign(manageConnection, before); }
});

it("연결을 확인하지 못한 동안의 표 응답은 받지 않는다 — 거기 없는 칸의 입력을 버리지 않고, 확인되면 다시 읽는다", async () => {
  const mine = table(1, [row("a@x")]), other = table(9, []);
  other.projects = []; other.groups = []; other.credit!.groups = [];
  mocks.memberTable.mockResolvedValue(mine);
  try {
    await mount();
    await openSheet("프로젝트");
    const budget = () => host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!;
    await typeInput(budget(), "250");
    // 같은 갱신에서 표가 먼저 도착하고 연결 확인은 그 뒤에 실패한다
    let failCheck = () => {};
    manageConnection.check = new Promise<void>((done) => { failCheck = () => { setManageConnection({ verified: false }); done(); }; });
    mocks.memberTable.mockResolvedValue(other);
    await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
    expect(budget().value).toBe("250");
    await act(async () => failCheck()); await settle();
    manageConnection.check = undefined;
    const calls = mocks.memberTable.mock.calls.length;
    await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={2} />); }); await settle();
    expect(mocks.memberTable).toHaveBeenCalledTimes(calls);
    expect(budget().value).toBe("250");
    mocks.memberTable.mockResolvedValue(mine);
    await act(async () => setManageConnection({ verified: true })); await settle();
    expect(mocks.memberTable).toHaveBeenCalledTimes(calls + 1);
    expect(budget().value).toBe("250");
    expect(saveButton()!.disabled).toBe(false);
  } finally { manageConnection.check = undefined; setManageConnection({ verified: true }); }
});

it("여러 프로젝트를 저장하는 도중 연결 확인이 실패하면, 못 보낸 칸에 실패 표시를 남긴다", async () => {
  const data = table(1, [row("a@x")]);
  data.projects = ["p1", "p2"].map((id) => ({ ...data.projects[0], id, name: id }));
  mocks.memberTable.mockResolvedValue(data);
  mocks.setPlanning.mockImplementation(async (_id: string, body: object) => { setManageConnection({ verified: false }); return { ...body, revision: 1 }; });
  try {
    await mount();
    await openSheet("프로젝트");
    for (const id of ["p1", "p2"]) await typeInput(host.querySelector<HTMLInputElement>(`[aria-label="${id} 예산 크레딧"]`)!, "70");
    await saveCells(); await settle();
    expect(mocks.setPlanning).toHaveBeenCalledTimes(1);
    expect([...host.querySelectorAll<HTMLInputElement>(".credit-cell.failed input")].map((input) => input.getAttribute("aria-label"))).toEqual(["p2 예산 크레딧"]);
  } finally { setManageConnection({ verified: true }); }
});

it("남이 지운 그룹은 고치던 입력을 되돌린 뒤 다시 고칠 수 없다 — 저장에서 말없이 빠지지 않게", async () => {
  const second = table(2, [row("a@x")]);
  second.groups = second.groups.slice(1); second.credit!.groups = second.credit!.groups.slice(1);
  mocks.memberTable.mockResolvedValueOnce(table(1, [row("a@x")])).mockResolvedValue(second);
  await mount();
  const limit = () => host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await typeInput(limit(), "150");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(limit().disabled).toBe(false);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".credit-grid-bar button")].find((button) => button.textContent === "되돌리기")!.click(); });
  expect(limit().disabled).toBe(true);
});

it("저장하는 사이 그룹에서 빠진 사람의 할당은 저장됐다고 하지 않고 이름을 알린다", async () => {
  const at = (settings: CreditPlanSettings) => ({ ...table(settings.plan.revision, settings.members.map((member) => row(member.email, { group_id: member.group_id }))), groups: settings.groups, credit: settings });
  const start = quotaCredit(1, { "a@x": 100, "b@x": 100 });
  let server = quotaCredit(2, { "a@x": 100, "b@x": 100 });
  server.members[0] = { ...server.members[0], group_id: null, quota: null };
  mocks.memberTable.mockResolvedValueOnce(at(start)).mockImplementation(async () => at(server));
  mocks.saveCreditPlan.mockImplementation(async (_ws: string, body: { revision: number }) => {
    if (body.revision !== server.plan.revision) throw conflictError(server);
    server = { ...server, plan: { ...server.plan, revision: 3 }, members: server.members.map((member) => (member.group_id ? { ...member, quota: 70 } : member)) };
    return server;
  });
  await mount();
  await openSheet("크레딧 관리");
  for (const name of ["a", "b"]) await typeInput(host.querySelector<HTMLInputElement>(`[aria-label="${name} 할당 크레딧"]`)!, "70");
  await saveCells();
  if (host.querySelector(".manage-conflict select")) await chooseMerge("mine");
  await confirmMerge(); await settle();
  expect(host.querySelector(".mtable-notice.bad")!.textContent).toContain("저장됨 · 할당 크레딧 1명 · 그룹에서 빠져 저장하지 못했습니다: a");
  expect(host.querySelector(".credit-grid-bar")!.textContent).toContain("뺐습니다: a");
});

it("남이 명단에서 뺀 사람은 고치던 할당을 되돌린 뒤 다시 고칠 수 없다", async () => {
  const at = (settings: CreditPlanSettings) => ({ ...table(settings.plan.revision, settings.members.map((member) => row(member.email, { group_id: member.group_id }))), groups: settings.groups, credit: settings });
  mocks.memberTable.mockResolvedValueOnce(at(quotaCredit(1, { "a@x": 100, "b@x": 100 }))).mockResolvedValue(at(quotaCredit(2, { "b@x": 100 })));
  await mount();
  await openSheet("크레딧 관리");
  const quota = () => host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!;
  await typeInput(quota(), "70");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(quota().disabled).toBe(false);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".credit-grid-bar button")].find((button) => button.textContent === "되돌리기")!.click(); });
  expect(quota().disabled).toBe(true);
});

it("저장 응답에서 사람이 사라지고 다시 읽기도 실패하면, 저장하지 못한 이름이 안내에 남는다", async () => {
  const at = (settings: CreditPlanSettings) => ({ ...table(settings.plan.revision, settings.members.map((member) => row(member.email, { group_id: member.group_id }))), groups: settings.groups, credit: settings });
  mocks.memberTable.mockResolvedValueOnce(at(quotaCredit(1, { "a@x": 100, "b@x": 100 }))).mockRejectedValue(new Error("offline"));
  mocks.saveCreditPlan.mockResolvedValue(quotaCredit(2, { "b@x": 100 }));
  await mount();
  await openSheet("크레딧 관리");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!, "70");
  await saveCells(); await settle();
  const notice = [...host.querySelectorAll(".mtable-notice.bad")].map((item) => item.textContent).join("\n");
  expect(notice).toContain("그룹에서 빠져 저장하지 못했습니다: a");
  expect(notice).toContain("최신 값도 다시 읽지 못했습니다");
  expect(notice).not.toContain("저장됨");
});

it("할당이 빠진 저장 뒤에 다른 저장이 실패하고 표를 새로 읽어도, 빠진 이름이 안내에 남는다", async () => {
  const at = (settings: CreditPlanSettings, note: string | null = null) => {
    const data = { ...table(settings.plan.revision, settings.members.map((member) => row(member.email, { group_id: member.group_id }))), groups: settings.groups, credit: settings };
    data.projects = data.projects.map((project) => ({ ...project, planning: { ...project.planning, note } })) as typeof data.projects;
    return data;
  };
  mocks.memberTable.mockResolvedValueOnce(at(quotaCredit(1, { "a@x": 100, "b@x": 100 }))).mockResolvedValue(at(quotaCredit(2, { "b@x": 100 }), "남이 고친 메모"));
  let respond = (_: CreditPlanSettings) => {};
  mocks.saveCreditPlan.mockReturnValue(new Promise<CreditPlanSettings>((done) => { respond = done; }));
  mocks.setPlanning.mockRejectedValue(new Error("거절"));
  await mount();
  await openSheet("크레딧 관리");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!, "70");
  await saveCells();
  await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!, "250");
  await saveCells();
  await act(async () => respond(quotaCredit(2, { "b@x": 100 }))); await settle();
  expect(mocks.setPlanning).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll(".mtable-notice.bad")].map((item) => item.textContent).join("\n")).toContain("그룹에서 빠져 저장하지 못했습니다: a · 저장하지 못했습니다.");
});

it("연결을 확인하지 못한 동안 참가시키기를 누르면 까닭을 알리고 창을 다시 쓸 수 있다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  try {
    await mount();
    await openSheet("크레딧 관리");
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "＋ 참가")!.click(); });
    expect(manageConnection.editing).toBe(true);
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="참가시키기"]')!;
    await typeInput(dialog().querySelector<HTMLInputElement>("#wc-add-email")!, "new@example.com");
    await act(async () => { dialog().querySelector<HTMLButtonElement>('[role="radio"]')!.click(); });
    await act(async () => setManageConnection({ verified: false }));
    await act(async () => { dialog().querySelector<HTMLButtonElement>("button.pri")!.click(); }); await settle();
    expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
    expect(dialog().querySelector(".wc-error")!.textContent).toContain("연결을 확인하지 못해");
    expect(dialog().querySelector<HTMLButtonElement>("button.pri")!.disabled).toBe(false);
  } finally { setManageConnection({ verified: true }); }
});

it("추가 크레딧 줄만 열어 두어도 입력 중으로 알린다 — 연결 확인이 잠깐 실패할 때 표를 내리지 않게", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await mount();
  await openSheet("크레딧 관리");
  expect(manageConnection.editing).toBe(false);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent!.includes("추가 크레딧"))!.click(); });
  expect(host.querySelector('[aria-label="추가 크레딧"]')).not.toBeNull();
  expect(manageConnection.editing).toBe(true);
});

it("서브 표도 연결을 확인하지 못한 동안은 읽지도 받지도 않고, 확인되면 다시 읽는다", async () => {
  let release = () => {}, late = false;
  const subs = () => mocks.memberTable.mock.calls.filter(([id]) => id !== "main").length;
  mocks.memberTable.mockImplementation(async (id?: string) => (id === "main" ? mainTable() : { ...table(1, [row(late ? "late@x" : "a@x")]), workspace_id: id }));
  try {
    await act(async () => { root.render(<MemberTable workspaceId="main" />); }); await settle();
    expect(host.textContent).toContain("a@x");
    late = true;
    await act(async () => setManageConnection({ verified: false })); await settle();
    const before = subs();
    await openSheet("프로젝트"); await openSheet("멤버"); await settle();
    expect(subs()).toBe(before);
    // 연결 확인이 도는 중에 먼저 도착한 서브 응답은 확인이 끝날 때까지 쓰지 않는다
    manageConnection.check = new Promise<void>((done) => { release = done; });
    await act(async () => setManageConnection({ verified: true })); await settle();
    expect(subs()).toBeGreaterThan(before);
    expect(host.textContent).not.toContain("late@x");
    await act(async () => release()); manageConnection.check = undefined; await settle();
    expect(host.textContent).toContain("late@x");
  } finally { manageConnection.check = undefined; setManageConnection({ verified: true }); }
});

it("사람별 할당도 고치기 시작한 때가 다르면 가장 옛 번호로 보내고 시작값은 칸마다 지킨다", () => {
  const at = (revision: number, quotas: (number | null)[]): CreditPlanSettings => ({ ...credit(revision),
    members: ["a@x", "b@x"].map((email, index) => ({ email, name: email, workspace_role: "member", is_available: true, group_id: "g1", quota: quotas[index] })) });
  const baseline = editedBaseline([{ key: "a@x", before: 100, base: at(1, [100, 100]) }, { key: "b@x", before: 200, base: at(2, [120, 200]) }], "quota");
  expect(baseline.plan.revision).toBe(1);
  expect(baseline.members.map((member) => member.quota)).toEqual([100, 200]);
});

it("구버전 서버가 planning 권한 필드를 생략해도 기존 관리 권한으로 프로젝트 설정을 연다", async () => {
  const data = table(1, [row("a@x")]);
  delete data.caps.planning;
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("프로젝트");
  expect(host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!.disabled).toBe(false);
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 예산 크레딧"]')!.disabled).toBe(false);
});

it("구버전 서버가 planning 원문도 생략하면 기본값으로 덮지 않게 프로젝트 설정을 잠근다", async () => {
  const data = table(1, [row("a@x")]);
  delete data.caps.planning;
  delete data.projects[0].planning;
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("프로젝트");
  expect(host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!.disabled).toBe(true);
  expect(host.textContent).toContain("일정·예산 원문을 보내지 않아 안전하게 잠갔습니다");
});

it("충전 기준일 변경은 확인 뒤 다른 크레딧 설정을 건드리지 않고 저장한다", async () => {
  const data = table(7, [row("a@x")]);
  const todayDay = Number(todayLocal().slice(8, 10));
  const previousDay = todayDay === 1 ? 2 : 1;
  data.credit = { ...data.credit!, plan: { ...data.credit!.plan, topup_day: previousDay } };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue({ ...credit(8), plan: { ...credit(8).plan, topup_day: todayDay } });
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await mount();
  await openSheet("크레딧 관리");

  const select = host.querySelector<HTMLSelectElement>('[aria-label="충전일"]')!;
  expect(select.options).toHaveLength(32);
  expect(select.options[0].textContent).toBe("오늘");
  expect(select.options[31].value).toBe("31");
  await act(async () => { select.value = "today"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(confirm).toHaveBeenCalledTimes(1);
  // 서브스페이스와 같은 정기 본문(§16) — 방식·주기는 지금 값, 모르는 금액(구서버)은 싣지 않는다
  expect(mocks.saveCreditPlan).toHaveBeenCalledWith("ws1", expect.objectContaining({ revision: 7, note: "메모", topup_day: todayDay, recurring_auto: true, recurring_period: "month" }));
  expect(mocks.saveCreditPlan.mock.calls[0][1]).not.toHaveProperty("recurring_topup");
  expect(mocks.saveCreditPlan.mock.calls[0][1]).not.toHaveProperty("groups");
});

it("그룹 저장 직후 충전 기준일을 바꿔도 큐 안의 최신 revision 을 쓴다", async () => {
  let finishGroupSave!: (value: CreditPlanSettings) => void;
  const data = table(3, [row("a@x")]);
  data.credit = { ...data.credit!, plan: { ...data.credit!.plan, topup_day: 1 } };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan
    .mockReturnValueOnce(new Promise<CreditPlanSettings>((resolve) => { finishGroupSave = resolve; }))
    .mockResolvedValue({ ...credit(5), plan: { ...credit(5).plan, topup_day: 15 } });
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await mount();

  const groupSelect = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!;
  await act(async () => { groupSelect.value = "g1"; groupSelect.dispatchEvent(new Event("change", { bubbles: true })); });
  await openSheet("크레딧 관리");
  const daySelect = host.querySelector<HTMLSelectElement>('[aria-label="충전일"]')!;
  await act(async () => { daySelect.value = "15"; daySelect.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);

  await act(async () => { finishGroupSave(credit(4)); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(2);
  expect(mocks.saveCreditPlan).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ revision: 4, note: "메모", topup_day: 15 }));
});

it("몫 칸은 소속을 건드리지 않고 사람별 몫만 저장한다", async () => {
  // 서버가 몫을 지우지 않는 계약: group_id 키는 싣지 않고 quota 만 보낸다(비우면 null = 자동).
  const body = memberQuotaBody(credit(9), [{ email: "b@x", quota: 600 }]);
  expect(body.members).toEqual([{ email: "b@x", quota: 600 }]);
  expect(body.members![0]).not.toHaveProperty("group_id");
  expect(memberQuotaBody(credit(9), [{ email: "b@x", quota: null }]).members).toEqual([{ email: "b@x", quota: null }]);

  const data = table(3, [row("a@x", { group_id: "g1", usage: { credits: 320, count: 2, unknown: 0 } })]);
  data.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1",
      quota: null, quota_effective: 5000, quota_source: "auto", used_period: 320, unknown_period: 0, remaining: 4680 },
  ];
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  await openSheet("크레딧 관리");

  const sheet = host.querySelector('table[aria-label="개인별 크레딧 사용량"]')!;
  expect(sheet.textContent).toContain("4,680"); // 남은 몫
  const input = sheet.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!;
  expect(input.placeholder).toBe("그룹 5,000"); // 비어 있으면 그룹 인당 한도가 얼마인지 보여 준다
  await typeInput(input, "600");
  await saveCells();
  expect(mocks.saveCreditPlan).toHaveBeenLastCalledWith("ws1", expect.objectContaining({
    revision: 3, members: [{ email: "a@x", quota: 600 }],
  }));
});

it("소수 칸에서 정수 값 뒤에 '.' 을 쳐도 점이 지워지지 않는다 — 100 → 100.5 가 1005 로 저장되던 것(2026-10-03 L3-2)", async () => {
  const data = table(3, [row("a@x", { group_id: "g1" })]);
  data.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1",
      quota: 100, quota_effective: 100, quota_source: "manual", used_period: 0, unknown_period: 0, remaining: 100 },
  ];
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(4));
  await mount();
  await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!;
  await typeInput(input, `${input.value}.`); // 사람이 한 글자씩 친다 — 지금 보이는 값 뒤에 붙는다
  await typeInput(input, `${input.value}5`);
  expect(input.value).toBe("100.5");
  await saveCells();
  expect(mocks.saveCreditPlan).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ members: [{ email: "a@x", quota: 100.5 }] }));
});

it("정기 충전은 손으로 적고, 비우면 프로젝트 예산 합계로 돌아간다", async () => {
  const data = table(6, [row("a@x", { group_id: "g1" })]);
  data.credit!.plan = { ...data.credit!.plan, monthly_topup: 20000, monthly_topup_source: "derived", derived_topup: 20000, recurring_topup: null };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(7));
  await mount();
  await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!;
  expect(input.placeholder).toBe("예산 합계 20,000"); // 비었을 때 어디서 온 값인지 알려 준다
  await typeInput(input, "24491.5");
  await saveCells();
  expect(mocks.saveCreditPlan).toHaveBeenLastCalledWith("ws1", expect.objectContaining({ revision: 6, note: "메모", recurring_topup: 24491.5, topup_day: 1 }));
});

it("구서버(몫을 모르는 서버)면 몫 칸을 잠그고 이유를 적는다", async () => {
  // 구서버는 quota_source 키 자체가 없다. 그대로 열어 두면 저장해도 조용히 무시된다.
  const data = table(3, [row("a@x", { group_id: "g1" })]);
  data.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1" },
  ];
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!;
  expect(input.disabled).toBe(true);
  const header = [...host.querySelectorAll("th")].find((th) => th.textContent === "할당 크레딧")!;
  expect(header.getAttribute("title")).toContain("공유 서버를 업데이트");
});

it("09-23 '÷ 인원' 서버(quota_total 없음)면 몫 칸을 잠그고 옛 몫·남은 몫을 보이지 않는다", async () => {
  // 옛 서버도 quota_source 는 준다 — 그것만 보면 571.43 같은 나눈 값을 인당 몫처럼 보여 주게 된다.
  const data = table(3, [row("a@x", { group_id: "g1" })]);
  data.credit!.groups = data.credit!.groups.map(({ quota_total: _dropped, ...rest }) => rest);
  data.credit!.members = [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1",
      quota: null, quota_effective: 571.43, quota_source: "auto", used_period: 0, unknown_period: 0, remaining: 571.43 },
  ];
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("크레딧 관리");
  const sheet = host.querySelector('table[aria-label="개인별 크레딧 사용량"]')!;
  expect(sheet.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!.disabled).toBe(true);
  expect(sheet.textContent).not.toContain("571.43");
});

it("멤버 배정 시트는 그룹 인당 한도만 보인다(사람별 남은 몫은 크레딧 시트에만)", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("a@x", { group_id: "g1" })]));
  await mount();
  const assign = host.querySelector('table[aria-label="멤버 관리"]')!;
  expect(assign.textContent).toContain("5,000 /월");
  expect(assign.textContent).not.toContain("3,480");
});

it("deleted topup stays a draft on refresh/cancel and is not recreated when remote deletion is chosen", async () => {
  const initial = table(1, [row("a@x")]);
  initial.credit!.topups = [{ id: "t1", day: "2026-09-18", credits: 100, note: "old" }];
  const latest = credit(3);
  const external = { ...initial, credit: latest };
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(latest)).mockRejectedValueOnce(conflictError(latest)).mockResolvedValue(credit(4));
  await mount(); await openSheet("크레딧 관리");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="2026-09-18 추가 크레딧 수정"]')!.click(); });
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!, "200");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(host.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!.value).toBe("200");
  expect(host.textContent).toContain("편집 중인 입력과 시작값은 유지");
  const saveTopup = async () => { await act(async () => { host.querySelector<HTMLButtonElement>(".mtable-topup-actions .mtable-add")!.click(); }); await settle(); };
  await saveTopup();
  expect(mocks.saveCreditPlan.mock.calls[0][1].revision).toBe(1);
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  const dialog = host.querySelector(".manage-conflict")!;
  expect(dialog.textContent).toContain("내 입력으로 복원");
  expect(dialog.textContent).toContain("변경자를 모두 확인할 수 없습니다");
  const history = dialog.querySelectorAll("li");
  expect(history[0].textContent).toContain("Manager A");
  expect(history[0].textContent).not.toContain("메모");
  expect(history[1].textContent).toContain("Manager B");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
  expect(host.querySelector(".manage-conflict")).toBeNull();
  expect(host.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!.value).toBe("200");
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  await saveTopup();
  expect(mocks.saveCreditPlan.mock.calls[1][1].revision).toBe(1);
  await chooseMerge("remote"); await confirmMerge();
  expect(mocks.saveCreditPlan.mock.calls[2][1]).toMatchObject({ revision: 3, topups: [] });
  expect(host.querySelector('[aria-label="추가 크레딧"]')).toBeNull();
});

it("a second 409 requires a fresh decision and never reuses an earlier keep-mine choice", async () => {
  const initial = table(1, []), remote = credit(2), newer = credit(3);
  initial.credit!.plan.recurring_topup = 100;
  remote.plan.recurring_topup = 300; newer.plan.recurring_topup = 400;
  mocks.memberTable.mockResolvedValue(initial);
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(remote)).mockRejectedValueOnce(conflictError(newer)).mockResolvedValue(newer);
  await mount(); await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!;
  await typeInput(input, "200");
  await saveCells();
  await chooseMerge("mine"); await confirmMerge();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(2);
  expect(host.querySelector<HTMLSelectElement>(".manage-conflict select")!.value).toBe("");
  expect(host.querySelector<HTMLButtonElement>(".manage-conflict .admin-confirm-yes")!.disabled).toBe(true);
  mocks.memberTable.mockResolvedValue({ ...initial, credit: newer }); // 저장한 뒤 다시 읽는 표
  await chooseMerge("remote"); await confirmMerge();
  expect(mocks.saveCreditPlan.mock.calls[2][1]).toMatchObject({ revision: 3, recurring_topup: 400 });
  expect(input.value).toBe("400");
});

it("dirty group limit survives refresh and successful save releases the dirty baseline", async () => {
  const initial = table(1, []), external = table(2, []), saved = credit(3), refreshed = table(4, []);
  external.groups[0].monthly_limit = 6000; external.credit!.groups[0].monthly_limit = 6000;
  saved.groups[0].monthly_limit = 7000; refreshed.groups[0].monthly_limit = 8000; refreshed.credit!.groups[0].monthly_limit = 8000;
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValueOnce(external).mockResolvedValueOnce({ ...external, groups: saved.groups, credit: saved }).mockResolvedValue(refreshed);
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(external.credit!)).mockResolvedValue(saved);
  await mount();
  const input = host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await typeInput(input, "7000");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(input.value).toBe("7,000");
  await saveCells();
  expect(mocks.saveCreditPlan.mock.calls[0][1].revision).toBe(1);
  await chooseMerge("mine"); await confirmMerge();
  expect(input.value).toBe("7,000");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={2} />); });
  expect(input.value).toBe("8,000");
});

it.each(["cancel", "failure"])("inline %s preserves the captured baseline and explicit retry uses it again", async (mode) => {
  const initial = table(1, []), external = table(2, []), saved = credit(3);
  external.groups[0].monthly_limit = 6000; external.credit!.groups[0].monthly_limit = 6000;
  saved.groups[0].monthly_limit = 7000;
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  mocks.saveCreditPlan.mockRejectedValueOnce(mode === "cancel" ? conflictError(external.credit!) : new Error("offline"))
    .mockRejectedValueOnce(conflictError(external.credit!)).mockResolvedValue(saved);
  await mount();
  const input = host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await typeInput(input, "7000");
  await saveCells();
  if (mode === "cancel") { await act(async () => { host.querySelector<HTMLButtonElement>(".manage-conflict .credit-modal-delete")!.click(); }); await settle(); }
  expect(input.value).toBe("7,000");
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(input.closest(".credit-cell")!.classList.contains("failed")).toBe(true);
  await saveCells();
  expect(mocks.saveCreditPlan.mock.calls[1][1].revision).toBe(1);
  await chooseMerge("mine"); await confirmMerge();
  expect(mocks.saveCreditPlan.mock.calls[2][1].revision).toBe(2);
  expect(saveButton()).toBeNull();
  expect(host.querySelector(".credit-cell.failed")).toBeNull();
});

it("a color palette pins its edit baseline even when the table refreshes while open", async () => {
  const initial = table(1, []), external = table(2, []);
  external.groups[0].color = "#ff0000"; external.credit!.groups[0].color = "#ff0000";
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  mocks.saveCreditPlan.mockRejectedValue(conflictError(external.credit!));
  await mount();
  const input = await openGroupColor();
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(input.value).toBe("#3b82f6");
  await act(async () => { input.value = "#00ff00"; input.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(mocks.saveCreditPlan.mock.calls[0][1].revision).toBe(1);
  expect(host.querySelector('.manage-conflict')).not.toBeNull();
});

it("reload of an acknowledged own credit save does not warn a dirty planning draft about remote credit changes", async () => {
  const initial = table(1, []), own = table(2, []), external = table(3, []);
  own.credit!.plan.recurring_topup = 200;
  external.credit!.plan.recurring_topup = 300;
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValueOnce(own).mockResolvedValue(external);
  mocks.saveCreditPlan.mockResolvedValue(own.credit);
  await mount(); await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "draft");
  await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!;
  await typeInput(input, "200");
  await saveCells();
  expect(host.textContent).not.toContain("서버 설정이 갱신됐습니다");
  expect(host.querySelector(".mtable-notice.ok")).not.toBeNull();
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(host.textContent).toContain("서버 설정이 갱신됐습니다");
  await openSheet("프로젝트");
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!.value).toBe("draft");
});

it("returning a numeric input to its original value releases dirty state before the next refresh", async () => {
  const initial = table(1, []), external = table(2, []);
  external.groups[0].monthly_limit = 6000; external.credit!.groups[0].monthly_limit = 6000;
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  await mount();
  const input = host.querySelector<HTMLInputElement>('[aria-label="2nd floor 크레딧 한도"]')!;
  await typeInput(input, "7000"); await typeInput(input, "5000");
  await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); await settle();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(input.value).toBe("6,000");
  expect(host.textContent).not.toContain("서버 설정이 갱신됐습니다");
});

it("a synchronous numeric validation refusal clears the unsent edit, unlike an async failure", async () => {
  const initial = table(1, []), external = table(2, []);
  external.credit!.plan.recurring_topup = 300;
  mocks.memberTable.mockResolvedValueOnce(initial).mockResolvedValue(external);
  await mount(); await openSheet("크레딧 관리");
  const input = host.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!;
  await typeInput(input, ".");
  await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); }); await settle();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  expect(input.value).toBe("");
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  expect(input.value).toBe("300");
  expect(host.textContent).not.toContain("서버 설정이 갱신됐습니다");
});

it("the initial assignment conflict dialog requires a deleted-group decision before keeping my move", async () => {
  const initial = table(1, [row("a@x", { group_id: "g2" })]);
  initial.groups.push(group("g3", "Other"));
  initial.credit!.groups.push(group("g3", "Other"));
  initial.credit!.members = [{ email: "a@x", name: "a", group_id: "g2", quota: null, workspace_role: "member", is_available: true }];
  const latest = { ...initial.credit!, plan: { ...initial.credit!.plan, revision: 2 }, groups: initial.credit!.groups.filter((item) => item.id !== "g1"), members: [{ ...initial.credit!.members[0], group_id: "g3", quota: 23 }] };
  mocks.memberTable.mockResolvedValue(initial);
  mocks.saveCreditPlan.mockRejectedValueOnce(conflictError(latest)).mockResolvedValue({ ...latest, plan: { ...latest.plan, revision: 3 } });
  await mount();
  const groupSelect = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!;
  await act(async () => { groupSelect.value = "g1"; groupSelect.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  const selectors = host.querySelectorAll<HTMLSelectElement>(".manage-conflict select");
  expect(selectors).toHaveLength(2);
  const groupChoice = host.querySelector<HTMLSelectElement>('[aria-label="그룹 / g1 충돌 선택"]')!;
  const memberChoice = [...selectors].find((item) => item !== groupChoice)!;
  await act(async () => { memberChoice.value = "mine"; memberChoice.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector<HTMLButtonElement>(".manage-conflict .admin-confirm-yes")!.disabled).toBe(true);
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  await act(async () => { groupChoice.value = "mine"; groupChoice.dispatchEvent(new Event("change", { bubbles: true })); });
  await confirmMerge();
  expect(mocks.saveCreditPlan.mock.calls[1][1]).toMatchObject({ revision: 2, members: [{ email: "a@x", group_id: "g1" }] });
  expect(mocks.saveCreditPlan.mock.calls[1][1].groups).toContainEqual(expect.objectContaining({ id: "g1" }));
  expect(host.querySelector(".manage-conflict")).toBeNull();
});

it("서브스페이스 서브(§14·§16)면 정기 행은 서브스페이스와 같은 편집 칸, 기간·요약은 서브스페이스 값, 사용량은 그룹 몫 기간, 예산 칸은 금액 없이도 잠근다", async () => {
  const data = table(3, [row("b@x", { group_id: "g1", usage: { credits: 900, count: 3, unknown: 0 } })]);
  data.credit = { ...data.credit!, plan: { ...data.credit!.plan, recurring_topup: 20000, recurring_auto: false, recurring_period: "month", topup_day: 1 },
    members: [{ email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: "g1", used_period: 120, unknown_period: 1 }] };
  data.console_limit = { workspace_id: "ws1", workspace_name: "뻘뻘뻘", credits: 20000, period: "month", auto: false, anchor: null, topup_day: 1,
    cycle_start: "2026-09-01", cycle_end: "2026-09-30", topups_cycle: 100, shared_projects: 1 };
  data.projects = [{ ...data.projects[0], console_managed: true, console_limit: null }]; // 금액은 못 받아도 잠근다
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("크레딧 관리");
  const regular = [...host.querySelectorAll<HTMLTableRowElement>(".mtable-topup-table tbody tr")][0];
  expect(regular.querySelector<HTMLSelectElement>('[aria-label="정기 크레딧 방식"]')!.value).toBe("manual");
  expect(regular.querySelector('[aria-label="정기 크레딧 주기"]')).toBeNull(); // 수동은 주기 없음
  expect(regular.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!.placeholder).toBe("없음"); // 서브스페이스 서브 빈 금액 = 없음
  expect(regular.textContent).toContain("서브스페이스와 같은 설정 · 수동");
  // 콘솔의 이번 주기 합(100)이 아니라 위 표에 보이는 줄의 합·건수다
  const shown = [...host.querySelectorAll(".mtable-topup-table .mtable-credit-plus")].map((cell) => Number(cell.textContent!.replace(/[+,]/g, "")));
  const summaryText = host.querySelector('[aria-label="충전 요약"]')!.textContent;
  expect(summaryText).toContain(`추가 크레딧 합계(전 기간)${shown.length ? `+${shown.reduce((a, b) => a + b, 0).toLocaleString()}` : "없음"}`);
  expect(summaryText).toContain(`추가 크레딧 건수${shown.length}건`);
  const usageTable = host.querySelector('table[aria-label="개인별 크레딧 사용량"] tbody')!;
  expect(usageTable.textContent).toContain("120"); // 달 기준 900 이 아니라 그룹 기간 사용
  expect(usageTable.textContent).not.toContain("900");
  await openSheet("프로젝트");
  const status = host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!;
  expect(status.disabled).toBe(false); // 서브스페이스와 같은 경로로 바로 실행(§16)
  expect([...status.options].map((option) => option.textContent)).toEqual(["활성", "비활성", "완료"]);
  expect(host.querySelector('[aria-label="본편 예산 크레딧"]')).toBeNull();
  expect(host.querySelector('[aria-label="프로젝트 요약"]')!.textContent).toContain("20,000 /월");
});

it("정기 크레딧 칸(§16): 날짜를 안 만지면 서브스페이스처럼 지금 설정의 다음 충전일을 보낸다(월 31일·주 요일 유지)", async () => {
  // 순수 본문 — 월 31일은 달 끝 보정(30일)에 끌려가지 않는다 · 날짜를 만졌을 때만 바뀐다
  const monthly = { ...credit(2), plan: { ...credit(2).plan, recurring_topup: 500, recurring_auto: true, recurring_period: "month" as const, recurring_anchor: null, topup_day: 31 } };
  expect(recurringEditBody(monthly, "2026-09-10", { value: 700 })).toMatchObject({ recurring_topup: 700, topup_day: 31, recurring_period: "month" });
  expect(recurringEditBody(monthly, "2026-09-10", { day: 5 })).toMatchObject({ recurring_topup: 500, topup_day: 5, recurring_anchor: "2026-10-05" });
  expect(recurringEditBody({ ...monthly, plan: { ...monthly.plan, recurring_auto: false } }, "2026-09-10", { value: 1 })).not.toHaveProperty("recurring_anchor");
  // 주(기준 9/24 수) → 일 로 주기만 바꾸면 과거 9/24 가 아니라 다음 충전일(10/1)부터 — 서브스페이스와 같다(Codex 코드 리뷰)
  const weekly = { ...monthly, plan: { ...monthly.plan, recurring_period: "week" as const, recurring_anchor: "2026-09-24" } };
  expect(recurringEditBody(weekly, "2026-09-29", { period: "day" })).toMatchObject({ recurring_period: "day", recurring_anchor: "2026-10-01" });
  // 당일 경계 — 충전일 당일(9/24 수)이어도 다음 주기(10/1)부터, 서버 next_topup_day 와 같다(Codex 코드 리뷰)
  expect(recurringEditBody(weekly, "2026-09-24", { period: "day" })).toMatchObject({ recurring_anchor: "2026-10-01" });
  expect(recurringEditBody({ ...monthly, plan: { ...monthly.plan, topup_day: 1 } }, "2026-10-01", { value: 9 })).toMatchObject({ recurring_anchor: "2026-11-01", topup_day: 1 });
  expect(recurringEditBody({ ...monthly, plan: { ...monthly.plan, topup_day: 1, recurring_anchor: "2027-01-01" } }, "2026-10-01", { value: 9 })).toMatchObject({ recurring_anchor: "2027-01-01" });

  const data = table(5, [row("a@x")]);
  data.credit!.plan = { ...data.credit!.plan, monthly_topup: 1000, monthly_topup_source: "manual", recurring_topup: 1000,
    recurring_auto: true, recurring_period: "week", recurring_anchor: "2026-09-03", topup_day: 17 };
  mocks.memberTable.mockResolvedValue(data);
  mocks.saveCreditPlan.mockResolvedValue(credit(6));
  await mount();
  await openSheet("크레딧 관리");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="충전일"]')!.value).toBe("2026-09-03"); // 주 = 날짜 칸
  const input = host.querySelector<HTMLInputElement>('[aria-label="정기 크레딧 금액"]')!;
  await typeInput(input, "2000");
  await saveCells();
  const body = mocks.saveCreditPlan.mock.calls[0][1];
  expect(body).toMatchObject({ revision: 5, recurring_topup: 2000, recurring_auto: true, recurring_period: "week" });
  expect(body.recurring_anchor >= todayLocal() && new Date(`${body.recurring_anchor}T00:00:00`).getDay()).toBe(new Date("2026-09-03T00:00:00").getDay()); // 같은 요일의 다음 충전일
  expect(body).not.toHaveProperty("topup_day"); // 주 주기는 달 경계를 건드리지 않는다
});

it("서브스페이스 서브 프로젝트 상태(§16)는 확인 뒤 바로 콘솔 상태 → 보관 → 기획 상태 순으로 반영하고 그 초안을 버린다", async () => {
  const data = table(3, [row("a@x")]);
  data.projects = [{ ...data.projects[0], archived: false, console_managed: true, console_limit: null }];
  mocks.memberTable.mockResolvedValue(data);
  mocks.consoleSetStatus.mockResolvedValue({ workspace_id: "ws1", changed: true });
  mocks.updateProject.mockResolvedValue({});
  mocks.getPlanning.mockResolvedValue({ project_id: "p1", status: "active", revision: 2, note: null });
  mocks.setPlanning.mockResolvedValue({ project_id: "p1", status: "done", revision: 3, note: null });
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await mount();
  await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "draft");
  const status = host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!;
  expect(status.value).toBe("active");
  await act(async () => { status.value = "done"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(mocks.consoleSetStatus).toHaveBeenCalledWith("ws1", "done");
  expect(mocks.updateProject).toHaveBeenCalledWith("p1", { archived: true });
  expect(mocks.setPlanning).toHaveBeenCalledWith("p1", expect.objectContaining({ status: "done" }));
  const order = [mocks.consoleSetStatus, mocks.updateProject, mocks.setPlanning].map((mock) => mock.mock.invocationCallOrder[0]);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!.value).toBe(""); // 초안 폐기 → 재조회 값
  expect(mocks.memberTable.mock.calls.length).toBeGreaterThan(1);
});

it("메인을 고르면 여러 서브가 섞인다 — 서브 상태는 그 줄의 서브와 그 서브 프로젝트에만 적용한다", async () => {
  const data = table(3, [row("a@x")]);
  const planning = data.projects[0].planning;
  data.workspace_id = "main";
  data.projects = [
    { id: "p1", name: "본편", workspace_id: "subA", workspace_name: "A", archived: false, console_managed: true, console_limit: null, planning },
    { id: "p2", name: "외전", workspace_id: "subB", workspace_name: "B", archived: false, console_managed: true, console_limit: null, planning },
  ];
  mocks.memberTable.mockResolvedValue(data);
  mocks.consoleSetStatus.mockResolvedValue({ workspace_id: "subB", changed: true });
  mocks.updateProject.mockResolvedValue({});
  mocks.getPlanning.mockResolvedValue({ project_id: "p2", status: "active", revision: 2, note: null });
  mocks.setPlanning.mockResolvedValue({ project_id: "p2", status: "hold", revision: 3, note: null });
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await mount("main");
  await openSheet("프로젝트");
  const status = host.querySelector<HTMLSelectElement>('[aria-label="외전 상태"]')!;
  await act(async () => { status.value = "inactive"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(confirm.mock.calls[0][0]).toContain("'B' 서브 전체(프로젝트 1개)");
  expect(mocks.consoleSetStatus).toHaveBeenCalledWith("subB", "inactive");
  expect(mocks.setPlanning.mock.calls.map((call) => call[0])).toEqual(["p2"]); // 서브 A 의 본편은 건드리지 않는다
});

it("서브스페이스 서브 상태 변경이 실패하면 적어 둔 초안을 지킨다(§16 Codex 코드 리뷰)", async () => {
  const data = table(3, [row("a@x")]);
  data.projects = [{ ...data.projects[0], archived: false, console_managed: true, console_limit: null }];
  mocks.memberTable.mockResolvedValue(data);
  mocks.consoleSetStatus.mockRejectedValue(new Error("network down"));
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await mount();
  await openSheet("프로젝트");
  await typeInput(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!, "draft");
  const status = host.querySelector<HTMLSelectElement>('[aria-label="본편 상태"]')!;
  await act(async () => { status.value = "done"; status.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.updateProject).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('[aria-label="본편 메모"]')!.value).toBe("draft");
  expect(host.querySelector(".mtable-notice.bad")!.textContent).toContain("같은 상태를 다시");
});

it("프로젝트 순서(§16)는 이 워크스페이스 활성 프로젝트 자리에만 채우고 보관 ID 는 싣지 않는다", async () => {
  expect(fillReorder(["a", "x", "b", "y", "c"], ["c", "a", "b"])).toEqual(["c", "x", "a", "y", "b"]);
  expect(fillReorder(["a", "x"], ["a", "gone"])).toBeNull(); // 그 사이 목록이 바뀜

  const data = table(3, [row("a@x")]);
  const planning = data.projects[0].planning;
  data.projects = [
    { id: "p1", name: "본편", archived: false, planning },
    { id: "p2", name: "외전", archived: false, planning },
    { id: "p3", name: "옛편", archived: true, planning },
  ];
  mocks.memberTable.mockResolvedValue(data);
  mocks.projects.mockResolvedValue({ projects: [
    { id: "o1", archived: false }, { id: "p1", archived: false }, { id: "o2", archived: false }, { id: "p2", archived: false }, { id: "p3", archived: true },
  ], unassigned: 0 });
  mocks.reorderProjects.mockResolvedValue({ ok: true });
  await mount();
  await openSheet("프로젝트");
  const rowOf = (name: string) => [...host.querySelectorAll<HTMLTableRowElement>(".mtable-project-table tbody tr")].find((tr) => tr.textContent?.startsWith(name))!;
  await act(async () => { rowOf("외전").cells[0].dispatchEvent(new Event("dragstart", { bubbles: true })); }); // 이름 칸이 손잡이
  await act(async () => { rowOf("본편").dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true })); });
  await act(async () => { rowOf("본편").dispatchEvent(new Event("drop", { bubbles: true, cancelable: true })); });
  await settle();
  expect(mocks.projects).toHaveBeenCalledWith("team", true);
  expect(mocks.reorderProjects).toHaveBeenCalledWith(["o1", "p2", "o2", "p1"]);
});

it("보관 프로젝트(§16)는 프로젝트 시트에만 흐리게 보이고 멤버 시트 역할 칸·필터에는 없다", async () => {
  const data = table(3, [row("a@x")]);
  data.projects = [...data.projects, { id: "p9", name: "옛편", archived: true, planning: { status: "done", start_date: null, due_date: null, budget_credits: null, budget_period: "month", archive_after_days: 30, note: null } }];
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  const heads = [...host.querySelectorAll(".mtable-project-role-head")].map((cell) => cell.textContent);
  expect(heads).toEqual(["본편"]);
  expect([...host.querySelectorAll<HTMLOptionElement>('[aria-label="프로젝트 참여 필터"] option')].map((option) => option.textContent)).not.toContain("옛편");
  await openSheet("프로젝트");
  const archived = [...host.querySelectorAll<HTMLTableRowElement>(".mtable-project-table tbody tr")].find((tr) => tr.textContent?.includes("옛편"))!;
  expect(archived.className).toContain("mtable-archived");
  expect(archived.textContent).toContain("보관");
  expect(host.querySelector('[aria-label="프로젝트 요약"]')!.textContent).toContain("1개 · 보관 1");
});

it("서브스페이스 서브 프로젝트 줄은 서브스페이스 서브 표와 같은 칸 — 워크스페이스 배지 · 다음 할당일 · 남은/할당 크레딧", async () => {
  const data = table(3, [row("a@x")]);
  const limit = { workspace_id: "ws1", workspace_name: "뻘뻘뻘", credits: 20000, period: "month" as const, auto: false, anchor: null, topup_day: 1,
    cycle_start: "2026-09-01", cycle_end: "2026-09-30", topups_cycle: 100, shared_projects: 1, balance: 9424.49, next_topup_day: "2026-10-01" };
  data.projects = [{ ...data.projects[0], workspace_name: "뻘뻘뻘", archived: false, console_managed: true, console_limit: limit }];
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("프로젝트");
  const headers = [...host.querySelectorAll(".mtable-project-table thead th")].map((th) => th.textContent);
  expect(headers).toContain("남은 / 할당 크레딧");
  expect(headers).toContain("다음 할당일");
  const cells = [...host.querySelectorAll(".mtable-project-table tbody tr")][0].textContent ?? "";
  expect(cells).toContain("뻘뻘뻘"); // 배지
  expect(cells).toContain("수동");
  expect(cells).toContain("9,424.49 / 20,000"); // 20,100(정기+추가)이 아니라 서브스페이스와 같은 남은/할당
});

it("제한 없는 그룹의 사람은 할당·잔여 크레딧에 '제한 없음'(그룹·— 로 헷갈리지 않게)", async () => {
  const data = table(3, [row("a@x", { group_id: "g1" }), row("b@x", { group_id: "g2" })]);
  data.credit = { ...data.credit!, members: [
    { email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g1", quota: null, quota_effective: null, quota_source: "none", used_period: 3, remaining: null },
    { email: "b@x", name: "b", workspace_role: "member", is_available: true, group_id: "g2", quota: null, quota_effective: 5000, quota_source: "auto", used_period: 10, remaining: 4990 },
  ] };
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("크레딧 관리");
  const rowOf = (email: string) => [...host.querySelectorAll("tr")].find((tr) => tr.textContent?.includes(email))!;
  expect(rowOf("a@x").querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!.placeholder).toBe("제한 없음");
  expect(rowOf("a@x").textContent).toContain("제한 없음");
  expect(rowOf("b@x").querySelector<HTMLInputElement>('[aria-label="b 할당 크레딧"]')!.placeholder).toBe("그룹 5,000");
  expect(rowOf("b@x").textContent).toContain("4,990");
});

// 메인 크레딧 시트 합본(Jay 2026-09-30) — 서브 관리 표를 그대로 불러 (사람 × 서브) 줄로 펼친다
const subLimit = (id: string, name: string, credits: number) => ({ workspace_id: id, workspace_name: name, credits, period: "month" as const, auto: false, anchor: null, topup_day: 1,
  cycle_start: "2026-09-01", cycle_end: "2026-09-30", topups_cycle: 0, shared_projects: 1, balance: 0, balance_seen_at: null, next_topup_day: "2026-10-01" });
const subTable = (id: string, name: string, credits: number, rows: MemberTableRow[], extra: Partial<CreditPlanSettings> = {}): MemberTableData => {
  const data = table(1, rows);
  const groups = [group(`${id}-g`, "Artist_test")];
  return { ...data, workspace_id: id, groups, credit: { ...data.credit!, workspace_id: id, groups, ...extra }, console_limit: subLimit(id, name, credits) };
};
const mainTable = (credit = true): MemberTableData => ({ ...table(1, [row("a@x")]), workspace_id: "main", console_subs: ["subA", "subB"],
  credit: credit ? table(1, []).credit : null, main_balance: credit ? { credits: 158155.75, seen_at: "2026-09-29 05:45:48" } : null });

it("관리 표 메인 잔액은 확인 시각을 KST로, 시각을 모르는 잔액은 받은 시각으로 구별한다", async () => {
  const at = Date.parse("2026-11-17T00:30:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(at + 600_000);
  try {
    const data = { ...mainTable(), console_subs: [], main_balance: { credits: 42, seen_at: null,
      balance_meta: { basis: "observed", observed_at_ms: at } } };
    mocks.memberTable.mockResolvedValue(data);
    await mount("main"); await openSheet("크레딧 관리"); await settle();
    expect(host.querySelector('[aria-label="메인 크레딧 요약"]')?.textContent).toContain("11/17 09:30 확인 (10분 전)");
    mocks.memberTable.mockResolvedValue({ ...data, main_balance: { credits: 42, seen_at: "2026-11-17T00:30:00Z" } });
    await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); });
    await settle();
    expect(host.querySelector('[aria-label="메인 크레딧 요약"]')?.textContent).toContain("확인 시각 미상 · 10분 전 받음");
  } finally { clock.mockRestore(); }
});

it("관리 표 서브 잔액은 공통 확인 시각을 쓰고 사람별 마지막 보고 시각을 덮지 않는다", async () => {
  const at = Date.parse("2026-11-17T00:30:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(at + 3_600_000);
  try {
    const person = row("a@x", { last_seen_at: "2026-11-16T01:00:00Z" });
    mocks.memberTable.mockResolvedValue({ ...table(1, [person]), console_limit: { ...subLimit("ws1", "Sub", 10), balance: 42,
      balance_meta: { basis: "observed", observed_at_ms: at } } });
    await mount(); await openSheet("크레딧 관리"); await settle();
    expect(host.textContent).toContain("잔액은 11/17 09:30 확인 (1시간 전)");
    expect(person.last_seen_at).toBe("2026-11-16T01:00:00Z");
  } finally { clock.mockRestore(); }
});

it("메인 크레딧 시트 = 서브 합본 — 계정 한 줄에 합친 값(툴팁·펼치기 = 서브별), 서브 필터, 메인→서브 크레딧 기록", async () => {
  const subA = subTable("subA", "A", 20000, [row("a@x", { group_id: "subA-g" })], {
    members: [{ email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "subA-g", quota: null, quota_effective: 5000, quota_source: "auto", used_period: 800, unknown_period: 0, remaining: 4200 }],
    topups: [{ id: "t1", day: "2026-09-22", credits: 100, note: "급한 컷" }],
  });
  const subB = subTable("subB", "B", 400, [row("a@x", { usage: { credits: 30, count: 1, unknown: 2 } }), row("b@x")], { topups: [{ id: "t2", day: "2026-09-25", credits: 50, note: null }] });
  mocks.memberTable.mockImplementation(async (id?: string) => (id === "subA" ? subA : id === "subB" ? subB : mainTable()));
  await mount("main");
  await openSheet("크레딧 관리");
  await settle();
  expect(mocks.memberTable).toHaveBeenCalledWith("subA");
  const people = () => [...host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] > tbody > tr:not(.mtable-detail)')].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
  expect(people()).toEqual([
    // 같은 사람은 한 줄 — 속한 서브 이름, 할당·잔여는 한도 있는 곳만, 사용·미상은 서브 합
    ["a", "a@x", "AB", "확인", "5,000", "830", "4,200", "2건"],
    ["b", "b@x", "B", "확인", "그룹 없음", "0", "—", "없음"], // 속하지 않은 서브 A 는 안 보인다
  ]);
  const usedCell = host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] tbody tr')[0].querySelectorAll("td")[5];
  expect(usedCell.getAttribute("title")).toBe("A 800 · B 30"); // 서브마다 기간이 달라 서브별 값을 함께
  expect(host.querySelector('table[aria-label="개인별 크레딧 사용량"]')).toBeNull(); // 메인 자기 표·참가시키기는 안 보인다
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="a 자세히"]')!.click(); });
  expect([...host.querySelectorAll('table[aria-label="a 서브별 크레딧"] tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent))).toEqual([
    ["A", "Artist_test", "확인", "5,000", "800", "4,200", "없음"],
    ["B", "그룹 없음", "확인", "그룹 없음", "30", "—", "2건"],
  ]);
  const records = () => [...host.querySelectorAll('table[aria-label="크레딧 기록"] tbody tr')].map((tr) => [...tr.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent).join("|"));
  expect(records()).toEqual(["—|정기 크레딧|A|수동|20,000", "—|정기 크레딧|B|수동|400", "2026-09-25|추가 크레딧|B|—|+50", "2026-09-22|추가 크레딧|A|—|+100"]);
  const summary = host.querySelector('[aria-label="메인 크레딧 요약"]')!.textContent!;
  expect(summary).toContain("158,155.75");
  expect(summary).toContain("20,400 /월");
  expect(summary).toContain("+150");

  const subFilter = host.querySelector<HTMLSelectElement>('[aria-label="서브 필터"]')!;
  await act(async () => { subFilter.value = "subA"; subFilter.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(people().map((cells) => `${cells[2]}|${cells[5]}`)).toEqual(["A|800"]); // 고른 서브의 값만
  expect(records()).toEqual(["—|정기 크레딧|A|수동|20,000", "2026-09-22|추가 크레딧|A|—|+100"]);
  expect([...host.querySelectorAll<HTMLOptionElement>('[aria-label="그룹 필터"] option')].map((option) => option.textContent)).toEqual(["그룹 전체", "그룹 없음", "A / Artist_test"]);
});

it("메인 크레딧 시트는 사용 기준을 제목에 한 번만 적고, 기준이 다른 서브가 낀 사람과 그 서브 줄에만 따로 적는다 — 넘긴 잔여는 빨강, 못 읽은 서브는 이유까지", async () => {
  const facts = { credits: 10, count: 1, unknown: 0, basis: "facts" as const, period_start_ms: 1794754800000, period_end_ms: 1795359600000 };
  const over = (email: string) => ({ email, name: email[0], workspace_role: "member", is_available: true, group_id: "subA-g", quota: null, quota_effective: 5, quota_source: "auto" as const, used_period: 10, unknown_period: 0, remaining: -5, period_usage: facts });
  const subA = subTable("subA", "A", 20000, [row("a@x", { group_id: "subA-g", usage: facts }), row("b@x", { usage: facts })], { members: [over("a@x")] });
  const subB = subTable("subB", "B", 400, [row("b@x", { usage: { ...facts, basis: "api" } }), row("c@x", { usage: facts })]);
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "subC") throw new Error("offline");
    return id === "subA" ? subA : id === "subB" ? subB : { ...mainTable(), console_subs: ["subA", "subB", "subC"] };
  });
  await mount("main"); await openSheet("크레딧 관리"); await settle();
  const people = [...host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] > tbody > tr')];
  expect(people.map((tr) => Boolean(tr.querySelector(".credit-usage-basis")))).toEqual([false, true, false, false]);
  expect(people[0].children[6].className).toContain("mtable-over");
  expect(people[3].textContent).toBe("subC — 크레딧을 불러오지 못했습니다 (offline)");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="b 자세히"]')!.click(); });
  expect([...host.querySelectorAll('table[aria-label="b 서브별 크레딧"] tbody tr')].map((tr) => Boolean(tr.querySelector(".credit-usage-basis")))).toEqual([false, true]);
});

it("메인 프로젝트 시트는 서브로 거른다 — 개수·필터 해제가 따라가고 합계는 전체 기준, 빠진 서브는 전체로, 서브 화면에는 없다", async () => {
  const main = mainTable();
  const base = main.projects[0];
  main.projects = [{ ...base, id: "pa", name: "A편", workspace_id: "subA", workspace_name: "A" }, { ...base, id: "pb", name: "B편", workspace_id: "subB", workspace_name: "B" }];
  mocks.memberTable.mockResolvedValue(main);
  await mount("main"); await openSheet("프로젝트");
  const filter = () => host.querySelector<HTMLSelectElement>('[aria-label="프로젝트 서브 필터"]')!;
  const count = () => host.querySelector(".mtable-filter-count")!.textContent;
  const pick = async () => act(async () => { filter().value = "subB"; filter().dispatchEvent(new Event("change", { bubbles: true })); });
  expect([...filter().options].map((option) => option.textContent)).toEqual(["서브 전체", "A", "B"]);
  await pick();
  expect(count()).toBe("1개");
  expect(host.querySelector('table[aria-label="프로젝트 일정 예산 관리"] tbody')!.textContent).not.toContain("A편");
  expect(host.querySelector('[aria-label="프로젝트 요약"]')!.textContent).toContain("프로젝트2개");
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".mtable-filterbar button")].find((button) => button.textContent === "필터 해제")!.click(); });
  expect(count()).toBe("2개");
  await pick();
  mocks.memberTable.mockResolvedValue({ ...main, projects: [main.projects[0]] });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); });
  await settle();
  expect(filter().value).toBe("");
  expect(count()).toBe("1개");
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={2} />); });
  await settle();
  expect(filter()).toBeNull();
});

it("메인 멤버 시트 = 한 줄 요약 + 펼치기 — 서브마다 그룹 한 줄, 사람마다 한 줄, 못 불러온 서브는 '없음'이 아니라 '확인 안 됨'", async () => {
  const main = mainTable();
  main.projects = [
    { ...main.projects[0], id: "pa", name: "A편", workspace_id: "subA", workspace_name: "A" },
    { ...main.projects[0], id: "pc", name: "C편", workspace_id: "subC", workspace_name: "C" },
  ];
  main.console_subs = ["subA", "subB", "subC"];
  main.rows = [row("a@x", { is_available: false, projects: { pa: ["creator"] } }), row("b@x"), row("c@x", { projects: { pc: ["creator"] } }), row("d@x", { uid: null, project_editable: false })];
  const subA = subTable("subA", "A", 20000, [row("a@x", { group_id: "subA-g", projects: { pa: ["creator"] } }), row("d@x", { is_available: false })]);
  subA.projects = [main.projects[0]];
  subA.groups = [{ ...subA.groups[0], used_period: 100 }, { ...group("subA-w", "Weekly"), limit_period: "week", used_period: 5 }];
  const subB = subTable("subB", "B", 400, [row("a@x"), row("b@x", { group_id: "subB-g" }), row("new@x")]);
  subB.groups = [{ ...subB.groups[0], used_period: 30 }];
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "subC") throw new Error("offline");
    return id === "subA" ? subA : id === "subB" ? subB : main;
  });
  serverRoles = { "pa|u_a": ["creator"] };
  await mount("main");
  await settle();

  const lines = (label: string) => [...host.querySelectorAll(`table[aria-label="${label}"] > tbody > tr`)].map((tr) => [...tr.children].map((td) => td.textContent));
  expect(lines("크레딧 그룹 현황")).toEqual([
    ["A", "Artist_testWeekly", "2명", "기간 섞임", "기간 섞임"],
    ["B", "Artist_test", "1명", "30", "3,480"],
    ["C", "불러오지 못했습니다 (offline)"],
  ]);
  expect(host.querySelector('[aria-label="그룹 요약"]')!.textContent).toBe("서브3곳그룹3개 (1곳 제외)그룹에 든 사람2명 (1곳 제외)");
  const people = () => lines("멤버 관리").filter((cells) => cells.length === 8).map((cells) => [cells[1], cells[3], ...cells.slice(5)]);
  expect(people()).toEqual([
    ["a@x", "—", "AB1곳 제외", "1개 이상", "1개 이상"], // 못 읽은 서브에서는 어떤지 모른다
    ["b@x", "—", "B1곳 제외", "확인 안 됨", "1개 이상"], // 못 읽은 서브의 줄에만 참여가 있을 수 있다
    ["c@x", "—", "C1곳 제외", "확인 안 됨", "확인 안 됨"], // 메인 줄의 참여도 못 읽은 서브의 것이면 세지 않는다
    ["d@x", "확인 전", "A1곳 제외", "확인 안 됨", "확인 안 됨"],
    ["new@x", "—", "B1곳 제외", "확인 안 됨", "확인 안 됨"], // 메인 표에 없는 사람도 빠지지 않는다
  ]);

  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="A 그룹 자세히"]')!.click(); });
  expect(lines("A 그룹별 현황").map((cells) => cells.slice(0, 3))).toEqual([["Artist_test", "1명", "월"], ["Weekly", "1명", "주"]]);
  const fold = host.querySelector<HTMLButtonElement>('[aria-label="a 자세히"]')!;
  await act(async () => { fold.click(); });
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(lines("a 서브별 참여").map((cells) => cells.slice(0, 3))).toEqual([["A", "Artist_test", "5,000 /월"], ["B", "그룹 없음", "—"]]);
  // 펼친 칸에서도 프로젝트 역할을 바꾼다(권한이 있을 때)
  const supervisor = [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="a 서브별 참여"] button.mtable-chip')].find((button) => button.textContent === "Supervisor")!;
  await act(async () => { supervisor.click(); });
  await settle();
  expect(mocks.setProjectRoles).toHaveBeenCalledWith("pa", "u_a", ["creator", "supervisor"], ["creator"]);

  const pick = async (label: string, value: string) => {
    const select = host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  await pick("서브 필터", "subB");
  expect(people().map((cells) => cells[0])).toEqual(["a@x", "b@x", "new@x"]);
  await pick("그룹 필터", "subB-g");
  expect(people().map((cells) => cells[0])).toEqual(["b@x"]);
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toContain("멤버5명"); // 합계는 필터와 무관
});

// 관리 표 독립 리뷰(2026-12-22) — 메인 합본에서 서브마다 다른 작성자·못 읽은 서브·필터
/** 메인 응답에 subB 의 프로젝트를 더한다(목록에 넣을지는 부르는 쪽이 정한다) */
const withB = (main: MemberTableData, console_subs: string[]) => ({
  ...main, console_subs, projects: [...main.projects, { ...main.projects[0], id: "pb", name: "B편", workspace_id: "subB", workspace_name: "B" }],
});
const reviewMain = async (subs: Record<string, MemberTableData | null>, rows: MemberTableRow[] = [row("a@x")]) => {
  const main = mainTable();
  const base = main.projects[0];
  main.rows = rows;
  main.console_subs = Object.keys(subs);
  main.projects = [
    { ...base, id: "pa", name: "A편", workspace_id: "subA", workspace_name: "A" },
    { ...base, id: "pb", name: "B편", workspace_id: "subB", workspace_name: "B" },
  ].filter((project) => project.workspace_id in subs);
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id && id in subs) { if (!subs[id]) throw new Error("offline"); return { ...subs[id]!, projects: main.projects.filter((project) => project.workspace_id === id) }; }
    return { ...main, console_subs: Object.keys(subs) }; // 응답은 늘 새 객체다 — 메인을 다시 읽으면 서브도 다시 읽는다
  });
  await mount("main"); await settle();
};
const summaryOf = (label: string) => host.querySelector(`[aria-label="${label}"]`)!.textContent!;
const pickOption = async (label: string, value: string) => {
  const select = host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
};
const unfold = async (name: string) => { await act(async () => { host.querySelector<HTMLButtonElement>(`[aria-label="${name} 자세히"]`)!.click(); }); };
const roleButton = (name: string, project: string, role: string) => [...[...host.querySelectorAll(`table[aria-label="${name} 서브별 참여"] .mtable-proj`)]
  .find((item) => item.querySelector("b")!.textContent === project)!.querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find((button) => button.textContent === role)!;

it("메인에 없는 사람의 역할은 그 서브가 보고한 작성자에게 저장하고, 서브의 작성자 충돌 잠금을 지킨다", async () => {
  serverRoles = { "pa|uA": ["creator"], "pb|uB": ["creator"] };
  await reviewMain({
    subA: subTable("subA", "A", 1, [row("new@x", { uid: "uA", projects: { pa: ["creator"] } }), row("lock@x", { uid: "uL" })]),
    subB: subTable("subB", "B", 1, [row("new@x", { uid: "uB", projects: { pb: ["creator"] } }), row("lock@x", { uid: "uL", project_editable: false, project_lock: "uid_conflict" })]),
  });
  await unfold("new");
  await act(async () => { roleButton("new", "B편", "Supervisor").click(); });
  await settle();
  expect(mocks.setProjectRoles.mock.calls).toEqual([["pb", "uB", ["creator", "supervisor"], ["creator"]]]);
  await unfold("lock");
  const locked = [...host.querySelectorAll('table[aria-label="lock 서브별 참여"] > tbody > tr')].map((tr) => Boolean(tr.querySelector(".mtable-off")));
  expect(locked).toEqual([false, true]);
});

it("서브를 불러오지 못하면 참여 서브·그룹·크레딧 합계를 '없음'이나 0 으로 적지 않는다", async () => {
  await reviewMain({ subA: null });
  const cells = [...host.querySelectorAll('table[aria-label="멤버 관리"] > tbody > tr')[0].children].map((td) => td.textContent);
  expect(cells[5]).toBe("확인 안 됨");
  await unfold("a");
  expect(host.querySelector('table[aria-label="a 서브별 참여"]')!.textContent).not.toContain("참여한 서브가 없습니다");
  expect(summaryOf("그룹 요약")).toBe("서브1곳그룹확인 안 됨그룹에 든 사람확인 안 됨");
  expect(summaryOf("멤버 요약")).toContain("그룹 배정확인 안 됨");
  await openSheet("크레딧 관리"); await settle();
  expect(summaryOf("메인 크레딧 요약")).toContain("서브 정기 크레딧 합계확인 안 됨");
  expect(summaryOf("메인 크레딧 요약")).toContain("추가 크레딧 합계(전 기간)확인 안 됨");
  expect(host.querySelector('table[aria-label="크레딧 기록"]')!.textContent).not.toContain("표시할 크레딧 기록이 없습니다");
});

it("메인 크레딧 합계는 서브 필터와 무관하고, 못 읽은 서브는 뺐다고 적는다", async () => {
  await reviewMain({
    subA: subTable("subA", "A", 20000, [row("a@x")], { topups: [{ id: "t1", day: "2026-09-22", credits: 100, note: null }] }),
    subB: subTable("subB", "B", 400, [row("a@x")], { topups: [{ id: "t2", day: "2026-09-25", credits: 50, note: null }] }),
    subC: null,
  });
  await openSheet("크레딧 관리"); await settle();
  const before = summaryOf("메인 크레딧 요약");
  expect(before).toContain("20,400 /월 (1곳 제외)");
  expect(before).toContain("+150 (1곳 제외)");
  expect(before).toContain("서브3곳");
  await pickOption("서브 필터", "subA");
  expect(summaryOf("메인 크레딧 요약")).toBe(before);
});

it("서브와 '그룹 없음'을 함께 고르면 고른 서브에서 그룹이 없는 사람이 나온다", async () => {
  await reviewMain({
    subA: subTable("subA", "A", 1, [row("a@x", { group_id: "subA-g" }), row("b@x")]),
    subB: subTable("subB", "B", 1, [row("a@x"), row("b@x", { group_id: "subB-g" })]),
  }, [row("a@x"), row("b@x")]);
  await pickOption("서브 필터", "subB");
  await pickOption("그룹 필터", [...host.querySelectorAll<HTMLOptionElement>('[aria-label="그룹 필터"] option')].find((option) => option.textContent === "그룹 없음")!.value);
  const emails = [...host.querySelectorAll('table[aria-label="멤버 관리"] > tbody > tr:not(.mtable-new-row)')].map((tr) => tr.children[1]?.textContent);
  expect(emails).toEqual(["a@x"]);
});
it("메인에서는 고칠 수 있어도 그 서브의 줄을 읽기 전·못 읽었을 때는 역할을 고치지 못한다", async () => {
  let fail = () => {};
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] } })]) }, [row("a@x", { projects: { pa: ["creator"], pb: ["creator"] } })]);
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "subB" ? new Promise((_, reject) => { fail = () => reject(new Error("offline")); })
    : answer(id).then((value: MemberTableData) => (id === "main" ? withB(value, ["subA", "subB"]) : value))));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); });
  await settle();
  await unfold("a");
  const buttons = () => [...host.querySelectorAll('table[aria-label="a 서브별 참여"] > tbody > tr')].map((tr) => [tr.children[0].textContent, tr.querySelectorAll("button.mtable-chip").length > 0]);
  expect(buttons()).toContainEqual(["B", false]);
  await act(async () => { fail(); }); await settle();
  expect(buttons()).toEqual([["A", true], ["B", false]]);
});

it("메인을 읽은 바로 뒤 서브에 생긴 프로젝트가 있으면 메인부터 다시 읽어, 서브 명단에 없는 같은 작성자의 계정까지 센다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }, [row("a@x"), row("a2@x", { uid: "u_a" })]);
  const answer = mocks.memberTable.getMockImplementation()!;
  const joined = { projects: { pnew: ["creator"] } };
  let mains = 0;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "main") mains += 1;
    const value: MemberTableData = await answer(id);
    if (id === "main" && mains < 2) return value;
    return { ...value, rows: id === "main" ? [row("a@x", joined), row("a2@x", { uid: "u_a", ...joined })] : [row("a@x", joined)],
      projects: [...value.projects, { ...value.projects[0], id: "pnew", name: "새편" }] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle(); await settle();
  expect(mains).toBe(2);
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여2명");
  await unfold("a");
  expect(roleButton("a", "새편", "Creator").getAttribute("aria-pressed")).toBe("true");
});

it("메인이 아는 프로젝트가 읽는 사이 다른 서브로 옮겨져 두 표에 모두 있으면, 메인을 다시 읽기 전에는 옛 서브의 작성자로 역할을 보내지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, [row("a@x", { uid: "u_b" })]) });
  const answer = mocks.memberTable.getMockImplementation()!;
  let mains = 0;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "main") mains += 1;
    const value: MemberTableData = await answer(id);
    if (id !== "subB") return value; // 메인과 A 는 옮기기 전 값이다
    return { ...value, projects: [...value.projects, { ...value.projects[0], id: "pa", name: "A편" }] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle(); await settle();
  expect(mains).toBe(2); // 계속 어긋나도 되풀이해 읽지 않는다
  await unfold("a");
  expect(host.querySelectorAll('table[aria-label="a 서브별 참여"] button.mtable-chip')).toHaveLength(0);
  expect(summaryOf("멤버 요약")).toContain("2곳 제외");
  mocks.memberTable.mockImplementation(answer);
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={2} />); }); await settle();
  expect(host.querySelectorAll('table[aria-label="a 서브별 참여"] button.mtable-chip').length).toBeGreaterThan(0);
});

it("메인을 새로 읽고 서브를 다시 읽는 동안에는 옛 서브 줄의 작성자로 역할을 보내지 않는다", async () => {
  serverRoles = { "pa|u_a": ["creator"] };
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] } })]), subB: subTable("subB", "B", 1, [row("b@x")]) });
  await unfold("a");
  const answer = mocks.memberTable.getMockImplementation()!;
  let release = () => {};
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "subB") await new Promise<void>((resolve) => { release = resolve; });
    const value: MemberTableData = await answer(id);
    return id === "subB" ? value : { ...value, rows: [row("a@x", { projects: {}, project_editable: false })] }; // 작성자가 둘로 갈렸다
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await act(async () => { roleButton("a", "A편", "Supervisor").click(); }); await settle();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  expect(host.textContent).toContain("새로 읽기 전");
  await act(async () => { release(); }); await settle();
  expect(host.querySelectorAll('table[aria-label="a 서브별 참여"] button.mtable-chip')).toHaveLength(0);
});

it("서브를 읽는 사이 새 프로젝트가 다른 서브로 옮겨져 두 표에 모두 있으면 다시 읽어 한 번만 센다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, [row("a@x")]) });
  const answer = mocks.memberTable.getMockImplementation()!;
  let mains = 0;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "main") mains += 1;
    const value: MemberTableData = await answer(id);
    const here = { ...value.projects[0], id: "pnew", name: "새편", workspace_id: "subB", workspace_name: "B" };
    const joined = [row("a@x", { projects: { pnew: ["creator"] } })];
    if (id === "main") return mains > 1 ? { ...value, rows: joined, projects: [...value.projects, here] } : value;
    if (id === "subB") return { ...value, rows: joined, projects: [...value.projects, here] };
    return mains > 1 ? value : { ...value, rows: joined, projects: [...value.projects, { ...here, workspace_id: "subA", workspace_name: "A" }] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle(); await settle();
  await unfold("a");
  const places = [...host.querySelectorAll('table[aria-label="a 서브별 참여"] > tbody > tr')].filter((tr) => tr.textContent!.includes("새편")).map((tr) => tr.children[0].textContent);
  expect(places).toEqual(["B"]);
  expect(mains).toBe(2);
});

it.each([["더해져도", [], ["creator"], "2명"], ["빠져도", ["creator"], [], "0명"]] as const)("메인을 읽은 바로 뒤 역할이 %s, 서브 명단에 없는 같은 작성자의 계정도 서브의 새 값으로 센다", async (_label, before, after, total) => {
  const joined = (roles: readonly string[]) => ({ projects: roles.length ? { pa: [...roles] } : {} });
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", joined(after))]) }, [row("a@x", joined(before)), row("a2@x", { uid: "u_a", ...joined(before) })]);
  expect(summaryOf("멤버 요약")).toContain(`프로젝트 참여${total}`);
});

it.each([["다시 읽혀도", false], ["다시 읽히지 않아도", true]] as const)("메인에 바로 속한 프로젝트가 서브로 옮겨진 것을 알았는데 메인을 다시 읽지 못하면, 그 서브가 %s 옛 메인 줄로 역할을 보내지 않는다", async (_label, subFails) => {
  await reviewMain({ subB: subTable("subB", "B", 1, [row("a@x", { uid: "u_b" })]) });
  const answer = mocks.memberTable.getMockImplementation()!;
  let moved = false, mains = 0;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "main" && moved && ++mains > 1) throw new Error("offline");
    if (id === "subB" && mains > 1 && subFails) throw new Error("offline");
    const value: MemberTableData = await answer(id);
    return id === "main" || moved ? { ...value, projects: [...value.projects, { ...value.projects[0], id: "pm", name: "직속편", workspace_id: id }] } : value;
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("a");
  expect(roleButton("a", "직속편", "PM")).toBeTruthy();
  moved = true;
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={2} />); }); await settle(); await settle();
  expect(mains).toBe(2);
  expect(host.textContent).toContain("마지막으로 읽은 값입니다"); // 옛 메인 줄의 참여 수·합계가 남으므로 알린다
  await act(async () => { roleButton("a", "직속편", "PM").click(); }); await settle();
  expect(mocks.projectMembers).not.toHaveBeenCalled();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("메인을 읽은 바로 뒤 서브의 프로젝트가 없어지면 메인부터 다시 읽어, 그 서브를 불러오는 중으로 남기지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  const answer = mocks.memberTable.getMockImplementation()!;
  let mains = 0;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "main") mains += 1;
    const value: MemberTableData = await answer(id);
    return id === "main" && mains < 2 ? value : { ...value, projects: [] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle(); await settle();
  expect(mains).toBe(2);
  expect(summaryOf("그룹 요약")).toContain("그룹1개");
  expect(summaryOf("그룹 요약")).not.toContain("불러오는 중");
});

it("저장 뒤 첫 조회가 늦어도, 나중에 떠난 조회가 끝나면 역할 단추를 푼다", async () => {
  serverRoles = { "p1|u_a": ["creator"] };
  let slow = false;
  mocks.memberTable.mockImplementation((_id?: string) => {
    if (slow) { slow = false; return new Promise(() => {}); }
    return Promise.resolve(table(1, [row("a@x", { projects: { p1: serverRoles["p1|u_a"] } })]));
  });
  await mount();
  const chip = (role: string) => [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((item) => item.textContent === role);
  mocks.setProjectRoles.mockImplementationOnce(async (...args: Parameters<typeof storeRoles>) => { slow = true; return storeRoles(...args); });
  await act(async () => { chip("PM")!.click(); }); await settle();
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(chip("PM")!.getAttribute("aria-pressed")).toBe("true");
  expect(chip("Supervisor")!.disabled).toBe(false);
});

it("메인 합본은 못 읽은 서브와 옮긴 프로젝트, 서브마다 작성자가 다른 새 계정을 구분한다", () => {
  const main = row("a@x", { projects: { hidden: ["creator"], outside: ["creator"] } });
  const old = row("b@x", { uid: "old", projects: { p1: ["creator"] } });
  const current = row("b@x", { uid: "new", is_available: false, projects: { p1: ["manager"] } });
  const a = { id: "A", table: subTable("A", "A", 1, [old]), error: "" };
  const b = { id: "B", table: subTable("B", "B", 1, [current]), error: "" };
  const projects = [{ id: "p1", workspace_id: "B" }, { id: "hidden", workspace_id: "C" }, { id: "outside", workspace_id: "main" }];
  const entry = { group: undefined, quota: null, boost: 0, remaining: null, unlimited: false };
  expect(mainMembers([main], projects, [b, { id: "C", table: null, error: "offline" }, a])).toStrictEqual([
    { row: { ...main, projects: { outside: ["creator"] } }, entries: [], places: ["C", "main"], unread: ["C"], groupCount: null, available: null },
    { row: { ...current, uid: null, project_editable: false }, entries: [
      { ...entry, sub: b, row: current, used: current.usage },
      { ...entry, sub: a, row: old, used: old.usage },
    ], places: ["B", "A"], unread: [], groupCount: null, available: false },
  ]);
});

it("메인에 없는 계정에는, 못 읽은 서브 때문에 하나로 보이는 작성자로 다른 계정의 참여를 옮기지 않는다", () => {
  const project = (id: string, workspace_id: string) => ({ id, workspace_id });
  const table = (id: string, rows: MemberTableRow[] | null) => ({ id, table: rows && { ...subTable(id, id, 1, rows), projects: [{ ...mainTable().projects[0], ...project(`p-${id}`, id) }] }, error: rows ? "" : "offline" });
  const joinedOf = (b: MemberTableRow[] | null) => mainMembers([], [project("p-A", "A"), project("p-B", "B"), project("p-C", "C")], [
    table("A", [row("new@x", { uid: "u1" })]), table("B", b), table("C", [row("c@x", { uid: "u1", projects: { "p-C": ["creator"] } })]),
  ]).filter((member) => member.row.projects["p-C"]).map((member) => member.row.email);
  expect(joinedOf([row("new@x", { uid: "u2" })])).toEqual(["c@x"]);
  expect(joinedOf(null)).toEqual(["c@x"]);
});

it.each([["메인의 서브", true], ["보통 서브", false]] as const)("%s — 작성자가 바뀐 새 표를 받은 바로 그때 눌러도 옛 작성자로 역할을 보내지 않는다", async (_label, main) => {
  const subId = main ? "subA" : "ws1", projectId = main ? "pa" : "p1";
  if (main) { await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }); await unfold("a"); }
  else { mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } })])); serverRoles = { "p1|u_a": ["creator"] }; await mount(); }
  const answer = mocks.memberTable.getMockImplementation()!;
  let send = () => {};
  mocks.memberTable.mockImplementation(async (id?: string) => {
    const value: MemberTableData = await answer(id);
    if (id !== subId) return value;
    await new Promise<void>((resolve) => { send = resolve; });
    return { ...value, rows: value.rows.map((item) => ({ ...item, uid: "u_new" })) };
  });
  await act(async () => { root.render(<MemberTable workspaceId={main ? "main" : "ws1"} reloadSignal={1} />); }); await settle();
  const chip = () => main ? roleButton("a", "A편", "PM") : [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((item) => item.textContent === "PM")!;
  await act(async () => { send(); for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); chip().click(); }); await settle();
  expect(mocks.projectMembers).toHaveBeenCalledWith(projectId);
  expect(mocks.setProjectRoles.mock.calls.filter((call) => call[1] === "u_a")).toEqual([]);
});

it("작성자가 충돌해 잠긴 서브 줄이라도, 같은 작성자의 다른 계정까지 그 줄의 새 참여로 센다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { project_editable: false, project_lock: "uid_conflict", projects: { pa: ["creator"] } })]) },
    [row("a@x"), row("a2@x", { uid: "u_a" })]);
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여2명");
});

// 보통 서브 표와 메인의 펼친 칸이 같은 규칙 — 저장을 건 칸은 그 뒤에 새로 읽을 때까지 값을 보이지 않고, 저장 중에는 모든 역할 단추를 잠근다
const roleScreens = [["서브", "ws1"], ["메인", "main"]] as const;
const roleScreen = async (workspaceId: string, roles: () => string[], read: () => Promise<void> = async () => {}) => {
  mocks.memberTable.mockImplementation(async (id?: string) => {
    const now = roles(); // 조회가 떠난 때의 서버 값
    await read();
    const person = [row("a@x", { projects: { p1: now } }), row("z@x")];
    if (id === "ws1") return table(1, person);
    const sub = subTable("subA", "A", 1, person);
    if (id === "subA") return { ...sub, projects: sub.projects.map((project) => ({ ...project, workspace_id: "subA", workspace_name: "A" })) };
    const main = mainTable();
    return { ...main, console_subs: ["subA"], rows: person, projects: [{ ...main.projects[0], workspace_id: "subA", workspace_name: "A" }] };
  });
  serverRoles["p1|u_a"] = roles();
  await mount(workspaceId); await settle();
  if (workspaceId === "main") { await unfold("a"); await unfold("z"); }
  const chips = (name: string) => [...(workspaceId === "main" ? host.querySelector(`table[aria-label="${name} 서브별 참여"]`)!
    : [...host.querySelectorAll('table[aria-label="멤버 관리"] tbody tr')].find((tr) => tr.textContent!.includes(`${name}@x`))!).querySelectorAll<HTMLButtonElement>("button.mtable-chip")];
  const button = (role: string) => chips("a").find((item) => item.textContent === role)!;
  const cell = () => (workspaceId === "main" ? host.querySelector('table[aria-label="a 서브별 참여"] .mtable-proj') : host.querySelector('table[aria-label="멤버 관리"] tbody tr .mtable-project-role-cell'))!.textContent;
  return {
    button, chips, cell,
    press: async (role: string) => { await act(async () => { button(role).click(); }); await settle(); },
    reload: async (signal: number) => { await act(async () => { root.render(<MemberTable workspaceId={workspaceId} reloadSignal={signal} />); }); await settle(); },
  };
};

it.each(roleScreens)("%s — 역할을 저장하는 동안 모든 역할 단추와 멤버 추가를 잠그고, 다시 읽은 뒤 풀어 다음 역할이 앞의 것을 지우지 않는다", async (_label, workspaceId) => {
  let release = () => {}, now = ["creator"];
  mocks.setProjectRoles.mockImplementationOnce((...args: Parameters<typeof storeRoles>) => new Promise<never[]>((resolve) => { release = () => { void storeRoles(...args); now = args[2]; resolve([]); }; }));
  const screen = await roleScreen(workspaceId, () => now);
  const add = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 멤버 추가")!;
  await act(async () => { screen.button("Supervisor").click(); screen.button("PM").click(); }); await settle(); // 한 번에 두 번 눌러도 하나만
  const locked = () => {
    expect(screen.cell()).toContain("저장 중");
    expect(screen.chips("a")).toHaveLength(0);
    expect(screen.chips("z").length).toBeGreaterThan(0);
    expect(screen.chips("z").every((chip) => chip.disabled && chip.title.includes("저장 중"))).toBe(true);
    expect(add().disabled).toBe(true);
  };
  locked();
  await screen.reload(1); // 저장 중에 돌아온 조회는 옛 역할이다 — 풀지 않는다
  locked();
  expect(mocks.setProjectRoles).toHaveBeenCalledTimes(1);
  await act(async () => { release(); }); await settle();
  expect(screen.button("Supervisor").getAttribute("aria-pressed")).toBe("true");
  expect(add().disabled).toBe(false);
  await screen.press("PM");
  expect(serverRoles["p1|u_a"]).toEqual(["creator", "supervisor", "project_manager"]);
});

it("메인은 저장한 서브까지 다시 읽어야 역할 단추를 푼다", async () => {
  const subs = { subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, [row("b@x")]) };
  await reviewMain(subs, [row("a@x"), row("b@x")]);
  await unfold("a"); await unfold("b");
  const answer = mocks.memberTable.getMockImplementation()!;
  let finish = () => {};
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? new Promise((resolve) => { finish = () => resolve(answer(id)); }) : answer(id)));
  await act(async () => { roleButton("a", "A편", "PM").click(); }); await settle();
  expect(serverRoles["pa|u_a"]).toEqual(["project_manager"]);
  expect(roleButton("b", "B편", "PM").disabled).toBe(true);
  subs.subA.rows = [row("a@x", { projects: { pa: ["project_manager"] } })];
  await act(async () => { finish(); }); await settle();
  expect(roleButton("b", "B편", "PM").disabled).toBe(false);
  expect(roleButton("a", "A편", "PM").getAttribute("aria-pressed")).toBe("true");
});

it("확인하지 못한 역할 칸은 다른 저장이 걸린 동안에도 확인 안 됨이다 — 옛 역할로 세지 않는다", async () => {
  let offline = false;
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x", { projects: { p1: ["creator"] } }), row("b@x")]); });
  serverRoles = { "p1|u_a": ["creator"] };
  mocks.removeProjectMember.mockImplementationOnce(async () => { offline = true; });
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await mount();
  const line = (index: number) => host.querySelectorAll('table[aria-label="멤버 관리"] > tbody > tr')[index];
  await act(async () => { [...line(0).querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find((chip) => chip.textContent === "Creator")!.click(); }); await settle();
  mocks.saveCreditPlan.mockReturnValueOnce(new Promise(() => {}));
  const select = line(1).querySelector<HTMLSelectElement>("select")!;
  await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(line(1).querySelector<HTMLButtonElement>("button.mtable-chip")!.disabled).toBe(true);
  expect(line(0).querySelector(".mtable-project-role-cell")!.textContent).toBe("확인 안 됨");
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toContain("프로젝트 참여확인 안 됨");
});

it.each(roleScreens.flatMap((screen) => (["changed", "unreadable"] as const).flatMap((kind) => [[...screen, kind, "Supervisor"], [...screen, kind, "Creator"]] as const)))("%s(%s) — 보내기 직전 서버 역할이 %s 이면 저장도 제거도 보내지 않고 새로 읽는다(%s)", async (_label, workspaceId, kind, role) => {
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true); // Creator 를 끄면 마지막 역할이라 제거다
  let now = ["creator"];
  const screen = await roleScreen(workspaceId, () => now);
  if (kind === "changed") serverRoles["p1|u_a"] = now = ["creator", "project_manager"];
  else mocks.projectMembers.mockRejectedValueOnce(new Error("offline"));
  const reads = mocks.memberTable.mock.calls.length;
  await screen.press(role);
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  expect(mocks.removeProjectMember).not.toHaveBeenCalled();
  expect(host.querySelector(".mtable-notice.bad")).toBeTruthy();
  expect(mocks.memberTable.mock.calls.length).toBeGreaterThan(reads);
  expect(screen.button("PM").getAttribute("aria-pressed")).toBe(String(kind === "changed"));
});

it("메인 직속 프로젝트의 역할을 저장해도 서브까지 다시 읽은 뒤에 푼다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  const answer = mocks.memberTable.getMockImplementation()!;
  let finish = () => {}, slow = false;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    if (id === "subA" && slow) await new Promise<void>((resolve) => { finish = resolve; });
    const main = await answer(id);
    return id === "subA" ? main : { ...main, projects: [...main.projects, { ...main.projects[0], id: "pm", name: "메인편", workspace_id: "main", workspace_name: "MAIN" }] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("a");
  slow = true;
  await act(async () => { roleButton("a", "메인편", "Creator").click(); }); await settle();
  expect(serverRoles["pm|u_a"]).toEqual(["creator"]);
  expect(roleButton("a", "A편", "PM").disabled).toBe(true);
  await act(async () => { finish(); }); await settle();
  expect(roleButton("a", "A편", "PM").disabled).toBe(false);
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={2} />); }); await settle();
  expect(roleButton("a", "A편", "PM").disabled).toBe(false); // 저장이 없던 보통 새로 고침은 잠그지 않는다
});

it("다른 저장(그룹 배정)이 걸려 있는 동안에도 역할 단추를 잠근다", async () => {
  let finish: (value: CreditPlanSettings) => void = () => {};
  mocks.memberTable.mockResolvedValue(table(3, [row("b@x")]));
  mocks.saveCreditPlan.mockReturnValueOnce(new Promise<CreditPlanSettings>((resolve) => { finish = resolve; }));
  await mount();
  const chip = () => host.querySelector<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')!;
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody select')!;
  await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(chip().disabled).toBe(true);
  await act(async () => { finish(credit(4)); }); await settle();
  expect(chip().disabled).toBe(false);
});

it.each(roleScreens.flatMap((screen) => [[...screen, "실패", false], [...screen, "성공", true]] as const))("%s — 다시 읽지 못하면 그 칸은 확인 안 됨으로 잠그고, 읽으면 서버 값으로 푼다(%s=화면, 저장은 %s)", async (_label, workspaceId, _kind, applied) => {
  let offline = false;
  const screen = await roleScreen(workspaceId, () => serverRoles["p1|u_a"] ?? ["creator"], async () => { if (offline) throw new Error("offline"); });
  mocks.setProjectRoles.mockImplementationOnce(async (...args: Parameters<typeof storeRoles>) => { offline = true; if (applied) return storeRoles(...args); throw new Error("save failed"); });
  await screen.press("Supervisor");
  if (workspaceId === "ws1") expect(screen.cell()).toContain("확인 안 됨"); // 메인은 서브도 못 읽어 펼친 줄이 통째로 "확인하지 못했습니다"
  expect(screen.chips("a")).toHaveLength(0);
  const total = () => host.querySelector('[aria-label="멤버 요약"]')!.textContent;
  expect(total()).toContain("프로젝트 참여확인 안 됨");
  await pickOption("프로젝트 참여 필터", "p1"); // 옛 역할로 걸러 보이지도, 결과가 없다고 하지도 않는다
  const listed = () => host.querySelector('table[aria-label="멤버 관리"] > tbody')!.textContent!;
  expect(listed()).not.toContain("a@x");
  expect(listed()).toContain("확인 안 됨");
  expect(listed()).not.toContain("검색 결과가 없습니다");
  await pickOption("프로젝트 참여 필터", "");
  offline = false;
  await screen.reload(1);
  expect(screen.button("Supervisor").getAttribute("aria-pressed")).toBe(String(applied));
  expect(total()).toContain("프로젝트 참여1명");
});

const openMemberAdd = async () => {
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ 멤버 추가")!.click(); });
  await settle();
};
const submitMemberAdd = async () => { await act(async () => { host.querySelector<HTMLButtonElement>("button.mtable-add")!.click(); }); await settle(); };

it("추가 창을 연 사이 표에서 역할을 준 계정은 '멤버 추가'가 덮어쓰지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await mount(); await openMemberAdd();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((item) => item.textContent === "PM")!.click(); });
  await submitMemberAdd();
  expect(serverRoles).toEqual({ "p1|u_a": ["project_manager"] });
  expect(host.querySelector('tr[aria-label="프로젝트 멤버 추가"] [role="alert"]')!.textContent).toContain("이미");
});

it("고른 계정이 새로 읽은 표에서 이미 참여 중이면 '멤버 추가'를 잠근다 — 보이지 않는 선택으로 보내지 않는다", async () => {
  mocks.members.mockResolvedValue(["a", "b"].map((name) => ({ uid: `u_${name}`, name, email: `${name}@x`, status: "approved", global_roles: ["member"], is_mine: false, count: 0 })));
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x"), row("b@x")]));
  await mount(); await openMemberAdd();
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } }), row("b@x")]));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="추가할 가입 계정"]')!.textContent).not.toContain("a@x");
  expect(host.querySelector<HTMLButtonElement>("button.mtable-add")!.disabled).toBe(true);
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("추가 창을 연 뒤 역할 권한이 없어지면 '멤버 추가'를 잠근다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  const first = table(1, [row("a@x")]);
  mocks.memberTable.mockResolvedValue(first);
  await mount(); await openMemberAdd();
  mocks.memberTable.mockResolvedValue({ ...first, caps: { ...first.caps, project_roles: false } });
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.querySelector<HTMLButtonElement>("button.mtable-add")!.disabled).toBe(true);
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("저장에 실패한 그룹 배정은 크레딧 권한이 없어진 뒤 '다시 저장'으로도 보내지 않는다", async () => {
  const first = table(1, [row("a@x")]);
  mocks.memberTable.mockResolvedValue(first);
  mocks.saveCreditPlan.mockRejectedValueOnce(new Error("offline"));
  await mount();
  mocks.memberTable.mockResolvedValue({ ...first, caps: { ...first.caps, credit: false } });
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] > tbody select')!;
  await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent!.includes("다시 저장"))!.click(); }); await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("크레딧을 바꿀 권한이 없어");
});

it("그룹 배정 저장과 다시 읽기가 모두 실패하면 저장되지 않은 배정을 합계·필터에 넣지 않는다", async () => {
  let offline = false;
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x")]); });
  mocks.saveCreditPlan.mockImplementationOnce(async () => { offline = true; throw new Error("offline"); });
  await mount();
  const select = () => host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] > tbody select')!;
  const before = select().value;
  await act(async () => { select().value = "g2"; select().dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(select().value).toBe(before);
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toContain("그룹 배정0명");
  expect(host.textContent).toContain("다시 저장"); // 고른 값은 다시 저장할 수 있게 남는다
});

it.each([["저장에 실패하고", true, "저장하지 못했습니다"], ["저장은 되고", false, "저장했지만"]] as const)("역할 — %s 다시 읽지 못하면 두 가지를 함께 알리고, 남지 않은 입력을 유지했다고 하지 않는다", async (_label, fails, text) => {
  let offline = false;
  serverRoles = { "p1|u_a": ["creator"] };
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x", { projects: { p1: ["creator"] } })]); });
  await mount();
  if (fails) mocks.projectMembers.mockImplementationOnce(async () => { offline = true; throw new Error("offline"); });
  else mocks.setProjectRoles.mockImplementationOnce(async () => { offline = true; });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((chip) => chip.textContent === "PM")!.click(); }); await settle();
  const notice = host.querySelector("span.mtable-notice.bad")!.textContent;
  expect(notice).toContain(text);
  expect(notice).toContain("다시 읽지");
  expect(notice).not.toContain("입력은 유지");
});

it("저장 중에 온 옛 조회는 버린다 — 저장한 뒤 다시 읽지 못해도 옛 그룹으로 돌아가지 않는다", async () => {
  let offline = false;
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x")]); });
  await mount();
  let finish = () => {};
  mocks.saveCreditPlan.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { finish = resolve; }); offline = true; return { ...credit(2), members: [{ email: "a@x", name: "a", workspace_role: "member", is_available: true, group_id: "g2" }] }; });
  const select = () => host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] > tbody select')!;
  await act(async () => { select().value = "g2"; select().dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle(); // 저장 전 값이 먼저 온다
  expect(select().value).toBe("g2");
  await act(async () => { finish(); }); await settle();
  expect(select().value).toBe("g2");
  expect(host.querySelector('[aria-label="멤버 요약"]')!.textContent).toContain("그룹 배정1명");
});

it("다시 읽을 때 볼 권한이 없어졌으면 앞서 읽은 이메일·크레딧을 화면에서 지운다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await mount();
  expect(host.textContent).toContain("a@x");
  mocks.memberTable.mockRejectedValue(new HttpError(403, "forbidden"));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.textContent).not.toContain("a@x");
  expect(host.textContent).toContain("관리 표를 볼 권한이 없습니다");
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={2} />); }); await settle();
  expect(host.textContent).toContain("a@x");
});

it("다시 읽을 때 로그인이 만료됐으면(토큰이 먼저 지워진다) 앞서 읽은 이메일·크레딧을 화면에서 지운다", async () => {
  setAuthToken("mine");
  try {
    mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
    await mount();
    expect(host.textContent).toContain("a@x");
    mocks.memberTable.mockImplementation(async () => { setAuthToken(null); throw new HttpError(401, "expired"); });
    await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
    expect(host.textContent).not.toContain("a@x");
    expect(host.textContent).toContain("다시 로그인");
  } finally { setAuthToken(null); }
});

it("메인 — 서브를 다시 읽다 로그인이 만료돼도 앞서 읽은 이메일·역할을 화면에서 지운다", async () => {
  setAuthToken("mine");
  try {
    await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] } })]) });
    expect(host.textContent).toContain("a@x");
    const answer = mocks.memberTable.getMockImplementation()!;
    mocks.memberTable.mockImplementation(async (id?: string) => {
      if (id !== "subA") return answer(id);
      setAuthToken(null); throw new HttpError(401, "expired");
    });
    await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
    expect(host.textContent).not.toContain("a@x");
    expect(host.textContent).toContain("다시 로그인");
  } finally { setAuthToken(null); }
});

it("메인 — 서브를 읽다 볼 권한이 없어졌으면 앞서 읽은 이메일·역할을 화면에서 지운다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] } })]) });
  expect(host.textContent).toContain("a@x");
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation(async (id?: string) => { if (id === "subA") throw new HttpError(403, "forbidden"); return answer(id); });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(host.textContent).not.toContain("a@x");
  expect(host.textContent).toContain("볼 권한이 없습니다");
});

it("표를 읽은 뒤 계정이 바뀌고 다시 읽지 못했으면, 바뀐 뒤에 누른 역할도 보내지 않는다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } })]));
  serverRoles = { "p1|u_a": ["creator"] };
  await mount();
  try {
    setAuthToken("other");
    mocks.memberTable.mockRejectedValue(new Error("offline"));
    await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((chip) => chip.textContent === "PM")!.click(); }); await settle();
    expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  } finally { setAuthToken(null); }
});

it("저장한 뒤 다시 읽지 못하면 인원·합계가 마지막으로 읽은 값이라고 계속 알리고, 다시 읽으면 거둔다", async () => {
  let offline = false;
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x")]); });
  mocks.saveCreditPlan.mockImplementationOnce(async () => { offline = true; return credit(2); });
  await mount();
  expect(host.textContent).not.toContain("마지막으로 읽은 값");
  const select = host.querySelector<HTMLSelectElement>('table[aria-label="멤버 관리"] > tbody select')!;
  await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); }); await settle();
  expect(host.textContent).toContain("마지막으로 읽은 값");
  offline = false;
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "다시 읽기")!.click(); }); await settle();
  expect(host.textContent).not.toContain("마지막으로 읽은 값");
});

it("저장 뒤 다시 읽기가 겹쳐도 마지막 조회가 끝나야 역할 단추를 푼다", async () => {
  serverRoles = { "p1|u_a": ["creator"] };
  const waits: (() => void)[] = [];
  let slow = false;
  mocks.memberTable.mockImplementation(async () => { if (slow) await new Promise<void>((resolve) => { waits.push(resolve); }); return table(1, [row("a@x", { projects: { p1: serverRoles["p1|u_a"] } })]); });
  await mount();
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((chip) => chip.textContent === label);
  const adder = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent!.includes("멤버 추가"))!;
  slow = true;
  await act(async () => { button("PM")!.click(); }); await settle();
  expect(waits).toHaveLength(1);
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(waits).toHaveLength(2);
  await act(async () => { waits[0](); }); await settle();
  expect(adder().disabled).toBe(true);
  await act(async () => { waits[1](); }); await settle();
  expect(adder().disabled).toBe(false);
  expect(button("PM")!.getAttribute("aria-pressed")).toBe("true");
});

it("고른 프로젝트가 새로 읽은 표에서 빠지면 '멤버 추가'를 잠근다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  const first = table(1, [row("a@x")]);
  mocks.memberTable.mockResolvedValue(first);
  await mount(); await openMemberAdd();
  mocks.memberTable.mockResolvedValue({ ...first, projects: [{ ...first.projects[0], id: "p9", name: "다른편" }] });
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.querySelector<HTMLButtonElement>("button.mtable-add")!.disabled).toBe(true);
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it.each([
  ["서브의 작성자가 충돌로 잠겼으면", [row("a@x", { uid: "u_b", project_editable: false, project_lock: "uid_conflict" })]],
  ["서브가 다른 작성자를 보고했으면", [row("a@x", { uid: "u_b" })]],
  ["그 서브를 못 읽었으면", null],
] as const)("메인의 '멤버 추가' — %s 그 서브의 프로젝트에 넣지 않는다", async (_label, rows) => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: rows && subTable("subA", "A", 1, [...rows]) });
  await openMemberAdd();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="추가할 가입 계정"]')!.textContent).toBe(rows ? "추가할 계정 없음" : "확인 안 됨");
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it.each([
  ["메인·서브 명단에서 사라진", [], []],
  ["메인 명단에서 사라지고 서브에만 남은", [], [row("a@x", { status: null })]],
  ["승인이 풀린", [row("a@x", { status: "pending" })], [row("a@x", { status: "pending" })]],
] as const)("메인에서 추가 창을 연 뒤 %s 계정은 추가하지 않는다", async (_label, mainRows, subRows) => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, []) }, [row("a@x")]);
  await openMemberAdd();
  await reviewMain({ subA: subTable("subA", "A", 1, [...subRows]) }, [...mainRows]);
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={9} />); }); await settle();
  expect(host.querySelector<HTMLButtonElement>("button.mtable-add")!.disabled).toBe(true);
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("추가 창을 연 뒤 같은 이메일의 작성자가 바뀐 표를 읽으면 옛 작성자로 추가하지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  await mount(); await openMemberAdd();
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { uid: "u_new" })]));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.querySelector<HTMLButtonElement>("button.mtable-add")!.disabled).toBe(true);
  await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("확인 안 된 역할 칸은 '멤버 추가'로도 저장하지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  let offline = false;
  mocks.memberTable.mockImplementation(async () => { if (offline) throw new Error("offline"); return table(1, [row("a@x")]); });
  mocks.setProjectRoles.mockImplementationOnce(async () => { offline = true; throw new Error("save failed"); });
  await mount();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="멤버 관리"] button.mtable-chip')].find((chip) => chip.textContent === "PM")!.click(); }); await settle();
  await openMemberAdd();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="추가할 가입 계정"]')!.textContent).not.toContain("a@x");
  await submitMemberAdd();
  expect(mocks.setProjectRoles).toHaveBeenCalledTimes(1);
});

it("확인 안 된 역할은 그 프로젝트가 속한 서브의 작성자로만 가린다 — 다른 서브에서 같은 작성자를 쓰는 사람은 필터에 남는다", async () => {
  await reviewMain({
    subA: subTable("subA", "A", 1, [row("a@x", { uid: "X" }), row("b@x", { uid: "Y", projects: { pa: ["creator"] } })]),
    subB: subTable("subB", "B", 1, [row("b@x", { uid: "X" })]),
  }, [row("a@x", { uid: "X" }), row("b@x", { uid: "Y" })]);
  const answer = mocks.memberTable.getMockImplementation()!;
  let saved = false;
  mocks.memberTable.mockImplementation((id?: string) => (saved && id === "main" ? Promise.reject(new Error("offline")) : answer(id)));
  mocks.setProjectRoles.mockImplementation(async (...args: Parameters<typeof storeRoles>) => { saved = true; return storeRoles(...args); });
  await unfold("a");
  await act(async () => { roleButton("a", "A편", "PM").click(); }); await settle();
  await pickOption("프로젝트 참여 필터", "pa");
  const list = host.querySelector('table[aria-label="멤버 관리"] > tbody')!.textContent;
  expect(list).toContain("b@x");
  expect(list).not.toContain("a@x");
});

it("서브 프로젝트에 추가한 뒤 다시 읽지 못하면 그 서브로 걸러도 0명·없음이라고 하지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, []) }, [row("a@x")]);
  const answer = mocks.memberTable.getMockImplementation()!;
  let saved = false;
  mocks.memberTable.mockImplementation((id?: string) => (saved && id === "main" ? Promise.reject(new Error("offline")) : answer(id)));
  mocks.setProjectRoles.mockImplementation(async (...args: Parameters<typeof storeRoles>) => { saved = true; return storeRoles(...args); });
  await openMemberAdd(); await submitMemberAdd(); await settle();
  expect(mocks.setProjectRoles).toHaveBeenCalledTimes(1);
  const list = () => host.querySelector('table[aria-label="멤버 관리"] > tbody')!;
  expect(list().querySelector("td.ro .mtable-chips")!.textContent).toBe("확인 안 됨");
  await unfold("a");
  expect(host.querySelector('table[aria-label="a 서브별 참여"]')!.textContent).toContain("참여한 서브를 확인하지 못했습니다");
  await pickOption("서브 필터", "subA");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("확인 안 됨");
  expect(list().textContent).toContain("확인 안 됨");
  expect(list().textContent).not.toContain("검색 결과가 없습니다");
});

it.each([["프로젝트 참여 필터", "p1"], ["그룹 필터", "g1"]])("%s — 고른 것이 새로 읽은 표에서 빠지면 필터를 푼다(화면은 전체인데 사람이 빠지지 않는다)", async (label, value) => {
  const first = table(1, [row("a@x", { group_id: "g1", projects: { p1: ["creator"] } }), row("b@x")]);
  mocks.memberTable.mockResolvedValue(first);
  await mount(); await pickOption(label, value);
  const list = () => host.querySelector('table[aria-label="멤버 관리"] > tbody')!.textContent;
  expect(list()).not.toContain("b@x");
  const next = table(1, [row("a@x"), row("b@x")]);
  next.projects = next.projects.map((project) => ({ ...project, id: "p9", name: "다른편" }));
  next.groups = next.groups.filter((group) => group.id !== "g1");
  if (next.credit) next.credit = { ...next.credit, groups: next.credit.groups.filter((group) => group.id !== "g1") };
  mocks.memberTable.mockResolvedValue(next);
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!.value).toBe("");
  expect(list()).toContain("a@x");
  expect(list()).toContain("b@x");
});

it("다른 서브에서 확인된 사람도 새로 읽지 못한 서브가 생기면 힉스필드 확인으로 적지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, []), subB: subTable("subB", "B", 1, [row("a@x", { is_available: true })]) }, [row("a@x")]);
  expect(summaryOf("멤버 요약")).toContain("힉스필드 확인1명");
  const answer = mocks.memberTable.getMockImplementation()!;
  let saved = false;
  mocks.memberTable.mockImplementation((id?: string) => (saved && id === "main" ? Promise.reject(new Error("offline")) : answer(id)));
  mocks.setProjectRoles.mockImplementation(async (...args: Parameters<typeof storeRoles>) => { saved = true; return storeRoles(...args); });
  await openMemberAdd(); await submitMemberAdd(); await settle();
  expect(mocks.setProjectRoles).toHaveBeenCalledTimes(1);
  expect(summaryOf("멤버 요약")).toContain("힉스필드 확인확인 안 됨");
});

it("못 읽은 서브로 거르면 메인 줄의 참여만 보고 사람을 세지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("b@x")]), subB: null }, [row("a@x", { projects: { pb: ["creator"] } }), row("b@x")]);
  await pickOption("서브 필터", "subB");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("확인 안 됨");
  const list = host.querySelector('table[aria-label="멤버 관리"] > tbody')!.textContent;
  expect(list).not.toContain("a@x");
  expect(list).toContain("확인 안 됨");
});

it("참여자를 확인하는 사이 로그인 계정이 바뀌면 역할을 보내지 않고, 줄 서 있던 다른 저장도 보내지 않는다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } }), row("b@x")]));
  serverRoles = { "p1|u_a": ["creator"] };
  await mount();
  let answer = (_: unknown) => {};
  mocks.projectMembers.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const line = (index: number) => host.querySelectorAll('table[aria-label="멤버 관리"] > tbody > tr')[index];
  try {
    await act(async () => { [...line(0).querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find((chip) => chip.textContent === "PM")!.click(); });
    const select = line(1).querySelector<HTMLSelectElement>("select")!;
    await act(async () => { select.value = "g2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { setAuthToken("other"); answer([{ uid: "u_a", name: "a", roles: ["creator"] }]); }); await settle();
    expect(mocks.setProjectRoles).not.toHaveBeenCalled();
    expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
    expect(host.textContent).toContain("연결이나 계정이 바뀌어");
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent!.includes("다시 저장"))!.click(); }); await settle();
    expect(mocks.saveCreditPlan).not.toHaveBeenCalled(); // 앞 계정에서 고른 값은 다시 저장으로도 보내지 않는다
    expect([...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent!.includes("다시 저장"))!.disabled).toBe(false); // 크레딧 편집이 잠긴 채 남지 않는다
  } finally { setAuthToken(null); }
});

it("메인 목록이 오래됐어도 '멤버 추가'는 보내기 직전 서버의 참여자를 보고, 이미 참여 중이면 역할을 덮어쓰지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  serverRoles = { "pa|u_a": ["supervisor"] }; // 표를 읽은 뒤 다른 사람이 역할을 줬다
  const reads = mocks.memberTable.mock.calls.length;
  await openMemberAdd();
  await submitMemberAdd();
  expect(serverRoles).toEqual({ "pa|u_a": ["supervisor"] });
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  expect(mocks.projectMembers).toHaveBeenCalledWith("pa");
  expect(host.querySelector('tr[aria-label="프로젝트 멤버 추가"] [role="alert"]')!.textContent).toContain("이미 이 프로젝트에 참여한 계정");
  expect(mocks.memberTable.mock.calls.length).toBeGreaterThan(reads); // 알린 뒤 표를 새로 읽는다
});

it("메인을 읽은 바로 뒤 프로젝트에서 빠진 계정은 새 서브 표를 따라 다시 추가할 수 있다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }, [row("a@x", { projects: { pa: ["creator"] } })]);
  await openMemberAdd(); await submitMemberAdd();
  expect(serverRoles["pa|u_a"]?.length).toBeGreaterThan(0);
});

it("메인을 읽은 바로 뒤 가입 승인이 풀린 계정은 새 서브 표를 따라 추가하지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { status: "pending" })]) }, [row("a@x")]);
  await openMemberAdd(); await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
});

it("추가 창을 연 뒤 계정이 바뀌면 추가를 보내지 않고, 창을 저장 중으로 잠가 두지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_a", name: "a", email: "a@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  await openMemberAdd();
  try {
    setAuthToken("other");
    mocks.memberTable.mockRejectedValue(new Error("offline"));
    await submitMemberAdd();
    expect(mocks.setProjectRoles).not.toHaveBeenCalled();
    const cancel = [...host.querySelectorAll<HTMLButtonElement>('tr[aria-label="프로젝트 멤버 추가"] button')].find((button) => button.textContent === "취소")!;
    expect(cancel.disabled).toBe(false);
  } finally { setAuthToken(null); }
});

it("메인에만 있는 계정을 추가한 뒤 메인 다시 읽기가 실패하면, 서브를 새로 읽었어도 참여를 옛 메인 줄로 세지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_b", name: "b", email: "b@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }, [row("a@x"), row("b@x")]);
  const answer = mocks.memberTable.getMockImplementation()!;
  let saved = false;
  mocks.memberTable.mockImplementation(async (id?: string) => { if (saved && id !== "subA") throw new Error("offline"); return answer(id); });
  mocks.setProjectRoles.mockImplementation(async (...args: Parameters<typeof storeRoles>) => { saved = true; return storeRoles(...args); });
  await openMemberAdd(); await submitMemberAdd();
  expect(serverRoles["pa|u_b"]?.length).toBeGreaterThan(0);
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여확인 안 됨");
  await openSheet("프로젝트"); await settle();
  await openSheet("멤버"); await settle();
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여확인 안 됨");
  await pickOption("프로젝트 참여 필터", "pa");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("확인 안 됨");
});

it("서브 목록에 없는 워크스페이스의 프로젝트는 메인 줄의 작성자로 역할을 저장하지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }, [row("a@x", { projects: { pb: ["creator"] } })]);
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation(async (id?: string) => { // pb 는 목록에 없는 subB 의 것
    const main = await answer(id);
    return id === "subA" ? main : withB(main, ["subA"]);
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("a");
  const line = [...host.querySelectorAll('table[aria-label="a 서브별 참여"] > tbody > tr')].find((tr) => tr.children[0].textContent === "B")!;
  expect(line.querySelector("button")).toBeNull();
  expect(line.textContent).toContain("바꿀 수 없습니다");
  expect(line.children[1].textContent).toBe("확인 안 됨"); // 읽은 적 없는 곳을 그룹 없음이라 하지 않는다
  await pickOption("그룹 필터", [...host.querySelectorAll<HTMLOptionElement>('[aria-label="그룹 필터"] option')].find((option) => option.textContent === "그룹 없음")!.value);
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("확인 안 됨");
});

it("다시 읽다가 한 서브가 실패하면, 다른 서브가 늦어도 실패한 서브의 옛 역할 단추를 남기지 않는다", async () => {
  const subs = { subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, [row("b@x")]) };
  await reviewMain(subs, [row("a@x"), row("b@x")]);
  await unfold("a");
  expect(roleButton("a", "A편", "PM")).toBeTruthy();
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? Promise.reject(new Error("offline")) : id === "subB" ? new Promise(() => {}) : answer(id)));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(host.querySelector('table[aria-label="a 서브별 참여"] button.mtable-chip')).toBeNull();
  expect(host.querySelector('table[aria-label="크레딧 그룹 현황"]')!.textContent).toContain("불러오지 못했습니다 (offline)");
});

it("처음 읽을 때도 실패한 서브는 다른 서브를 기다리지 않고 못 읽음으로 적는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, []), subB: subTable("subB", "B", 1, []) });
  const answer = mocks.memberTable.getMockImplementation()!;
  await act(async () => { root.unmount(); }); root = createRoot(host);
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? Promise.reject(new Error("offline")) : id === "subB" ? new Promise(() => {}) : answer(id)));
  await mount("main"); await settle();
  expect([...host.querySelectorAll('table[aria-label="크레딧 그룹 현황"] > tbody > tr')].map((tr) => tr.textContent)).toEqual(["A불러오지 못했습니다 (offline)", "B불러오는 중"]);
});

it("다시 읽다 실패한 서브는 느린 서브를 기다리지 않고 옛 역할 단추를 없애고, 느린 서브의 역할은 그동안 보내지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, [row("b@x")]) }, [row("a@x"), row("b@x")]);
  await unfold("a"); await unfold("b");
  const answer = mocks.memberTable.getMockImplementation()!;
  let lateB = () => {};
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? Promise.reject(new Error("offline"))
    : id === "subB" ? new Promise((resolve) => { lateB = () => resolve(answer(id)); }) : answer(id)));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(host.querySelector('table[aria-label="a 서브별 참여"] button.mtable-chip')).toBeNull();
  await act(async () => { roleButton("b", "B편", "PM").click(); }); await settle();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  await act(async () => { lateB(); }); await settle();
  await act(async () => { roleButton("b", "B편", "PM").click(); }); await settle();
  expect(serverRoles["pb|u_b"]).toEqual(["project_manager"]);
});

it("저장 때문에 버린 서브 조회는, 저장 뒤 메인을 다시 읽지 못해도 새로 읽는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  await openSheet("프로젝트"); await settle();
  const answer = mocks.memberTable.getMockImplementation()!;
  let finish = () => {}, saved = false;
  mocks.memberTable.mockImplementation((id?: string) => (saved && id === "main" ? Promise.reject(new Error("offline")) : answer(id)));
  mocks.setPlanning.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { finish = resolve; }); saved = true; return {}; });
  await pickOption("A편 상태", "hold"); await settle();
  expect(mocks.setPlanning).toHaveBeenCalledTimes(1);
  await openSheet("멤버"); await settle(); // 저장 중에 떠난 서브 조회는 버린다
  expect(summaryOf("그룹 요약")).toContain("불러오는 중");
  await act(async () => { finish(); }); await settle();
  expect(summaryOf("그룹 요약")).not.toContain("불러오는 중");
});

it("프로젝트를 다른 서브로 옮긴 직후, 새 서브를 못 읽었으면 옛 서브의 참여를 세지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] } })]), subB: subTable("subB", "B", 1, [row("a@x")]) });
  const joined = () => host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children[6]!.textContent;
  expect(joined()).toBe("1개");
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? new Promise(() => {}) : id === "subB" ? Promise.reject(new Error("offline"))
    : answer(id).then((main: MemberTableData) => ({ ...main, projects: main.projects.map((project) => ({ ...project, workspace_id: "subB", workspace_name: "B" })) }))));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(joined()).toBe("확인 안 됨");
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여확인 안 됨");
});

it("프로젝트를 메인으로 옮긴 직후, 메인 명단에 없는 계정에 옛 서브의 작성자로 역할을 저장하지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x"), row("only@x", { projects: { pa: ["creator"] } })]) });
  serverRoles = { "pa|u_only": ["creator"] };
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? new Promise(() => {})
    : answer(id).then((main: MemberTableData) => ({ ...main, projects: main.projects.map((project) => ({ ...project, workspace_id: "main", workspace_name: "MAIN" })) }))));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("only");
  const detail = host.querySelector('table[aria-label="only 서브별 참여"]')!;
  expect(detail.textContent).not.toContain("A편");
  expect(detail.querySelector("button.mtable-chip")).toBeNull();
  await unfold("a"); // 메인 명단에 있는 계정은 메인 줄로 고친다
  expect(roleButton("a", "A편", "PM")).toBeTruthy();
});


it("합계는 못 읽은 서브와 읽는 중인 서브를 따로 센다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, []), subB: subTable("subB", "B", 1, []), subC: subTable("subC", "C", 1, []) });
  const answer = mocks.memberTable.getMockImplementation()!;
  await act(async () => { root.unmount(); }); root = createRoot(host);
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? Promise.reject(new Error("offline")) : answer(id)));
  await mount("main"); await settle();
  expect(summaryOf("그룹 요약")).toContain("(1곳 제외)");
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? Promise.reject(new Error("offline")) : id === "subD" ? new Promise(() => {})
    : answer(id).then((table: MemberTableData) => (id === "main" ? { ...table, console_subs: ["subA", "subB", "subC", "subD"] } : table))));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(summaryOf("그룹 요약")).toContain("(1곳 제외 · 1곳 불러오는 중)");
});

it("서브 목록이 비었는데 목록 밖 서브의 프로젝트가 오면 서브 0곳이라 적지 않는다", async () => {
  await reviewMain({});
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation(async (id?: string) => { const main = await answer(id); return { ...main, projects: [{ ...mainTable().projects[0], id: "pb", name: "B편", workspace_id: "subB", workspace_name: "B" }] }; });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(summaryOf("그룹 요약")).toContain("서브1곳");
  await openSheet("크레딧 관리"); await settle();
  const counts = [...host.querySelectorAll(".mtable-table-summary > div")].map((item) => item.textContent);
  expect(counts).toContain("서브1곳");
  expect(counts).not.toContain("서브0곳");
});

it("메인에 바로 속한 프로젝트는 참여하지 않은 사람에게도 펼친 칸에서 역할을 줄 수 있다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x"), row("only@x")]) }); // only 는 메인 명단에 없다(가입 전)
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    const main = await answer(id);
    return id === "subA" ? main : { ...main, projects: [...main.projects, { ...main.projects[0], id: "pm", name: "메인편", workspace_id: "main", workspace_name: "MAIN" }] };
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("a");
  await act(async () => { roleButton("a", "메인편", "Creator").click(); }); await settle();
  expect(serverRoles["pm|u_a"]).toEqual(["creator"]);
  await unfold("only"); // 저장해도 메인 표에 나오지 않을 계정이라 메인 소속 프로젝트는 고치게 하지 않는다
  expect(host.querySelector('table[aria-label="only 서브별 참여"]')!.textContent).toContain("A편");
  expect(host.querySelector('table[aria-label="only 서브별 참여"]')!.textContent).not.toContain("메인편");
});

it.each(["멤버", "크레딧 관리"])("%s 시트 — 고른 그룹의 서브를 다시 읽지 못하면 필터를 풀어 다른 그룹 사람을 보이지 않는다", async (label) => {
  const subs: Record<string, MemberTableData | null> = {
    subA: subTable("subA", "A", 1, [row("a@x", { group_id: "subA-g" })]), subB: subTable("subB", "B", 1, [row("b@x", { group_id: "subB-g" })]),
  };
  await reviewMain(subs, [row("a@x"), row("b@x")]);
  if (label !== "멤버") { await openSheet(label); await settle(); }
  await pickOption("그룹 필터", "subB-g");
  const count = () => host.querySelector(".mtable-filter-count")!.textContent;
  expect(count()).toBe("1명");
  subs.subB = null;
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  expect(count()).toBe("확인 안 됨");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="그룹 필터"]')!;
  expect([select.value, select.selectedOptions[0].textContent]).toEqual(["subB-g", "못 읽은 서브의 그룹"]);
});

it("메인 줄에 작성자가 없어도 서브에서 역할을 줄 수 있는 계정은 '연결 전'이라 하지 않는다", async () => {
  const joined = () => host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children[6]!.textContent;
  const locked = { uid: null, project_editable: false, project_lock: "unlinked" as const };
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) }, [row("a@x", locked)]);
  expect(joined()).toBe("없음");
  await act(async () => { root.unmount(); }); root = createRoot(host);
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", locked)]) }, [row("a@x", locked)]);
  expect(joined()).toBe("연결 전");
});

it("'멤버 추가'는 지금 참여자를 읽지 못하면 보내지 않는다", async () => {
  mocks.members.mockResolvedValue([{ uid: "u_new", name: "새 멤버", email: "new@x", status: "approved", global_roles: ["member"], is_mine: false, count: 0 }]);
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x")]));
  mocks.projectMembers.mockRejectedValue(new Error("offline"));
  await mount(); await openMemberAdd(); await submitMemberAdd();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  expect(host.querySelector('tr[aria-label="프로젝트 멤버 추가"] [role="alert"]')!.textContent).toContain("offline");
});

it("서브를 읽은 뒤 생긴 프로젝트의 역할은 옛 서브 줄의 빈 역할을 기준으로 덮지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]) });
  await unfold("a");
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? new Promise(() => {}) : answer(id).then((main: MemberTableData) => ({
    ...main, console_subs: ["subA"], rows: [row("a@x", { projects: { pn: ["project_manager"] } })], projects: [...main.projects, { ...main.projects[0], id: "pn", name: "새편" }],
  }))));
  serverRoles = { "pn|u_a": ["project_manager"] };
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  // 새 프로젝트를 모르는 서브 표는 옛것이다 — 새로 읽을 때까지 그 서브는 읽는 중이고, 역할 단추도 없다
  const joined = () => host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children[6]!.textContent;
  expect(joined()).toBe("불러오는 중");
  expect(host.querySelector('table[aria-label="a 서브별 참여"]')!.textContent).toContain("불러오는 중");
  expect(host.querySelector('table[aria-label="a 서브별 참여"] button.mtable-chip')).toBeNull();
  // 메인 줄에 참여가 없어도(작성자가 다르다) 없음·0명으로 단정하지 않는다
  mocks.memberTable.mockImplementation((id?: string) => (id === "subA" ? new Promise(() => {}) : answer(id).then((main: MemberTableData) => ({
    ...main, console_subs: ["subA"], rows: [row("a@x")], projects: [...main.projects, { ...main.projects[0], id: "pn", name: "새편" }],
  }))));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={2} />); }); await settle();
  expect(joined()).toBe("불러오는 중");
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여불러오는 중");
  await pickOption("프로젝트 참여 필터", "pn");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("불러오는 중");
  await pickOption("프로젝트 참여 필터", "");
  mocks.memberTable.mockImplementation(async (id?: string) => (id === "subA"
    ? { ...subTable("subA", "A", 1, [row("a@x", { projects: { pn: ["project_manager"] } })]), projects: [{ ...mainTable().projects[0], id: "pn", name: "새편", workspace_id: "subA" }] }
    : { ...await answer(id), console_subs: ["subA"], projects: [{ ...mainTable().projects[0], id: "pn", name: "새편", workspace_id: "subA" }] }));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={3} />); }); await settle();
  expect(roleButton("a", "새편", "PM").getAttribute("aria-pressed")).toBe("true");
});

it("탭의 멤버 수는 서브에만 있는 사람(미가입)까지, 승인 인원은 가입한 사람만 세고, 못 읽은 서브가 있으면 확정값처럼 적지 않는다", async () => {
  const tab = () => [...host.querySelectorAll('[role="tab"]')].find((item) => item.textContent!.startsWith("멤버"))!.textContent;
  const subA = subTable("subA", "A", 1, [row("only@x", { status: null })]);
  await reviewMain({ subA }, [row("a@x")]);
  expect(summaryOf("멤버 요약")).toContain("MV Hub 승인1명");
  expect(tab()).toBe("멤버 2");
  await openSheet("크레딧 관리"); await settle();
  expect(tab()).toBe("멤버 2");
  await openSheet("멤버"); await settle();
  await act(async () => { root.unmount(); }); root = createRoot(host);
  await reviewMain({ subA, subB: null }, [row("a@x")]);
  expect(summaryOf("멤버 요약")).toContain("MV Hub 승인1명 (1곳 제외)");
  expect(tab()).toBe("멤버");
});

it("메인 줄은 연결 전이어도 서브에서 참여 중이면 접힌 줄에 참여 수를 적는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { uid: "uS", projects: { pa: ["creator"] } })]) }, [row("a@x", { uid: null, project_editable: false })]);
  expect(host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children[6]!.textContent).toBe("1개");
});

it("메인과 서브의 작성자가 달라 서브 줄에만 있는 참여도 요약·합계·프로젝트 필터에 들어간다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x", { uid: "uS", projects: { pa: ["creator"] } })]) }, [row("a@x", { uid: "uM" }), row("b@x")]);
  const people = () => [...host.querySelectorAll('table[aria-label="멤버 관리"] > tbody > tr:not(.mtable-new-row)')].map((tr) => [tr.children[1]?.textContent, tr.children[6]?.textContent]);
  expect(people()).toEqual([["a@x", "1개"], ["b@x", "없음"]]);
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여1명");
  await pickOption("프로젝트 참여 필터", "pa");
  expect(people()).toEqual([["a@x", "1개"]]);
});

it("메인 목록에 새로 들어온 서브는 응답이 올 때까지 '읽는 중'이다 — 배정을 '그룹 없음'으로 적거나 거르지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("b@x")]) }, [row("a@x", { projects: { pb: ["creator"] } }), row("b@x")]);
  const answer = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation((id?: string) => (id === "main" ? answer(id).then((main: MemberTableData) => withB(main, ["subA", "subB"])) : new Promise(() => {})));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await unfold("a");
  expect([...host.querySelectorAll('table[aria-label="a 서브별 참여"] > tbody > tr')].map((tr) => [...tr.children].map((td) => td.textContent))).toEqual([["B", "불러오는 중", "—", "불러오는 중"]]);
  expect([...host.querySelectorAll('table[aria-label="크레딧 그룹 현황"] > tbody > tr')].at(-1)!.textContent).toBe("B불러오는 중");
  expect(summaryOf("그룹 요약")).toContain("1개 (1곳 불러오는 중)");
  await pickOption("서브 필터", "subB");
  await pickOption("그룹 필터", [...host.querySelectorAll<HTMLOptionElement>('[aria-label="그룹 필터"] option')].find((option) => option.textContent === "그룹 없음")!.value);
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("불러오는 중");
  expect(host.querySelector('table[aria-label="멤버 관리"] .mtable-empty')!.textContent).toBe("불러오는 중");
});

it("읽은 서브의 줄이 메인의 옛 참여를 이긴다 — 뺀 사람을 참여로 세지 않고, 속한 서브 명단에 없는 사람을 힉스필드 확인으로 적지 않는다", async () => {
  const cell = (index: number) => host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children[index]!.textContent;
  // 메인만 옛것 — 서브에서는 이미 빠졌다
  const subA = { ...subTable("subA", "A", 1, [row("a@x")]), projects: [{ ...mainTable().projects[0], id: "pa", name: "A편", workspace_id: "subA" }] };
  await reviewMain({ subA }, [row("a@x", { projects: { pa: ["creator"] } })]);
  expect([cell(3), cell(6)]).toEqual(["확인", "없음"]);
  expect(summaryOf("멤버 요약")).toContain("프로젝트 참여0명");
  await act(async () => { root.unmount(); }); root = createRoot(host);
  // B 프로젝트에 참여하지만 B 명단에는 없다
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: subTable("subB", "B", 1, []) }, [row("a@x", { projects: { pb: ["creator"] } })]);
  expect([cell(3), cell(5), cell(6)]).toEqual(["—", "AB", "1개"]);
  expect(summaryOf("멤버 요약")).toContain("힉스필드 확인0명");
});

it("한 서브에서 확인된 사람도 못 읽은 서브가 있으면 힉스필드 확인·참여 수를 확정값으로 적지 않는다", async () => {
  const line = () => [...host.querySelector('table[aria-label="멤버 관리"] > tbody > tr')!.children].map((td) => td.textContent).filter((_, index) => [3, 5, 6, 7].includes(index));
  const subA = subTable("subA", "A", 1, [row("a@x", { projects: { pa: ["creator"] }, group_id: "subA-g" })]);
  const main = [row("a@x", { is_available: false })]; // 힉스필드 = 메인 줄이 아니라 속한 서브 모두 확인
  await reviewMain({ subA, subB: subTable("subB", "B", 1, []) }, main);
  expect(line()).toEqual(["확인", "A", "1개", "1개"]);
  await act(async () => { root.unmount(); }); root = createRoot(host);
  await reviewMain({ subA, subB: null }, main);
  expect(line()).toEqual(["—", "A1곳 제외", "1개 이상", "1개 이상"]);
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("1명 (1곳 제외)");
});

it("못 읽은 서브가 있으면 개인 크레딧의 '그룹 없음'·0 을 확인된 값처럼 적거나 거르지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: null });
  await openSheet("크레딧 관리"); await settle();
  const people = () => [...host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] > tbody > tr')].filter((tr) => tr.children.length === 8).map((tr) => [...tr.children].slice(2).map((td) => td.textContent));
  expect(people()).toEqual([["A1곳 제외", "—", "확인 안 됨", "확인 안 됨", "확인 안 됨", "확인 안 됨"]]);
  await pickOption("크레딧 사용 상태 필터", "unused");
  expect(people()).toEqual([]);
  await pickOption("크레딧 사용 상태 필터", "");
  await pickOption("서브 필터", "subA"); // 읽은 서브만 고르면 그 서브의 값은 확인된 값이다
  expect(people()).toEqual([["A", "확인", "그룹 없음", "0", "—", "없음"]]);
});

it("못 읽은 서브가 있으면 읽은 곳의 잔여 0 을 확인된 잔여로 적지 않는다", async () => {
  const quota = { email: "a@x", quota: 100, quota_effective: 100, quota_source: "manual", remaining: 0 };
  const base = subTable("subA", "A", 1, [row("a@x", { group_id: "subA-g" })]);
  const subA = { ...base, credit: { ...base.credit!, members: [{ ...quota }] as unknown as NonNullable<MemberTableData["credit"]>["members"] } };
  const cells = () => [...host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] > tbody > tr')].find((tr) => tr.children.length === 8)!.children;
  await reviewMain({ subA }); await openSheet("크레딧 관리"); await settle();
  expect(cells()[6]!.textContent).toBe("0");
  await act(async () => { root.unmount(); }); root = createRoot(host);
  await reviewMain({ subA, subB: null }); await openSheet("크레딧 관리"); await settle();
  expect(cells()[6]!.textContent).toBe("확인 안 됨");
});

it("읽은 서브와 못 읽은 서브의 프로젝트를 함께 거르면 0명으로 단정하지 않는다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("a@x")]), subB: null });
  await pickOption("서브 필터", "subA");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("1명");
  await pickOption("프로젝트 참여 필터", "pb");
  expect(host.querySelector(".mtable-filter-count")!.textContent).toBe("확인 안 됨");
  expect(host.querySelector('table[aria-label="멤버 관리"] .mtable-empty')!.textContent).toBe("확인 안 됨");
});

it("못 읽은 서브의 프로젝트에 참여해도 확인된 그룹 수는 남고, 힉스필드 확인은 멤버·크레딧 시트가 같게 판정한다", async () => {
  const subA = subTable("subA", "A", 1, [row("a@x", { group_id: "subA-g" })]);
  const main = [row("a@x", { projects: { pb: ["creator"] } })];
  const cell = (label: string, index: number) => [...host.querySelectorAll(`table[aria-label="${label}"] > tbody > tr`)].find((tr) => tr.children.length === 8)!.children[index]!.textContent;
  await reviewMain({ subA, subB: null }, main);
  expect(cell("멤버 관리", 7)).toBe("1개 이상");
  await act(async () => { root.unmount(); }); root = createRoot(host);
  await reviewMain({ subA, subB: subTable("subB", "B", 1, []) }, main); // B 에 참여하지만 B 명단에는 없다
  expect(cell("멤버 관리", 3)).toBe("—");
  await openSheet("크레딧 관리"); await settle();
  expect(cell("서브별 개인 크레딧 사용량", 3)).toBe("—");
  await pickOption("서브 필터", "subA"); // A 만 보면 A 의 값은 확인된 값이다
  expect(cell("서브별 개인 크레딧 사용량", 3)).toBe("확인");
});

it("서브는 읽었지만 그 명단에 없는 사람의 역할 칸은 잠근다", async () => {
  await reviewMain({ subA: subTable("subA", "A", 1, [row("b@x")]) }, [row("a@x", { projects: { pa: ["creator"] } })]);
  await unfold("a");
  const cells = [...host.querySelectorAll('table[aria-label="a 서브별 참여"] > tbody > tr')].map((tr) => [tr.children[0].textContent, tr.querySelectorAll("button.mtable-chip").length, tr.querySelector(".mtable-off")?.textContent]);
  expect(cells).toEqual([["A", 0, "이 서브 명단에 없는 계정이라 여기서는 바꿀 수 없습니다"]]);
});
it("메인 합본도 시스템 부트스트랩 계정을 싣지 않는다(메인 표와 같게 — Codex main 검토 P2-1)", async () => {
  const subA = subTable("subA", "A", 100, [row("a@x"), row("admin@millionvolt.com")]);
  mocks.memberTable.mockImplementation(async (id?: string) => (id === "subA" ? subA : { ...mainTable(), console_subs: ["subA"] }));
  await mount("main");
  await openSheet("크레딧 관리");
  await settle();
  const emails = [...host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] tbody tr')].map((tr) => tr.querySelectorAll("td")[1].textContent);
  expect(emails).toEqual(["a@x"]);
});

it("mainPeople 합산 규칙 — 유한+제한 없음은 제한 없음, 음수 잔여는 그대로 더하고, 구서버(할당 계약 없음) 서브는 할당·잔여를 모름", () => {
  const member = (email: string, group: string, quota: number | null, remaining: number | null, used: number) =>
    ({ email, name: email[0], workspace_role: "member", is_available: true, group_id: group, quota: null, quota_effective: quota, quota_source: "auto" as const, used_period: used, unknown_period: 0, remaining });
  const a = subTable("subA", "A", 0, [row("x@x", { group_id: "subA-g" }), row("y@x", { group_id: "subA-g" })],
    { members: [member("x@x", "subA-g", 1000, -200, 1200), member("y@x", "subA-g", 1000, 400, 600)] });
  const b = subTable("subB", "B", 0, [row("x@x", { group_id: "subB-g" }), row("y@x", { group_id: "subB-g", is_available: false })],
    { members: [member("x@x", "subB-g", 500, -50, 550), member("y@x", "subB-g", null, null, 30)] }); // y 는 B 에서 제한 없음
  const old = subTable("subC", "C", 0, [row("x@x", { group_id: "subC-g" })]); // members 에 quota_source 없음 = 구서버
  const [x, y] = mainPeople([{ id: "subA", table: a, error: "" }, { id: "subB", table: b, error: "" }, { id: "subC", table: old, error: "" }]);
  expect([x.quota, x.remaining, x.unlimited, x.used?.credits, x.entries.length]).toEqual([1500, -250, false, 1750, 3]); // 음수 잔여도 합에 그대로(초과는 초과)
  expect([y.unlimited, y.used?.credits, y.available]).toEqual([true, 630, false]); // 한 곳이라도 제한 없음 → 합계도 제한 없음 · 한 곳이라도 확인 전
});

it("메인 크레딧 합본 — 크레딧 권한이 없으면 시트 전체를 막고 서브를 부르지 않으며, 늦게 온 옛 서브 응답은 버린다", async () => {
  mocks.memberTable.mockResolvedValue(mainTable(false));
  await mount("main");
  await openSheet("크레딧 관리");
  await settle();
  mocks.memberTable.mockClear(); // 멤버 시트가 서브를 읽은 것은 뺀다
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={9} />); });
  await settle();
  expect(host.textContent).toContain("크레딧 상세를 볼 권한이 없습니다");
  expect(mocks.memberTable).not.toHaveBeenCalledWith("subA");

  let resolveOld: (value: MemberTableData) => void = () => {};
  const fresh = subTable("subA", "A", 20000, [row("new@x")]);
  let subCalls = 0;
  mocks.memberTable.mockImplementation((id?: string) => {
    if (id === "subA") return ++subCalls === 1 ? new Promise<MemberTableData>((resolve) => { resolveOld = resolve; }) : Promise.resolve(fresh);
    if (id === "subB") return Promise.resolve(subTable("subB", "B", 400, []));
    return Promise.resolve(mainTable());
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); });
  await settle();
  expect(host.textContent).toContain("— 크레딧을 불러오는 중"); // 첫 합본은 서브 A 를 기다린다
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={2} />); }); // 다시 읽기 — 새 합본
  await settle();
  await act(async () => { resolveOld(subTable("subA", "A", 20000, [row("old@x")])); });
  await settle();
  expect(host.textContent).toContain("new@x");
  expect(host.textContent).not.toContain("old@x");
});

it("메인 크레딧 합본 — 서브 0개는 빈 합본(로딩 아님), 메인에서 고른 그룹 필터는 서브로 넘어가지 않는다(Codex 코드 리뷰)", async () => {
  mocks.memberTable.mockResolvedValue({ ...mainTable(), console_subs: [] });
  await mount("main");
  await openSheet("크레딧 관리");
  await settle();
  expect(host.textContent).toContain("표시할 크레딧 사용량이 없습니다");
  expect(host.textContent).not.toContain("불러오는 중");

  const subA = subTable("subA", "A", 20000, [row("a@x", { group_id: "subA-g" })]);
  mocks.memberTable.mockImplementation(async (id?: string) => (id === "subA" ? subA : id === "subB" ? subTable("subB", "B", 400, []) : id === "ws1" ? table(1, [row("w@x")]) : mainTable()));
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); });
  await settle();
  const groupFilter = () => host.querySelector<HTMLSelectElement>('[aria-label="그룹 필터"]')!;
  await act(async () => { groupFilter().value = "subA-g"; groupFilter().dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelectorAll('table[aria-label="서브별 개인 크레딧 사용량"] tbody tr').length).toBe(1);
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); });
  await settle();
  expect(groupFilter().value).toBe("");
  expect(host.querySelector('table[aria-label="개인별 크레딧 사용량"]')!.textContent).toContain("w@x");
});

it("그룹 시트 남음 — 그룹 크레딧이 없는 그룹은 '제한 없음', 있는 그룹은 숫자", async () => {
  const data = table(3, [row("a@x")]);
  data.groups = [{ ...data.groups[0], monthly_limit: null, remaining: null }, data.groups[1]];
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  const rowOf = (name: string) => [...host.querySelectorAll('table[aria-label="크레딧 그룹 현황"] tbody tr')].find((tr) => tr.textContent?.includes(name))!;
  const remaining = (name: string) => rowOf(name).children[5].textContent; // 6번째 칸 = 남음(그 뒤는 '관리' 칸)
  expect(remaining("2nd floor")).toBe("제한 없음");
  expect(remaining("3rd floor")).toBe("3,480");
});

it("API metadata survives member accessors and main aggregation with each sub period", () => {
  const a = table(1, [row("a@x", { usage: { credits: 1.25, count: 1, unknown: 0, basis: "api", period_start_ms: 1794754800000, period_end_ms: 1795359600000 } })]);
  const b = table(1, [row("a@x", { usage: { credits: 2, count: 1, unknown: 0, basis: "facts", basis_reason: "identity_unlinked", period_start_ms: 1794841200000, period_end_ms: 1794927600000 } })]);
  expect(creditAccessors(a).usageOf(a.rows[0])?.basis).toBe("api");
  const person = mainPeople([{ id: "a", table: a, error: "" }, { id: "b", table: b, error: "" }])[0];
  expect(person.used?.credits).toBe(3.25);
  expect(person.used?.basis).toBe("mixed");
  expect(person.used?.fallback_count).toBe(1);
  expect(person.used?.components?.map(usagePeriodText)).toEqual(["2026-11-16 ~ 2026-11-22 (KST)", "2026-11-17 ~ 2026-11-17 (KST)"]);
  expect(usageBasisText(person.used, s => s)).toContain("일부 MV 기록 기준");
  expect(groupAssignBody(a.credit!, "a@x", "g1")).not.toHaveProperty("basis");
});

it("개인 크레딧 표는 사용 기준을 제목에 한 번만 적고, 기준·기간이 다른 줄만 칸에 따로 적는다", async () => {
  const api = { credits: 1.25, count: 1, unknown: 0, basis: "api" as const, period_start_ms: 1794754800000, period_end_ms: 1795359600000 };
  const data = table(1, [row("a@x", { usage: api }), row("b@x", { usage: api }), row("c@x", { usage: { ...api, basis: "facts" } })]);
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  await openSheet("크레딧 관리");
  expect(host.textContent!.split("힉스필드 기준")).toHaveLength(2);
  const cells = [...host.querySelectorAll('table[aria-label="개인별 크레딧 사용량"] tbody tr')].map((tr) => Boolean(tr.querySelector(".credit-usage-basis")));
  expect(cells).toEqual([false, false, true]);
  expect(host.textContent).toContain("2026-11-16 ~ 2026-11-22 (KST)");
});

it("메인 합본은 출처 없는 구서버 부분을 API로 올리지 않고 대체 대상 수에 포함한다", () => {
  const old = table(1, [row("a@x", { usage: { credits: 2, count: 1, unknown: 0 } })]);
  const current = table(1, [row("a@x", { usage: { credits: 1, count: 1, unknown: 0, basis: "api" } })]);
  const person = mainPeople([{ id: "old", table: old, error: "" }, { id: "new", table: current, error: "" }])[0];
  expect(person.used?.basis).toBe("mixed");
  expect(person.used?.fallback_count).toBe(1);
  expect(person.used?.components).toHaveLength(2);
});

it.each([["api", "합계에 안 든 기록"], ["facts", "미상"], ["mixed", "미상"], [undefined, "미상"]] as const)("주기 사용 미확인 건수 앞말 — %s 기준이면 '%s'", (basis, label) => {
  expect(unknownUsageLabel(basis ? { basis } : undefined)).toBe(label);
});

it.each(["표", "창"])("렌더 폴더 %s 조회 실패는 미설정과 다르며 다시 읽기 전에는 저장할 수 없다", async (view) => {
  mocks.memberTable.mockResolvedValue(table(3, [row("b@x")]));
  mocks.taskProjects.mockResolvedValue({ projects: [{ id: "p1", name: "본편" }] });
  mocks.projectFolder.mockRejectedValueOnce(new Error("조회 실패")).mockResolvedValue({ root_path: "Z:/render", selected_path: "shot" });
  if (view === "표") { await mount(); await openSheet("프로젝트"); }
  else await act(async () => root.render(<ConsoleFolderDialog workspaceId="ws1" name="WS" onClose={vi.fn()} />));
  await settle();
  const input = host.querySelector<HTMLInputElement>(".mtable-folder input, .wc-folder-row input")!;
  expect(input.disabled).toBe(true);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("조회 실패");
  await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "다시 읽기")!.click(); });
  expect(input.disabled).toBe(false);
  expect(input.value).toBe("Z:/render");
  await act(async () => { input.focus(); input.blur(); });
  expect(mocks.setProjectFolder).not.toHaveBeenCalled();
});

it.each([["새 서버", true, "340"], ["구서버", false, "—"]] as const)("하루 단위 그룹이 있어도 '이번 달 사용'은 이번 달 값이다 — %s", async (_who, sent, expected) => {
  const usage = (credits: number, used_month: number) => ({ credits, count: 1, unknown: 0, ...(sent ? { used_month } : {}) });
  const data = table(1, [
    row("a@x", { group_id: "g1", usage: usage(10, 300) }), // 하루 단위 그룹 — 오늘 10, 이번 달 300
    row("b@x", { group_id: "g2", usage: usage(30, 30) }),
    row("c@x", { usage: usage(10, 10) }), // 그룹 없음
  ]);
  data.groups[0] = { ...data.groups[0], limit_period: "day" };
  data.credit!.groups = data.credit!.groups.map((item) => ({ ...item, used_month: 9999 })); // 숨긴 사람까지 든 그룹 합은 쓰지 않는다
  mocks.memberTable.mockResolvedValue(data);
  await mount();
  expect(summaryOf("그룹 요약")).toContain(`이번 달 사용(충전일 기준)${expected}`);
});

it("프로젝트 시트는 폴더 경로만 묻는다 — 트리를 훑게 하지 않는다", async () => {
  mocks.memberTable.mockResolvedValue(table(3, [row("b@x")]));
  await mount(); await openSheet("프로젝트"); await settle();
  expect(mocks.projectFolder).toHaveBeenCalledWith("p1", { tree: false });
});

it("묻는 동안 표가 저절로 새로 읽혀도 '확인'은 그대로 듣는다", async () => {
  mocks.memberTable.mockImplementation(async () => table(1, [row("a@x", { projects: { p1: ["creator"] } })]));
  serverRoles = { "p1|u_a": ["creator"] };
  let reply!: (answer: boolean) => void;
  const ask = vi.spyOn(dialogs, "askConfirm").mockClear().mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  await mount();
  const chip = [...host.querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find(button => button.textContent === "Creator")!;
  await act(async () => { chip.click(); });
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  expect(mocks.memberTable.mock.calls.length).toBeGreaterThan(1);
  await act(async () => { reply(true); }); await settle();
  expect(mocks.removeProjectMember).toHaveBeenCalledWith("p1", "u_a", ["creator"]);
  ask.mockRestore();
});

it.each([["작성자가 바뀜", { uid: "u_other" }], ["프로젝트 칸이 잠김", { project_editable: false }], ["표에서 사라짐", null]] as const)("묻는 동안 %s — 옛 사람의 역할을 빼지 않고 알린다", async (_what, change) => {
  const before = row("a@x", { projects: { p1: ["creator"] } });
  mocks.memberTable.mockResolvedValue(table(1, [before]));
  serverRoles = { "p1|u_a": ["creator"] };
  let reply!: (answer: boolean) => void;
  vi.spyOn(dialogs, "askConfirm").mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  const notice = vi.spyOn(dialogs, "askNotice").mockResolvedValue();
  await mount();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find(button => button.textContent === "Creator")!.click(); });
  mocks.memberTable.mockResolvedValue(table(1, change ? [{ ...before, ...change }] : []));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  await act(async () => { reply(true); }); await settle();
  expect(mocks.removeProjectMember).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledOnce();
  vi.restoreAllMocks();
});

it.each(["그대로", "서브 명단에서 빠짐", "프로젝트가 보관됨", "서브 표에서만 보관됨"] as const)("메인 표의 서브 역할을 빼는지 묻는 동안 %s — 메인 줄로 대신 통과시키지 않는다", async (what) => {
  serverRoles = { "pa|u_a": ["creator"] };
  await reviewMain({ subA: subTable("subA", "A", 100, [row("a@x", { projects: { pa: ["creator"] } })]) });
  let reply!: (answer: boolean) => void;
  vi.spyOn(dialogs, "askConfirm").mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  const notice = vi.spyOn(dialogs, "askNotice").mockResolvedValue();
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="a 자세히"]')!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('table[aria-label="a 서브별 참여"] button.mtable-chip')].find((button) => button.textContent === "Creator")!.click(); });
  const read = mocks.memberTable.getMockImplementation()!;
  mocks.memberTable.mockImplementation(async (id?: string) => {
    const data = await read(id) as MemberTableData;
    if (what === "서브 명단에서 빠짐" && id === "subA") return { ...data, rows: [] };
    return what === "프로젝트가 보관됨" || (what === "서브 표에서만 보관됨" && id === "subA") ? { ...data, projects: data.projects.map((project) => ({ ...project, archived: true })) } : data;
  });
  await act(async () => { root.render(<MemberTable workspaceId="main" reloadSignal={1} />); }); await settle();
  await act(async () => { reply(true); }); await settle();
  expect(mocks.removeProjectMember).toHaveBeenCalledTimes(what === "그대로" ? 1 : 0);
  expect(notice).toHaveBeenCalledTimes(what === "그대로" ? 0 : 1);
  vi.restoreAllMocks();
});

it.each([["그대로", false], ["다른 서브로 옮겨짐", true]] as const)("서브 상태를 묻는 동안 프로젝트가 %s", async (_what, moved) => {
  const at = (workspace_id: string) => {
    const data = table(1, []);
    data.projects = [{ ...data.projects[0], workspace_id, console_managed: true }];
    return data;
  };
  mocks.memberTable.mockResolvedValue(at("ws1"));
  mocks.consoleSetStatus.mockResolvedValue({ workspace_id: "ws1", changed: true });
  let reply!: (answer: boolean) => void;
  vi.spyOn(dialogs, "askConfirm").mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  const notice = vi.spyOn(dialogs, "askNotice").mockResolvedValue();
  await mount(); await openSheet("프로젝트"); await settle();
  const select = [...host.querySelectorAll<HTMLSelectElement>("tbody select")].find((item) => [...item.options].some((option) => option.value === "inactive"))!;
  await act(async () => { select.value = "inactive"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  mocks.memberTable.mockResolvedValue(at(moved ? "ws2" : "ws1"));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={1} />); }); await settle();
  await act(async () => { reply(true); }); await settle();
  expect(mocks.consoleSetStatus).toHaveBeenCalledTimes(moved ? 0 : 1);
  expect(notice).toHaveBeenCalledTimes(moved ? 1 : 0);
  vi.restoreAllMocks();
});

it("마지막 역할 제거를 두 번 눌러도 한 번 묻고, 답하기 전에 공간이 바뀌면 보내지 않는다", async () => {
  mocks.memberTable.mockResolvedValue(table(1, [row("a@x", { projects: { p1: ["creator"] } })]));
  serverRoles = { "p1|u_a": ["creator"] };
  let reply!: (answer: boolean) => void;
  const ask = vi.spyOn(dialogs, "askConfirm").mockClear().mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  await mount();
  const chip = [...host.querySelectorAll<HTMLButtonElement>("button.mtable-chip")].find(button => button.textContent === "Creator")!;
  await act(async () => { chip.click(); chip.click(); });
  expect(ask).toHaveBeenCalledOnce();
  expect(mocks.removeProjectMember).not.toHaveBeenCalled();
  mocks.memberTable.mockResolvedValue({ ...table(2, []), workspace_id: "ws2" });
  await mount("ws2");
  await act(async () => { reply(true); });
  await settle();
  expect(mocks.removeProjectMember).not.toHaveBeenCalled();
  expect(mocks.setProjectRoles).not.toHaveBeenCalled();
  ask.mockRestore();
});
