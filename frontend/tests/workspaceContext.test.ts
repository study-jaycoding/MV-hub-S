import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { buildGenerationQuery } from "../src/lib/appGenerationQuery";
import { manageApi } from "../src/lib/manageApi";
import {
  activeWorkspaceOf,
  isGenerationWorkspaceReady,
  reconcileReportedWorkspaceContext,
  scopedCredits,
  selectedWorkspaceContext,
  workspaceContextOf,
  sameWorkspace,
  workspaceMismatch,
} from "../src/lib/workspaceContext";

function okResponse(result: unknown): Pick<Response, "ok" | "json"> {
  return { ok: true, json: vi.fn().mockResolvedValue(result) };
}

afterEach(() => vi.unstubAllGlobals());

it("3A compares normalized scope/id, ignores names and permits unknown", () => {
  const a = { scope: "team" as const, id: " a ", name: "Old" };
  expect(sameWorkspace(a, { ...a, id: "a", name: "New" })).toBe(true);
  expect(workspaceMismatch(a, { scope: "personal", id: null, name: null })).toBe(true);
  expect(workspaceMismatch(a, { scope: "unknown", id: null, name: null })).toBe(false);
});

describe("workspace context", () => {
  it("팀과 개인 컨텍스트를 구분하고 CLI 선택값을 초기값으로 사용한다", () => {
    const team = { id: "ws-a", name: "MILLIONVOLT", plan_type: "team", credits: 10, is_selected: true, user_role: "member" };
    const personal = { id: "personal-real-id", name: null, plan_type: "free", credits: 1, is_selected: false, user_role: "owner" };

    expect(workspaceContextOf(team)).toEqual({ scope: "team", id: "ws-a", name: "MILLIONVOLT" });
    expect(workspaceContextOf(personal)).toEqual({ scope: "personal", id: null, name: null });
    expect(selectedWorkspaceContext([personal, team])).toEqual({
      scope: "team", id: "ws-a", name: "MILLIONVOLT",
    });
  });

  it("저장 필터에서 id만 복원된 팀 컨텍스트에 보고된 정식 이름을 채운다", () => {
    const restored = { scope: "team" as const, id: "ws-a", name: null };
    const reported = [
      { id: "personal", name: null, plan_type: "free", credits: 1, is_selected: false, user_role: "owner" },
      { id: "ws-a", name: "MILLIONVOLT", plan_type: "team", credits: 10, is_selected: true, user_role: "member" },
    ];

    expect(reconcileReportedWorkspaceContext(restored, reported)).toEqual({
      scope: "team", id: "ws-a", name: "MILLIONVOLT",
    });
  });

  // ★코덱스 반례: 목록 항목의 이름이 비어 있으면 workspaceContextOf 가 개인 공간으로 분류한다.
  //  확정된 팀 선택이 조용히 개인으로 넘어가면 사용자가 고른 적 없는 공간에서 생성하게 된다.
  it("목록 항목의 이름이 비어 있어도 확정된 팀 선택을 개인으로 바꾸지 않는다", () => {
    const chosen = { scope: "team" as const, id: "ws-a", name: "MILLIONVOLT" };
    const reported = [
      { id: "ws-a", name: "", plan_type: "team", credits: 10, is_selected: true, user_role: "member" },
    ];

    expect(reconcileReportedWorkspaceContext(chosen, reported)).toBe(chosen);
  });

  it("목록에 없어도 확정된 팀 선택을 유지한다 — 권한 상실인지 조회 실패인지 여기선 모른다", () => {
    const chosen = { scope: "team" as const, id: "ws-gone", name: "사라진팀" };
    expect(reconcileReportedWorkspaceContext(chosen, [])).toBe(chosen);
  });

  it("이름이 그대로면 같은 객체를 돌려준다 — 헛 렌더를 만들지 않는다", () => {
    const chosen = { scope: "team" as const, id: "ws-a", name: "MILLIONVOLT" };
    const reported = [
      { id: "ws-a", name: "MILLIONVOLT", plan_type: "team", credits: 10, is_selected: true, user_role: "member" },
    ];
    expect(reconcileReportedWorkspaceContext(chosen, reported)).toBe(chosen);
  });

  it("관리자가 이름을 바꿨으면 새 이름으로 보완한다 — id 는 그대로", () => {
    const chosen = { scope: "team" as const, id: "ws-a", name: "옛이름" };
    const reported = [
      { id: "ws-a", name: "새이름", plan_type: "team", credits: 10, is_selected: false, user_role: "member" },
    ];
    expect(reconcileReportedWorkspaceContext(chosen, reported)).toEqual({
      scope: "team", id: "ws-a", name: "새이름",
    });
  });

  it("보고 목록이 사용자가 고른 다른 공간을 임의로 바꾸지 않는다", () => {
    const chosen = { scope: "team" as const, id: "ws-b", name: "티타임" };
    const reported = [
      { id: "ws-a", name: "MILLIONVOLT", plan_type: "team", credits: 10, is_selected: true, user_role: "member" },
    ];

    expect(reconcileReportedWorkspaceContext(chosen, reported)).toBe(chosen);
  });

  it("생성은 개인 또는 id와 이름이 모두 확인된 팀에서만 허용한다", () => {
    expect(isGenerationWorkspaceReady({ scope: "personal", id: null, name: null })).toBe(true);
    expect(isGenerationWorkspaceReady({ scope: "team", id: "ws-a", name: "MILLIONVOLT" })).toBe(true);
    expect(isGenerationWorkspaceReady({ scope: "team", id: "ws-a", name: null })).toBe(false);
    expect(isGenerationWorkspaceReady({ scope: "unknown", id: null, name: null })).toBe(false);
  });

  const queryFor = (workspaceIds?: string[]) =>
    buildGenerationQuery({
      filters: { tab: "my", ...(workspaceIds ? { workspace_ids: workspaceIds } : {}) },
      typeFilter: "all",
      colorFilter: new Set(),
      tagFilter: new Set(),
      armedAutoTags: new Set(),
      sharedOnly: false,
      commentOnly: false,
      finalOnly: false,
    });

  it("워크스페이스 필터를 서버 생성물 쿼리에 보존한다", () => {
    expect(queryFor(["ws-a"]).workspace_ids).toEqual(["ws-a"]);
  });

  it("중복 선택은 정렬·중복제거해서 보낸다 — 고른 순서로 같은 조회가 갈라지면 안 된다", () => {
    // 쿼리 키가 JSON 문자열이라(appGenerationQuery) [A,B] 와 [B,A] 가 다른 조회로 잡힌다.
    expect(queryFor(["ws-b", "ws-a", "ws-b"]).workspace_ids).toEqual(["ws-a", "ws-b"]);
    expect(JSON.stringify(queryFor(["ws-b", "ws-a"]))).toBe(
      JSON.stringify(queryFor(["ws-a", "ws-b"])),
    );
  });

  it("안 골랐으면 파라미터 자체를 안 보낸다 (빈 배열도 아님)", () => {
    expect(queryFor().workspace_ids).toBeUndefined();
    expect(queryFor([]).workspace_ids).toBeUndefined();
  });

  it("신규 생성 요청에 현재 워크스페이스를 포함한다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ id: "pending" }));
    vi.stubGlobal("fetch", fetchMock);

    await api.create(
      { prompt: "test", model: "nano", params: {}, references: [] },
      { scope: "team", id: "ws-a", name: "MILLIONVOLT" },
      undefined,
      "11111111-1111-4111-8111-111111111111",
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gen-requests",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          kind: "create",
          workspace: { scope: "team", id: "ws-a", name: "MILLIONVOLT" },
          create: { prompt: "test", model: "nano", params: {}, references: [] },
          idempotency_key: "11111111-1111-4111-8111-111111111111",
        }),
      }),
    );
  });

  it("이름이 아직 확인되지 않은 팀 생성 요청은 API 전송 전에 차단한다", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.create(
      { prompt: "test", model: "nano", params: {}, references: [] },
      { scope: "team", id: "ws-a", name: null },
    )).rejects.toThrow("워크스페이스 id와 이름");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("대시보드 기간·워크스페이스·모델 필터를 API에 전달한다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({ totals: {}, by_worker: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await manageApi.teamOverview({
      dateFrom: "2026-08-01",
      dateTo: "2026-08-06",
      workspaceId: "ws-a",
      model: "nano",
      creatorUid: "member-1",
      projectId: "project-1",
    });

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("date_from=2026-08-01");
    expect(url).toContain("date_to=2026-08-06");
    expect(url).toContain("workspace_id=ws-a");
    expect(url).toContain("model=nano");
    expect(url).toContain("creator_uid=member-1");
    expect(url).toContain("project_id=project-1");
  });

  it("관리 조회 네 요청의 공통 필터 순서와 전용 인자를 유지한다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const filters = {
      dateFrom: "2026-08-01", dateTo: "2026-08-06", timeFrom: "09:00", timeTo: "18:00",
      projectId: "p", creatorUid: "u", workspaceId: "w", model: "m", groupId: "g",
      accountEmail: "a+b@x.test", creditPeriod: "week" as const,
    };
    for (const f of [filters, {}]) {
      await manageApi.teamOverview(f);
      await manageApi.teamTimeseries("hour", f);
      await manageApi.usageExport(f);
      await manageApi.usageDetailExport(f);
    }
    const query = "date_from=2026-08-01&date_to=2026-08-06&time_from=09%3A00&time_to=18%3A00"
      + "&project_id=p&creator_uid=u&workspace_id=w&model=m&group_id=g&account_email=a%2Bb%40x.test";
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/manage/team-overview?${query}`,
      `/api/manage/team-timeseries?bucket=hour&credit_period=week&${query}`,
      `/api/manage/usage-export?${query}`,
      `/api/manage/usage-detail-export?include_hf=1&${query}`,
      "/api/manage/team-overview", "/api/manage/team-timeseries?bucket=hour",
      "/api/manage/usage-export", "/api/manage/usage-detail-export?include_hf=1",
    ]);
  });

  it("잔액 표시는 CLI 선택이 아니라 앱에서 고른 워크스페이스를 따른다", () => {
    // account status(=CLI 선택 공간) 숫자를 그대로 쓰면 앱에서 팀을 바꿔도 이전 팀 잔액이 남는다.
    const ws = (id: string, name: string | null, credits: number, is_selected = false) => ({
      id, name, credits, is_selected, plan_type: "enterprise", user_role: "member",
    });
    const list = [ws("p", null, 8.5), ws("a", "MILLIONVOLT", 90172, true), ws("b", "뻘뻘뻘", 1020)];

    expect(activeWorkspaceOf(list, { scope: "team", id: "b", name: "뻘뻘뻘" })?.credits).toBe(1020);
    expect(activeWorkspaceOf(list, { scope: "personal", id: null, name: null })?.credits).toBe(8.5);
    // 아직 확정 전(unknown)일 때만 CLI 가 물고 있는 공간으로 폴백한다.
    expect(activeWorkspaceOf(list, { scope: "unknown", id: null, name: null })?.credits).toBe(90172);
  });
});

describe("scopedCredits (고른 공간의 잔액 — 폴백 없음)", () => {
  const items = [
    { id: "personal", name: null, plan_type: "free", credits: 8.5, is_selected: true, user_role: "owner" },
    { id: "ws-a", name: "MILLIONVOLT", plan_type: "team", credits: 200, is_selected: false, user_role: "member" },
    { id: "ws-zero", name: "빈지갑", plan_type: "team", credits: 0, is_selected: false, user_role: "member" },
  ];

  it("고른 팀의 잔액을 준다 — CLI 가 물고 있는 공간이 아니라", () => {
    expect(scopedCredits(items, { scope: "team", id: "ws-a", name: "MILLIONVOLT" })).toBe(200);
  });

  it("개인도 같은 규칙으로 목록에서 고른다", () => {
    expect(scopedCredits(items, { scope: "personal", id: null, name: null })).toBe(8.5);
  });

  // ★0 은 정상 잔액이다. `?? 다른값` 으로 덮으면 빈 지갑이 남의 잔액으로 보인다.
  it("잔액 0 을 미확인으로 바꾸지 않는다", () => {
    expect(scopedCredits(items, { scope: "team", id: "ws-zero", name: "빈지갑" })).toBe(0);
  });

  // ★폴백 금지 — 다른 공간의 숫자를 보여 주느니 '미확인' 이 낫다.
  it("목록에 없는 공간은 미확인(null) — 다른 공간 값으로 채우지 않는다", () => {
    expect(scopedCredits(items, { scope: "team", id: "ws-gone", name: "사라진팀" })).toBeNull();
  });

  it("조회 실패(null·빈 목록)도 미확인", () => {
    expect(scopedCredits(null, { scope: "team", id: "ws-a", name: "MILLIONVOLT" })).toBeNull();
    expect(scopedCredits([], { scope: "team", id: "ws-a", name: "MILLIONVOLT" })).toBeNull();
  });

  it("숫자가 아닌 값·NaN 은 미확인", () => {
    const broken = [{ id: "ws-a", name: "X", plan_type: "team", credits: NaN, is_selected: false, user_role: "m" }];
    expect(scopedCredits(broken, { scope: "team", id: "ws-a", name: "X" })).toBeNull();
  });

  it("아직 공간을 모를 때(unknown)는 CLI 가 물고 있는 항목을 씨앗으로 쓴다", () => {
    expect(scopedCredits(items, { scope: "unknown", id: null, name: null })).toBe(8.5);
  });
});
