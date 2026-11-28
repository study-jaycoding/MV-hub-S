// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "../src/api";
import { comfyApi } from "../src/lib/comfyApi";
import { ComfyRunWorkflowView } from "../src/components/ComfyRunWorkflowView";
import { buildComfyRunScene } from "../src/lib/sceneComfyLibrary";
import { prepareSceneComfyInputs } from "../src/lib/sceneComfyInputs";
import { executeSceneComfy } from "../src/lib/sceneComfyExecutor";
import { publicComfyConfig, cacheComfyMetadata, invalidateComfyMetadata, type ComfyPublic } from "../src/lib/comfyWorkflow";
import { exportSceneText, exportSceneKeepText, parseSceneImport, type Scene, type SceneCard, type SceneComfyCfg } from "../src/lib/scenes";
import { applyCanvasComfyCommand } from "../src/features/canvas/comfyCommands";
import { setHubFeatures } from "../src/lib/hubFeatures";
import type { Generation } from "../src/types";
import { dynamicFixture } from "./comfyDynamicFixture";

vi.mock("../src/components/scene/ComfyInsideView", () => ({ ComfyInsideView: ({ content }: { content: string }) => <pre>{content}</pre> }));

const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach(root => root.unmount())); document.body.replaceChildren(); vi.restoreAllMocks(); setHubFeatures([]); invalidateComfyMetadata(); });
async function renderView(props: Parameters<typeof ComfyRunWorkflowView>[0]) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(<ComfyRunWorkflowView {...props} />); });
  return host;
}

const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"private.png"}},"2":{"class_type":"LoadAudio","inputs":{"audio":"private.wav"}},"3":{"class_type":"Sampler","inputs":{"image":["1",0],"seed":18446744073709551615,"max_tokens":4096,"prompt":"https://example.test/story"}}}';
const marker: ComfyPublic = { v: 1, redacted: true, rerun_blocked: true,
  redacted_slots: [{ node_id: "1", field: "image", kind: "input" }, { node_id: "2", field: "audio", kind: "input" }] };
const scene = (card: SceneCard): Scene => ({ id: "s", name: "Scene", cards: [card], edges: [], created_at: 1 });
const privateCard = (): SceneCard => ({ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: {
  content, name: "Workflow", inputBindingVersion: 2, inputRoles: {}, params: [], paramValues: { "1|image": "private.png" },
  error: "C:/private/error", output: { kind: "image", url: "C:/private/output.png" },
  outputs: [{ kind: "image", url: "/api/comfy/outputs/private.png", saved_generation_id: "saved" }, { kind: "image", url: "blob:private" }],
} });

it("public Export redacts input values, errors and local outputs while the keep preserves the original", () => {
  const card = privateCard(), before = structuredClone(card);
  const exported = exportSceneText(scene(card)), restored = parseSceneImport(exported).cards[0].comfyCfg!;
  expect(exported).not.toContain("private");
  expect(restored.name).toBe("Workflow");
  expect(restored.content).toContain("18446744073709551615");
  expect(restored.content).toContain("https://example.test/story");
  expect(JSON.parse(restored.content!)["3"].inputs.image).toEqual(["1", 0]);
  expect(restored.comfyPublic?.rerun_blocked).toBe(true);
  expect(restored.outputs).toEqual([{ kind: "image", saved_generation_id: "saved" }]);
  expect(restored.output).toBeNull();
  expect(JSON.parse(exported).scene.cards[0].comfyCfg.error).toBeUndefined();
  expect(restored.error).toBe("그대로 다시 실행할 수 없는 입력 있음");
  const kept = parseSceneImport(exportSceneKeepText(scene(card), "Keep")).cards[0].comfyCfg!;
  expect(kept.content).toBe(content);
  expect(kept.paramValues?.["1|image"]).toBe("private.png");
  expect(kept.outputs).toEqual(before.comfyCfg!.outputs);
  expect(kept.comfyPublic).toBeUndefined();
  expect(card).toEqual(before);
  expect(publicComfyConfig(publicComfyConfig(restored))).toEqual(publicComfyConfig(restored));
  expect(parseSceneImport(exportSceneText(scene({ ...card, comfyCfg: restored }))).cards[0].comfyCfg!.content).toContain("18446744073709551615");
});

it("empty Comfy card Export does not add an unparsed marker or a rerun error", () => {
  for (const value of [undefined, "", " \n "]) {
    const card: SceneCard = { id: "empty", kind: "comfy", x: 0, y: 0, comfyCfg: { content: value } };
    const restored = parseSceneImport(exportSceneText(scene(card))).cards[0].comfyCfg!;
    expect(restored.comfyPublic).toBeUndefined();
    expect(restored.error).toBeUndefined();
    expect(restored.status).not.toBe("failed");
    expect(card.comfyCfg?.content).toBe(value);
  }
});

it("H3 public video copies redact every candidate and secret input but keep execution slot selection", () => {
  const cfg = { content: JSON.stringify({
    "1": { class_type: "LoadVideo", inputs: { video: "one.mp4", file: "two.mp4", path: "three.mp4" } },
    "2": { class_type: "Text", inputs: { api_key: "fake-private", prompt: "http://internal.corp/story" }, token: "fake-node-private", _meta: { token: "fake-private" } },
  }), paramValues: { "2|api_key": "fake-private" } };
  const before = structuredClone(cfg), safe = publicComfyConfig(cfg), raw = JSON.parse(safe.content!);
  expect(raw["1"].inputs).toEqual({ video: "", file: "", path: "" });
  expect(raw["2"].inputs).toEqual({ api_key: "", prompt: "http://internal.corp/story" });
  expect(raw["2"]._meta.token).toBe("<redacted>");
  expect(raw["2"].token).toBe("<redacted>");
  expect(safe.paramValues).toEqual({ "2|api_key": "" });
  expect(safe.comfyPublic?.redacted_slots).toHaveLength(4);
  expect(safe.comfyPublic?.rerun_blocked).toBe(true);
  expect(publicComfyConfig(safe)).toEqual(safe);
  expect(cfg).toEqual(before);
});

it.each(["workflow", "override", "incomplete"])("H3 missing current metadata closes dynamic %s values despite old parameter descriptions", mode => {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  if (mode !== "override") raw["7"].inputs["model.reference_images.image_1"] = "private.png";
  const value = JSON.stringify(raw);
  invalidateComfyMetadata();
  if (mode === "incomplete") cacheComfyMetadata(value, { ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } });
  const cfg: SceneComfyCfg = { ...f.card.comfyCfg!, content: value,
    params: [{ key: "7|model.reference_images.image_1", label: "Old display", type: "text" as const, inputType: "STRING" }],
    paramValues: mode === "override" ? { "7|model.reference_images.image_1": "private.png" } : {} };
  const before = structuredClone(cfg), safe = publicComfyConfig(cfg);
  expect(safe.content).toBe("");
  expect(safe.paramValues).toEqual({});
  expect(safe.params).toEqual([]);
  expect(safe.comfyPublic).toMatchObject({ reason: "unparsed", rerun_blocked: true });
  expect(cfg).toEqual(before);
  expect(publicComfyConfig(safe)).toEqual(safe);
});

it("H3 empty public cards discard stale values and parameter descriptions while private keeps preserve them", () => {
  const card: SceneCard = { id: "empty", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "",
    paramValues: { "1|image": "private.png" }, params: [{ key: "1|image", label: "Image", type: "text" }] } };
  const before = structuredClone(card), safe = publicComfyConfig(card.comfyCfg!);
  expect(safe.paramValues).toEqual({});
  expect(safe.params).toEqual([]);
  expect(safe.comfyPublic).toBeUndefined();
  expect(parseSceneImport(exportSceneKeepText(scene(card), "Keep")).cards[0].comfyCfg?.paramValues).toEqual(before.comfyCfg?.paramValues);
  expect(card).toEqual(before);
});

it.each(["http://workstation/a", "http://host.local/a", "https://files.private.corp/a", "https://cdn.example.com/a", "https://user:fake@8.8.8.8/a", "https://@8.8.8.8/a"])
  ("H3 unverified output location is removed while text and saved identity survive: %s", url => {
    const cfg = { content: JSON.stringify({ "1": { class_type: "Text", inputs: { text: url } } }),
      output: { kind: "image" as const, url }, outputs: [{ kind: "image" as const, url, saved_generation_id: "saved" }] };
    const safe = publicComfyConfig(cfg);
    expect(safe.output).toBeNull();
    expect(safe.outputs).toEqual([{ kind: "image", saved_generation_id: "saved" }]);
    expect(JSON.parse(safe.content!)["1"].inputs.text).toBe(url);
    expect(cfg.output.url).toBe(url);
  });

it.each(["asset-sync:" + "f".repeat(32), "/api/asset-sync/files/" + "f".repeat(32), "https://8.8.8.8/a", "https://[2606:4700:4700::1111]/a"])
  ("H3 managed asset and global IP outputs remain: %s", url => {
    const output = { kind: "image" as const, url };
    expect(publicComfyConfig({ content: "", output, outputs: [output] }).outputs).toEqual([output]);
    expect(publicComfyConfig({ content: "", output }).output).toEqual(output);
  });

it("redacted_inputs_require_replacement_before_run: none, partial, all, and Undo with no metadata", async () => {
  const card = privateCard();
  card.comfyCfg = publicComfyConfig(card.comfyCfg!);
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  const prepare = () => prepareSceneComfyInputs("c", card.comfyCfg!.paramValues || {}, [card], [], {}, {});
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  await expect(executeSceneComfy({ cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false }, { run })).rejects.toThrow("그대로 다시 실행할 수 없는 입력 있음");
  expect(run).not.toHaveBeenCalled();
  const empty = card.comfyCfg.content!;
  expect(prepare).toThrow("입력");
  card.comfyCfg.content = empty.replace('"image":""', '"image":"replacement.png"');
  expect(prepare).toThrow("2|audio");
  card.comfyCfg.content = card.comfyCfg.content.replace('"audio":""', '"audio":"replacement.wav"');
  expect(prepare).not.toThrow();
  card.comfyCfg.content = empty;
  expect(prepare).toThrow("입력");
  expect(parseSceneImport(exportSceneText(scene(card))).cards[0].comfyCfg!.comfyPublic).toEqual(card.comfyCfg.comfyPublic);
});

it("redacted_inputs_require_replacement_before_run accepts a correctly typed Ref and rejects an empty one", () => {
  const card = privateCard();
  card.comfyCfg = publicComfyConfig(card.comfyCfg!);
  card.comfyCfg.content = card.comfyCfg.content!.replace('"audio":""', '"audio":"replacement.wav"');
  card.comfyCfg.inputRoles = { "1|image": "multimodal" };
  const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 100,
    refs: [{ file_path: "https://example.test/new.png", type: "image", name: "new.png" }] };
  const prepare = () => prepareSceneComfyInputs("c", {}, [card, ref], [{ id: "e", from: "r", to: "c", role: "ref" }], {}, {});
  expect(prepare).not.toThrow();
  ref.refs = [];
  expect(prepare).toThrow();
});

it("unparsed remains blocked through reopen and edits until an explicit parseable workflow replacement", () => {
  let card = privateCard();
  card.comfyCfg = publicComfyConfig({ ...card.comfyCfg, content: "broken {" });
  const restored = parseSceneImport(exportSceneText(scene(card))).cards[0];
  const prepare = () => prepareSceneComfyInputs("c", {}, [card], [], {}, {});
  expect(restored.comfyCfg?.comfyPublic?.reason).toBe("unparsed");
  expect(prepare).toThrow("API");
  card = { ...card, comfyCfg: { ...card.comfyCfg, content: '{"9":{"class_type":"SaveImage","inputs":{}}}' } };
  expect(prepare).toThrow("API");
  const cardsRef = { current: [card] };
  const context = { sceneId: "s", cardsRef,
    input: { applyCards: (cards: SceneCard[]) => { cardsRef.current = cards; } },
    history: { propagateGenIdsToHistory: vi.fn() } };
  applyCanvasComfyCommand({ type: "replaceComfyWorkflow", cardId: "c", workflow: { name: "New", content: card.comfyCfg!.content!, nodeCount: 1 } }, context);
  card = cardsRef.current[0];
  expect(card.comfyCfg?.comfyPublic).toBeUndefined();
  expect(prepare).not.toThrow();
});

it("a provenance-only marker remains visible metadata without blocking execution", () => {
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: {
    content: '{"9":{"class_type":"SaveImage","inputs":{}}}',
    comfyPublic: { ...marker, rerun_blocked: false, redacted_slots: [{ node_id: "1", field: "image", kind: "provenance" }] },
  } };
  expect(() => prepareSceneComfyInputs("c", {}, [card], [], {}, {})).not.toThrow();
});

it.each(["broken {", "[]", '{"nodes":[]}', '{"1":{"class_type":"LoadImage","inputs":["private.png"]}}'])
  ("unsupported public workflow closes values rather than exporting the raw content: %s", value => {
    const result = publicComfyConfig({ content: value, paramValues: { "1|image": "private.png" } });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(result.comfyPublic).toMatchObject({ reason: "unparsed", rerun_blocked: true });
  });

it("dynamic media and text slots share binding metadata without sharing file names", () => {
  const f = dynamicFixture();
  const raw = JSON.parse(f.content);
  raw["7"].inputs["model.reference_images.image_1"] = "private.png";
  raw["7"].inputs["model.reference_assets.asset_1"] = "https://example.test/text";
  // Metadata belongs to the exact content; use the real cache contract when building this fixture.
  const value = JSON.stringify(raw);
  cacheComfyMetadata(value, f.metadata);
  const cfg = { ...f.card.comfyCfg!, content: value };
  const cleaned = publicComfyConfig(cfg);
  expect(cleaned.content).not.toContain("private.png");
  expect(cleaned.content).toContain("https://example.test/text");
  expect(cleaned.inputRoles).toEqual(cfg.inputRoles);
});

it("workflow view and canvas opening preserve the public marker and exact integer text", async () => {
  const cfg = publicComfyConfig(privateCard().comfyCfg!);
  const generation = { id: "g", params: { comfy_public: cfg.comfyPublic, workflow_name: "Workflow" }, workspace_scope: "personal", workspace_id: null, workspace_name: null } as unknown as Generation;
  vi.spyOn(api, "comfyGenerationWorkflow").mockResolvedValue({ workflow: cfg.content!, comfy_public: cfg.comfyPublic });
  vi.spyOn(comfyApi, "parse").mockRejectedValue(new Error("offline fixture"));
  const host = await renderView({ generation, action: "view", onClose: vi.fn() });
  expect(host.textContent).toContain("그대로 다시 실행할 수 없는 입력 있음");
  expect(host.textContent).toContain("18446744073709551615");
  act(() => roots.pop()!.unmount());
  const open = vi.fn();
  await renderView({ generation: { ...generation, params: {} }, action: "canvas", onClose: vi.fn(), onOpenCanvas: open });
  expect(open).toHaveBeenCalledOnce();
  const [opened, workflow] = open.mock.calls[0];
  const built = buildComfyRunScene(opened, workflow);
  expect(built.cards[0].comfyCfg?.comfyPublic).toEqual(cfg.comfyPublic);
  expect(built.cards[0].comfyCfg?.error).toBe("그대로 다시 실행할 수 없는 입력 있음");
  expect(built.cards[0].comfyCfg?.content).toContain("18446744073709551615");
});
