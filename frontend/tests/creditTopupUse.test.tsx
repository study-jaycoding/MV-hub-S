// @vitest-environment jsdom
// 추가 크레딧의 용도(워크스페이스 전체·그룹·사람)와 이번 기간 추가분 — docs/CREDIT_QUOTA_DESIGN.md
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemberTable } from "../src/components/manage/MemberTable";
import { topupEndDay, topupShare, topupUseFromKey, topupUseKey, type CreditPlanMember, type CreditPlanSettings, type CreditTopup } from "../src/lib/creditPlan";
import { HttpError } from "../src/lib/http";
import { mainPeople, type MemberTableData, type MemberTableRow } from "../src/lib/memberTable";

const mocks = vi.hoisted(() => ({ memberTable: vi.fn(), saveCreditPlan: vi.fn(), saveTopup: vi.fn(), models: vi.fn(), members: vi.fn(), projectFolder: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: { memberTable: mocks.memberTable, saveCreditPlan: mocks.saveCreditPlan, saveTopup: mocks.saveTopup } }));
vi.mock("../src/api", () => ({ api: { models: mocks.models, members: mocks.members, projectFolder: mocks.projectFolder } }));

const TODAY = "2026-12-22";
const group = (id: string, name: string, limit: number | null, count: number) => ({ id, name, monthly_limit: limit, limit_period: "month" as const, remaining: limit, quota_total: limit === null ? null : limit * count, member_count: count, used_month: 0, unknown_month: 0, unknown_since_base: 0, estimated: false });
const member = (name: string, groupId: string | null, base: number | null, boost = 0, used = 0): CreditPlanMember => ({
  email: `${name}@x`, name, workspace_role: "member", is_available: true, group_id: groupId, quota: null, quota_source: "auto",
  quota_base: base, quota_boost: boost, quota_effective: base === null ? null : base + boost, used_period: used, unknown_period: 0, remaining: base === null ? null : base + boost - used,
});
const settings = (revision: number, topups: CreditTopup[] = [], extra: Partial<CreditPlanSettings> = {}): CreditPlanSettings => ({
  workspace_id: "ws1", month: "2026-12", today: TODAY, cycle_start: "2026-12-01", cycle_end: "2026-12-31", topup_use_version: 1,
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
const useSelect = () => host.querySelector<HTMLSelectElement>('[aria-label="추가 크레딧 용도"]')!;
const choose = async (value: string) => { await act(async () => { useSelect().value = value; useSelect().dispatchEvent(new Event("change", { bubbles: true })); }); };
const note = () => host.querySelector(".mtable-topup-note span")!.textContent;
const records = () => [...host.querySelectorAll('table[aria-label="크레딧 기록"] tbody tr')].map((tr) => [...tr.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent).join("|"));

const shared: CreditTopup = { id: "t1", day: "2026-12-15", credits: 1000, note: "급한 컷", use: { kind: "group", group_id: "g1", recipient_count: 3, min_credits: 333.33, max_credits: 333.34, start_day: "2026-12-01", end_day: "2026-12-31", active_count: 3 } };

it("나눈 몫·기간 끝날·용도 열쇠 계산", () => {
  expect(topupShare(1000, 3)).toEqual([333.33, 333.34]);
  expect(topupShare(1000, 2)).toEqual([500, 500]);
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
  expect([...useSelect().options].map((option) => option.value)).toEqual(["workspace", "group:g1", "member:a@x", "member:b@x", "member:c@x"]);
  await type("추가 크레딧", "1000");
  expect(note()).toBe("");
  await choose("group:g1");
  expect(note()).toBe("3명에게 333.33~333.34씩 · 12/31까지");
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

it("기록에는 용도·나눈 몫·끝나는 날이, 사람 줄에는 이번 기간 추가분이 보인다", async () => {
  const over: CreditTopup = { ...shared, id: "t2", day: "2026-11-10", note: null, use: { kind: "member", email: "a@x", recipient_count: 1, min_credits: 500, max_credits: 500, start_day: "2026-11-01", end_day: "2026-11-30", active_count: 0 } };
  const credit = settings(3, [shared, over, { id: "t3", day: "2026-11-01", credits: 500, note: null, use: { kind: "workspace" } }]);
  credit.members[1] = member("b", "g1", 5000, 333.33, 100);
  await open(credit);
  expect(records().slice(1, 4)).toEqual([
    "2026-12-15|추가 크레딧|그룹 Artist|+1,000|급한 컷 3명에게 333.33~333.34씩 · 12/31까지",
    "2026-11-10|추가 크레딧|사람 a|+1,000|11/30 끝남",
    "2026-11-01|추가 크레딧|워크스페이스 전체|+500|—",
  ]);
  const cells = host.querySelectorAll('table[aria-label="개인별 크레딧 사용량"] tbody tr')[1].querySelectorAll("td");
  expect(cells[4].textContent).toContain("이번 기간 +333.33");
  expect(cells[4].querySelector("input")!.placeholder).toBe("그룹 5,000"); // 비우면 돌아갈 기본 몫 — 추가분을 섞지 않는다
  expect(cells[6].textContent).toBe("5,233.33");
});

it("나눈 기록은 대상을 바꾸지 않고, 전체용이던 기록에는 처음 한 번 용도를 정한다", async () => {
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
  vi.stubGlobal("confirm", confirm);
  mocks.saveTopup.mockResolvedValue(settings(4));
  await open(settings(3, [shared]));
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]')!);
  expect(confirm).toHaveBeenCalledWith("2026-12-15 추가 크레딧 1,000을 삭제할까요?\n3명의 이번 기간 할당에서도 빠집니다.");
  expect(mocks.saveTopup).toHaveBeenCalledWith("ws1", { action: "delete", revision: 3, id: "t1" });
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

it("구서버는 용도 칸 없이 종전 저장을 쓴다", async () => {
  const old = settings(3, [], { topup_use_version: undefined });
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
