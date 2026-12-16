// @vitest-environment jsdom
// 70회차 격리 실측 — 캔버스에서 다른 씬을 열면 완료된 카드가 생성물 정보를 받기 전(약 78ms) '생성 중' 로고로 비쳤다. 한 번 본 씬도 캐시 복원이
//  그린 뒤라 같았다. → 캐시 복원은 그리기 전에, 아직 답을 못 받은 카드는 로고 대신 빈 바탕(실제 SceneBoard + 실제 useSceneGenData).
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Generation } from "../src/types";
import type { Scene, SceneCard } from "../src/lib/scenes";
import type { SceneColorScope } from "../src/lib/useSceneGenData";

let root: Root | null;
let host: HTMLDivElement;
let cache: typeof import("../src/lib/sceneGenDataStore");
let Board: typeof import("../src/components/scene/SceneBoard").SceneBoard;
let polls: ReturnType<typeof deferred<Response>>[];
let batchIds: string[][];
let useGenData: typeof import("../src/lib/useSceneGenData").useSceneGenData;
let currentData: ReturnType<typeof useGenData>;
const hookScope: SceneColorScope = { sceneKey: "hook-scene", authKey: "account-A", authReady: true };
function HookView({ cards, scope = hookScope, traceOwner }: { cards: SceneCard[]; scope?: SceneColorScope; traceOwner?: () => object }) {
  currentData = useGenData(cards, scope, traceOwner);
  return <>{cards.map(card => <span key={card.id} data-card={card.id}
    data-pick={card.selected_output?.file_path} data-variants={card.genIds?.join(",")} />)}</>;
}
const hookCard = (id: string, genId: string): SceneCard => ({ id, kind: "generation", genId, x: 0, y: 0 });
const batchReply = (...rows: Generation[]) => response({
  items: Object.fromEntries(rows.map(row => [row.id, row])), materials: {}, missing: [],
});
function generation(id: string): Generation {
  return { id, color: "#777777", status: "done", prompt: "synthetic", is_mine: true,
    worker_id: "worker", worker_name: null, display_prompt: null, model: null, params: {}, error: null,
    created_at: "2026-09-17", tags: [], auto_tags: [], assets: [], references: [], shared: false,
    parent_gen_id: null, is_source: false, source_name: null, comment: null, comment_count: 0,
    has_unread: false, local_only: false, creator_uid: null, creator_name: null,
    workspace_scope: "personal", workspace_id: null, workspace_name: null, project_id: null, deleted: false };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const sceneWith = (id: string, genId: string): Scene =>
  ({ id, name: id, created_at: 0, edges: [], cards: [{ id: `card-${genId}`, kind: "generation", genId, x: 0, y: 0 }] });
const board = (scene: Scene) => <Board scene={scene} onChange={() => {}} authKey="account-A" authReady />;
const logo = () => host.querySelector(".scene-genloading-logo");
const content = () => host.querySelector(".linb-colorbar"); // 완료 카드(HistoryBoardNode)가 그려졌다

beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("Real socket forbidden"); } });
  localStorage.clear(); sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  const apiModule = await import("../src/api");
  cache = await import("../src/lib/sceneGenDataStore");
  const scopeModule = await import("../src/lib/accountScope");
  Board = (await import("../src/components/scene/SceneBoard")).SceneBoard;
  useGenData = (await import("../src/lib/useSceneGenData")).useSceneGenData;
  apiModule.setAuthToken("synthetic-A"); scopeModule.setAccountScope("synthetic-A");
  (await import("../src/app/operationContext")).configureOperationContext({ key: "account-A", serverOrigin: location.origin, authority: "local", ready: true });
  (await import("../src/features/library/readModels")).getGenerationReadModel("account-A", "lookup");
  polls = [];
  batchIds = [];
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/generations/batch") {
      batchIds.push(JSON.parse(String(init?.body)).gen_ids);
      const reply = deferred<Response>(); polls.push(reply); return reply.promise;
    }
    if (url.startsWith("/api/generation-views?")) return Promise.resolve(response({ card: {}, last_card_id: null }));
    if (url.startsWith("/api/models")) return Promise.resolve(response([]));
    throw new Error(`Unexpected request ${url}`);
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
}, 30_000); // SceneBoard 전체를 처음 불러온다(sceneShareRefresh 와 같은 이유)
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null; host.remove(); await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("a card whose generation has not answered yet is a blank body, not the 'generating' logo — then the finished card", async () => {
  await act(async () => root!.render(board(sceneWith("scene-B", "b"))));
  expect(polls).toHaveLength(1); // 조회는 떠 있고 아직 답이 없다
  expect([logo(), content()]).toEqual([null, null]);
  await act(async () => polls[0].resolve(response({ items: { b: generation("b") }, materials: { b: [] }, missing: [] })));
  expect([logo(), content() !== null]).toEqual([null, true]);
});

// Codex 리뷰 P2 — 제출 성공으로 표식이 지워진 뒤 첫 조회 응답 전에도 '생성 중' 로고다(빈 바탕으로 바뀌지 않는다) · 첫 조회가 실패해 다시 묻는 동안도
it("a card whose submission marker was just cleared keeps the 'generating' logo until the first answer, and so does a failed first poll", async () => {
  const attempt = { attemptId: "t1", generationId: "c", createdAt: 0 };
  const withAttempt: Scene = { ...sceneWith("scene-C", "c"), cards: [{ id: "card-c", kind: "generation", genId: "c", x: 0, y: 0, pendingGenerationAttempts: [attempt] }] };
  await act(async () => root!.render(board(withAttempt)));
  expect(logo()).not.toBeNull();
  await act(async () => root!.render(board(sceneWith("scene-C", "c")))); // 제출 성공 — 표식이 지워졌다, 조회 응답은 아직
  expect(logo()).not.toBeNull();
  // 처음 보는 카드의 첫 조회가 실패하면(다시 묻는 동안) 전처럼 '생성 중'
  await act(async () => root!.render(board(sceneWith("scene-D", "d"))));
  expect(logo()).toBeNull();
  await act(async () => polls[polls.length - 1].resolve(new Response("{}", { status: 500 })));
  expect(logo()).not.toBeNull();
});

it("switching to a scene seen before: the leaving scene is not painted in the gap, then its finished cards appear without the logo", async () => {
  cache.putGen(generation("a")); // 앞서 본 씬의 카드
  await act(async () => root!.render(board(sceneWith("scene-B", "b"))));
  const board_ = () => host.querySelector(".scene-board")!;
  let logoSeen = false;
  const watch = new MutationObserver(() => { if (logo()) logoSeen = true; });
  watch.observe(host, { childList: true, subtree: true });
  // 클릭처럼 동기 우선순위로 씬을 바꾼다 — 그 커밋이 끝난 자리는 '틈'(카드는 아직 떠난 씬의 것)이다: 칠하지 않는다
  flushSync(() => root!.render(board(sceneWith("scene-A", "a"))));
  expect(board_().hasAttribute("data-switching")).toBe(true);
  await act(async () => {});
  watch.disconnect();
  expect([board_().hasAttribute("data-switching"), content() !== null, logoSeen]).toEqual([false, true, false]);
});

// 73회차 — 틈에 떠난 씬의 카드가 새 카메라로 놓여 화면 밖 lazy 그림을 깨웠다(큰 씬 12~40장). 틈에는 캔버스 아래를 건너뛴다(scene.css).
it("the gap skips the canvas subtree so the leaving scene's lazy images are not woken", () => {
  const css = readFileSync(new NodeURL("../src/styles/scene.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, selector]) => selector.trim() === ".scene-board[data-switching] .scene-canvas");
  expect(rule?.[2]).toMatch(/content-visibility:\s*hidden/);
});

it("duplicate and reordered cards keep the live batch and restored state without changing cards or variants", async () => {
  cache.putGen(generation("a")); cache.putGen(generation("b"));
  const a = { ...hookCard("a-first", "a"), genIds: ["b", "a"] };
  const b = hookCard("b", "b");
  await act(async () => root!.render(<HookView cards={[b, a]} />));
  expect(batchIds).toEqual([["a", "b"]]);
  const before = currentData.genData;
  const hydrate = vi.spyOn(cache, "hydrateGen");
  const parents = vi.spyOn(cache, "hydrateParents");
  const missing = vi.spyOn(cache, "hydrateMissing");
  const duplicate = { ...a, id: "a-second" };
  await act(async () => root!.render(<HookView cards={[b, a, duplicate]} />));
  await act(async () => root!.render(<HookView cards={[duplicate, b, a]} />));
  expect(polls).toHaveLength(1);
  expect([hydrate.mock.calls.length, parents.mock.calls.length, missing.mock.calls.length]).toEqual([0, 0, 0]);
  expect(currentData.genData).toBe(before);
  expect([...host.querySelectorAll("[data-card]")].map(node => node.getAttribute("data-card")))
    .toEqual(["a-second", "b", "a-first"]);
  expect(a.genIds).toEqual(["b", "a"]);
  expect(duplicate.genIds).toEqual(["b", "a"]);
  // The original pending read must still be accepted after both equivalent card updates.
  await act(async () => polls[0].resolve(batchReply({ ...generation("a"), prompt: "fresh" }, generation("b"))));
  expect(currentData.genData.a.prompt).toBe("fresh");
});

it("a new generation ID starts a new batch and ignores the old batch response", async () => {
  const a = hookCard("a", "a");
  await act(async () => root!.render(<HookView cards={[a]} />));
  await act(async () => root!.render(<HookView cards={[a, hookCard("b", "b")]} />));
  expect(batchIds).toEqual([["a"], ["a", "b"]]);
  await act(async () => polls[0].resolve(batchReply({ ...generation("a"), prompt: "stale" })));
  expect(currentData.genData.a).toBeUndefined();
  await act(async () => polls[1].resolve(batchReply({ ...generation("a"), prompt: "fresh" }, generation("b"))));
  expect(currentData.genData.a.prompt).toBe("fresh");
  expect(currentData.genData.b.id).toBe("b");
});

it("D generation query and layout restoration diagnostics join only the matching scene/account request", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  const diagnostics=await import("../src/lib/assetsApi"), owner={}, foreign={};
  const output=vi.spyOn(console,"info").mockImplementation(()=>{});
  const trace=diagnostics.beginNativeDropTrace(1), other=diagnostics.beginNativeDropTrace(1);
  diagnostics.registerNativeDropTrace(owner,trace,["a"],[],hookScope);
  diagnostics.registerNativeDropTrace(foreign,other,["a"],[],hookScope);
  await act(async()=>root!.render(<HookView cards={[hookCard("a","a")]} traceOwner={()=>owner} />));
  await act(async()=>polls[0].resolve(batchReply(generation("a"))));
  const rows=output.mock.calls.filter(([label])=>label==="native_drag").map(([,entry])=>entry);
  const names=rows.filter(row=>row.request_id===trace.request_id).flatMap(row=>row.segments.map((s:any)=>s.stage));
  for(const stage of ["generation_query_effect","generation_restore_begin","generation_restore_end","generation_batch_begin","generation_batch_end"])
    expect(names).toContain(stage);
  expect(rows.filter(row=>row.request_id===other.request_id).flatMap(row=>row.segments).some(s=>s.stage.startsWith("generation_"))).toBe(false);
  diagnostics.clearNativeDropTraces(owner); diagnostics.clearNativeDropTraces(foreign);
});

it("disabled D generation diagnostics perform no scope lookup or trace production", async () => {
  const diagnostics=await import("../src/lib/assetsApi");
  const scope=vi.spyOn(diagnostics,"nativeDropScopeTraces"), segment=vi.spyOn(diagnostics,"traceNativeDropSegment");
  await act(async()=>root!.render(<HookView cards={[hookCard("a","a")]} />));
  await act(async()=>polls[0].resolve(batchReply(generation("a"))));
  expect(scope).not.toHaveBeenCalled(); expect(segment).not.toHaveBeenCalled();
});

it("trace-enabled real Board resolves its diagnostic owner only after render", async () => {
  vi.stubGlobal("__MVHUB_DRAG_TRACE__",true);
  await act(async()=>root!.render(board(sceneWith("trace-owner","a"))));
  await act(async()=>polls[0].resolve(batchReply({...generation("a"),assets:[]})));
  expect(host.querySelector(".scene-board")).not.toBeNull();
});

it.each(["scene", "account"] as const)("the same ID set in another %s refreshes and ignores the departing response", async kind => {
  const cards = [hookCard("a", "a")];
  await act(async () => root!.render(<HookView cards={cards} />));
  const scope = { ...hookScope, ...(kind === "scene" ? { sceneKey: "new-scene" } : { authKey: "account-B" }) };
  if (kind === "account") {
    const api = await import("../src/api");
    const account = await import("../src/lib/accountScope");
    api.setAuthToken("synthetic-B"); account.setAccountScope("synthetic-B");
    (await import("../src/app/operationContext")).configureOperationContext({
      key: "account-B", serverOrigin: location.origin, authority: "local", ready: true,
    });
  }
  await act(async () => root!.render(<HookView cards={cards} scope={scope} />));
  expect(batchIds).toEqual([["a"], ["a"]]);
  await act(async () => polls[0].resolve(batchReply({ ...generation("a"), prompt: "departed" })));
  expect(currentData.genData.a).toBeUndefined();
  await act(async () => polls[1].resolve(batchReply({ ...generation("a"), prompt: "current" })));
  expect(currentData.genData.a.prompt).toBe("current");
});

it("explicit refresh and model reset still requery an unchanged ID set", async () => {
  const cards = [hookCard("a", "a")];
  await act(async () => root!.render(<HookView cards={cards} />));
  await act(async () => polls[0].resolve(batchReply(generation("a"))));
  const { APP_EVENTS } = await import("../src/lib/appEvents");
  await act(async () => {
    window.dispatchEvent(new CustomEvent(APP_EVENTS.libraryChanged));
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(batchIds).toEqual([["a"], ["a"]]);
  await act(async () => polls[1].resolve(batchReply({ ...generation("a"), prompt: "refreshed" })));
  expect(currentData.genData.a.prompt).toBe("refreshed");
  const { clearGenerationReadModels } = await import("../src/features/library/readModels");
  await act(async () => clearGenerationReadModels());
  expect(batchIds).toEqual([["a"], ["a"], ["a"]]);
  await act(async () => polls[2].resolve(batchReply({ ...generation("a"), prompt: "after-reset" })));
  expect(currentData.genData.a.prompt).toBe("after-reset");
});

it("two selected outputs of one generation stay two ordered cards while sharing one generation read", async () => {
  const cards = ["second.png", "first.png"].map((file, index) => ({
    ...hookCard(`pick-${index}`, "a"), selected_output: { generation_id: "a", file_path: `/media/${file}` },
  }));
  await act(async () => root!.render(<HookView cards={cards} />));
  expect(batchIds).toEqual([["a"]]);
  const row = { ...generation("a"), assets: cards.map(card => ({
    id: `asset-${card.id}`, generation_id: "a", type: "image" as const,
    file_path: card.selected_output.file_path, source_url: null, thumbnail_path: null, cached: true,
  })) };
  await act(async () => polls[0].resolve(batchReply(row)));
  expect([...host.querySelectorAll("[data-card]")].map(node => [node.getAttribute("data-card"), node.getAttribute("data-pick")]))
    .toEqual([["pick-0", "/media/second.png"], ["pick-1", "/media/first.png"]]);
  expect(currentData.genData.a.assets.map(asset => asset.file_path)).toEqual(["/media/second.png", "/media/first.png"]);
  expect(cards.map(card => card.selected_output.file_path)).toEqual(["/media/second.png", "/media/first.png"]);
  expect(polls).toHaveLength(1);
});
