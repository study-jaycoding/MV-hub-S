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
import { exportSceneText, parseSceneImport, type Scene, type SceneCard } from "../src/lib/scenes";
import { unifiedPorts } from "../src/lib/unifiedBoardGeometry";
import type { Generation } from "../src/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const path = "/api/app-windows/kt-results/" + "a".repeat(64);
const result = { id: "k", kind: "kt", x: 0, y: 0, genId: "two", genIds: ["one", "two"] } as SceneCard;
const data = { two: { id: "two", generator: "kt", model: "kt:dreamina-seedance-2-5-260628",
  assets: [{ type: "image", file_path: path }] } as Generation };
const edge = { id: "e", from: "k", to: "next" };
afterEach(() => { setHubFeatures([]); vi.unstubAllGlobals(); });

it("opens a media output only with a result and keeps the selected version", () => {
  setHubFeatures(["kt_result_v1"]);
  expect(unifiedPorts(result, { x: 0, y: 0, w: 180, h: 150 }, 1, 24, () => 0).some(p => p.part === "out")).toBe(true);
  for (const kind of ["kt", "generation", "comfy", "list"] as const) {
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
  }
});


it("merges new versions once and leaves the selected version on replay", () => {
  const snapshot = { cards: [result], edges: [], groups: [] };
  const command = { type: "addKtResults", cardId: "k", ids: ["two", "three", "four"] } as const;
  const next = applyCanvasEdit(snapshot, { ...command, ids: [...command.ids] }, data)!.snapshot;
  expect(next.cards[0]).toMatchObject({ genId: "three", genIds: ["one", "two", "three", "four"] });
  expect(applyCanvasEdit(next, { ...command, ids: [...command.ids] }, data)).toBeNull();
});

it("shows the mark, pending save and local result together on two cards", async () => {
  const { KtResultMark } = await import("../src/components/KtResultMark");
  const { savedKtBody, resetKtResults } = await import("../src/lib/ktResult");
  resetKtResults();
  setHubFeatures(["kt_result_v1"]);
  const host = document.createElement("div"), root = createRoot(host);
  const preview = vi.fn();
  act(() => root.render(<><KtCard onPreview={preview} card={result} sceneId="s" cardsById={new Map()} edges={[]} laneDelta={() => 0}
    open={false} generations={data} onConfig={() => {}} /><KtResultMark path={path} /></>));
  expect(host.querySelectorAll(".kt-result-mark")).toHaveLength(2);
  expect(host.querySelector(".scene-kt-foot")?.textContent).toContain("Seedance 2.5");
  expect(host.querySelector(".scene-port.out")).toBeTruthy();
  host.querySelector(".scene-kt-pic")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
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
  expect(host.querySelector(".scene-kt-pic")?.getAttribute("src")).not.toContain("kt-results");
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
