import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { applyWorkspaceReview, reviewTargets, matchesReviewFilter } from "../src/lib/generationReview";
import { computeGradeStep, describeGradeStep } from "../src/lib/gradeStep";
import { getResolveUsageKeys, setResolveUsage } from "../src/lib/resolveUsage";
import type { Generation } from "../src/types";

const generation = (patch: Partial<Generation> = {}) => ({
  id: "shared", prompt: "test", shared: true, is_held: false, is_final: false,
  status: "done", deleted: false, ...patch,
} as Generation);
const response = (body: unknown, filter?: string, status = 200) => new Response(JSON.stringify(body), {
  status, headers: filter ? { "X-MVHub-Review-Filter": filter } : {},
});
afterEach(() => vi.unstubAllGlobals());

describe("review API compatibility", () => {
  const resolveOpts = () => {
    setResolveUsage([["p", "job"], ["q", "id"]]);
    return { resolveUsed: getResolveUsageKeys() };
  };
  it("posts usage and keeps the other filters and cursor without creating a mutation", async () => {
    const fetch = vi.fn().mockResolvedValue(response([], "resolve"));
    vi.stubGlobal("fetch", fetch);
    expect(await api.listGenerations({ tab: "team", review_filter: "resolve", colors: ["red"] }, { ts: 5, id: "g" }, 12, resolveOpts())).toEqual([]);
    const [path, init] = fetch.mock.calls[0];
    const url = new URL(path, "http://localhost");
    expect(url.pathname).toBe("/api/generations/resolve-used");
    expect(url.searchParams.has("review_filter")).toBe(false);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ tab: "team", colors: "red", cursor_id: "g", cursor_ts: "5", limit: "12" });
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ used: [["p", "job"], ["q", "id"]] });
    expect(new Headers(init.headers).has("X-MVHub-Mutation-Id")).toBe(false);
  });
  it.each([404, 405, 422])("handles a Resolve POST status of %s", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ detail: "invalid request" }, undefined, status)));
    await expect(api.listGenerations({ tab: "my", review_filter: "resolve" }, null, 12, resolveOpts()))
      .rejects.toThrow(status === 422 ? "invalid request" : "이 PC의 MV Hub를 업데이트");
  });
  it.each([undefined, "held"])("rejects a Resolve response with header %s", async (header) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([], header)));
    await expect(api.listGenerations({ tab: "my", review_filter: "resolve" }, null, 12, resolveOpts()))
      .rejects.toThrow("이 PC의 MV Hub를 업데이트");
  });
  it.each(["shared", "held"] as const)("sends %s and accepts the verified empty page", async (filter) => {
    const fetch = vi.fn().mockResolvedValue(response([], filter));
    vi.stubGlobal("fetch", fetch);
    expect(await api.listGenerations({ tab: "team", workspace_ids: ["ws-a"], review_filter: filter })).toEqual([]);
    const url = new URL(fetch.mock.calls[0][0], "http://localhost");
    expect(url.searchParams.get("review_filter")).toBe(filter);
    expect(url.searchParams.get("workspace_ids")).toBe("ws-a");
    expect(url.searchParams.has("shared_only")).toBe(false);
  });
  it.each([undefined, "shared"])("rejects an empty held page with invalid acknowledgement %s", async (header) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([], header)));
    await expect(api.listGenerations({ tab: "team", review_filter: "held" })).rejects.toThrow("업데이트");
  });
  it("rejects missing state fields but retains legacy unfiltered calls", async () => {
    const old = generation({ is_held: undefined });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response([old], "shared")).mockResolvedValueOnce(response([old])));
    await expect(api.listGenerations({ tab: "my", review_filter: "shared" })).rejects.toThrow("업데이트");
    expect(await api.listGenerations({ tab: "my", shared_only: true })).toHaveLength(1);
  });
  it.each(["hold", "unhold"] as const)("%s posts state and preserves mirror_pending", async (action) => {
    const fetch = vi.fn().mockResolvedValue(response(generation({ is_held: action === "hold", mirror_pending: true })));
    vi.stubGlobal("fetch", fetch);
    expect((await api[action]("g/1")).mirror_pending).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe(`/api/generations/g%2F1/${action}`);
    expect(fetch.mock.calls[0][1].method).toBe("POST");
  });
  it("missing hold route/field requires update; domain 404 stays a domain error", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(response({ detail: "Not Found" }, undefined, 404))
      .mockResolvedValueOnce(response({ id: "old", prompt: "" }))
      .mockResolvedValueOnce(response({ detail: "generation missing" }, undefined, 404)));
    await expect(api.hold("g")).rejects.toThrow("업데이트");
    await expect(api.unhold("g")).rejects.toThrow("업데이트");
    await expect(api.hold("g")).rejects.toThrow("generation missing");
  });
  it.each(["unshared", "shared", "held"] as const)("final to %s uses one atomic route", async (state) => {
    const fetch = vi.fn().mockResolvedValue(response(generation({ is_held: state === "held" })));
    vi.stubGlobal("fetch", fetch);
    await api.setReviewState(generation({ is_final: true }), state);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("/api/generations/shared/final-review");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ state });
  });
  it.each([["unshared", "unpublish"], ["shared", "unhold"], ["held", "hold"], ["final", "finalize"]] as const)("ordinary %s uses %s", async (state, route) => {
    const fetch = vi.fn().mockResolvedValue(response(generation())); vi.stubGlobal("fetch", fetch);
    await api.setReviewState(generation(), state);
    expect(fetch.mock.calls[0][0]).toBe(`/api/generations/shared/${route}`);
  });
  // Jay 2026-10-14 — 해제는 '최종 전의 보류'로 되돌려 달라고 서버에 말한다(옛 서버는 쿼리를 무시한다 — 전처럼 공유로)
  it("unfinalize asks the server to restore the hold the item had before it became final", async () => {
    const fetch = vi.fn().mockResolvedValue(response(generation({ is_held: true }))); vi.stubGlobal("fetch", fetch);
    expect((await api.unfinalize("shared")).is_held).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("/api/generations/shared/unfinalize?restore_held=1");
    expect(fetch.mock.calls[0][1].method).toBe("POST");
  });
  it("final-review never falls back to sequential mutations on old servers", async () => {
    const fetch = vi.fn().mockResolvedValue(response({ detail: "Not Found" }, undefined, 404)); vi.stubGlobal("fetch", fetch);
    await expect(api.setReviewState(generation({ is_final: true }), "held")).rejects.toThrow("업데이트");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("review targets", () => {
  const shared = generation();
  const held = generation({ id: "held", is_held: true });
  const final = generation({ id: "final", is_final: true });
  const denied = generation({ id: "denied" });
  const all = [shared, held, final, denied, generation({ deleted: true }), generation({ status: "running" }), generation({ shared: false })];
  const allowed = (g: Generation) => g.id !== "denied";
  it("bulk hold/unhold/finalize excludes wrong state and permission", () => {
    expect(reviewTargets(all, "held", allowed)).toEqual([shared, final]);
    expect(reviewTargets(all, "shared", allowed)).toEqual([held, final]);
    expect(reviewTargets(all, "final", allowed)).toEqual([shared, held]);
    expect(reviewTargets(all, "unshared", allowed)).toEqual([shared, held, final]);
  });
  it("공유 행 없는 옛 최종 카드는 공유·해제·보류 대상이다 — 권한 없는·삭제된·미완료 카드는 아니다", () => {
    const legacy = generation({ id: "legacy", shared: false, is_final: true });
    for (const action of ["shared", "unshared", "held"] as const) {
      expect(reviewTargets([legacy], action, () => true)).toEqual([legacy]);
      expect(reviewTargets([legacy], action, () => false)).toEqual([]);
      expect(reviewTargets([{ ...legacy, deleted: true }], action, () => true)).toEqual([]);
      expect(reviewTargets([{ ...legacy, status: "running" }], action, () => true)).toEqual([]);
    }
    expect(reviewTargets([legacy], "final", () => true)).toEqual([]);
    expect(reviewTargets([generation({ shared: false })], "unshared", () => true)).toEqual([]);
  });
  it("onReview 가 없는 호출부는 최종 카드의 공유를 지금처럼 최종 풀기로 보낸다", () => {
    const legacy = generation({ shared: false, is_final: true });
    const handlers = { onPublish: vi.fn(), onUnpublish: vi.fn(), onFinalize: vi.fn(), onUnfinalize: vi.fn() };
    applyWorkspaceReview(legacy, "shared", handlers);
    expect(handlers.onUnfinalize).toHaveBeenCalledExactlyOnceWith(legacy);
  });
  it("shared and held filters both exclude final", () => {
    expect([shared, held, final].filter((g) => matchesReviewFilter(g, "shared"))).toEqual([shared]);
    expect([shared, held, final].filter((g) => matchesReviewFilter(g, "held"))).toEqual([held]);
  });
  it("owners may unshare held results but final transitions still require review permission", () => {
    expect(reviewTargets([generation({ is_mine: true, is_held: true })], "unshared", () => false)).toHaveLength(1);
    expect(reviewTargets([generation({ is_mine: true, is_final: true })], "unshared", () => false)).toEqual([]);
  });
  it("explicit arrows return held to shared or unshared without going straight to final", () => {
    expect(computeGradeStep([held, shared, final], "up", allowed).ops.map((op) => op.action)).toEqual(["unhold", "finalize"]);
    expect(computeGradeStep([held, shared, final], "down", allowed).ops.map((op) => op.action)).toEqual(["unpublish", "unpublish", "unfinalize"]);
  });
  it.each([
    ["up", "단계 올리기", "일반·보류→공유, 공유→최종"],
    ["down", "단계 내리기", "최종→공유, 공유·보류→일반"],
  ] as const)("%s copy has the shorter title and explains held transitions", (mode, title, transitions) => {
    const result = computeGradeStep([held], mode, allowed);
    const description = describeGradeStep(result);
    expect(description.title).toBe(title);
    // 내림에는 한 문장이 더 붙는다(Jay 2026-10-14 — 최종을 해제하면 원래의 보류로. Codex 조작 점검: 확인 글이 '공유'만 말했다)
    expect(description.body).toBe(`선택한 1개를 한 단계 ${mode === "up" ? "올릴까요" : "내릴까요"}? (${transitions})`
      + (mode === "down" ? " 최종 전에 보류였던 것은 보류로 돌아갑니다." : ""));
  });
});
