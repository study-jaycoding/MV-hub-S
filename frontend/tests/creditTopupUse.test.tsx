// @vitest-environment jsdom
// 추가 크레딧의 용도(워크스페이스·그룹·사람)와 이번 기간 추가분 — docs/CREDIT_QUOTA_DESIGN.md
import * as dialogs from "../src/lib/askConfirm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GroupEditor } from "../src/components/manage/CreditPlanFields";
import { MemberTable } from "../src/components/manage/MemberTable";
import { draftFromSettings, topupEndDay, topupTargetKey, topupUseFromKey, topupUseKey, type CreditPlanMember, type CreditPlanSettings, type CreditTopup, type LimitMode } from "../src/lib/creditPlan";
import { HttpError } from "../src/lib/http";
import { mergeCreditPlan } from "../src/lib/creditPlanMerge";
import { groupEditBody, groupTermsBody, mainPeople, type MemberTableData, type MemberTableRow } from "../src/lib/memberTable";

const mocks = vi.hoisted(() => ({ memberTable: vi.fn(), saveCreditPlan: vi.fn(), saveTopup: vi.fn(), models: vi.fn(), members: vi.fn(), projectFolder: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: { memberTable: mocks.memberTable, saveCreditPlan: mocks.saveCreditPlan, saveTopup: mocks.saveTopup } }));
vi.mock("../src/api", () => ({ api: { models: mocks.models, members: mocks.members, projectFolder: mocks.projectFolder } }));

const TODAY = "2026-12-22";
const group = (id: string, name: string, limit: number | null, count: number, mode: LimitMode = "person") => ({ id, name, monthly_limit: limit, limit_mode: mode, limit_period: "month" as const, remaining: limit, quota_total: limit === null ? null : limit * count, member_count: count, topup_recipients: limit === null ? 0 : count, used_month: 0, unknown_month: 0, unknown_since_base: 0, estimated: false });
const member = (name: string, groupId: string | null, base: number | null, boost = 0, used = 0): CreditPlanMember => ({
  email: `${name}@x`, name, workspace_role: "member", is_available: true, group_id: groupId, quota: null, quota_source: "auto",
  quota_base: base, quota_boost: boost, quota_effective: base === null ? null : base + boost, topup_eligible: base !== null, used_period: used, unknown_period: 0, remaining: base === null ? null : base + boost - used,
});
const settings = (revision: number, topups: CreditTopup[] = [], extra: Partial<CreditPlanSettings> = {}): CreditPlanSettings => ({
  workspace_id: "ws1", month: "2026-12", today: TODAY, cycle_start: "2026-12-01", cycle_end: "2026-12-31", topup_use_version: 2,
  plan: { monthly_topup: null, note: null, revision, updated_at: null },
  groups: [group("g1", "Artist", 5000, 3), group("g2", "무제한", null, 1)],
  members: [member("a", "g1", 5000), member("b", "g1", 5000), member("c", "g1", 5000), member("d", "g2", null), member("e", null, null)],
  topups, ...extra,
});
const row = (m: CreditPlanMember): MemberTableRow => ({ email: m.email, name: m.name, status: "approved", global_roles: ["member"], uid: `u_${m.name}`, project_editable: true, linked_accounts: 1, workspace_role: "member", is_available: true, last_seen_at: null, hf_plan: null, group_id: m.group_id, projects: {}, usage: { credits: 0, count: 0, unknown: 0 } });
const table = (credit: CreditPlanSettings): MemberTableData => ({ workspace_id: "ws1", cycle_start: "2026-12-01", cycle_end: "2026-12-31", rows: credit.members.map(row), projects: [], groups: credit.groups, credit, caps: { account: true, credit: true, project_roles: true } });

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.models.mockResolvedValue([]); mocks.members.mockResolvedValue([]);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const open = async (credit: CreditPlanSettings) => {
  mocks.memberTable.mockResolvedValue(table(credit));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" />); });
  await settle();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) => button.textContent?.startsWith("크레딧"))!.click(); });
};
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await settle(); };
const type = async (label: string, value: string) => {
  const input = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const useSelect = () => host.querySelector<HTMLButtonElement>('[aria-label="추가 크레딧 용도"]')!;
const options = async () => {
  if (!document.querySelector(".mtable-menu")) await click(useSelect());
  return [...document.querySelectorAll<HTMLButtonElement>('.mtable-menu [role="menuitemradio"]')];
};
const choose = async (value: string) => click((await options()).find((option) => option.value === value)!);
const note = () => host.querySelector(".mtable-topup-note span")!.textContent;
const marks = (element: Element) => [...element.querySelectorAll(".limit-mark")].map((mark) => mark.getAttribute("aria-label"));
const records = () => [...host.querySelectorAll('table[aria-label="크레딧 기록"] tbody tr')].map((tr) => [...tr.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent).join("|"));

const shared: CreditTopup = { id: "t1", day: "2026-12-15", credits: 1000, note: "급한 컷", use: { kind: "group", group_id: "g1", shared: false, recipient_count: 3, start_day: "2026-12-01", end_day: "2026-12-31", active_count: 3 } };

it("기간 끝날·용도 열쇠 계산", () => {
  const at = { today: TODAY, cycle_end: "2026-12-31" }; // 화요일
  expect([topupEndDay("day", at), topupEndDay("week", at), topupEndDay("month", at)]).toEqual([TODAY, "2026-12-27", "2026-12-31"]);
  expect(topupEndDay("week", { today: "2026-12-27", cycle_end: "" })).toBe("2026-12-27"); // 일요일이면 그날
  for (const key of ["workspace", "group:g1", "member:a@x"]) expect(topupUseKey(topupUseFromKey(key))).toBe(key);
});

it("용도를 고르면 무엇이 달라지는지 보여 주고, 한 건만 새 API 로 저장한다", async () => {
  mocks.saveTopup.mockResolvedValue(settings(4));
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  // 제한 없는 그룹과 그 사람, 그룹 없는 사람은 고를 수 없다
  expect((await options()).map((option) => option.value)).toEqual(["workspace", "group:g1", "member:a@x", "member:b@x", "member:c@x"]);
  await type("추가 크레딧", "1000");
  expect(note()).toBe("");
  await choose("group:g1");
  expect(note()).toBe("3명 각자 +1,000 · 12/31까지");
  await choose("member:b@x");
  expect(note()).toBe("이번 기간 할당 5,000 → 6,000 · 12/31까지");
  await type("추가 크레딧 날짜", TODAY);
  await click(button("저장"));
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  expect(mocks.saveTopup).toHaveBeenCalledWith("ws1", { action: "add", revision: 3, id: expect.stringMatching(/^[0-9a-f]{32}$/), day: TODAY, credits: 1000, note: null, use: { kind: "member", email: "b@x" } });
  expect(useSelect()).toBeNull();
});

it("앞으로의 날짜는 그룹·사람에게 저장하지 않는다", async () => {
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  await type("추가 크레딧", "1000");
  await type("추가 크레딧 날짜", "2026-12-23");
  await choose("group:g1");
  await click(button("저장"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("앞으로의 날짜");
});

it("기록에는 용도·더한 할당·끝나는 날이, 사람 줄에는 이번 기간 추가분이 보인다", async () => {
  const over: CreditTopup = { ...shared, id: "t2", day: "2026-11-10", note: null, use: { kind: "member", email: "a@x", shared: false, recipient_count: 1, start_day: "2026-11-01", end_day: "2026-11-30", active_count: 0 } };
  const credit = settings(3, [shared, over, { id: "t3", day: "2026-11-01", credits: 500, note: null, use: { kind: "workspace" } }]);
  credit.members[1] = member("b", "g1", 5000, 1000, 100);
  await open(credit);
  expect(records().slice(1, 4)).toEqual([
    "2026-12-15|추가 크레딧|그룹 Artist|+1,000|급한 컷 3명 각자 +1,000 · 12/31까지",
    "2026-11-10|추가 크레딧|사람 a|+1,000|11/30 끝남",
    "2026-11-01|추가 크레딧|워크스페이스|+500|—",
  ]);
  const cells = host.querySelectorAll('table[aria-label="개인별 크레딧 사용량"] tbody tr')[1].querySelectorAll("td");
  expect(cells[4].textContent).toContain("이번 기간 +1,000");
  expect(cells[4].querySelector("input")!.placeholder).toBe("5,000"); // 비우면 돌아갈 기본 몫 — 추가분을 섞지 않는다
  expect(cells[6].textContent).toBe("5,900");
  expect(marks(cells[4])).toEqual(["1인당 한도"]);
  expect(marks(cells[6])).toEqual(["1인당 한도"]);
});

it("더한 기록은 대상을 바꾸지 않고, 전체용이던 기록에는 처음 한 번 용도를 정한다", async () => {
  const records: CreditTopup[] = [shared, { id: "t3", day: "2026-12-10", credits: 500, note: null, use: { kind: "workspace" } }];
  mocks.saveTopup.mockResolvedValue(settings(4, records));
  await open(settings(3, records));
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 수정"]')!);
  expect(useSelect()).toBeNull();
  await type("추가 크레딧", "2000");
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenLastCalledWith("ws1", { action: "update", revision: 3, id: "t1", day: "2026-12-15", credits: 2000, note: "급한 컷" });
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-10 추가 크레딧 수정"]')!);
  await choose("group:g1");
  await click(button("저장"));
  expect(mocks.saveTopup.mock.calls[1][1]).toMatchObject({ action: "update", id: "t3", use: { kind: "group", group_id: "g1" } });
});

it("삭제는 할당에서도 빠지는 인원을 알리고 한 건만 지운다", async () => {
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockResolvedValue(settings(4));
  await open(settings(3, [shared]));
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]')!);
  expect(confirm).toHaveBeenCalledWith("2026-12-15 추가 크레딧 1,000을 삭제할까요?\n3명의 이번 기간 할당에서도 빠집니다.");
  expect(mocks.saveTopup).toHaveBeenCalledWith("ws1", { action: "delete", revision: 3, id: "t1" });
});

const together = (revision: number, topups: CreditTopup[] = []) => {
  const credit = settings(revision, topups);
  credit.groups[0] = { ...group("g1", "Artist", 5000, 3, "group"), quota_total: 6000, remaining: 4900 };
  credit.members = credit.members.map((m) => (m.group_id === "g1" ? { ...m, quota: 700, topup_eligible: false, quota_boost: 1000, quota_effective: 6000, used_period: m.name === "a" ? 900 : 100, remaining: 4900 } : m));
  return credit;
};
const pooled: CreditTopup = { id: "t1", day: "2026-12-15", credits: 1000, note: null, use: { kind: "group", group_id: "g1", shared: true, recipient_count: 0, active_count: 1, start_day: "2026-12-01", end_day: "2026-12-31" } };

it("그룹 전체 그룹은 두 사람 표시·그룹이 남긴 양을 보이고, 한 사람만 따로 정하거나 더할 수 없다", async () => {
  await open(together(3, [pooled]));
  const cells = host.querySelectorAll('table[aria-label="개인별 크레딧 사용량"] tbody tr')[0].querySelectorAll("td");
  expect(cells[4].textContent).toBe("이번 기간 +1,0005,000"); // 추가분 알약 + 한도(보존된 직접 할당 700 은 쓰지 않는다)
  expect(cells[4].querySelector("input")).toBeNull();
  expect(cells[6].textContent).toBe("4,900");
  expect([...marks(cells[4]), ...marks(cells[6])]).toEqual(["그룹 전체가 함께 쓰는 한도", "그룹 전체가 함께 쓰는 한도"]);
  expect(records()[1]).toBe("2026-12-15|추가 크레딧|그룹 Artist|+1,000|함께 쓰는 한도 +1,000 · 12/31까지");
  await click(button("+ 추가 크레딧"));
  expect((await options()).map((option) => option.value)).toEqual(["workspace", "group:g1"]);
  await type("추가 크레딧", "500");
  await choose("group:g1");
  expect(note()).toBe("함께 쓰는 한도 +500 · 12/31까지");
});

it("그룹 표에서 한도 방식을 바꾼다 — 더한 추가 크레딧이 끝나면 먼저 묻고, 그 그룹에만 방식을 보낸다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const credit = settings(3);
  credit.members[0] = member("a", "g1", 5000, 1000);
  mocks.saveCreditPlan.mockResolvedValue(together(4));
  await open(credit);
  await act(async () => { host.querySelector<HTMLButtonElement>('[role="tab"]')!.click(); });
  const mode = () => host.querySelector<HTMLSelectElement>('[aria-label="Artist 한도 방식"]')!;
  const pick = async () => { await act(async () => { mode().value = "group"; mode().dispatchEvent(new Event("change", { bubbles: true })); }); await settle(); };
  expect(host.querySelector<HTMLSelectElement>('[aria-label="무제한 한도 방식"]')!.disabled).toBe(true);
  await pick();
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  expect(mode().value).toBe("person");
  confirm.mockResolvedValue(true);
  await pick();
  const sent = mocks.saveCreditPlan.mock.calls[0][1].groups;
  expect(sent[0]).toMatchObject({ id: "g1", monthly_limit: 5000, limit_mode: "group" });
  expect(sent[1]).not.toHaveProperty("limit_mode");
});

it("방식을 모르는 서버에는 방식 칸도, 보내는 값도 없다", async () => {
  const old = settings(3, [], { topup_use_version: undefined });
  old.groups = old.groups.map(({ limit_mode: _mode, ...rest }) => rest);
  await open(old);
  expect(marks(host)).toEqual([]);
  expect(host.querySelector('[aria-label="a 할당 크레딧"]')!.getAttribute("placeholder")).toBe("그룹 5,000");
  await act(async () => { host.querySelector<HTMLButtonElement>('[role="tab"]')!.click(); });
  expect(host.querySelector('[aria-label="Artist 한도 방식"]')).toBeNull();
  expect(groupTermsBody(old, "g1", 1, "month").groups![0]).not.toHaveProperty("limit_mode");
  expect(groupEditBody(old, draftFromSettings(old).groups[0], []).groups![0]).not.toHaveProperty("limit_mode");
});

it("충돌을 합칠 때 다른 사람이 바꾼 방식을 되돌리지 않고, 내가 바꾼 방식은 남긴다", () => {
  const base = settings(1), remote = together(2);
  expect(mergeCreditPlan(base, groupTermsBody(base, "g2", 100, "month"), remote).value.groups![0].limit_mode).toBe("group");
  const mine = mergeCreditPlan(base, groupTermsBody(base, "g1", 5000, "month", "group"), settings(2));
  expect(mine.value.groups![0].limit_mode).toBe("group");
  expect(mine.changes.some((change) => change.conflict)).toBe(false);
});

it("409 면 입력을 두고, 다시 읽은 설정으로만 다시 저장한다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict")).mockResolvedValue(settings(6));
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  await type("추가 크레딧", "1000");
  await type("추가 크레딧 날짜", TODAY);
  await choose("group:g1");
  mocks.memberTable.mockResolvedValue(table(settings(5)));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1); // 자동으로 다시 보내지 않는다
  expect(host.querySelector<HTMLInputElement>('[aria-label="추가 크레딧"]')!.value).toBe("1,000");
  await click(button("저장"));
  const [first, second] = mocks.saveTopup.mock.calls.map((call) => call[1]);
  expect(second).toEqual({ ...first, revision: 5 });
});

it("저장됐는데 응답만 끊겼으면 같은 id 로 이어 수정한다 — 두 번 더하지 않는다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(settings(5));
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  await type("추가 크레딧", "1000");
  await type("추가 크레딧 날짜", TODAY);
  await choose("group:g1");
  mocks.memberTable.mockImplementation(async () => table(settings(4, [{ ...shared, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null }])));
  await click(button("저장"));
  await click(button("저장"));
  expect(mocks.saveTopup.mock.calls[1][1]).toEqual({ action: "update", revision: 4, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, credits: 1000, note: null });
});

it("F5 기록 전용 손 입력의 저장 응답이 끊겨도 같은 값이면 다시 묻지 않는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const credit = settings(3, [], { receipt_version: 1 });
  credit.groups[1].topup_record_only = true;
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(settings(5));
  await open(credit);
  await draftFor("group:g2");
  mocks.memberTable.mockImplementation(async () => table(settings(4, [{
    id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, credits: 1000, note: null,
    use: { kind: "group", group_id: "g2", record_only: true, active_count: 0 },
  }], { receipt_version: 1, groups: credit.groups })));
  await click(button("저장"));
  expect(mocks.saveTopup.mock.calls[0][1].expect_record_only).toBe(true);
  await click(button("저장"));
  expect(confirm).not.toHaveBeenCalled();
  expect(mocks.saveTopup.mock.calls[1][1]).toEqual({
    action: "update", revision: 4, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, credits: 1000, note: null,
  });
});

it("F5 고치던 기록의 기록 전용 여부가 달라졌으면 확인한다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const before = { ...shared, use: { ...shared.use!, active_count: 0 } };
  await open(settings(3, [before]));
  await edit();
  await reload(table(settings(4, [{ ...before, use: { ...before.use, record_only: true } }])));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it("고치던 기록이 그사이 지워졌으면 새 기록으로 넣지 않는다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict"));
  await open(settings(3, [shared]));
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 수정"]')!);
  await type("추가 크레딧", "2000");
  mocks.memberTable.mockResolvedValue(table(settings(4)));
  await click(button("저장"));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("그사이 지워졌습니다");
});

it("전체 저장이 겹쳤을 때 용도가 바뀐 추가 크레딧을 알리고, 본문에는 용도를 싣지 않는다", () => {
  const plain: CreditTopup = { ...shared, use: { kind: "workspace" } };
  const base = settings(1, [plain]), body = { revision: 1, note: null, topups: [{ id: "t1", day: "2026-12-16", credits: 1000, note: "급한 컷" }] };
  expect(mergeCreditPlan(base, body, settings(2, [plain])).changes).toEqual([]);
  const merged = mergeCreditPlan(base, body, settings(2, [shared]));
  expect(merged.changes.map((change) => change.path)).toEqual(["topups.t1.use"]);
  expect(merged.value.topups).toEqual([{ id: "t1", day: "2026-12-16", credits: 1000, note: "급한 컷" }]);
});

it("맨 아래 추가 크레딧 합·건수는 위 표에 보이는 줄과 같다", async () => {
  const credit = settings(3, [shared, { id: "t9", day: "2026-10-01", credits: 500, note: null }]);
  await open(credit);
  const text = host.querySelector('[aria-label="충전 요약"]')!.textContent;
  expect(text).toContain("추가 크레딧 합계(전 기간)+1,500");
  expect(text).toContain("추가 크레딧 건수2건");
});

const edit = () => click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 수정"]')!);

it("메모만 고치는 사이 남이 금액을 바꿨으면 지금 값을 보이고 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict")).mockResolvedValue(settings(5));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧 메모", "고친 메모");
  mocks.memberTable.mockResolvedValue(table(settings(4, [{ ...shared, credits: 2700 }])));
  await click(button("저장"));
  expect(confirm).not.toHaveBeenCalled();
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2026-12-15 · 2,700 · 급한 컷"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
  confirm.mockResolvedValue(true);
  await click(button("저장"));
  expect(mocks.saveTopup.mock.calls[1][1]).toMatchObject({ action: "update", revision: 4, credits: 1000, note: "고친 메모" });
});

it("충전 뒤 다시 읽기가 실패해도 방식을 바꾸면 적용이 끝난다고 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const after = settings(4, [shared]);
  after.members[0] = member("a", "g1", 5000, 1000);
  mocks.saveTopup.mockResolvedValue(after);
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  await type("추가 크레딧", "1000");
  await type("추가 크레딧 날짜", TODAY);
  await choose("group:g1");
  mocks.memberTable.mockRejectedValue(new TypeError("Failed to fetch"));
  await click(button("저장"));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  const mode = host.querySelector<HTMLSelectElement>('[aria-label="Artist 한도 방식"]')!;
  await act(async () => { mode.value = "group"; mode.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
});

it("삭제가 겹치면 옛 판으로 다시 보내지 않고 다시 묻는다", async () => {
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict")).mockResolvedValue(settings(5));
  await open(settings(3, [shared]));
  mocks.memberTable.mockResolvedValue(table(settings(4, [shared])));
  const remove = () => click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]')!);
  await remove();
  expect(host.textContent).not.toContain("입력 유지 · 다시 저장");
  await remove();
  expect(mocks.saveTopup.mock.calls.map((call) => call[1].revision)).toEqual([3, 4]);
});

it("409 뒤 고른 대상이 못 받게 됐으면 다시 보내지 않는다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict"));
  await open(settings(3));
  await click(button("+ 추가 크레딧"));
  await type("추가 크레딧", "1000");
  await type("추가 크레딧 날짜", TODAY);
  await choose("member:b@x");
  mocks.memberTable.mockResolvedValue(table(together(4)));
  await click(button("저장"));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("용도를 다시 골라 주세요");
});

it("이름이 같은 사람은 이메일로 구분하고, 일부만 적용 중이면 그 수를 보인다", async () => {
  const credit = settings(3, [{ ...shared, note: null, use: { ...shared.use!, active_count: 2 } }]);
  credit.members[1] = { ...credit.members[1], name: "a" };
  await open(credit);
  expect(records()[1]).toContain("3명 중 2명에게 +1,000");
  await click(button("+ 추가 크레딧"));
  expect((await options()).map((option) => option.textContent)).toEqual(["워크스페이스", "Artist", "a (a@x)", "a (b@x)", "c"]);
  expect(mergeCreditPlan(settings(1, [shared]), { revision: 1, note: "새 메모" }, settings(2, [{ ...shared, use: { ...shared.use!, active_count: 2 } }])).changes.map((change) => change.path)).toEqual(["topups.t1.use"]);
});

it("한도 지우기가 실패하면 입력을 남기고 그 칸을 표시하며, 되돌리기로 저장된 한도로 돌아온다", async () => {
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  mocks.saveCreditPlan.mockRejectedValue(new HttpError(500, "fail"));
  await open(settings(3));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  await type("Artist 크레딧 한도", "");
  await click(button("1개 저장"));
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledOnce();
  expect(host.querySelector(".credit-cell.failed .credit-cell-before")!.textContent).toBe("전 5,000");
  await click(button("되돌리기"));
  expect(host.querySelector<HTMLInputElement>('[aria-label="Artist 크레딧 한도"]')!.value).toBe("5,000");
});

it("적용 중인 추가 크레딧이 있는 그룹의 한도 지우기를 취소하면 보내지 않고 입력을 남긴다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [shared], { members: [member("a", "g1", 5000, 1000)] }));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  await type("Artist 크레딧 한도", "");
  await click(button("1개 저장"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
  expect(host.querySelector(".credit-cell.new .credit-cell-before")!.textContent).toBe("전 5,000");
});

it("그룹 배정 저장이 실패해 되돌아오면 그 사람의 할당 입력도 그대로 있다", async () => {
  mocks.saveCreditPlan.mockRejectedValue(new HttpError(500, "fail"));
  const credit = settings(3);
  await open(credit);
  await type("a 할당 크레딧", "700");
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  const select = [...host.querySelectorAll<HTMLSelectElement>('table[aria-label="멤버 관리"] tbody tr')].find((line) => line.textContent!.includes("a@x"))!.querySelector("select")!;
  await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledOnce();
  await click([...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent?.startsWith("크레딧"))!);
  expect(host.querySelector<HTMLInputElement>('[aria-label="a 할당 크레딧"]')!.value).toBe("700");
});

it("그룹 편집 창도 추가 크레딧이 끝나면 먼저 묻는다", async () => {
  const confirm = vi.fn(() => false), apply = vi.fn();
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const credit = settings(3);
  credit.members[0] = member("a", "g1", 5000, 1000);
  const draft = draftFromSettings(credit);
  await act(async () => { root.render(<GroupEditor draft={draft} group={draft.groups[0]} onClose={() => {}} onApply={apply} />); });
  await act(async () => { host.querySelectorAll<HTMLInputElement>('[name="credit-limit-mode"]')[1].click(); });
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await click(button("저장"));
  expect(apply).toHaveBeenCalledOnce();
});

it("버전 1 서버의 방식·적용 인원은 보이지도 보내지도 않는다", async () => {
  const old = settings(3, [shared], { topup_use_version: 1 });
  expect(groupEditBody(old, draftFromSettings(old).groups[0], []).groups![0]).not.toHaveProperty("limit_mode");
  await open(old);
  expect(records()[1]).toBe("2026-12-15|추가 크레딧|—|+1,000|급한 컷");
});

const reload = async (next: MemberTableData) => { mocks.memberTable.mockResolvedValue(next); await act(async () => { root.render(<MemberTable workspaceId="ws1" reloadSignal={++signal} />); }); await settle(); };
let signal = 0;
const draftFor = async (use: string) => { await click(button("+ 추가 크레딧")); await type("추가 크레딧", "1000"); await type("추가 크레딧 날짜", TODAY); await choose(use); };
const alertText = () => host.querySelector('[role="alert"]')!.textContent;

it("첫 저장이라도 그사이 다시 읽은 값으로 확인한다 — 못 받게 된 대상·바뀐 조건·없어진 권한", async () => {
  await open(settings(3));
  await draftFor("member:b@x");
  await reload(table(together(4)));
  await click(button("저장"));
  expect(alertText()).toContain("용도를 다시 골라 주세요");
  await choose("group:g1");
  await reload(table(settings(5)));
  await click(button("저장"));
  expect(alertText()).toContain("그사이 바뀌었습니다");
  expect(note()).toBe("3명 각자 +1,000 · 12/31까지");
  const lost = table(settings(6));
  await reload({ ...lost, credit: null, caps: { ...lost.caps, credit: false } });
  if (button("저장")) await click(button("저장"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it("편집하는 사이 다른 저장이 끼어도 남이 바꾼 금액을 묻지 않고 덮지 않는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧 메모", "고친 메모");
  await reload(table(settings(4, [{ ...shared, credits: 2700 }])));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2,700"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it("입력 도중 서버가 용도를 모르는 판으로 바뀌면 409 뒤에도 보내지 않는다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(409, "conflict"));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧", "2000");
  mocks.memberTable.mockResolvedValue(table(settings(4, [], { topup_use_version: 1 })));
  await click(button("저장"));
  await click(button("저장"));
  expect(alertText()).toContain("취소한 뒤 다시");
  expect(mocks.saveCreditPlan).not.toHaveBeenCalled();
});

it("새로 넣고 답이 끊긴 사이 남이 고친 금액도 묻지 않고 덮지 않는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(settings(3));
  await draftFor("group:g1");
  mocks.memberTable.mockImplementation(async () => table(settings(5, [{ ...shared, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null, credits: 2700 }])));
  await click(button("저장"));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2,700"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
});

it("전체용 기록에 처음 용도를 정할 때도 바뀐 조건을 다시 확인하게 한다", async () => {
  const plain: CreditTopup = { ...shared, use: { kind: "workspace" } };
  mocks.saveTopup.mockResolvedValue(settings(6));
  await open(settings(3, [plain]));
  await edit();
  await choose("group:g1");
  await reload(table(together(4, [plain])));
  await click(button("저장"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(alertText()).toContain("그사이 바뀌었습니다");
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledOnce();
});

it.each([409, 503])("저장이 %i 로 실패한 뒤 조건이 바뀌어도 다시 확인하게 한다", async (status) => {
  const plain: CreditTopup = { ...shared, use: { kind: "workspace" } };
  mocks.saveTopup.mockRejectedValueOnce(new HttpError(status, "fail"));
  await open(settings(3, [plain]));
  await edit();
  await choose("group:g1");
  mocks.memberTable.mockResolvedValue(table(settings(4, [plain])));
  await click(button("저장"));
  await reload(table(together(5, [plain])));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledOnce();
  expect(alertText()).toContain("그사이 바뀌었습니다");
});

it("기간 종류나 기본 한도만 바뀌어도 대상 조건이 바뀐 것으로 본다", () => {
  const use = topupUseFromKey("group:g1"), sunday = { today: "2026-12-27" };
  const key = (patch: object) => { const value = settings(1, [], sunday); value.groups[0] = { ...value.groups[0], limit_period: "day", ...patch }; return topupTargetKey(value, use); };
  expect(new Set([key({}), key({ limit_period: "week" }), key({ monthly_limit: 7000 })]).size).toBe(3);
});

it.each([["적용 인원이 바뀌면", 2], ["서버가 용도를 모르는 판이 되면", 1]] as const)("다른 저장을 기다리는 사이 %s 삭제를 보내지 않는다", async (_name, version) => {
  vi.spyOn(dialogs, "askConfirm").mockResolvedValue(true);
  await open(settings(3, [shared]));
  let finish!: (value: CreditPlanSettings) => void;
  mocks.saveCreditPlan.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const assign = [...host.querySelectorAll<HTMLSelectElement>('table[aria-label="개인별 크레딧 사용량"] tbody tr:first-child select')][0];
  await act(async () => { assign.value = ""; assign.dispatchEvent(new Event("change", { bubbles: true })); });
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]')!);
  const after = settings(4, [version === 2 ? { ...shared, use: { ...shared.use!, active_count: 2 } } : shared], { topup_use_version: version });
  mocks.memberTable.mockResolvedValue(table(after));
  await act(async () => { finish(after); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledOnce();
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(host.textContent).toContain("저장하는 사이 내용이 바뀌었습니다");
});

it("구서버와 충돌을 합쳐도 방식을 보내지 않는다", () => {
  const old = (revision: number, memo: string | null) => { const value = settings(revision, [], { topup_use_version: 1 }); value.plan.note = memo; return value; };
  const base = old(1, null);
  for (const group of mergeCreditPlan(base, groupTermsBody(base, "g1", 100, "month"), old(2, "남의 메모")).value.groups!) expect(group).not.toHaveProperty("limit_mode");
});

it("이미 한도가 없는 그룹의 이름만 바꾸면 묻지 않는다", async () => {
  const confirm = vi.fn(() => false), apply = vi.fn();
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  const credit = settings(3);
  credit.members[3] = member("d", "g2", 500, 100);
  const draft = draftFromSettings(credit);
  await act(async () => { root.render(<GroupEditor draft={draft} group={draft.groups[1]} onClose={() => {}} onApply={apply} />); });
  await click(button("저장"));
  expect(confirm).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledOnce();
});

it("구서버는 용도 칸 없이 종전 저장을 쓴다", async () => {
  const old = settings(3, [], { topup_use_version: 1 });
  mocks.saveCreditPlan.mockResolvedValue({ ...old, plan: { ...old.plan, revision: 4 } });
  await open(old);
  await click(button("+ 추가 크레딧"));
  expect(useSelect()).toBeNull();
  await type("추가 크레딧", "1000");
  await click(button("저장"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(mocks.saveCreditPlan.mock.calls[0][1].topups[0]).not.toHaveProperty("use");
});

it("메인 합본은 추가분을 한 번만 더한다", () => {
  const sub = (id: string, boost: number): { id: string; table: MemberTableData; error: string } => ({ id, error: "", table: table({ ...settings(1), members: [member("a", "g1", 3000, boost, 700)] }) });
  const [person] = mainPeople([sub("s1", 1000), sub("s2", 0)]);
  expect([person.quota, person.remaining]).toEqual([7000, 5600]);
  expect(person.entries.map((entry) => entry.boost)).toEqual([1000, 0]);
});

const plainRow: CreditTopup = { ...shared, use: { kind: "workspace" } };
const toB: CreditTopup = { ...shared, use: { kind: "member", email: "b@x", shared: false, recipient_count: 1, start_day: "2026-12-01", end_day: "2026-12-31", active_count: 1 } };
const mySent = (revision: number) => settings(revision, [{ ...shared, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null }]);

it("새로 넣은 것을 확인한 뒤 남이 지웠으면 다시 저장해도 되살리지 않는다", async () => {
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(settings(3));
  await draftFor("group:g1");
  mocks.memberTable.mockImplementation(async () => table(mySent(4)));
  await click(button("저장"));
  await reload(table(settings(5)));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
  expect(alertText()).toContain("그사이 지워졌습니다");
});

it("답이 끊긴 뒤 다시 읽기 전에 지워졌을 수 있으면 먼저 묻고, 저장되지 않은 것이 분명하면 묻지 않는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockRejectedValue(new HttpError(503, "fail"));
  await open(settings(3));
  await draftFor("group:g1");
  await click(button("저장"));
  await click(button("저장")); // 판이 그대로라 앞 저장은 들어가지 않았다
  expect(confirm).not.toHaveBeenCalled();
  expect(mocks.saveTopup).toHaveBeenCalledTimes(2);
  await reload(table(settings(5)));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("지웠을 수 있습니다"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(2);
  confirm.mockResolvedValue(true);
  await click(button("저장"));
  expect(mocks.saveTopup.mock.calls[2][1]).toMatchObject({ action: "add", revision: 5 });
});

it.each(["group:g1", "workspace"])("고치는 사이 남이 다른 대상에게 더했으면 그 할당을 바꾸지 않는다(내 용도 %s)", async (use) => {
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [plainRow]));
  await edit();
  await type("추가 크레딧", "2000");
  await choose(use);
  await reload(table(settings(4, [toB])));
  await click(button("저장"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(alertText()).toContain("사람 b");
});

it("같은 대상에게 남이 먼저 더했으면 확인 창에 대상도 보인다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [plainRow]));
  await edit();
  await choose("group:g1");
  await reload(table(settings(4, [{ ...shared, credits: 2700 }])));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/2,700.*그룹 Artist/));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it("저장 뒤 다시 읽기가 실패해도 그룹 표의 할당·잔여가 저장된 값이다", async () => {
  const after = settings(4, [shared]);
  after.groups[0] = { ...after.groups[0], quota_total: 18000, remaining: 17500 };
  mocks.saveTopup.mockResolvedValue(after);
  await open(settings(3));
  await draftFor("group:g1");
  mocks.memberTable.mockRejectedValue(new TypeError("Failed to fetch"));
  await click(button("저장"));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  const line = host.querySelector('[aria-label="Artist 한도 방식"]')!.closest("tr")!.textContent;
  expect([...host.querySelectorAll("div")].find((item) => item.firstElementChild?.textContent?.startsWith("그룹 할당 크레딧 합계"))!.textContent).toContain("18,000");
  expect(line).toContain("17,500");
});

it("그룹 한도를 저장한 뒤 다시 읽기가 실패해도 할당·잔여가 저장된 값이다", async () => {
  const after = settings(4);
  after.groups[0] = { ...group("g1", "Artist", 5000, 3, "group"), quota_total: 5000, remaining: 4100 };
  mocks.saveCreditPlan.mockResolvedValue(after);
  await open(settings(3));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  mocks.memberTable.mockRejectedValue(new TypeError("Failed to fetch"));
  const mode = host.querySelector<HTMLSelectElement>('[aria-label="Artist 한도 방식"]')!;
  await act(async () => { mode.value = "group"; mode.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(mode.closest("tr")!.textContent).toContain("4,100");
});

it("그룹을 고치는 사이 남이 추가 크레딧을 더했으면 적용이 끝난다고 골라 정하게 한다", () => {
  const base = settings(1), latest = settings(2, [shared]);
  latest.members[0] = member("a", "g1", 5000, 1000);
  const body = groupTermsBody(base, "g1", 5000, "month", "group");
  const asked = mergeCreditPlan(base, body, latest);
  expect(asked.changes.filter((change) => change.conflict)).toEqual([expect.objectContaining({ path: "groups.g1.limit_mode", label: expect.stringContaining("적용이 끝남") })]);
  expect(asked.value.groups![0].limit_mode).toBe("person");
  expect(mergeCreditPlan(base, body, latest, { "groups.g1.limit_mode": "mine" }).value.groups![0].limit_mode).toBe("group");
  const removed = mergeCreditPlan(base, { ...body, groups: body.groups!.slice(1) }, latest);
  expect(removed.changes.filter((change) => change.conflict).map((change) => change.path)).toEqual(["groups.g1"]);
  // 편집을 시작할 때 이미 있던 추가분은 저장 전에 물었고, 이름만 바꾸면 끝나지 않는다
  expect(mergeCreditPlan(latest, groupTermsBody(latest, "g1", 5000, "month", "group"), { ...latest, plan: { ...latest.plan, revision: 3 } }).changes).toEqual([]);
  expect(mergeCreditPlan(base, groupTermsBody(base, "g1", 5000, "month"), latest).changes.some((change) => change.conflict)).toBe(false);
});

it.each([
  ["적용 인원", (credit: CreditPlanSettings) => { credit.topups = [{ ...shared, use: { ...shared.use!, active_count: 2 } }]; }],
  ["금액", (credit: CreditPlanSettings) => { credit.topups = [{ ...shared, credits: 2700 }]; }],
  ["기록 삭제", (credit: CreditPlanSettings) => { credit.topups = []; }],
])("줄을 서는 사이 앞선 저장의 답에서 %s이(가) 달라졌으면 보내지 않는다", async (_name, change) => {
  let finish!: (value: CreditPlanSettings) => void;
  mocks.saveCreditPlan.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await open(settings(3, [shared]));
  await click(host.querySelector<HTMLButtonElement>('[role="tab"]')!);
  const assign = host.querySelector<HTMLSelectElement>('[aria-label="e 크레딧 그룹"]')!;
  await act(async () => { assign.value = "g2"; assign.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent?.startsWith("크레딧"))!.click(); });
  await edit();
  await type("추가 크레딧", "2000");
  await click(button("저장"));
  const after = settings(4); change(after);
  mocks.memberTable.mockResolvedValue(table(after));
  await act(async () => { finish(after); }); await settle(); await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledOnce();
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  expect(alertText()).toContain("저장하는 사이 내용이 바뀌었습니다");
});

const active = (count: number, extra: Partial<CreditTopup> = {}): CreditTopup => ({ ...shared, ...extra, use: { ...shared.use!, active_count: count } });

it("고치는 사이 적용 인원이 바뀌면 저장을 누를 때 지금 인원을 보이고 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockRejectedValue(new HttpError(503, "fail"));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧", "2000");
  await reload(table(settings(4, [active(2)])));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/인원.*바뀌었습니다[^]*2명/));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await click(button("저장"));
  await click(button("저장")); // 이미 확인한 인원이면 실패 뒤 다시 묻지 않는다
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(mocks.saveTopup).toHaveBeenCalledTimes(2);
  await reload(table(settings(5, [active(1)])));
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledTimes(3);
});

it("새로 넣고 답이 끊긴 사이 적용 인원이 바뀌었어도 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(settings(3));
  await draftFor("group:g1");
  mocks.memberTable.mockImplementation(async () => table(settings(5, [active(2, { id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null })])));
  await click(button("저장"));
  await type("추가 크레딧", "2000");
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2명"));
  expect(mocks.saveTopup).toHaveBeenCalledTimes(1);
});

it("다른 저장을 기다리다 적용 인원이 바뀌어 멈췄으면, 다시 누를 때도 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧", "2000");
  let finish!: (value: CreditPlanSettings) => void;
  mocks.saveCreditPlan.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const assign = host.querySelector<HTMLSelectElement>('table[aria-label="개인별 크레딧 사용량"] tbody tr:first-child select')!;
  await act(async () => { assign.value = ""; assign.dispatchEvent(new Event("change", { bubbles: true })); });
  await click(button("저장"));
  const after = settings(4, [active(2)]);
  mocks.memberTable.mockResolvedValue(table(after));
  await act(async () => { finish(after); });
  await settle(); await settle();
  expect(alertText()).toContain("저장하는 사이 내용이 바뀌었습니다");
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("2명"));
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it("새로 넣을 때 고른 그룹의 받을 인원만 바뀌어도 다시 확인하게 한다", async () => {
  await open(settings(3));
  await draftFor("group:g1");
  const fewer = settings(4);
  fewer.groups[0] = { ...fewer.groups[0], topup_recipients: 2 };
  await reload(table(fewer));
  await click(button("저장"));
  expect(alertText()).toContain("그사이 바뀌었습니다");
  expect(mocks.saveTopup).not.toHaveBeenCalled();
});

it.each(["한도 방식", "그룹 삭제"])("그룹 편집(%s)도 연 때의 적용 인원을 기준으로 본다", (kind) => {
  const boosted = (revision: number, names: string[]) => {
    const value = settings(revision, [active(names.length)]);
    value.members = value.members.map((m) => (names.includes(m.name) ? member(m.name, "g1", 5000, 1000) : m));
    return value;
  };
  const base = boosted(1, ["a", "b", "c"]);
  const body = groupTermsBody(base, "g1", 5000, "month", kind === "한도 방식" ? "group" : undefined);
  if (kind === "그룹 삭제") body.groups = body.groups!.slice(1);
  const asks = (latest: CreditPlanSettings) => mergeCreditPlan(base, body, latest).changes.some((change) => change.conflict);
  expect(asks(boosted(2, ["a", "b"]))).toBe(true);
  expect(asks(boosted(2, ["a", "b", "c"]))).toBe(false);
});

// 저장 전 조합 — 1,000(3명)을 2,000 으로 고치는 사이 저장된 값이 [금액, 적용 인원]으로 바뀐다. 2,000 = 내 입력과 같음
describe.each([
  [1000, 3, false], [1000, 2, true],
  [2000, 3, false], [2000, 2, true],
  [2700, 3, true], [2700, 2, true],
])("저장 전 조합: 지금 값 %i · %i명", (amount, count, asks) => {
  const start = async () => {
    const confirm = vi.fn(() => false);
    vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
    mocks.saveTopup.mockResolvedValue(settings(5));
    await open(settings(3, [shared]));
    await edit();
    await type("추가 크레딧", "2000");
    return confirm;
  };
  const press = async (confirm: Mock) => {
    await click(button("저장"));
    expect(confirm).toHaveBeenCalledTimes(asks ? 1 : 0);
    if (asks) {
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`${count}명 적용 중`));
      expect(mocks.saveTopup).not.toHaveBeenCalled();
      confirm.mockResolvedValue(true);
      await click(button("저장"));
    }
    expect(mocks.saveTopup).toHaveBeenCalledOnce();
    expect(mocks.saveTopup.mock.calls[0][1]).toMatchObject({ action: "update", revision: 4, credits: 2000 });
  };

  it(`누르기 전에 바뀌면 ${asks ? "묻는다" : "묻지 않고 보낸다"}`, async () => {
    const confirm = await start();
    await reload(table(settings(4, [active(count, { credits: amount })])));
    await press(confirm);
  });

  const changed = amount !== 1000 || count !== 3;
  it(`기다리는 중에 바뀌면 ${changed ? "보내지 않고, 다시 누를 때 같은 기준으로 본다" : "그대로 보낸다"}`, async () => {
    const confirm = await start();
    let finish!: (value: CreditPlanSettings) => void;
    mocks.saveCreditPlan.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const assign = host.querySelector<HTMLSelectElement>('table[aria-label="개인별 크레딧 사용량"] tbody tr:first-child select')!;
    await act(async () => { assign.value = ""; assign.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(button("저장"));
    const after = settings(4, [active(count, { credits: amount })]);
    mocks.memberTable.mockResolvedValue(table(after));
    await act(async () => { finish(after); });
    await settle(); await settle();
    if (!changed) {
      expect(confirm).not.toHaveBeenCalled();
      expect(mocks.saveTopup).toHaveBeenCalledOnce();
      expect(mocks.saveTopup.mock.calls[0][1]).toMatchObject({ action: "update", revision: 4, credits: 2000 });
      return;
    }
    expect(mocks.saveTopup).not.toHaveBeenCalled();
    expect(alertText()).toContain("저장하는 사이 내용이 바뀌었습니다");
    await press(confirm);
  });
});

/** 답이 끊긴 뒤 저장된 값이 보이는 두 길 — 닿았음: 실패 직후 조회에 보인다 · 안 닿음: 그때는 그대로고 나중에 남이 바꾼 값이 보인다 */
const loseAnswer = async (reached: boolean, before: () => CreditTopup[], after: () => CreditTopup[]) => {
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(settings(9));
  mocks.memberTable.mockImplementation(async () => table(reached ? settings(4, after()) : settings(3, before())));
  await click(button("저장"));
  expect(mocks.saveTopup).toHaveBeenCalledOnce();
  if (!reached) await reload(table(settings(4, after())));
};
/** 묻는 경우: 거절하면 보내지 않고, 받아들이면 보낸다 */
const pressAfterLoss = async (confirm: Mock, asks: boolean, value: number, stored: string) => {
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledTimes(asks ? 1 : 0);
  if (asks) {
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(stored));
    expect(mocks.saveTopup).toHaveBeenCalledOnce();
    confirm.mockResolvedValue(true);
    await click(button("저장"));
  }
  expect(mocks.saveTopup).toHaveBeenCalledTimes(2);
  expect(mocks.saveTopup.mock.calls[1][1]).toMatchObject({ action: "update", revision: 4, credits: value });
};
const lossCases = (stored: number[], mine: number[]) => stored.flatMap((amount) => mine.flatMap((value) => [3, 2].flatMap((count) => [true, false].map((reached) => ({ amount, value, count, reached, way: reached ? "닿았음" : "안 닿음" })))));

// 1,000(3명)을 2,000 으로 보내다 답이 끊겼다
it.each(lossCases([1000, 2000, 2700], [2000, 3000]))("답이 끊긴 뒤 조합(수정·$way): 저장된 값 $amount · $count명, 내 입력 $value", async ({ amount, value, count, reached }) => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [shared]));
  await edit();
  await type("추가 크레딧", "2000");
  await loseAnswer(reached, () => [shared], () => [active(count, { credits: amount })]);
  await type("추가 크레딧", String(value));
  await pressAfterLoss(confirm, count !== 3 || (amount !== 1000 && amount !== value), value, `${amount.toLocaleString("en-US")} · 급한 컷 · 그룹 Artist · ${count}명 적용 중`);
});

// 새 기록 1,000 을 그룹(3명)에 보내다 답이 끊겼다
it.each(lossCases([1000, 2700], [1000, 3000]))("답이 끊긴 뒤 조합(새로 넣기·$way): 저장된 값 $amount · $count명, 내 입력 $value", async ({ amount, value, count, reached }) => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3));
  await draftFor("group:g1");
  await loseAnswer(reached, () => [], () => [active(count, { id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null, credits: amount })]);
  await type("추가 크레딧", String(value));
  await pressAfterLoss(confirm, count !== 3 || amount !== value, value, `${amount.toLocaleString("en-US")} · 그룹 Artist · ${count}명 적용 중`);
});

it("전체용으로 넣다 답이 끊긴 뒤 용도를 바꾸면, 저장된 값을 보이고 묻는다", async () => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3));
  await draftFor("workspace");
  await loseAnswer(true, () => [], () => [{ ...plainRow, id: mocks.saveTopup.mock.calls[0][1].id, day: TODAY, note: null }]);
  await choose("group:g1");
  await click(button("저장"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(mocks.saveTopup).toHaveBeenCalledOnce();
});

it.each([true, false])("삭제의 답이 끊긴 뒤 남이 고쳤으면, 다시 지울 때 지금 금액·인원을 보이고 묻는다(닿았음 %s)", async (reached) => {
  const confirm = vi.fn(() => true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  await open(settings(3, [shared]));
  mocks.saveTopup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  mocks.memberTable.mockResolvedValue(table(reached ? settings(4) : settings(4, [active(2, { credits: 2700 })])));
  const remove = () => host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]');
  await click(remove()!);
  expect(host.textContent).not.toContain("입력 유지 · 다시 저장");
  if (reached) { expect(remove()).toBeNull(); return; }
  confirm.mockResolvedValue(false);
  await click(remove()!);
  expect(confirm).toHaveBeenLastCalledWith("2026-12-15 추가 크레딧 2,700을 삭제할까요?\n2명의 이번 기간 할당에서도 빠집니다.");
  expect(mocks.saveTopup).toHaveBeenCalledOnce();
});
