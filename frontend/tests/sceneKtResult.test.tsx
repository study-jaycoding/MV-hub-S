// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { gatherCanvasReferences } from "../src/features/canvas/references";
import { comfyMediaAssignment } from "../src/lib/sceneComfyInputs";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { canConnect, collectListInputs } from "../src/lib/sceneEdges";
import { resolveKtInputs } from "../src/lib/sceneKt";
import { exportSceneText, parseSceneImport, variantBadgeCount, type Scene, type SceneCard } from "../src/lib/scenes";
import { textNodeRefs } from "../src/lib/textNodeRefs";
import { unifiedPorts } from "../src/lib/unifiedBoardGeometry";
import type { Generation } from "../src/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const path = "/api/app-windows/kt-results/" + "a".repeat(64);
const result = { id: "k", kind: "kt", x: 0, y: 0, genId: "two", genIds: ["one", "two"] } as SceneCard;
const data = { two: { id: "two", generator: "kt", prompt: "KT", tags: [], model: "kt:dreamina-seedance-2-5-260628",
  assets: [{ type: "image", file_path: path }] } as Generation };
const edge = { id: "e", from: "k", to: "next" };
afterEach(() => { setHubFeatures([]); vi.unstubAllGlobals(); });

it("opens a media output only with a result and keeps the selected version", () => {
  setHubFeatures(["kt_result_v1"]);
  expect(unifiedPorts(result, { x: 0, y: 0, w: 180, h: 150 }, 1, 24, () => 0).some(p => p.part === "out")).toBe(true);
  for (const kind of ["kt", "generation", "comfy", "list", "text"] as const) {
    const next = { ...result, id: "next", kind };
    const cards = [result, next];
    expect(canConnect(result, next)).toBe(true);
    expect(canConnect({ ...result, genId: undefined, genIds: [] }, next)).toBe(false);
    const scene = { id: "s", name: "test", cards, groups: [], edges: [edge], created_at: 0 } as unknown as Scene;
    expect(parseSceneImport(exportSceneText(scene)).edges).toHaveLength(1);
    const byId = new Map(cards.map(c => [c.id, c]));
    if (kind === "generation") expect(gatherCanvasReferences(next.id, cards, [edge], data))
      .toMatchObject([{ file_path: path, source_gen_id: "two" }]);
    if (kind === "comfy") expect(comfyMediaAssignment(next.id, cards, [edge], data).media)
      .toMatchObject([{ url: path, source_gen_id: "two" }]);
    if (kind === "kt") expect(resolveKtInputs(next, byId, [edge], undefined, data).image?.file_path).toBe(path);
    if (kind === "list") expect(collectListInputs(next.id, byId, [edge]).generationCardIds).toEqual(["k"]);
    if (kind === "text") {
      expect(textNodeRefs(next.id, byId, [edge], data)).toMatchObject([{ label: "@image1", genId: "two" }]);
      expect(textNodeRefs(next.id, byId, [edge], data, new Set(["two"]))).toEqual([]);
    }
  }
});

it("uses the same number when the Text and the next KT card share a KT result", () => {
  setHubFeatures(["kt_result_v1"]);
  const text = { id: "t", kind: "text", x: 0, y: 0, text: "@image1 확대" } as SceneCard;
  const next = { id: "next", kind: "kt", x: 400, y: 0 } as SceneCard;
  const got = resolveKtInputs(next, new Map([result, text, next].map(c => [c.id, c])),
    [edge, { id: "a", from: "k", to: "t" }, { id: "b", from: "t", to: "next" }], undefined, data);
  expect(got.prompt).toBe("【Image 1】 확대");
  expect(got.issues).not.toContain("다른 노드가 이어진 Text는 못 씀");
});


it("merges new versions once and leaves the selected version on replay", () => {
  const snapshot = { cards: [result], edges: [], groups: [] };
  const command = { type: "addKtResults", cardId: "k", ids: ["two", "three", "four"] } as const;
  const next = applyCanvasEdit(snapshot, { ...command, ids: [...command.ids] }, data)!.snapshot;
  expect(next.cards[0]).toMatchObject({ genId: "three", genIds: ["one", "two", "three", "four"] });
  expect(applyCanvasEdit(next, { ...command, ids: [...command.ids] }, data)).toBeNull();
});

it("shows the same stacked-result badge as New above the card", () => {
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host), open = vi.fn();
  const show = (genData: Record<string, Generation>, gone: string[] = []) => act(() => root.render(<KtCard card={result} sceneId="s" cardsById={new Map()} edges={[]}
    laneDelta={() => 0} open={false} generations={genData} variantCount={variantBadgeCount(result, genData, id => gone.includes(id))} onVariants={open} onConfig={() => {}} />));
  show(data);
  const badge = host.querySelector<HTMLButtonElement>(".scene-multi-badge")!;
  expect(badge.textContent).toBe("2");
  expect(badge.querySelector("svg")).toBeTruthy();
  expect(badge.closest(".scene-card-inner")).toBeNull();
  act(() => badge.click());
  expect(open).toHaveBeenCalledOnce();
  show(data, ["one"]); // 휴지통 결과는 세지 않는다
  expect(host.querySelector(".scene-multi-badge")).toBeNull();
  show({}, ["two"]); // 대표가 휴지통에 가면 남은 하나의 입구를 남긴다
  expect(host.querySelector(".scene-multi-badge")?.textContent).toBe("1");
  act(() => root.unmount());
});

it("shows the mark, pending save and local result together on two cards", async () => {
  const { KtResultMark } = await import("../src/components/KtResultMark");
  const { savedKtBody, resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  const preview = vi.fn();
  const draft = { ...data.two, status: "done" as const, params: { extras: { stage: "draft" } } };
  act(() => root.render(<><KtCard onPreview={preview} card={result} sceneId="s" cardsById={new Map()} edges={[]} laneDelta={() => 0}
    open={false} generations={{ two: draft }} onConfig={() => {}} /><KtResultMark path={path} /></>));
  expect(host.querySelectorAll(".kt-result-mark")).toHaveLength(2);
  expect(host.querySelector(".scene-kt-foot")).toBeNull();
  expect(host.querySelectorAll(".linb-draft")).toHaveLength(1);
  const node = host.querySelector(".linb-node")!;
  expect(node.textContent).toContain("↻");
  expect(node.textContent).toContain("@");
  expect(node.textContent).toContain("⤓");
  expect(host.querySelector(".scene-port.out")).toBeTruthy();
  host.querySelector(".linb-node")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ url: path, genId: "two" }));
  let release!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(done => { release = done; }));
  vi.stubGlobal("fetch", request);
  let sent!: Promise<string>;
  act(() => { sent = savedKtBody(JSON.stringify({ references: [{ file_path: path }], params: { input_images: [path] } })); });
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll(".kt-result-saving")).toHaveLength(2);
  await act(async () => {
    release(Response.json({ file_path: "/media/kt.png" }));
    expect(await sent).not.toContain("kt-results");
  });
  expect(host.querySelector(".kt-result-mark")).toBeNull();
  expect(host.querySelectorAll(".result-mark")).toHaveLength(1);
  expect(host.querySelector(".result-mark")?.getAttribute("title")).toBe("KT로 만듦");
  expect(host.querySelector(".scene-kt-face .linb-draft")?.textContent).toBe("Draft");
  const saved = host.querySelector(".linb-node img");
  expect(saved).toBeTruthy();
  expect(saved?.getAttribute("src")).not.toContain("kt-results");
  act(() => root.unmount());
});

it("distinguishes a missing file from a disconnected server and never sends a failed reference", async () => {
  const { KtResultMark } = await import("../src/components/KtResultMark");
  const { checkKtPreview, resetKtResults, savedKtBody } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  act(() => root.render(<KtResultMark path={path} />));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ detail: "KT에 결과 없음" }, { status: 404 }))
    .mockResolvedValue(Response.json({ detail: "KT에 연결 안 됨" }, { status: 502 })));
  await act(async () => { await checkKtPreview(path); });
  expect(host.querySelector(".scene-kt-state.failed")?.textContent).toContain("저장하기 전에 지워짐");
  await act(async () => { await expect(savedKtBody(JSON.stringify({ file_path: path }))).rejects.toThrow("KT에 연결 안 됨"); });
  expect(host.textContent).toContain("KT에 연결 안 됨");
  act(() => root.unmount());
});


it("resumes a queued result and records the ordered versions without posting again", async () => {
  const { resumeKtAttempts, refreshKtAttempt, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1"]);
  const item = { scene_id: "new-scene", card_id: "card", id: "attempt", state: "accepted" };
  const request = vi.fn().mockResolvedValueOnce(Response.json([item]))
    .mockResolvedValueOnce(Response.json({ id: "attempt", state: "done", gen_ids: ["a", "b"] }));
  vi.stubGlobal("fetch", request);
  await resumeKtAttempts();
  expect(ktAttempts("new-scene", "card")?.[0]?.state).toBe("accepted");
  await refreshKtAttempt("new-scene", "card", "attempt");
  expect(ktAttempts("new-scene", "card")?.[0]?.gen_ids).toEqual(["a", "b"]);
  expect(request.mock.calls.every(([, init]) => !init.method)).toBe(true);
});

it("displays the save started by an action in the hub", async () => {
  const { KtResultMark } = await import("../src/components/KtResultMark");
  const { ktSaveProgress, resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  const key = path.split("/").pop()!;
  act(() => root.render(<KtResultMark path={path} />));
  act(() => ktSaveProgress({ key, running: true }));
  expect(host.textContent).toContain("저장하는 중");
  act(() => ktSaveProgress({ key, running: false, result_url: "/media/output.png" }));
  expect(host.children).toHaveLength(0);
  act(() => root.unmount());
});

it("does not download or send a KT input when saving fails", async () => {
  const { download } = await import("../src/lib/download");
  const { fillKt } = await import("../src/lib/ktApi");
  const { resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1", "kt_options_v1"]);
  const request = vi.fn(async () => Response.json({ detail: "KT에 결과 없음" }, { status: 404 }));
  vi.stubGlobal("fetch", request);
  expect(await download(path, "image.png")).toBe(false);
  const inputs = resolveKtInputs({ ...result, id: "next" }, new Map([[result.id, result]]), [edge], undefined, data);
  await expect(fillKt(inputs)).rejects.toThrow("KT에 결과 없음");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith(path + "/save", expect.objectContaining({ method: "POST" }));
});

it("shows a failed save in the edit window and stops before reading the original", async () => {
  const { PartialEditModal } = await import("../src/components/edit/PartialEditModal");
  const { resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const request = vi.fn(async (url: string) => url === path + "/save"
    ? Response.json({ detail: "KT에 결과 없음" }, { status: 404 }) : Response.json([]));
  vi.stubGlobal("fetch", request);
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    await act(async () => root.render(<PartialEditModal gen={{ ...data.two, prompt: "" }}
      workspace={{ scope: "personal", id: null, name: null }} onQueued={() => {}} onClose={() => {}} />));
    expect(document.body.textContent).toContain("KT에 결과 없음");
    expect(request.mock.calls.map(([url]) => url)).not.toContain(path);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([false, true])("saves the selected image before Comfy execution, failure=%s", async fails => {
  const { executeSceneComfy } = await import("../src/lib/sceneComfyExecutor");
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture");
  const { resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1", "comfy_input_binding_v1"]);
  const fixture = v3ImageRefsFixture();
  const request = vi.fn(async () => fails ? Response.json({ detail: "KT에 결과 없음" }, { status: 404 })
    : Response.json({ file_path: "/media/input.png" }));
  vi.stubGlobal("fetch", request);
  const fetchMedia = vi.fn(async () => new Blob(["test"]));
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "mock" }));
  const execution = executeSceneComfy({ cardId: fixture.card.id, cards: [fixture.card, result],
    edges: [{ ...fixture.edges[0], from: result.id }], genData: data, refParents: {}, varySeed: false }, { fetchMedia, run });
  if (fails) {
    await expect(execution).rejects.toThrow("KT에 결과 없음");
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  } else {
    await execution;
    expect(fetchMedia).toHaveBeenCalledWith("/media/input.png", expect.any(String));
    expect(run.mock.calls[0]).toContainEqual([expect.objectContaining({ source_url: "/media/input.png", source_gen_id: "two" })]);
  }
  expect(request).toHaveBeenCalledOnce();
});

it.each([false, true])("submits only saved inputs and treats a failed save as not started, failure=%s", async fails => {
  const { prepareCreateSubmission } = await import("../src/features/generation/api");
  const { runSubmission } = await import("../src/features/generation/submit");
  const { resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const request = vi.fn(async (url: string, _init: RequestInit) => url === path + "/save"
    ? fails ? Response.json({ detail: "KT에 연결 안 됨" }, { status: 502 }) : Response.json({ file_path: "/media/input.png" })
    : Response.json({ id: "out", prompt: "go", assets: [] }));
  vi.stubGlobal("fetch", request);
  const prepared = prepareCreateSubmission({ model: "nano", prompt: "go", params: { input_images: [path] } },
    { scope: "personal", id: null, name: null });
  const { outcome } = await runSubmission(prepared);
  expect(request).toHaveBeenCalledTimes(fails ? 1 : 2);
  expect(outcome.kind).toBe(fails ? "rejected" : "accepted");
  if (!fails) {
    expect(String(request.mock.calls[1][1].body)).toContain("/media/input.png");
    expect(String(request.mock.calls[1][1].body)).not.toContain(path);
  }
});

it.each(["direct", "list", "manual"])("F1 keeps the KT slot and manual mark after saving (%s)", async kind => {
  const { reconcileCanvasReferences } = await import("../src/features/canvas/references");
  const { reconcileRefs } = await import("../src/lib/sceneDerive");
  setHubFeatures(["kt_result_v1"]);
  const dest: SceneCard = { id: "next", kind: "generation", x: 10, y: 0 };
  const list: SceneCard = { id: "list", kind: "list", x: 1, y: 1 };
  const other = { file_path: "/media/b.jpg", type: "image" };
  const old = { file_path: path, type: "image", source_gen_id: "two", from_card: kind !== "manual", name: "my slot" };
  const edges = kind === "list" ? [{ ...edge, to: "list" }, { ...edge, id: "e2", from: "list" }] : [edge];
  const saved = { two: { ...data.two, assets: [{ type: "image", file_path: "/media/kt-2.png" }] } } as typeof data;
  const refs = reconcileCanvasReferences([old, other], dest.id, [result, list, dest], edges, saved);
  expect(refs.map(r => r.file_path)).toEqual(["/media/kt-2.png", other.file_path]);
  expect(!!refs[0].from_card).toBe(kind !== "manual");
  if (kind === "manual") expect(refs[0].name).toBe("my slot");
  const different = { ...old, file_path: "/media/kt-3.png", source_gen_id: "different", from_card: true };
  expect(reconcileRefs([old, other], [different])).toEqual(kind === "manual" ? [old, other, different] : [other, different]);
  const cards = [result, list, { ...dest, kind: "comfy" as const }];
  expect(comfyMediaAssignment(dest.id, cards, edges, saved).media)
    .toMatchObject([{ url: "/media/kt-2.png", source_gen_id: "two" }]);
});

it("F2 consumes a completed attempt once across removal and remount", async () => {
  const { resumeKtAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1"]);
  const item = { id: "done", scene_id: "once", card_id: "k", state: "done", gen_ids: ["one", "two"] };
  vi.stubGlobal("fetch", async () => Response.json([item]));
  await resumeKtAttempts();
  const root = createRoot(document.createElement("div")), apply = vi.fn();
  const show = (card: SceneCard) => act(() => root.render(<KtCard card={card} sceneId="once" cardsById={new Map()}
    edges={[]} laneDelta={() => 0} open={false} onResults={apply} onConfig={() => {}} />));
  try {
    show({ ...result, genIds: [], genId: undefined });
    expect(apply).toHaveBeenCalledOnce();
    show(result);
    act(() => root.render(null));
    await resumeKtAttempts();
    show({ ...result, genIds: ["two"] });
    expect(apply).toHaveBeenCalledOnce();
  } finally { act(() => root.unmount()); }
});

it("F4 B4 probes the original after a poster error and clears recovered errors", async () => {
  const { KtResultMark } = await import("../src/components/KtResultMark");
  const { checkKtPreview, resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  const request = vi.fn().mockResolvedValueOnce(Response.json({ detail: "KT에 결과 없음" }, { status: 404 }))
    .mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  act(() => root.render(<KtResultMark path={path} />));
  try {
    await act(async () => checkKtPreview(path));
    expect(host.textContent).toContain("KT에 결과 없음");
    await act(async () => checkKtPreview(path));
    expect(host.querySelector(".kt-result-error")).toBeNull();
    expect(request.mock.calls[0][0]).toBe(path + "?check=1");
  } finally { act(() => root.unmount()); }
});

it("F5 KT input keeps its run when the same output moves to media", async () => {
  const { ktFingerprint } = await import("../src/lib/sceneKt");
  const next = { ...result, id: "next" };
  const byId = new Map([[result.id, result], [next.id, next]]);
  const before = resolveKtInputs(next, byId, [edge], undefined, data);
  const after = resolveKtInputs(next, byId, [edge], undefined, { two: { ...data.two,
    assets: [{ ...data.two.assets[0], file_path: "/media/kt-2.png" }] } });
  expect(ktFingerprint(after)).toBe(ktFingerprint(before));
  const ordinary = { ...before, image: { type: "image", file_path: "/media/plain.png", source_gen_id: "other" } };
  expect(JSON.parse(ktFingerprint(ordinary))[2][0]).toBe("/media/plain.png");
});

it("keeps its run when several KT results, a video, or a listed one are saved while sending", async () => {
  const { ktFingerprint } = await import("../src/lib/sceneKt");
  const next = { ...result, id: "next" };
  const other = { ...result, id: "k2", y: 9, genId: "one", genIds: ["one"] };
  const list = { id: "l", kind: "list", x: 0, y: 0 } as SceneCard;
  const make = (type: string, saved: boolean) => Object.fromEntries(["one", "two"].map(id => [id, { ...data.two, id,
    assets: [{ type, file_path: saved ? `/media/kt-${id}.x` : path.slice(0, -3) + id, ...(saved && { asset_content_id: "c-" + id }) }] } as Generation]));
  const cases: [string, SceneCard[], typeof edge[]][] = [
    ["image", [result, other], [edge, { ...edge, id: "e2", from: "k2" }]], ["video", [result], [edge]],
    ["image", [result, list], [{ ...edge, to: "l" }, { ...edge, id: "e3", from: "l" }]]];
  for (const [type, cards, edges] of cases) {
    const byId = new Map([...cards, next].map(card => [card.id, card]));
    const [before, after] = [false, true].map(saved => resolveKtInputs(next, byId, edges, undefined, make(type, saved)));
    expect(before.media).toHaveLength(cards.includes(other) ? 2 : 1);
    expect(ktFingerprint(after)).toBe(ktFingerprint(before));
  }
});

it("does not crash on a reference card without refs placed above a real one", () => {
  const next = { ...result, id: "next" };
  const blank = { id: "r0", kind: "reference", x: 0, y: 0 } as SceneCard;
  const real = { id: "r1", kind: "reference", x: 0, y: 5, refs: [{ type: "image", file_path: "/media/a.png" }] } as SceneCard;
  const got = resolveKtInputs(next, new Map([blank, real, next].map(card => [card.id, card])),
    [{ ...edge, from: "r0" }, { ...edge, id: "e2", from: "r1" }]);
  expect(got.issues).toContain("Reference가 비었음");
});

it("F7 retries on feature discovery and visibility only until successful", async () => {
  const { watchKtAttempts } = await import("../src/lib/ktApi");
  setHubFeatures([]);
  const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(Response.json([]));
  vi.stubGlobal("fetch", request);
  const stop = watchKtAttempts();
  try {
    expect(request).not.toHaveBeenCalled();
    setHubFeatures(["kt_result_v1"]);
    await new Promise(resolve => setTimeout(resolve, 0));
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise(resolve => setTimeout(resolve, 0));
    setHubFeatures(["kt_result_v1"]);
    expect(request).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});

it("keeps asking about an accepted request while its card is closed, and stops when it is done", async () => {
  const { watchKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1"]);
  vi.useFakeTimers();
  const item = { scene_id: "closed", card_id: "card", id: "later", state: "accepted" };
  const request = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json([item])).mockResolvedValueOnce(Response.json({ id: "later", state: "accepted" }))
    .mockImplementation(async () => Response.json({ id: "later", state: "done", gen_ids: ["z"] }));
  vi.stubGlobal("fetch", request);
  const stop = watchKtAttempts();
  try {
    await vi.advanceTimersByTimeAsync(10_000); // 첫 조회가 실패했으면 다시 묻는다
    expect(ktAttempts("closed", "card")?.[0]?.state).toBe("accepted");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ktAttempts("closed", "card")?.[0]?.gen_ids).toEqual(["z"]);
    const asked = request.mock.calls.filter(call => String(call[0]).endsWith("later")).length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(request.mock.calls.filter(call => String(call[0]).endsWith("later"))).toHaveLength(asked);
  } finally { stop(); vi.useRealTimers(); }
});

it("F9 reconnect drops only remote saving state", async () => {
  const { ktSaveProgress, clearRemoteKtSaving, resetKtResults } = await import("../src/lib/ktResult");
  const { KtResultMark } = await import("../src/components/KtResultMark");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  act(() => root.render(<KtResultMark path={path} />));
  try {
    act(() => ktSaveProgress({ key: path.split("/").pop(), running: true }));
    expect(host.textContent).toContain("저장하는 중");
    act(() => clearRemoteKtSaving());
    expect(host.textContent).not.toContain("저장하는 중");
  } finally { act(() => root.unmount()); }
});

it("F10 coalesces overlapping checks for the same attempt", async () => {
  const { refreshKtAttempt } = await import("../src/lib/ktApi");
  const request = vi.fn(async () => Response.json({ id: "poll", state: "accepted" }));
  vi.stubGlobal("fetch", request);
  await Promise.all([refreshKtAttempt("s", "k", "poll"), refreshKtAttempt("s", "k", "poll")]);
  expect(request).toHaveBeenCalledOnce();
  await refreshKtAttempt("s", "k", "poll");
  expect(request).toHaveBeenCalledTimes(2);
});

it("F11 auto connect does not reverse an existing KT edge", async () => {
  const { planAutoConnections } = await import("../src/lib/sceneAutoConnect");
  setHubFeatures(["kt_result_v1"]);
  const cards = [{ ...result, x: 8 }, { ...result, id: "next", x: 0 }];
  expect(planAutoConnections(cards, new Map(cards.map(c => [c.id, c])), [edge])).toEqual([]);
});

it("F13 counts a KT card and opens tag editing for its representative", async () => {
  const { PageCard } = await import("../src/components/scene/cards/PageCard");
  const { useSceneCardLibraryActions } = await import("../src/lib/useSceneCardLibraryActions");
  const host = document.createElement("div"), root = createRoot(host);
  let actions!: ReturnType<typeof useSceneCardLibraryActions>;
  function Harness() {
    actions = useSceneCardLibraryActions({ cardsRef: { current: [result] }, selectedRef: { current: new Set(["k"]) },
      genDataRef: { current: data }, setGenData: vi.fn(), refreshGenerationAfter: vi.fn(), variantTargetIds: () => [], onSetTags: vi.fn() });
    return <PageCard page={{ id: "p", name: "page", cards: [result], edges: [] } as unknown as Scene} />;
  }
  act(() => root.render(<Harness />));
  try {
    act(() => actions.onNodeTag(data.two));
    expect(actions.tagEditCardId).toBe("k");
    act(() => { expect(actions.editSelectedTag()).toBe(true); });
    expect(host.querySelector('[title="Generations"] b')?.textContent).toBe("1");
  } finally { act(() => root.unmount()); }
});

it("F13 highlights new completions once and leaves restored results quiet", async () => {
  const { attachKtResults } = await import("../src/lib/ktApi");
  const { isRecentlyDone, ackDone } = await import("../src/lib/sceneRecentDoneStore");
  const item = { id: "highlight", state: "done" as const, gen_ids: ["glow1", "glow2"] };
  attachKtResults("glow", "k", [item], [], () => true);
  expect(item.gen_ids.every(isRecentlyDone)).toBe(true);
  ackDone(item.gen_ids);
  attachKtResults("glow", "k", [item, { ...item, id: "resumed", restored: true, gen_ids: ["glow3"] }], [], () => true);
  expect(["glow1", "glow2", "glow3"].some(isRecentlyDone)).toBe(false);
});

it("F2 keeps the consumed attempt for its account when the connection is refreshed", async () => {
  const { attachKtResults } = await import("../src/lib/ktApi");
  const { getConnectionKey, setConnectionKey } = await import("../src/lib/accountScope");
  const item = { id: "refresh", state: "done" as const, gen_ids: ["deleted"] };
  const apply = vi.fn();
  attachKtResults("refresh", "k", [item], ["deleted"], apply);
  setConnectionKey(getConnectionKey(), true);
  attachKtResults("refresh", "k", [item], [], apply);
  expect(apply).not.toHaveBeenCalled();
});

it("B1 preserves text fields even when the text is a KT path", async () => {
  const { resetKtResults, savedKtBody } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const request = vi.fn(async () => Response.json({ file_path: "/media/saved.png" }));
  vi.stubGlobal("fetch", request);
  const words = { prompt: path, display_prompt: path, tags: [path], comments: [{ text: path }],
    params: { shot_name: path, caption: path }, name: path };
  expect(JSON.parse(await savedKtBody(JSON.stringify(words)))).toEqual(words);
  expect(request).not.toHaveBeenCalled();
});

it("저장 준비 시간 초과는 다른 카드 잠금을 풀고 늦은 성공은 한 번만 쓴다", async () => {
  const { submitKt } = await import("../src/lib/ktApi");
  const { resetKtResults, saveKtResult } = await import("../src/lib/ktResult");
  const { runKtSubmit, runKtFill, ktRunOf, ktFingerprint } = await import("../src/lib/sceneKt");
  resetKtResults();
  setHubFeatures(["kt_result_v1", "kt_options_v1", "kt_submit_v1"]);
  const inputs = { ...resolveKtInputs({ ...result, id: "next" }, new Map([[result.id, result]]), [edge], undefined, data), issues: [] };
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  vi.useFakeTimers();
  try {
    const task = runKtSubmit("slow", "a", inputs, value => submitKt(value, [new Blob()]));
    expect(request).toHaveBeenCalledWith(path + "/save", expect.anything());
    const current = () => ktRunOf("slow", "a", ktFingerprint(inputs));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(current()?.state).toBe("filling");
    await vi.advanceTimersByTimeAsync(480_000);
    expect(current()).toMatchObject({ state: "failed", note: expect.stringContaining("시간") });
    await task;
    const other = vi.fn(async () => {});
    await runKtFill("slow", "b", inputs, other);
    expect(other).toHaveBeenCalledOnce();
    const retry = saveKtResult(path);
    finish(Response.json({ file_path: "/media/saved.png" }));
    expect(await retry).toBe("/media/saved.png");
    expect(await saveKtResult(path)).toBe("/media/saved.png");
    expect(request).toHaveBeenCalledOnce();
    expect(current()?.state).toBe("failed");
  } finally { vi.useRealTimers(); resetKtResults(); }
});

it("목록이 KT 에 못 물은 접수는 첫 답이 끝남이면 복원이고, 도는 것을 본 뒤 끝나면 새 완료다", async () => {
  const { resumeKtAttempts, refreshKtAttempt, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1"]);
  const { ktPendingCards } = await import("../src/lib/ktApi");
  const running = () => ktPendingCards().map(item => item.id);
  const rows = ["slept", "awake"].map(id => ({ scene_id: "unasked", card_id: id, id, state: "accepted", unasked: true }));
  const done = (id: string) => Response.json({ id, state: "done", gen_ids: [id] });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(rows))
    .mockResolvedValueOnce(Response.json({ id: "slept", state: "accepted", unasked: true })).mockResolvedValueOnce(done("slept"))
    .mockResolvedValueOnce(Response.json({ id: "awake", state: "accepted" }))
    .mockResolvedValueOnce(Response.json(rows.slice(1))).mockResolvedValueOnce(done("awake")));
  await resumeKtAttempts();
  expect(running()).not.toContain("slept");
  expect(running()).not.toContain("awake");
  await refreshKtAttempt("unasked", "slept", "slept"); // 단건도 KT 에 못 물었으면 본 것이 아니다
  await refreshKtAttempt("unasked", "slept", "slept");
  await refreshKtAttempt("unasked", "awake", "awake");
  expect(running()).toContain("awake");
  await resumeKtAttempts(); // 늦게 온 목록이 못 물었다고 해도 이미 도는 것을 봤다
  await refreshKtAttempt("unasked", "awake", "awake");
  expect(running()).not.toContain("awake");
  expect(ktAttempts("unasked", "slept")?.[0]).toMatchObject({ state: "done", restored: true });
  expect(ktAttempts("unasked", "awake")?.[0]).toMatchObject({ state: "done", restored: false });
});

it.each([[false, false], [true, true]])("접수 응답이 앞 기록이면(existing=%s) 첫 답이 끝남일 때 복원이고, 새 접수는 목록이 먼저 끝남을 알려도 새 완료다", async (existing, restored) => {
  const { submitKt, resumeKtAttempts, refreshKtAttempt, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1", "kt_options_v1", "kt_submit_v1"]);
  const inputs = { ...resolveKtInputs({ ...result, id: "next" }, new Map([[result.id, result]]), [edge], undefined, data), media: [], issues: [], setIssue: undefined };
  const link = { scene_id: "submit" + existing, card_id: "k" };
  const id = "sent" + existing, done = { id, state: "done", gen_ids: [id] };
  const sent = Response.json({ id, state: "accepted", existing });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(sent.clone())
    .mockResolvedValueOnce(Response.json(existing ? done : [{ ...link, ...done }])).mockResolvedValueOnce(sent));
  const send = () => submitKt(inputs, undefined, undefined, { ...link, workspace: { scope: "personal" } as never });
  await send();
  if (existing) await refreshKtAttempt(link.scene_id, link.card_id, id);
  else await resumeKtAttempts();
  expect(ktAttempts(link.scene_id, link.card_id)).toMatchObject([{ state: "done", gen_ids: [id], restored }]);
  await send(); // 늦게 온 접수 응답은 받은 완료를 되돌리지 않는다
  expect(ktAttempts(link.scene_id, link.card_id)).toMatchObject([{ state: "done", gen_ids: [id], restored }]);
});

it("새 접수의 응답보다 목록이 먼저 끝남을 알려도, 응답이 오면 새 완료로 바로잡는다", async () => {
  const { submitKt, resumeKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1", "kt_options_v1", "kt_submit_v1"]);
  const inputs = { ...resolveKtInputs({ ...result, id: "next" }, new Map([[result.id, result]]), [edge], undefined, data), media: [], issues: [], setIssue: undefined };
  const link = { scene_id: "slow-answer", card_id: "k" };
  let answer!: (response: Response) => void;
  const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
    .mockResolvedValueOnce(Response.json([{ ...link, id: "slow", state: "done", gen_ids: ["slow"] }]));
  vi.stubGlobal("fetch", request);
  const sending = submitKt(inputs, undefined, undefined, { ...link, workspace: { scope: "personal" } as never });
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  await resumeKtAttempts();
  expect(ktAttempts(link.scene_id, link.card_id)).toMatchObject([{ state: "done", restored: true }]);
  answer(Response.json({ id: "slow", state: "accepted", existing: false }));
  await sending;
  expect(ktAttempts(link.scene_id, link.card_id)).toMatchObject([{ state: "done", gen_ids: ["slow"], restored: false }]);
});

it("복원 목록은 담기를 미루고 완료 결과를 먼저 붙인 뒤 한 건씩 확인한다", async () => {
  const { resumeKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  setHubFeatures(["kt_result_v1"]);
  const rows = ["one", "two", "ready"].map(id => ({
    scene_id: "deferred", card_id: id, id, state: "done", gen_ids: [id],
    ...(id !== "ready" && { assignments: { [id]: "pending" } }),
  }));
  let finish!: (response: Response) => void;
  const request = vi.fn().mockResolvedValueOnce(Response.json(rows))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ id: "two", state: "done", gen_ids: ["two"] }));
  vi.stubGlobal("fetch", request);
  await resumeKtAttempts();
  expect(request.mock.calls[0][0]).toContain("?defer=1");
  expect(ktAttempts("deferred", "ready")?.[0].gen_ids).toEqual(["ready"]);
  expect(request).toHaveBeenCalledTimes(2);
  finish(Response.json({ id: "one", state: "done", gen_ids: ["one"] }));
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(ktAttempts("deferred", "one")?.[0]).toMatchObject({ restored: true, gen_ids: ["one"] });
  expect(request.mock.calls.map(([url]) => url.split("/").pop())).toEqual(["kt-attempts?defer=1", "one", "two"]);
});

it("목록을 다 받은 뒤 같은 계정의 연결이 바뀌면 다음 확인 때 다시 받는다", async () => {
  const { watchKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  const { setConnectionKey, getConnectionKey } = await import("../src/lib/accountScope");
  setHubFeatures(["kt_result_v1"]);
  vi.useFakeTimers();
  const request = vi.fn(async () => Response.json([{ scene_id: "again", card_id: "c", id: "x", state: "done", gen_ids: ["x"] }]));
  vi.stubGlobal("fetch", request);
  const stop = watchKtAttempts();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect([request.mock.calls.length, ktAttempts("again", "c")?.length]).toEqual([1, 1]);
    setConnectionKey(getConnectionKey(), true);
    expect(ktAttempts("again", "c")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect([request.mock.calls.length, ktAttempts("again", "c")?.length]).toEqual([2, 1]);
  } finally { stop(); vi.useRealTimers(); }
});

it.each(["연결이 바뀜", "20초 동안 답이 없음"])("목록 요청이 멈춰 있어도 %s 뒤에는 다시 묻는다", async (what) => {
  const { watchKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  const { setConnectionKey, getConnectionKey } = await import("../src/lib/accountScope");
  setHubFeatures(["kt_result_v1"]);
  vi.useFakeTimers();
  const request = vi.fn().mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_done, reject) => {
    init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })).mockImplementation(async () => Response.json([{ scene_id: "stuck", card_id: what, id: "x", state: "done", gen_ids: ["x"] }]));
  vi.stubGlobal("fetch", request);
  const stop = watchKtAttempts();
  try {
    if (what === "연결이 바뀜") setConnectionKey(getConnectionKey(), true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(what === "연결이 바뀜" ? 2 : 1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect([request.mock.calls.length, ktAttempts("stuck", what)?.length]).toEqual([2, 1]);
  } finally { stop(); vi.useRealTimers(); }
});

it("같은 계정의 연결이 바뀌어도 복원 중이던 담기 결과와 다음 요청을 버린다", async () => {
  const { resumeKtAttempts, ktAttempts } = await import("../src/lib/ktApi");
  const { setConnectionKey, getConnectionKey } = await import("../src/lib/accountScope");
  setHubFeatures(["kt_result_v1"]);
  const rows = ["old1", "old2"].map(id => ({ scene_id: "old", card_id: id, id, state: "done", gen_ids: [id], assignments: { [id]: "pending" } }));
  let finish!: (response: Response) => void;
  const request = vi.fn().mockResolvedValueOnce(Response.json(rows))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  await resumeKtAttempts();
  setConnectionKey(getConnectionKey(), true);
  finish(Response.json({ id: "old1", state: "done", gen_ids: ["old1"] }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(ktAttempts("old", "old1")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});
