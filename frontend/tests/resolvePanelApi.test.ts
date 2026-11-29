import { expect, it, vi } from "vitest";
vi.mock("../src/lib/i18n", () => ({ t: (value: string) => value }));
vi.mock("../src/lib/http", () => ({ jsonFetch: vi.fn() }));
import { jsonFetch } from "../src/lib/http";
import { adoptAction, bridgeCompatible, cacheBatches, inventoryAction, panelFailure, stageSummary, targetView, resolvePanelApi,
  type AdoptState, type TargetState, type InventoryItem } from "../src/lib/resolvePanelApi";
const identity = { instance: "hub", account: "a", epoch: 1, protocol: { min: 1, max: 2 } };
const bridge = { protocol: 1, accepts: { min: 1, max: 1 }, startDrag: vi.fn(() => true) };
it("모호한 current-bin은 현재 ID 준비를 유지하고 경고·실패 원인을 보여 준다", () => {
  const details = "이전 프로젝트 빈이 여러 개라 대상 빈을 정할 수 없습니다";
  const current = targetView({ state: "ok", bin_id: "old-id", bin_path: "MV Hub/Old/E/C", code: "project_bin_ambiguous", warnings: [details] });
  expect(current.ready).toBe(true);
  expect(current.message).toContain(details);
  const target = targetView({ state: "unavailable", code: "project_bin_ambiguous", details });
  expect(target.ready).toBe(false);
  expect(target.message).toBe(details);
});
it("모든 패널 쓰기 reason을 그대로 전달하고 옛 요청에는 생략한다", async () => {
  const selection = { ctx: identity, project_id: "p", folder_path: "S/C1", window: "w", reason: "select" };
  const cuts = [{ folder_path: "S/C1", bin_id: "b", gen_ids: ["g"] }];
  const requests = [
    () => resolvePanelApi.stage({ ...selection, seq: 1, gen_ids: ["g"] }),
    () => resolvePanelApi.target({ ...selection, seq: 1, create: true }),
    () => resolvePanelApi.prestage({ ...selection, episode_bin_id: "ep", cuts }),
    () => resolvePanelApi.rename({ ...selection, cuts }),
    () => resolvePanelApi.unstage({ ...selection, bin_id: "b" }),
    () => resolvePanelApi.adopt({ ...selection, gen_id: "g", resolve_project_id: "r" }),
    () => resolvePanelApi.save({ ...selection, expect_project: "r" }),
    () => resolvePanelApi.settle({ ...selection, bins: [{ folder_path: "S/C1", bin_id: "b" }] }),
  ];
  for (const send of requests) {
    await send();
    expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string).reason).toBe("select");
  }
  await resolvePanelApi.stage({ ...selection, reason: undefined, seq: 1, gen_ids: [] });
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).not.toHaveProperty("reason");
});
it("다리 판은 양쪽 범위를 확인", () => {
  expect(bridgeCompatible(bridge, identity)).toBe(true);
  expect(bridgeCompatible(undefined, identity)).toBe(false);
  expect(bridgeCompatible({ ...bridge, protocol: 3 }, identity)).toBe(false);
  expect(bridgeCompatible({ ...bridge, accepts: { min: 2, max: 3 } }, identity)).toBe(false);
});
it.each<[AdoptState, string]>([
  ["in_bin", "done"], ["not_seen", "stop"], ["busy", "stop"], ["not_prepared", "prepare"],
  ["account_changed", "reset"], ["rebuild_recovery_pending", "block"],
  ["conflict", "stop"], ["replace_failed", "stop"], ["stamp_failed", "stop"], ["save_failed", "stop"],
  ["ledger_failed", "stop"], ["project_changed", "stop"], ["other_window", "stop"], ["unknown", "stop"],
])("adopt %s → %s", (state, action) => expect(adoptAction(state)).toBe(action));
it.each<TargetState>(["ok", "missing", "stale", "busy", "rebuild_recovery_pending", "unavailable", "account_changed", "other_window"])("target %s", state => {
  const view = targetView({ state, bin_path: "MV Hub/Film/C1" });
  expect(view.ready).toBe(state === "ok");
  expect(view.action).toBe(state === "stale" ? "ignore" : state === "account_changed" ? "reset" : "set");
});
it.each([
  [{ usage: 0 }, "unstage"], [{ usage: 1 }, "adopt"], [{ usage: null }, "preserve"],
  [{ usage: -1 }, "preserve"], [{ usage: 0.5 }, "preserve"], [{ recovery: true }, "recover"],
])("inventory %j", (item, expected) => expect(inventoryAction(item as InventoryItem)).toBe(expected));
it("stage 상태는 같은 파일·실패·보류를 성공 수와 구분", () => {
  expect(stageSummary({ state: "ok", deferred: 2, items: [
    { gen_id: "1", state: "staged" }, { gen_id: "2", state: "present" },
    { gen_id: "3", state: "same_file_exists" }, { gen_id: "4", state: "conflict" },
  ] })).toEqual({ staged: 2, sameFile: 1, deferred: 2, failed: [{ gen_id: "4", state: "conflict" }] });
});
it("501개 cache는 500+1", () => expect(cacheBatches(Array.from({ length: 501 }, (_, n) => String(n))).map(batch => batch.length)).toEqual([500, 1]));
it("묶음 unstage의 행별 경로와 중단 code·앞 결과를 보존한다", async () => {
  const bins = [{ bin_id: "b1", folder_path: "S/C1" }, { bin_id: "b2", folder_path: "T/C2" }];
  const response = { state: "unavailable", code: "project_changed", removed: 1,
    bin_results: [{ ...bins[0], state: "ok", removed: 1 }] };
  vi.mocked(jsonFetch).mockResolvedValueOnce(response);
  const result = await resolvePanelApi.unstage({ ctx: identity, project_id: "p", folder_path: "S/C1", window: "w", bins });
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toEqual({
    ctx: identity, project_id: "p", folder_path: "S/C1", window: "w", bins });
  expect(result).toEqual(response);
});
it("미리 띄우기의 안정 빈 ID와 borrow를 전달한다", async () => {
  await resolvePanelApi.prestage({ ctx: identity, project_id: "p", folder_path: "S", window: "w",
    episode_bin_id: "ep", cuts: [{ folder_path: "S/C1", bin_id: "b", gen_ids: ["g"] }], borrow: true, borrow_bin_id: "human" });
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toMatchObject({ borrow: true, borrow_bin_id: "human" });
});
it("window claim·목적 빈·inventory cursor를 HTTP로 전달", async () => {
  await resolvePanelApi.identity("window", true);
  expect(jsonFetch).toHaveBeenLastCalledWith("/api/resolve/panel/identity?window=window&claim=true");
  await resolvePanelApi.currentBin(identity, "p", "S/C1");
  expect(vi.mocked(jsonFetch).mock.calls.at(-1)?.[0]).toContain("folder_path=S%2FC1");
  await resolvePanelApi.inventory(identity, ["bin", "item"]);
  expect(vi.mocked(jsonFetch).mock.calls.at(-1)?.[0]).toContain("after=");
});
it("에피소드 빈 표·따라가기 bin_id·정리 표시를 본문으로 전달, 영어 상태는 한국어로", async () => {
  const selection = { ctx: identity, project_id: "p", folder_path: "S", window: "w" };
  await resolvePanelApi.target({ ...selection, seq: 1, create: true, episode_path: "S", create_paths: ["S/C1"] });
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toMatchObject({ episode_path: "S", create_paths: ["S/C1"] });
  await resolvePanelApi.stage({ ...selection, folder_path: "S/C1", seq: 2, gen_ids: [], bin_id: "b1" });
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toMatchObject({ bin_id: "b1" });
  await resolvePanelApi.unstage({ ...selection, folder_path: "S/C1", bin_id: "b1", inventory_cleanup: true }); // 빈 지우기는 settle 만
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toMatchObject({ bin_id: "b1", inventory_cleanup: true });
  await resolvePanelApi.settle({ ...selection, bins: [{ folder_path: "S/C1", bin_id: "b1" }] }); // 앞 에피소드 컷 빈 한 번에
  expect(vi.mocked(jsonFetch).mock.calls.at(-1)![0]).toBe("/api/resolve/panel/settle");
  expect(JSON.parse(vi.mocked(jsonFetch).mock.calls.at(-1)![1]!.body as string)).toMatchObject({ folder_path: "S", bins: [{ folder_path: "S/C1", bin_id: "b1" }] });
  expect(["busy", "unavailable", "active_bin"].map(panelFailure)).toEqual(["확인 중 — 리졸브가 바쁨", "리졸브에 연결하지 못했습니다", "지금 쓰는 빈이라 남겼습니다"]);
});
