// @vitest-environment jsdom
import * as dialogs from "../src/lib/askConfirm";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemberTable } from "../src/components/manage/MemberTable";
import { setAccountScope } from "../src/lib/accountScope";
import { previousReceiptCycle, topupActiveCount, topupTargetKey, type CreditPlanSettings, type TopupUse } from "../src/lib/creditPlan";
import { manageApi } from "../src/lib/manageApi";
import { mergeCreditPlan } from "../src/lib/creditPlanMerge";
import { HttpError } from "../src/lib/http";
import { manageConnection, setManageConnection } from "../src/lib/useManageCaps";

const request = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/http", async (original) => ({ ...(await original<typeof import("../src/lib/http")>()), jsonFetch: request }));
vi.mock("../src/api", () => ({ api: { members: async () => [], models: async () => [] } }));

const found = { start_ms: Date.parse("2026-12-16T11:13Z"), end_ms: Date.parse("2026-12-16T11:23Z"), credits: 20000, day: "2026-12-16", approx: false };
const group = (id: string, limit: number | null) => ({
  id, name: id, monthly_limit: limit, limit_mode: id === "공유" ? "group" as const : "person" as const,
  topup_recipients: limit === null ? 0 : 1, topup_record_only: limit === null, used_month: 0, member_count: 1,
  unknown_month: 0, unknown_since_base: 0, remaining: limit, estimated: false,
});
const person = (name: string, group_id: string | null, quota: number | null) => ({
  name, email: name + "@example.com", group_id, quota, quota_effective: quota, topup_eligible: quota !== null,
  topup_record_only: quota === null, workspace_role: "member", is_available: true,
});
const settings = (): CreditPlanSettings => ({
  workspace_id: "sub", today: "2026-12-23", month: "2026-12", cycle_start: "2026-12-01", cycle_end: "2026-12-31",
  topup_use_version: 2, receipt_version: 1, receipts: { pending: [found], regular: [] },
  plan: { revision: 7, monthly_topup: 20000, note: null, updated_at: null },
  groups: [group("rnd artist", null), group("공유", 500), group("제로", 0)],
  members: [person("개인", "rnd artist", null), person("공동", "공유", null), person("미배정", null, null), person("직접", "rnd artist", 0)],
  topups: [],
});
const table = (credit: CreditPlanSettings) => ({
  workspace_id: credit.workspace_id, credit, rows: [], projects: [], groups: credit.groups, caps: { credit: true },
});
let host: HTMLDivElement, root: Root, credit: CreditPlanSettings, signal: number;
const ask = vi.fn(() => true);
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ask.mockReset().mockReturnValue(true);
  vi.spyOn(dialogs, "askConfirm").mockImplementation(async message => ask(message));
  signal = 0;
  credit = settings();
  request.mockReset().mockImplementation(async () => table(credit));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setAccountScope(null);
  setManageConnection({ identity: "", verified: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const click = async (el: HTMLElement) => { await act(async () => el.click()); };
const key = async (el: Element, value: string, shiftKey = false) => {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, shiftKey })); });
};
const reload = async (id = "sub") => {
  await act(async () => root.render(<MemberTable workspaceId={id} reloadSignal={++signal} />));
};
const open = async () => {
  await reload();
  await click([...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent === "크레딧 관리")!);
};
const row = () => host.querySelector<HTMLTableRowElement>(".mtable-topup-row")!;
const button = (text: string, parent: Element = row()) => [...parent.querySelectorAll("button")].find((el) => el.textContent === text)!;
const field = (name: string) => row().querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
const type = async (name: string, value: string) => {
  const input = field(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const menu = () => document.querySelector<HTMLElement>('.mtable-menu[role="menu"]')!;
const choose = async (text: string, name = "확인 필요 용도") => {
  await click(field(name));
  await click(button(text, menu()));
};
const writes = () => request.mock.calls.filter(([, init]) => init?.method === "POST");
const body = (index = 0) => JSON.parse(writes()[index][1].body);
const saved = () => ({ ...credit, plan: { ...credit.plan, revision: 8 }, receipts: { pending: [], regular: [] } });

it("사용과 충전이 겹쳐 작게 보임 — 대략 표시, 발견 금액과 사람이 고친 날짜·금액·메모 분리", async () => {
  credit.receipts!.pending = [{ ...found, approx: true }];
  await open();
  expect(request.mock.calls[0][0]).toBe("/api/manage/member-table?workspace_id=sub&receipts=1");
  expect(row().textContent).toContain("메인에서 받음 · 20:13~20:23 · 대략");
  expect(field("확인 필요 메모").value).toBe("");
  expect(field("확인 필요 메모").placeholder).toBe("메모 (선택)");
  expect(field("확인 필요 크레딧").value).toBe("20,000");
  expect(button("확인").disabled).toBe(true);
  await choose("정기 크레딧", "확인 필요 구분");
  await choose("추가 크레딧", "확인 필요 구분");
  expect(button("확인").disabled).toBe(true);
  await choose("rnd artist");
  expect(row().textContent).toContain("대략 · 한도가 없어 기록만 남습니다");
  await type("확인 필요 날짜", "2026-12-17");
  await type("확인 필요 크레딧", "21000");
  await type("확인 필요 메모", " 예고편 추가 작업 ");
  const use: TopupUse = { kind: "group", group_id: "rnd artist", record_only: true };
  credit = { ...saved(), topups: [{ id: "abc", day: "2026-12-17", credits: 21000, note: "예고편 추가 작업", use }] };
  request.mockResolvedValueOnce(credit);
  await click(button("확인"));
  expect(writes()[0][0]).toBe("/api/manage/credit-plan/sub/receipts");
  expect(body()).toEqual({ action: "confirm", kind: "topup", id: expect.stringMatching(/^[a-f0-9]{32}$/), revision: 7,
    start_ms: found.start_ms, end_ms: found.end_ms, found_credits: 20000, day: "2026-12-17", credits: 21000,
    note: "예고편 추가 작업", use: { kind: "group", group_id: "rnd artist" }, expect_record_only: true });
  expect(row()).toBeNull();
  expect(host.textContent).toContain("예고편 추가 작업 · 기록만");
  expect(host.textContent).toContain("추가 크레딧 합계(전 기간)+21,000");
  await click(button("수정", host.querySelector(".mtable-topup-table")!));
  expect(row().textContent).toContain("할당은 바뀌지 않습니다");
  await type("추가 크레딧 날짜", "2026-12-18");
  await type("추가 크레딧", "900");
  request.mockResolvedValueOnce(credit);
  await click(button("저장"));
  expect(body(1)).toEqual({ action: "update", id: "abc", revision: 8, day: "2026-12-18", credits: 900, note: "예고편 추가 작업" });
});

it("정기 충전 — 용도 없이 확인, 합계·한도 유지, 정기 기록만 삭제", async () => {
  await open();
  const summary = () => host.querySelector('[aria-label="충전 요약"]')!.textContent;
  const before = summary();
  await choose("제로");
  await choose("정기 크레딧", "확인 필요 구분");
  expect(field("확인 필요 용도")).toBeNull();
  expect(row().textContent).toContain("워크스페이스");
  const regular = { id: "a".repeat(32), day: found.day, credits: 20000, note: null };
  credit = { ...saved(), receipts: { pending: [], regular: [regular] } };
  request.mockResolvedValueOnce(credit);
  await click(button("확인"));
  expect(body()).toEqual({ ...regular, id: expect.any(String), action: "confirm", kind: "regular", revision: 7,
    start_ms: found.start_ms, end_ms: found.end_ms, found_credits: 20000 });
  expect(summary()).toEqual(before);
  const remove = host.querySelector<HTMLButtonElement>('[aria-label="2026-12-16 정기 기록 삭제"]')!;
  ask.mockReturnValueOnce(false);
  await click(remove);
  expect(writes()).toHaveLength(1);
  credit = saved();
  request.mockResolvedValueOnce(credit);
  await click(remove);
  expect(body(1)).toEqual({ action: "delete", revision: 8, id: regular.id });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(remove.isConnected).toBe(false);
});

it("묻는 동안 표가 같은 내용으로 다시 읽혀도 '제외'는 그대로 듣는다", async () => {
  let reply!: (accepted: boolean) => void;
  vi.mocked(dialogs.askConfirm).mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
  await open();
  await click(button("제외"));
  credit = settings(); // 내용은 같고 객체만 새것
  await reload();
  request.mockResolvedValueOnce(saved());
  await act(async () => reply(true));
  expect(body()).toEqual({ action: "dismiss", revision: 7, id: expect.any(String), start_ms: found.start_ms, end_ms: found.end_ms, found_credits: 20000 });
});

it("잔액을 못 읽은 긴 구간 — 양쪽 한국 날짜와 대략을 표시, 제외 취소 및 원래 구간 전송", async () => {
  const end_ms = Date.parse("2026-12-18T17:00Z");
  credit.receipts!.pending = [{ ...found, approx: true, end_ms, day: "2026-12-19" }];
  await open();
  expect(row().textContent).toContain("2026-12-16 20:13~2026-12-19 02:00 · 대략");
  ask.mockReturnValueOnce(false);
  await click(button("제외"));
  expect(writes()).toHaveLength(0);
  request.mockResolvedValueOnce(saved()).mockRejectedValueOnce(new Error("다시 읽기 실패"));
  await click(button("제외"));
  expect(body()).toEqual({ action: "dismiss", revision: 7, id: expect.any(String), start_ms: found.start_ms, end_ms, found_credits: 20000 });
  expect(row()).toBeNull();
});

it.each([
  ["개인", "한도가 없어 기록만 남습니다", true],
  ["공동", "그룹 전체 한도를 사용해 기록만 남습니다", true],
  ["미배정", "소속 그룹이 없어 기록만 남습니다", true],
  ["직접", "이번 기간 할당 0 → 20,000", false],
  ["제로", "1명 각자 +20,000", false],
] as const)("사람·그룹 %s — 기록 전용과 한도 0·직접 할당 구분", async (name, message, record) => {
  await open();
  await choose(name);
  expect(row().textContent).toContain(message);
  request.mockResolvedValueOnce(saved());
  await click(button("확인"));
  expect(body().expect_record_only).toBe(record);
  expect(body().use).toEqual(name === "제로" ? { kind: "group", group_id: "제로" } : { kind: "member", email: name + "@example.com" });
  expect(body().note).toBeNull();
});

it("지난 주기 후보는 기록만 — 자동 주간 기준 요일·일간·수동 월간과 날짜 수정", async () => {
  credit.plan = { ...credit.plan, recurring_period: "week", recurring_anchor: "2026-12-29" };
  expect(previousReceiptCycle(credit, "2026-12-22")).toBe(false);
  expect(previousReceiptCycle(credit, "2026-12-21")).toBe(true);
  credit.plan.recurring_period = "day";
  expect(previousReceiptCycle(credit, "2026-12-22")).toBe(true);
  credit.plan.recurring_auto = false;
  expect(previousReceiptCycle(credit, "2026-12-22")).toBe(false);
  await open();
  await choose("제로");
  await type("확인 필요 날짜", "2026-11-30");
  expect(row().textContent).toContain("지난 충전 주기라 기록만 남습니다");
  request.mockResolvedValueOnce(saved());
  await click(button("확인"));
  expect(body().expect_record_only).toBe(true);
});

it("미래 날짜·빈 날짜·0·범위 밖 금액은 확인하지 않는다", async () => {
  credit.receipts!.pending = [{ ...found, credits: 1_000_000_000 }];
  await open();
  await choose("워크스페이스");
  expect(button("확인").disabled).toBe(true);
  await type("확인 필요 크레딧", "0");
  expect(button("확인").disabled).toBe(true);
  await type("확인 필요 크레딧", "1");
  for (const day of ["2026-12-24", "2026-02-30", ""]) {
    await type("확인 필요 날짜", day);
    expect(button("확인").disabled).toBe(true);
  }
  expect(writes()).toHaveLength(0);
});

it("연결 실패·저장 실패·409와 재조회 실패 뒤 같은 초안·요청 ID 유지, 사라진 후보는 제거", async () => {
  await open();
  await type("확인 필요 메모", "유지");
  expect(manageConnection.editing).toBe(true);
  await choose("워크스페이스");
  await act(async () => setManageConnection({ verified: false }));
  expect(button("확인").disabled).toBe(true);
  await act(async () => setManageConnection({ verified: true }));
  request.mockRejectedValueOnce(new Error("전송 실패"));
  await click(button("확인"));
  expect(field("확인 필요 메모").value).toBe("유지");
  request.mockRejectedValueOnce(new HttpError(409, "충돌")).mockRejectedValueOnce(new Error("다시 읽기 실패"));
  await click(button("확인"));
  expect(writes()).toHaveLength(2);
  expect(body(1)).toEqual(body());
  expect(field("확인 필요 메모").value).toBe("유지");
  expect(button("확인").disabled).toBe(true);
  credit = saved();
  await reload();
  expect(row()).toBeNull();
  expect(manageConnection.editing).toBe(false);
});

it("관측 종료순·초안 키 — 새 후보 삽입 때 유지하고 발견 금액이 바뀌면 이전 입력을 버린다", async () => {
  await open();
  await type("확인 필요 메모", "처음");
  const later = { ...found, end_ms: found.end_ms + 60000 };
  credit.receipts!.pending = [found, later];
  await reload();
  const notes = () => [...host.querySelectorAll<HTMLInputElement>('[aria-label="확인 필요 메모"]')].map((el) => el.value);
  expect(notes()).toEqual(["", "처음"]);
  credit.receipts!.pending = [{ ...found, credits: 1234 }];
  await reload();
  expect(notes()).toEqual([""]);
});

it("적용 여부가 달라진 대상은 다시 선택해야 한다", async () => {
  await open();
  await choose("rnd artist");
  const use: TopupUse = { kind: "group", group_id: "rnd artist" };
  expect(topupActiveCount(credit, use)).toBe(0);
  const before = topupTargetKey(credit, use);
  credit.groups[0] = group("rnd artist", 500);
  expect(topupTargetKey(credit, use)).not.toEqual(before);
  await reload();
  expect(button("확인").disabled).toBe(true);
  expect(row().textContent).toContain("용도를 다시 골라 주세요");
  await type("확인 필요 날짜", "2026-12-17");
  expect(button("확인").disabled).toBe(true);
  await choose("rnd artist");
  expect(button("확인").disabled).toBe(false);
});

it("수동 추가 기록 전용 동의 — 후보 없는 저장 응답과 조회 실패에서 기존 후보·입력 유지 및 잠금", async () => {
  await open();
  await type("확인 필요 메모", "유지");
  await click(button("+ 추가 크레딧", host));
  const editor = host.querySelector<HTMLElement>('[aria-label="새 추가 크레딧"]')!;
  await click(editor.querySelector("button")!);
  await click(button("미배정", menu()));
  const input = editor.querySelector<HTMLInputElement>(".credit-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "90");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const date = editor.querySelector<HTMLInputElement>('input[type="date"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(date, found.day);
    date.dispatchEvent(new Event("input", { bubbles: true }));
  });
  request.mockResolvedValueOnce({ ...saved(), receipts: undefined, receipt_version: undefined }).mockRejectedValueOnce(new Error("조회 실패"));
  await click(button("저장", editor));
  expect(body()).toMatchObject({ action: "add", expect_record_only: true, use: { kind: "member", email: "미배정@example.com" } });
  expect(field("확인 필요 메모").value).toBe("유지");
  expect(button("제외").disabled).toBe(true);
  await reload();
  expect(button("제외").disabled).toBe(false);
  expect(field("확인 필요 메모").value).toBe("유지");
});

it.each(["계정", "연결", "워크스페이스", "권한"])("%s 전환 직후 이전 후보와 초안을 보이지 않는다", async (change) => {
  await open();
  await type("확인 필요 메모", "이전");
  const dismiss = button("제외");
  if (change === "계정") await act(async () => { setAccountScope("other"); });
  if (change === "연결") await act(async () => setManageConnection({ identity: "다른 연결" }));
  if (change === "워크스페이스") {
    request.mockRejectedValueOnce(new Error("조회 실패"));
    await reload("second");
  }
  if (change === "권한") {
    request.mockResolvedValueOnce({ ...table(credit), caps: { credit: false }, credit: null });
    await reload();
  }
  expect(row()).toBeNull();
  await click(dismiss);
  expect(writes()).toHaveLength(0);
  await reload();
  expect(field("확인 필요 메모").value).toBe("");
});

it("F2 받은 크레딧을 읽지 못하면 편집자에게만 알리고 손 입력은 유지한다", async () => {
  delete credit.receipt_version;
  delete credit.receipts;
  const message = "받은 크레딧을 확인하지 못했습니다";
  request.mockResolvedValueOnce({ ...table(credit), receipts_unavailable: true });
  await open();
  expect(host.textContent).toContain(message);
  expect(row()).toBeNull();
  await click(button("+ 추가 크레딧", host));
  expect(field("추가 크레딧")).not.toBeNull();
  await reload();
  expect(host.textContent).not.toContain(message);
  request.mockResolvedValueOnce({ ...table(credit), caps: { credit: false }, credit: null, receipts_unavailable: true });
  await reload();
  expect(host.textContent).not.toContain(message);
});

it("새 화면 + 옛 서버 — 버전 표시가 없으면 후보·기록 전용 선택과 결정 요청을 쓰지 않는다", async () => {
  delete credit.receipt_version;
  await open();
  expect(row()).toBeNull();
  await click(button("+ 추가 크레딧", host));
  await click(field("추가 크레딧 용도"));
  expect(menu().textContent).not.toContain("미배정");
  expect(menu().textContent).toContain("직접");
  expect(request.mock.calls.some(([url]) => url.endsWith("/receipts"))).toBe(false);
});

it("옛 화면 + 새 서버 — 옛 조회·선택 조건과 단건 요청 형식 유지", async () => {
  const result = (await manageApi.memberTable("sub")).credit!;
  expect(request.mock.calls[0][0]).toBe("/api/manage/member-table?workspace_id=sub");
  expect(result.groups.filter((g) => g.topup_recipients).map((g) => g.name)).toEqual(["공유", "제로"]);
  expect(result.members.filter((m) => m.topup_eligible).map((m) => m.name)).toEqual(["직접"]);
  const legacy = { action: "add" as const, id: "a".repeat(32), revision: 7, day: found.day, credits: 10, note: null,
    use: { kind: "group" as const, group_id: "제로" } };
  request.mockResolvedValueOnce(credit);
  await manageApi.saveTopup("sub", legacy);
  expect(writes()[0][0]).toBe("/api/manage/credit-plan/sub/topups");
  expect(body()).toEqual(legacy);
});

it("메인 합본의 서브 조회에 후보 요청을 붙이지 않는다", async () => {
  request.mockResolvedValueOnce({ ...table(credit), console_subs: ["sub2"] })
    .mockResolvedValue({ ...table(credit), workspace_id: "sub2" });
  await open();
  expect(request.mock.calls.slice(1).map(([url]) => url)).toContain("/api/manage/member-table?workspace_id=sub2");
  expect(request.mock.calls.slice(1).some(([url]) => url.includes("receipts"))).toBe(false);
  expect(row()).toBeNull();
});

it("포털 메뉴 이름·Enter·Space·화살표·Esc·Tab·Shift+Tab·내부 스크롤과 바깥 닫기", async () => {
  await open();
  const trigger = field("확인 필요 용도");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  await key(trigger, "ArrowDown");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(menu().parentElement).toBe(document.body);
  expect(document.activeElement?.textContent).toBe("워크스페이스");
  await key(document.activeElement!, "ArrowDown");
  expect(document.activeElement?.textContent).toBe("rnd artist");
  await key(document.activeElement!, "ArrowUp");
  await key(document.activeElement!, "Escape");
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await key(trigger, " ");
  await key(document.activeElement!, "ArrowDown");
  await key(document.activeElement!, "Enter");
  expect(trigger.textContent).toBe("rnd artist");
  await key(trigger, "Enter");
  expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
  await key(document.activeElement!, "Tab", true);
  expect(document.activeElement).toBe(field("확인 필요 구분"));
  await click(trigger);
  await key(document.activeElement!, "Tab");
  expect(document.activeElement).toBe(field("확인 필요 크레딧"));
  await click(trigger);
  await act(async () => { menu().dispatchEvent(new Event("scroll")); });
  expect(menu()).not.toBeNull();
  await act(async () => { host.dispatchEvent(new Event("scroll")); });
  expect(menu()).toBeNull();
  await click(trigger);
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(menu()).toBeNull();
});

it("하단 행에서 위쪽으로 열고 화면 오른쪽 경계 안에 둔다 — 위치 계산과 CSS 규격", async () => {
  await open();
  const style = document.createElement("style");
  style.textContent = readFileSync("src/styles/composition-manage.css", "utf8");
  host.append(style);
  const trigger = field("확인 필요 용도");
  expect(getComputedStyle(trigger.firstElementChild!).width).toBe("190px");
  expect([...host.querySelectorAll(".mtable-charge-kind")].map((el) => getComputedStyle(el).width)).toEqual(["78px", "78px"]);
  expect([...row().cells].every((el) => getComputedStyle(el).paddingInline === "10px")).toBe(true);
  expect(getComputedStyle(field("확인 필요 메모")).paddingLeft).toBe("10px");
  expect(field("확인 필요 구분").querySelector("svg")).toBeNull();
  expect(trigger.querySelector("svg")).not.toBeNull();
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({ left: innerWidth - 100, top: 400, bottom: innerHeight - 10 } as DOMRect);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(190);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await click(trigger);
  expect(menu().style.top).toBe("96px");
  expect(menu().style.left).toBe(`${innerWidth - 198}px`);
  expect(menu().style.maxHeight).toBe("388px");
  expect(getComputedStyle(menu()).overflowY).toBe("auto");
  expect(getComputedStyle(menu()).position).toBe("fixed");
});

it("정기·추가 기록을 날짜순으로 합치고 기록 전용은 충돌에도 적용 끝남으로 표시하지 않는다", async () => {
  const regular = { id: "r", day: "2026-12-15", credits: 1000, note: "정기 입금" };
  credit.receipts!.regular = [regular];
  credit.topups = [{ ...regular, id: "t", day: "2026-12-11", note: "추가 입금",
    use: { kind: "group", group_id: "rnd artist", record_only: true, active_count: 0, end_day: "2026-12-11" } }];
  await open();
  const lines = [...host.querySelectorAll(".mtable-ledger tbody tr")].map((tr) => tr.textContent);
  expect(lines).toEqual(["정기 크레딧", "확인 필요", "정기 입금", "추가 입금 · 기록만", "+ 추가 크레딧"].map((s) => expect.stringContaining(s)));
  const result = mergeCreditPlan(settings(), { revision: 7, note: null }, credit);
  expect(JSON.stringify(result.changes)).toContain("기록만");
  expect(JSON.stringify(result.changes)).not.toContain("끝남");
  await click(button("수정", host.querySelector(".mtable-ledger")!));
  credit = { ...credit, topups: [{ ...credit.topups[0], credits: 1200 }] };
  await reload();
  ask.mockReturnValueOnce(false);
  await click(button("저장", host.querySelector('[aria-label="추가 크레딧 수정"]')!));
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("기록만"));
  expect(ask).not.toHaveBeenCalledWith(expect.stringContaining("적용 끝남"));
});

it("일반 설정 PUT 뒤 조회 실패 — 용도와 초안을 그대로 보여 주고 결정을 잠근다", async () => {
  await open();
  await choose("rnd artist");
  const day = host.querySelector<HTMLSelectElement>('[aria-label="충전일"]')!;
  request.mockResolvedValueOnce({ ...saved(), receipts: undefined, receipt_version: undefined, groups: [] })
    .mockRejectedValueOnce(new Error("조회 실패"));
  await act(async () => {
    day.value = "2";
    day.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(request.mock.calls[1][1].method).toBe("PUT");
  expect(field("확인 필요 용도").textContent).toBe("rnd artist");
  expect(button("확인").disabled).toBe(true);
  expect(button("제외").disabled).toBe(true);
  await reload();
  expect(button("확인").disabled).toBe(false);
});

it("409 후 사라진 후보는 재전송하지 않고 남은 후보만 유지한다", async () => {
  credit.receipts!.pending = [found, { ...found, end_ms: found.end_ms + 60000 }];
  await open();
  await choose("워크스페이스");
  credit = settings();
  request.mockRejectedValueOnce(new HttpError(409, "이미 확인"));
  await click(button("확인"));
  expect(writes()).toHaveLength(1);
  expect(host.querySelectorAll(".mtable-topup-row")).toHaveLength(1);
  expect(field("확인 필요 용도").textContent).toBe("선택");
  expect(button("확인").disabled).toBe(true);
});
