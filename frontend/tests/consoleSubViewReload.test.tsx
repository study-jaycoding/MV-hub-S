// @vitest-environment jsdom
// 서브 화면(그룹·참가자·크레딧)도 다른 관리자의 변경을 따라간다(2026-10-03 점검 L3-5) — 단 열린 편집 창의 기준값은 연 순간 그대로.
// 재조회가 기준을 바꾸면 창의 옛 값이 새 revision 으로 실려 충돌 없이 덮인다(Codex 검토).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConsoleSubView } from "../src/components/manage/console/ConsoleSubView";
import { useManageEditConflict } from "../src/components/manage/useManageEditConflict";

const mocks = vi.hoisted(() => ({ creditPlan: vi.fn(), creditPlanSettings: vi.fn(), memberTable: vi.fn(), saveCreditPlan: vi.fn() }));
vi.mock("../src/lib/manageApi", () => ({ manageApi: mocks }));
vi.mock("../src/api", () => ({ api: { hfWorkspaceMembers: async () => ({
  selected_workspace: { id: "a", name: "A" }, workspace_id: "a", caller_ok: false,
}) } }));

const member = (email: string) => ({ email, name: email.split("@")[0], group_id: "g1", quota: null, quota_effective: null, used_period: 0, remaining: null, is_available: true });
const settings = (revision: number, emails: string[], auto = true) => ({ workspace_id: "a", month: "2026-11",
  plan: { monthly_topup: 100, monthly_topup_source: "manual", recurring_topup: 100, recurring_auto: auto, recurring_period: "month",
    recurring_anchor: null, topup_day: 1, note: null, revision, updated_at: null },
  groups: [{ id: "g1", name: "애니", monthly_limit: null, member_count: emails.length, used_month: 0, unknown_month: 0, remaining: null, unknown_since_base: 0, estimated: false }],
  members: emails.map(member), topups: [] });
const SUB = { id: "a", name: "A", monthly_topup: 100, monthly_topup_source: "manual", recurring_auto: true, recurring_period: "month",
  recurring_anchor: null, topup_day: 1, next_topup_day: "2026-12-01", cycle_start: "2026-11-01", cycle_end: "2026-11-30",
  topups_cycle: { count: 0, credits: 0 }, used_cycle: 0, unknown_cycle: 0 } as never;

function Host({ signal, sub = SUB, headAction }: { signal: number; sub?: never; headAction?: React.ReactNode }) {
  const conflict = useManageEditConflict();
  return <>{conflict.dialog}<ConsoleSubView workspaceId="a" name="A" tier="sub" sub={sub} today="2026-11-03" canEdit conflict={conflict} onChanged={() => {}} reloadSignal={signal} headAction={headAction} /></>;
}

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.creditPlan.mockResolvedValue({ groups: [], topups: [] });
  mocks.creditPlanSettings.mockResolvedValue(settings(1, ["lee@a.b"]));
  mocks.memberTable.mockResolvedValue({ caps: { project_roles: false }, rows: [], projects: [] });
  mocks.saveCreditPlan.mockImplementation(async () => settings(3, ["lee@a.b"]));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const render = async (signal: number, sub?: never) => { await act(async () => { root.render(<Host signal={signal} sub={sub} />); }); await settle(); };
const peopleRows = () => [...host.querySelectorAll(".usage-table tbody tr")].filter((tr) => tr.textContent?.includes("@"));

it("관리 표 단추는 머리의 그룹 탭 바로 앞에, 세로줄로 나눠 둔다(Jay 2026-12-16)", async () => {
  await act(async () => { root.render(<Host signal={0} headAction={<button type="button" aria-label="관리 표" />} />); });
  await settle();
  const tools = host.querySelector(".usage-head .wc-head-tools")!;
  expect([...tools.children].map((el) => el.getAttribute("aria-label") ?? el.className)).toEqual(["관리 표", "wc-head-split", "usage-segmented wc-subtabs"]);
  expect(tools.querySelector('[role="tab"]')?.textContent).toBe("그룹");
});

it.each([["api", "합계에 안 든 기록 2건"], ["facts", "미상 2건"]] as const)("크레딧 탭 주기 사용의 미확인 건수 앞말이 %s 기준을 따른다", async (basis, text) => {
  await render(0, { ...(SUB as object), used_cycle: 10, unknown_cycle: 2, cycle_usage: { basis } } as never);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  const cell = [...host.querySelectorAll(".credit-pool-grid > div")].find((div) => div.textContent?.startsWith("이번 주기 사용"));
  expect(cell?.textContent).toContain(text);
});

it("다른 관리자가 참가자를 넣으면 변경 신호(reloadSignal)에 따라 명단을 다시 읽는다", async () => {
  await render(0);
  expect(peopleRows()).toHaveLength(1);
  mocks.creditPlanSettings.mockResolvedValue(settings(2, ["lee@a.b", "kim@a.b"]));
  await render(1);
  expect(peopleRows()).toHaveLength(2);
});

it("다시 읽어도 열린 크레딧 창의 기준은 연 순간의 설정 그대로다", async () => {
  await render(0);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button.wc-btn")].find((b) => b.textContent?.includes("크레딧"))!.click(); });
  mocks.creditPlanSettings.mockResolvedValue(settings(2, ["lee@a.b"], false)); // 그사이 B 가 수동으로 바꿈
  // 개요의 이 서브 줄(sub)도 재조회로 수동이 된다 — 창은 연 순간의 값과 비교해야 날짜를 안 건드린 것으로 본다(Codex 2라운드 A-2)
  await render(1, { ...(SUB as object), recurring_auto: false, next_topup_day: null } as never);
  const input = host.querySelector<HTMLInputElement>("#wc-recurring")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => { setter?.call(input, "200"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".wc-dialog button.pri")!.click(); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalled();
  const body = mocks.saveCreditPlan.mock.calls[0][1] as Record<string, unknown>;
  expect(body.revision).toBe(1);
  expect("topup_day" in body).toBe(false); // 금액만 고쳤다 — 충전일·기준 날짜는 보내지 않는다(CXF-3)
  expect("recurring_anchor" in body).toBe(false);
});

it("충전일 칸은 처음부터 오늘을 보이지만, 달력에서 오늘을 고르면 충전일을 오늘로 바꾼다", async () => {
  await render(0); // 다음 충전일은 12월 1일
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button.wc-btn")].find((b) => b.textContent?.includes("크레딧"))!.click(); });
  const day = host.querySelector<HTMLInputElement>("#wc-recurring-day")!;
  expect(day.value).toBe("2026-11-03");
  await act(async () => { day.click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>('.date-pop [aria-label="2026-11-3"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".wc-dialog button.pri")!.click(); });
  await settle();
  const body = mocks.saveCreditPlan.mock.calls[0][1] as Record<string, unknown>;
  expect(body.topup_day).toBe(3);
});

// 23회차(조작 규칙 50, Codex 전수 검토): 저장과 뒤의 다시 읽기를 한 try 로 묶어, 저장은 됐는데 다시 읽기만 실패해도 "저장하지 못했습니다"가
//  뜨고 창이 열린 채 남았다 — 거기서 다시 저장하면 추가 크레딧이 새 id 로 한 번 더 기록된다(병합 창이 둘 다 살린다).
it("추가 크레딧 — 응답만 끊긴 뒤 다시 저장해도 같은 id 를 보내 한 건으로 남는다", async () => {
  await render(0);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button.wc-btn")].find((b) => b.textContent?.includes("크레딧"))!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.wc-dialog [role="radio"]')].find((b) => b.textContent === "추가")!.click(); });
  const credits = host.querySelector<HTMLInputElement>("#wc-add-credits")!;
  await act(async () => { setter?.call(credits, "100"); credits.dispatchEvent(new Event("input", { bubbles: true })); });
  mocks.saveCreditPlan.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  for (let i = 0; i < 2; i++) { await act(async () => { host.querySelector<HTMLButtonElement>(".wc-dialog button.pri")!.click(); }); await settle(); }
  const ids = mocks.saveCreditPlan.mock.calls.map((call) => (call[1] as { topups: { id: string }[] }).topups[0].id);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});

it("추가 크레딧 — 저장은 됐는데 화면 다시 읽기가 실패해도 창은 닫히고 '저장됨'으로 알린다(다시 저장해 두 번 기록되지 않는다)", async () => {
  await render(0);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button.wc-btn")].find((b) => b.textContent?.includes("크레딧"))!.click(); });
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.wc-dialog [role="radio"]')].find((b) => b.textContent === "추가")!.click(); });
  const credits = host.querySelector<HTMLInputElement>("#wc-add-credits")!;
  await act(async () => { setter?.call(credits, "100"); credits.dispatchEvent(new Event("input", { bubbles: true })); });
  mocks.creditPlan.mockRejectedValueOnce(new Error("offline")); // 저장 바로 뒤의 다시 읽기만 실패한다
  await act(async () => { host.querySelector<HTMLButtonElement>(".wc-dialog button.pri")!.click(); });
  await settle();
  expect(mocks.saveCreditPlan).toHaveBeenCalledTimes(1);
  expect((mocks.saveCreditPlan.mock.calls[0][1] as { topups: { credits: number }[] }).topups.map((item) => item.credits)).toEqual([100]);
  expect(host.querySelector(".wc-dialog")).toBeNull(); // 전엔 열린 채 남았다 — 다시 누르면 한 번 더 기록된다
  expect(host.textContent).toContain("저장됨 · 추가 크레딧");
  expect(host.textContent).toContain("화면을 다시 읽지 못했습니다");
  expect(host.textContent).not.toContain("저장하지 못했습니다");
});

it.each([[undefined, false], [1, false], [2, true]])("추가 크레딧의 용도는 용도를 아는 서버(버전 %s)에서만 보인다", async (version, shown) => {
  const topups = [{ id: "t1", day: "2026-11-02", credits: 500, note: "급한 컷", use: { kind: "group", group_id: "g1" } }];
  mocks.creditPlanSettings.mockResolvedValue({ ...settings(1, ["lee@a.b"]), topups, topup_use_version: version });
  await render(0);
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "크레딧")!.click(); });
  expect(host.textContent).toContain("급한 컷");
  expect(host.textContent!.includes("그룹 애니 · 급한 컷")).toBe(shown);
});
