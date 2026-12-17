// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConsoleSubView } from "../src/components/manage/console/ConsoleSubView";
import { setAccountScope, setConnectionKey } from "../src/lib/accountScope";
import { setLang } from "../src/lib/i18n";
import { formatBalanceAbsolute } from "../src/lib/format";
import { HttpError, setAuthToken } from "../src/lib/http";

const api = vi.hoisted(() => ({
  creditPlan: vi.fn(), creditPlanSettings: vi.fn(), memberTable: vi.fn(), syncHfRoster: vi.fn(),
  hfWorkspaceMembers: vi.fn(), saveCredit: vi.fn(), changed: vi.fn(), sharedServerStatus: vi.fn(),
}));
vi.mock("../src/lib/manageApi", () => ({ manageApi: api }));
vi.mock("../src/api", () => ({ api }));
vi.mock("../src/lib/sharedApi", () => ({ sharedApi: api }));

const group = { name: "Practice", id: "g", monthly_limit: null, member_count: 3, limit_period: "month" };
const members = ["Owner", "Admin", "Member", null].map((hf_role, i) => ({
  email: `artist${i}@example.test`, name: `작업자${i}`, hf_role, hf_status: i === 2 ? "pending" : i === 3 ? null : "active",
  is_available: i !== 3, group_id: i ? "g" : null,
}));
const settings = (revision = 1, workspace_id = "a") => ({
  workspace_id, members, groups: [group], topups: [], plan: { revision, monthly_topup: 0, note: null },
  hf_synced_at: "2025-04-01T00:00:00Z",
  hidden_members: [{ email: "left@example.test", name: "떠난 사람", last_group: "Old", hidden_at: "2026-09-01T00:00:00Z" }],
});
const snapshot = {
  workspace_id: "a", caller_role: "Owner", complete: true,
  members: members.slice(0, 3).map((m, i) => ({
    email: m.email, hf_role: m.hf_role, hf_status: m.hf_status, group_name: i ? "Practice" : null, you: i === 0,
  })),
};
const local = { ...snapshot, selected_workspace: { id: "a", name: "Studio" }, caller_ok: true };
const target = { email: members[1].email, before: "Old", after: "Practice", hide: false };
const done = {
  revision: 2, changed: true, group_changed: 1, added: 1, restored: 0, hidden: 0, changes: [target],
  added_emails: [members[2].email], hidden_emails: [], restored_emails: [],
  new_groups: ["Practice"], renamed_groups: {}, needs_confirm: {}, needs_mapping: null,
};
const noChange = { ...done, revision: 1, changed: false, group_changed: 0, added: 0, changes: [], added_emails: [], new_groups: [] };
const mapping = { groups: { Practice: [members[1].email], New: [members[2].email] },
  candidates: [{ id: "old", name: "Old" }], fingerprint: "pair-fingerprint" };
const confirm = {
  bulk_hide: { targets: [{ ...target, hide: true }], fingerprint: "bulk" },
  quota_loss: { targets: [{ ...target, quota: 100, after: null }], fingerprint: "quota" },
  model_release: { targets: [target], fingerprint: "model" },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}
let root: Root, host: HTMLDivElement;
const times = () => Object.keys(sessionStorage).filter(key => key.startsWith("wc.hfSync."));
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
const render = async ({ ws = "a", canEdit = true, tier = "sub" as "main" | "sub", signal = 0, conflict = false, contextKey = "account" } = {}) => {
  await act(async () => {
    root.render(<StrictMode><ConsoleSubView workspaceId={ws} name="Studio" tier={tier} today="2026-12-17"
      canEdit={canEdit} conflict={{ active: conflict, dialog: null, saveCredit: api.saveCredit, savePlanning: vi.fn() }}
      reloadSignal={signal} contextKey={contextKey} onChanged={api.changed} /></StrictMode>);
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear(); setAccountScope("pm@example.test"); setConnectionKey("one");
  Object.values(api).forEach(mock => mock.mockReset());
  api.creditPlan.mockResolvedValue({ groups: [], topups: [] });
  api.creditPlanSettings.mockImplementation(async (ws) => settings(1, ws));
  api.memberTable.mockResolvedValue({ caps: { project_roles: false }, projects: [], rows: [] });
  api.hfWorkspaceMembers.mockResolvedValue(local);
  api.syncHfRoster.mockResolvedValue(done);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); setLang("ko"); host.remove(); sessionStorage.clear(); setConnectionKey(""); setAuthToken(null);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("한 번만 맞추고 상태·결과·변경 내용·숨긴 명단과 새 그룹 한도를 표시한다", async () => {
  await render();
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(1);
  expect(api.syncHfRoster).toHaveBeenCalledExactlyOnceWith("a", { revision: 1, snapshot });
  expect(api.changed).toHaveBeenCalledTimes(1);
  expect(text()).toContain("그룹 바뀜 1 · 새로 들어옴 1 · 숨김 0");
  expect(text()).toContain("마지막 변경 4/1 09:00");
  expect([...host.querySelectorAll(".usage-table tbody tr")].map(tr => tr.lastElementChild?.textContent))
    .toEqual(["Owner", "Active", "초대 대기", "확인 전"]);
  expect(host.querySelector(".wc-hf-moved")?.textContent).toContain("바뀜");
  expect(host.querySelector(".wc-hf-added")?.textContent).toContain("새로");
  const details = host.querySelector("details")!;
  await act(async () => { details.querySelector("summary")!.click(); });
  expect(details.open).toBe(true);
  expect(details.textContent).toContain("Old → Practice");
  expect(text()).not.toContain("left@example.test");
  await click("숨긴 사람 1");
  expect(text()).toContain("left@example.test");
  expect(text()).not.toContain("다시 보이기");
  await click("그룹");
  expect(host.querySelector(".usage-table tbody")?.textContent).toContain("한도를 넣어 주세요");
  await click("참가자");
  await render({ signal: 30 });
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(1);
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
});

it("참가자 머리는 두 줄 — 1줄 필터·검색, 2줄 숨긴 사람·지금 맞추기·참가시키기. 맞춤 띠·마지막 맞춤 줄엔 단추가 없다", async () => {
  const names = (el: Element | null) => [...(el?.querySelectorAll("button") ?? [])].map(b => b.textContent);
  const read = deferred<typeof local>();
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise);
  await render();
  const rows = () => [...host.querySelectorAll(".usage-card-head .wc-people-tools > .wc-people-head")];
  const check = () => {
    const [find, act2] = rows();
    expect(rows()).toHaveLength(2);
    const filter = find.querySelector(".work-filterbar")!, search = find.querySelector(".work-search")!;
    expect(filter.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(names(act2)).toEqual(["숨긴 사람 1", "지금 맞추기", "＋ 참가시키기"]);
    expect(names(host.querySelector(".wc-hf-clock"))).toEqual([]);
  };
  check();
  expect(host.querySelector(".wc-hf-summary")).toBeNull();
  await act(async () => { read.resolve(local); });
  check();
  expect(names(host.querySelector(".wc-hf-summary"))).not.toContain("지금 맞추기");
});

it("변경 0도 성공 시각을 쓴다. 30초 재조회는 시작하지 않고 5분 뒤 탭 재진입과 수동 실행만 다시 맞춘다", async () => {
  const now = Date.parse("2026-12-17T05:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  api.syncHfRoster.mockResolvedValue(noChange);
  await render();
  expect(api.changed).not.toHaveBeenCalled();
  expect(text()).toContain("마지막 맞춤 " + formatBalanceAbsolute(now));
  expect(sessionStorage.getItem(times()[0])).toBe(String(now));
  clock.mockReturnValue(now + 299999);
  await click("그룹"); await click("참가자");
  clock.mockReturnValue(now + 300000);
  await render({ signal: 30 });
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  await click("그룹"); await click("참가자"); await click("지금 맞추기");
  expect(api.syncHfRoster).toHaveBeenCalledTimes(3);
});

it("기록은 계정·서버·공간별로 나뉘며 이전 범위에 돌아오면 중복 실행하지 않는다", async () => {
  await render();
  await act(async () => { setConnectionKey("two"); });
  await act(async () => { setAccountScope("other@example.test"); });
  api.hfWorkspaceMembers.mockResolvedValue({ ...local, selected_workspace: { id: "b", name: "B" }, workspace_id: "b" });
  await render({ ws: "b" });
  expect(times()).toHaveLength(4);
  expect(times().join()).not.toContain("@");
  await render();
  expect(api.syncHfRoster).toHaveBeenCalledTimes(4);
  expect(text()).not.toContain("그룹 바뀜");
});

it("메인과 편집 권한 없는 서브에서는 읽거나 쓰지 않는다", async () => {
  await render({ tier: "main" }); await render({ canEdit: false });
  expect(api.hfWorkspaceMembers).not.toHaveBeenCalled();
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  expect(text()).toContain("편집 권한");
});

it("별도 관리 창은 연결 키가 없어도 서버별로 시간을 기록하고 조회 중 서버 변경을 차단한다", async () => {
  setConnectionKey("");
  api.sharedServerStatus.mockResolvedValue({ url: "https://one.invalid", email: "pm@example.test" });
  await render();
  await click("그룹"); await click("참가자");
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(1);
  expect(text()).toContain("그룹 바뀜 1");
  api.sharedServerStatus.mockResolvedValue({ url: "https://two.invalid", email: "pm@example.test" });
  await click("그룹"); await click("참가자");
  expect(times()).toHaveLength(2);
  api.sharedServerStatus.mockResolvedValueOnce({ url: "https://three.invalid", email: "pm@example.test" });
  await click("지금 맞추기");
  expect(api.syncHfRoster).toHaveBeenCalledTimes(2);
  expect(times()).toHaveLength(2);
  expect(text()).toContain("연결 서버를 확인");
});

it("로그인이 바뀌면 편집 중 대기하던 명단도 버린다", async () => {
  const read = deferred<typeof local>();
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise);
  await render(); await click("＋ 참가시키기");
  await act(async () => { read.resolve(local); });
  await act(async () => { setAuthToken("fake"); });
  await click("취소");
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  expect(times()).toHaveLength(0);
});

it("다른 탭에서 오래 기다린 명단은 그대로 쓰지 않고 다시 읽는다", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1);
  const read = deferred<typeof local>();
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise).mockResolvedValue({ ...local, caller_ok: false });
  await render(); await click("그룹");
  await act(async () => { read.resolve(local); });
  clock.mockReturnValue(300_001);
  await click("참가자");
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(2);
  expect(api.syncHfRoster).not.toHaveBeenCalled();
});

it.each([
  [{ ...local, selected_workspace: { id: "b", name: "Other" } }, "Other"],
  [{ ...local, caller_ok: false }, "Owner 또는 Admin"],
  [{ ...local, caller_role: "Member" }, "Owner 또는 Admin"],
] as const)("맞출 수 없는 명단이면 쓰기와 성공 기록 없이 안내한다 %s", async (data, message) => {
  api.hfWorkspaceMembers.mockResolvedValue(data);
  await render();
  expect(text()).toContain(message);
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  expect(times()).toEqual([]);
});

it.each([[403, "서버 권한"], [404, "서버 업데이트 뒤에 맞출 수 있습니다"]] as const)("서버 %i는 안내만 하고 재시도하지 않는다", async (code, message) => {
  api.syncHfRoster.mockRejectedValue(new HttpError(code, "raw"));
  await render(); await render({ signal: 30 });
  expect(text()).toContain(message);
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  expect(api.changed).not.toHaveBeenCalled();
  expect(times()).toEqual([]);
});

it("선택이 바뀐 로컬 409는 POST 재시도와 구별한다", async () => {
  api.hfWorkspaceMembers.mockRejectedValue(new HttpError(409, "raw"));
  await render();
  expect(text()).toContain("선택 공간이 바뀌었습니다");
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  expect(times()).toEqual([]);
});

it.each([false, true])("서버 409만 최신 설정으로 한 번 재시도하고 병합 창을 열지 않는다 · 재충돌 %s", async twice => {
  api.syncHfRoster.mockImplementationOnce(async () => {
    api.creditPlanSettings.mockResolvedValue(settings(8));
    throw new HttpError(409, "conflict");
  });
  if (twice) api.syncHfRoster.mockRejectedValue(new HttpError(409, "conflict"));
  await render();
  expect(api.syncHfRoster).toHaveBeenCalledTimes(2);
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(2);
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 8, snapshot });
  expect(api.saveCredit).not.toHaveBeenCalled();
  expect(times()).toHaveLength(twice ? 0 : 1);
  if (twice) expect(text()).toContain("다른 저장과 겹쳐");
});

it("충돌 중이면 조회부터 미루고, 조회 중 참가 창을 열면 닫을 때까지 POST를 미룬다", async () => {
  const read = deferred<typeof local>();
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise);
  await render({ conflict: true });
  expect(api.hfWorkspaceMembers).not.toHaveBeenCalled();
  await render();
  await click("그룹"); await click("참가자"); await render({ signal: 30 });
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(1);
  await click("＋ 참가시키기");
  await act(async () => { read.resolve(local); });
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  await click("취소");
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
});

it("손 저장이 끝나기 전에는 쓰지 않고 저장한 revision으로 맞춘다", async () => {
  const read = deferred<typeof local>(), save = deferred<ReturnType<typeof settings>>();
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise);
  api.saveCredit.mockReturnValueOnce(save.promise);
  await render();
  await act(async () => { host.querySelector<HTMLButtonElement>(".wc-pill-btn")!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click(); });
  expect(api.saveCredit).toHaveBeenCalledTimes(1);
  await act(async () => { read.resolve(local); });
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  await act(async () => { save.resolve(settings(7)); });
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(2);
  expect(api.syncHfRoster).toHaveBeenCalledExactlyOnceWith("a", { revision: 7, snapshot });
});

it("계정이 바뀌면 이전 GET의 응답은 쓰지 않는다", async () => {
  const old = deferred<typeof local>();
  api.hfWorkspaceMembers.mockReturnValueOnce(old.promise).mockResolvedValue({ ...local, caller_ok: false });
  await render();
  await act(async () => { setAccountScope("another@example.test"); });
  await act(async () => { old.resolve(local); });
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(2);
  expect(api.syncHfRoster).not.toHaveBeenCalled();
  expect(text()).toContain("Owner 또는 Admin");
  expect(times()).toEqual([]);
});

it("공간이 바뀐 뒤 도착한 POST는 결과·시각·다시 읽기를 남기지 않는다", async () => {
  const old = deferred<typeof done>();
  api.syncHfRoster.mockReturnValueOnce(old.promise);
  await render(); await render({ ws: "b" });
  await act(async () => { old.resolve(done); });
  expect(api.changed).not.toHaveBeenCalled();
  expect(text()).not.toContain("그룹 바뀜");
  expect(times()).toEqual([]);
});

it("부분 적용 뒤 revision과 짝 지문을 보내고 다음 확인은 갱신된 revision과 종류별 지문으로 보낸다", async () => {
  api.syncHfRoster.mockResolvedValueOnce({ ...done, needs_mapping: mapping })
    .mockResolvedValueOnce({ ...done, revision: 3, needs_confirm: confirm });
  await render();
  await click("그룹 짝 정하기");
  expect(button("이대로 맞추기").disabled).toBe(true);
  const [first, second] = host.querySelectorAll("select");
  const choose = async (select: HTMLSelectElement, value: string) => {
    await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  await choose(first, "id:old");
  expect(second.options[1].disabled).toBe(true);
  await choose(second, "new");
  await click("이대로 맞추기");
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 2, snapshot,
    group_map: { Practice: "old", New: null }, mapping_fingerprint: mapping.fingerprint });
  await click("보류한 변경 확인");
  expect(text()).toContain("모델 제한이 풀리거나 넓어짐");
  expect(text()).toContain("직접 입력한 몫 삭제");
  expect(text()).toContain("빠진 사람 숨기기");
  await click("확인하고 적용");
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 3, snapshot,
    confirm: { bulk_hide: "bulk", model_release: "model", quota_loss: "quota" } });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("보류를 취소하면 쓰지 않고 확인 도중 충돌하면 이전 지문을 재사용하지 않는다", async () => {
  api.syncHfRoster.mockResolvedValueOnce({ ...done, needs_confirm: confirm })
    .mockRejectedValueOnce(new HttpError(409, "conflict"));
  await render(); await click("보류한 변경 확인"); await click("나중에");
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  api.creditPlanSettings.mockResolvedValue(settings(9));
  await click("보류한 변경 확인"); await click("확인하고 적용");
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 9, snapshot });
});

it("불완전한 명단이면 부분 적용을 알리고 짝 선택을 잠근다", async () => {
  api.hfWorkspaceMembers.mockResolvedValue({ ...local, complete: false });
  api.syncHfRoster.mockResolvedValue({ ...done, needs_mapping: mapping });
  await render();
  expect(text()).toContain("일부 명단만 맞췄습니다");
  expect(text()).not.toContain("그룹 짝 정하기");
});

it.each([
  { ...local, members: local.members.slice(1) },
  { ...local, members: local.members.map(m => ({ ...m, group_name: "Other" })) },
  { ...local, complete: false },
  { ...local, caller_role: "Member" },
  { ...local, caller_ok: false },
  { ...local, selected_workspace: { id: "b", name: "B" } },
])("409 뒤 명단·완전성·권한·공간이 바뀌면 재전송하지 않는다 %#", async fresh => {
  api.hfWorkspaceMembers.mockResolvedValueOnce(local).mockResolvedValue(fresh);
  api.syncHfRoster.mockRejectedValueOnce(new HttpError(409, "conflict"));
  await render();
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  expect(times()).toHaveLength(0);
  expect(host.querySelector(".wc-hf-status [role=status]")).toBeTruthy();
  await click("지금 맞추기");
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(3);
});

it("409 뒤 순서만 바뀌면 새 명단으로 한 번 재시도한다", async () => {
  const reversed = [...local.members].reverse();
  api.hfWorkspaceMembers.mockResolvedValueOnce(local).mockResolvedValue({ ...local, members: reversed });
  api.syncHfRoster.mockRejectedValueOnce(new HttpError(409, "conflict"));
  await render();
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 1, snapshot: { ...snapshot, members: reversed } });
});

function visibility() {
  const hidden = vi.spyOn(document, "hidden", "get");
  return async (value: boolean) => {
    hidden.mockReturnValue(value);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
}

it("처음부터 숨긴 창은 복귀할 때 한 번만 읽는다", async () => {
  const hide = visibility();
  await hide(true); await render();
  expect(api.hfWorkspaceMembers).not.toHaveBeenCalled();
  await hide(false); await hide(false);
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
});

it.each(["GET", "편집", "409"])("%s 대기 중 숨기면 복귀 시 명단부터 다시 읽는다", async stage => {
  const hide = visibility();
  const read = deferred<typeof local>();
  if (stage === "409") {
    api.syncHfRoster.mockRejectedValueOnce(new HttpError(409, "conflict"));
    api.hfWorkspaceMembers.mockResolvedValueOnce(local);
  }
  api.hfWorkspaceMembers.mockReturnValueOnce(read.promise);
  await render();
  if (stage === "편집") {
    await click("＋ 참가시키기");
    await act(async () => { read.resolve(local); });
  }
  await hide(true);
  if (stage === "편집") await click("취소");
  else await act(async () => { read.resolve(local); });
  expect(api.syncHfRoster).toHaveBeenCalledTimes(stage === "409" ? 1 : 0);
  expect(times()).toHaveLength(0);
  await hide(false);
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(stage === "409" ? 3 : 2);
  expect(api.syncHfRoster).toHaveBeenCalledTimes(stage === "409" ? 2 : 1);
});

it("이미 전송된 저장은 복귀해도 중복 실행하지 않는다", async () => {
  const hide = visibility(), saving = deferred<typeof done>();
  api.syncHfRoster.mockReturnValueOnce(saving.promise);
  await render(); await hide(true); await hide(false);
  await act(async () => { saving.resolve(done); });
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  expect(times()).toHaveLength(1);
});

it("언어를 바꿔도 필터를 유지하고 요약·숨김·확인·오류를 다시 번역한다", async () => {
  const data = settings();
  data.hidden_members[0].name = "Former member";
  api.creditPlanSettings.mockResolvedValue(data);
  api.syncHfRoster.mockResolvedValueOnce({ ...done, needs_confirm: confirm });
  await render(); await click("+ 필터"); await click("힉스필드");
  await act(async () => { host.querySelectorAll<HTMLInputElement>(".work-pop-opt input")[2].click(); });
  await click("숨긴 사람 1"); await click("보류한 변경 확인");
  await act(async () => { setLang("en"); });
  for (const label of ["Invitation pending", "Hidden at", "Synced with Higgsfield", "Confirm and apply", "Sync now",
    "New groups Practice · Set limits in the Groups tab.", "Model restrictions removed or relaxed"]) {
    expect(text()).toContain(label);
  }
  for (const selector of [".wc-hf-status", ".wc-hf-hidden", ".wc-hf-dialog", ".work-chip-label", ".work-pop-list",
    ".wc-hf-added td:last-child", ".wc-hf-new"]) {
    expect(host.querySelector(selector)!.textContent).not.toMatch(/[가-힣]|\{\w+\}/);
  }
  expect(host.querySelectorAll(".usage-table tbody tr.wc-hf-added")).toHaveLength(1);
  expect(host.querySelector(".wc-hf-moved")).toBeNull();
  await act(async () => { setLang("ko"); });
  await click("나중에");
  api.syncHfRoster.mockRejectedValueOnce(new HttpError(404, "raw"));
  await click("지금 맞추기");
  await act(async () => { setLang("en"); });
  expect(text()).toContain("Update the server to sync");
  expect(host.querySelector(".wc-hf-status")!.textContent).not.toMatch(/[가-힣]/);
});

it("영어 그룹 짝 창과 선택 공간 안내에 실제 이름과 인원수를 넣는다", async () => {
  setLang("en");
  const groups = { Practice: [members[1].email, members[2].email] };
  api.syncHfRoster.mockResolvedValueOnce({ ...done, needs_mapping: { ...mapping, groups } });
  await render();
  await click("Match groups");
  const dialog = host.querySelector(".wc-hf-dialog")!.textContent;
  expect(dialog).toContain("Practice · 2 members");
  expect(dialog).toContain("Same group as MV ‘Old’");
  expect(dialog).not.toMatch(/[가-힣]|\{\w+\}/);
  await click("Later");
  api.hfWorkspaceMembers.mockResolvedValueOnce({ ...local, selected_workspace: { id: "b", name: "Other" } });
  await click("Sync now");
  expect(text()).toContain("Higgsfield MCP currently has ‘Other’ selected");
});

it("로컬 502와 서버 400의 맞춤 오류 원문을 영어로 표시한다", async () => {
  setLang("en");
  api.hfWorkspaceMembers.mockRejectedValueOnce(new HttpError(502, "raw", "힉스필드 CLI 로그인을 확인해 주세요.", { code: "login" }));
  await render();
  expect(text()).toContain("Check your Higgsfield CLI sign-in.");
  api.syncHfRoster.mockRejectedValueOnce(new HttpError(400, "raw", "참가자 이메일이 겹칩니다"));
  await click("Sync now");
  expect(text()).toContain("Duplicate member email addresses");
});

it("409로 변경된 명단은 탭에 다시 들어와도 지금 맞추기를 기다린다", async () => {
  const changed = { ...local, members: local.members.slice(0, 2) };
  api.hfWorkspaceMembers.mockResolvedValueOnce(local).mockResolvedValue(changed);
  api.syncHfRoster.mockImplementationOnce(async () => {
    api.creditPlanSettings.mockResolvedValue(settings(9));
    throw new HttpError(409, "conflict");
  });
  await render();
  await click("그룹"); await click("참가자");
  expect(api.syncHfRoster).toHaveBeenCalledTimes(1);
  await click("지금 맞추기");
  expect(api.syncHfRoster).toHaveBeenLastCalledWith("a", { revision: 9, snapshot: { ...snapshot, members: changed.members } });
});

it("409 뒤 설정을 읽는 중 숨기면 명단 조회를 복귀까지 미룬다", async () => {
  const hide = visibility(), settingsRead = deferred<ReturnType<typeof settings>>();
  api.syncHfRoster.mockImplementationOnce(async () => {
    api.creditPlanSettings.mockReturnValueOnce(settingsRead.promise);
    throw new HttpError(409, "conflict");
  });
  await render(); await hide(true);
  await act(async () => settingsRead.resolve(settings(4)));
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(1);
  await hide(false);
  expect(api.hfWorkspaceMembers).toHaveBeenCalledTimes(2);
  expect(api.syncHfRoster).toHaveBeenCalledTimes(2);
});
