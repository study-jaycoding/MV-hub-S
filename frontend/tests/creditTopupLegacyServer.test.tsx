// @vitest-environment jsdom
// 용도를 모르는(또는 미완성 버전 1) 서버가 준 추가 크레딧의 use 는 manageApi 에서 버린다 — 화면 어디에도 새지 않는다.
// manageApi 를 가짜로 바꾸지 않고 그 아래 jsonFetch 만 바꾼다.
import * as dialogs from "../src/lib/askConfirm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemberTable } from "../src/components/manage/MemberTable";
import { useManageEditConflict } from "../src/components/manage/useManageEditConflict";
import type { CreditPlanSettings } from "../src/lib/creditPlan";
import { HttpError } from "../src/lib/http";
import { manageApi } from "../src/lib/manageApi";

const jsonFetch = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/http", async (original) => ({ ...(await original<typeof import("../src/lib/http")>()), jsonFetch }));
vi.mock("../src/api", () => ({ api: { models: async () => [], members: async () => [] } }));

const use = { kind: "group", group_id: "g1", shared: false, recipient_count: 3, start_day: "2026-12-01", end_day: "2026-12-31", active_count: 3 };
const credit = (version?: number) => ({ workspace_id: "ws1", month: "2026-12", today: "2026-12-22", ...(version ? { topup_use_version: version } : {}),
  plan: { monthly_topup: null, note: null, revision: 3, updated_at: null }, members: [], topups: [{ id: "t1", day: "2026-12-15", credits: 1000, note: "급한 컷", use }],
  groups: [{ id: "g1", name: "Artist", monthly_limit: 5000, limit_period: "month", remaining: 5000, member_count: 3, used_month: 0, unknown_month: 0, unknown_since_base: 0, estimated: false }] });
const table = (version?: number) => ({ workspace_id: "ws1", cycle_start: "2026-12-01", cycle_end: "2026-12-31", rows: [], projects: [], groups: credit(version).groups, credit: credit(version), caps: { account: true, credit: true, project_roles: true } });

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  jsonFetch.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); await settle(); };

it.each([[undefined, false], [1, false], [2, true]])("버전 %s 서버의 배분 정보가 수정·삭제할 때 보이는가: %s", async (version, shown) => {
  const confirm = vi.fn(() => false);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => confirm(message));
  jsonFetch.mockResolvedValue(table(version));
  await act(async () => { root.render(<MemberTable workspaceId="ws1" />); });
  await settle();
  await click([...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent?.startsWith("크레딧"))!);
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 삭제"]')!);
  expect(confirm).toHaveBeenCalledWith(shown ? expect.stringContaining("3명") : "2026-12-15 추가 크레딧 1,000을 삭제할까요?");
  await click(host.querySelector<HTMLButtonElement>('[aria-label="2026-12-15 추가 크레딧 수정"]')!);
  expect(host.textContent!.includes("더해 준 할당도")).toBe(shown);
});

it.each([1, 2])("설정을 돌려주는 네 응답 모두 버전 %i 에 맞게 use 를 버리거나 남긴다", async (version) => {
  jsonFetch.mockImplementation(async (url: string) => (url.includes("member-table") ? table(version) : credit(version)));
  const body = {} as never;
  const all = [await manageApi.creditPlanSettings("ws1"), await manageApi.saveCreditPlan("ws1", body), await manageApi.saveTopup("ws1", body), (await manageApi.memberTable("ws1")).credit!];
  expect(all.map((item) => "use" in item.topups[0])).toEqual([1, 2, 3, 4].map(() => version === 2));
});

it("409 가 실어 온 최신 설정의 use 도 버린다 — 버전 1 서버의 배분 정보로 충돌 창을 띄우지 않는다", async () => {
  jsonFetch.mockResolvedValueOnce(credit(1));
  const base = await manageApi.creditPlanSettings("ws1");
  const latest = { ...credit(1), plan: { ...credit(1).plan, revision: 4 } };
  jsonFetch.mockRejectedValueOnce(new HttpError(409, JSON.stringify({ kind: "manage_edit_conflict", latest, latest_revision: 4, changes: [], history_complete: true })))
    .mockResolvedValueOnce({ ...latest, plan: { ...latest.plan, revision: 5 } });
  let save!: ReturnType<typeof useManageEditConflict>["saveCredit"];
  const Host = () => { const conflict = useManageEditConflict(); save = conflict.saveCredit; return conflict.dialog; };
  await act(async () => { root.render(<Host />); });
  let saved: CreditPlanSettings | undefined;
  await act(async () => { void save("ws1", base, { revision: 3, note: null }).then((value) => { saved = value; }); });
  await settle();
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(saved?.plan.revision).toBe(5);
});
