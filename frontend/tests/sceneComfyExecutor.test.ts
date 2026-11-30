// @vitest-environment jsdom
import { cutFixture, dynamicFixture, v3Fixture, v3ImageRefsFixture } from "./comfyDynamicFixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeSceneComfy,
  isSceneComfyConfigCurrent,
  SceneComfyRunSupersededError,
} from "../src/lib/sceneComfyExecutor";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";
import { saveScenes, listPersistedScenes, updateScene, type Scene } from "../src/lib/scenes";
import { createCanvasDocumentPort } from "../src/features/canvas/session";
import { delaySceneStoreWritesForTest, failSceneStoreWritesForTest, settleSceneStoreForTest, writeSceneStoreAsOtherWindowForTest } from "../src/lib/sceneStore";
import { getAccountNamespace, setAccountScope } from "../src/lib/accountScope";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { comfySceneFingerprints } from "../src/lib/sceneComfyInputs";
import { isComfyAttemptActive } from "../src/lib/sceneComfyRunningStore";
import { cacheComfyMetadata, comfyGroupDefinition, editWorkflowNumbers, invalidateComfyMetadata, parseComfyWorkflow, publicComfyConfig, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import { comfyApi } from '../src/lib/comfyApi';

it("gap plan: executor sends explicit physical fields with wire binding 1 and snapshots plan changes", async () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.reference_images";
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: 0, y: 0 }];
  cfg.inputNodeOf = { [key]: "r" }; cfg.inputRoles = { [key]: "multimodal" };
  cfg.inputGroupPlan = { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"], required: ["model.reference_images.image_1"], end: 1,
    definitionKey: comfyGroupDefinition(cfg, key)!.definitionKey } };
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { delete copy["7"].inputs["model.reference_images.image_1"]; });
  cacheComfyMetadata(cfg.content!, f.metadata);
  const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/one.png" }] };
  const options = { cardId: f.card.id, cards: [f.card, ref], edges: [{ id: "e", from: "r", to: f.card.id, comfyInput: "$ref|r" }], genData: {}, refParents: {}, varySeed: false };
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const run = vi.fn<typeof comfyApi.run>().mockImplementation(async () => {
    cfg.inputGroupPlan![key].fields.reverse();
    return { outputs: [], prompt_id: "synthetic" };
  });
  const result = await executeSceneComfy(options, { run, fetchMedia: vi.fn(async () => new Blob(["synthetic"])) });
  expect(run).toHaveBeenCalledOnce(); expect(run.mock.calls[0][5]).toBe(1);
  expect(run.mock.calls[0][2][0].target).toEqual({ node_id: "7", field: "model.reference_images.image_1" });
  expect(result.superseded).toBe(true);
});

it("B review 2d 같은 종류의 Ref 2 그림은 executeSceneComfy run에서도 두 번째 칸만 가리킨다", async () => {
  const f = v3ImageRefsFixture(); setHubFeatures(["comfy_input_binding_v1"]);
  const fetchMedia = vi.fn(async () => new Blob(["synthetic"]));
  const run = vi.fn<typeof comfyApi.run>().mockResolvedValue({ outputs: [], prompt_id: "synthetic" });
  await executeSceneComfy({ cardId: f.card.id, cards: f.cards, edges: f.edges, genData: {}, refParents: {}, varySeed: false }, { fetchMedia, run });
  expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0][2]).toMatchObject([{ target: { node_id: "2", field: "image" } }]);
  expect(run.mock.calls[0][2]).toHaveLength(1);
  expect(JSON.parse(run.mock.calls[0][0])["1"].inputs.image).toBe("first.png");
  expect(run.mock.calls[0][1]["3|text"]).toBe("file text");
  expect(run.mock.calls[0][5]).toBe(1);
});

// H4 h4-run-boundary: old execution fixtures now supply a current /parse schema.
// Dynamic/cut cases already install their full branch definitions via their shared fixture.
beforeEach(() => {
  invalidateComfyMetadata();
  // H4 h4-run-boundary: a current schema preserves the synchronous SET/run boundary.
  cacheComfyMetadata('{"1":{"class_type":"SaveImage","inputs":{}}}', {
    SaveImage: { api_node: false, input_types: {}, input_definitions: [], outputs: [] },
  });
  vi.spyOn(comfyApi, 'parse').mockImplementation(async content => {
    const node_metadata: ComfyMetadata = {};
    for (const node of parseComfyWorkflow(content).nodes) {
      const definitions = node.inputs.map(input => ({ field: input.field,
        type: input.link ? 'IMAGE' : typeof input.value === 'number' ? 'INT' : typeof input.value === 'boolean' ? 'BOOLEAN' : 'STRING',
        required: true, widget: !input.link, forceInput: !!input.link }));
      node_metadata[node.classType] = { api_node: false, outputs: [], input_types: Object.fromEntries(definitions.map(definition => [definition.field, definition.type])), input_definitions: definitions };
    }
    cacheComfyMetadata(content, node_metadata);
    return { node_metadata, candidates: [], node_count: Object.keys(node_metadata).length, slots: { node_count: Object.keys(node_metadata).length, image_slots: [], video_slots: [], unknown_video_like: [], params: [] } };
  });
});

it.each([true, false])('H4 refresh happens once before files and reservation, recovered=%s', async recovered => {
  setHubFeatures(['comfy_input_binding_v1']);
  const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"file.png"}}}';
  cacheComfyMetadata(content, { LoadImage: { api_node: null, outputs: [], input_types: {}, incomplete: true } });
  const card: SceneCard = { id: 'c', kind: 'comfy', x: 0, y: 0, comfyCfg: { content, inputBindingVersion: 2, inputRoles: { '1|image': 'multimodal' }, paramValues: {} } };
  const ref: SceneCard = { id: 'r', kind: 'reference', x: 0, y: 0, refs: [{ type: 'image', file_path: '/media/fake.png' }] };
  const parse = vi.fn(async () => {
    const node_metadata: ComfyMetadata = recovered ? { LoadImage: { api_node: false, outputs: [], input_types: { image: 'COMBO' }, input_definitions: [{ field: 'image', type: 'COMBO', upload: true, required: true, widget: true, forceInput: false }] } } : {};
    cacheComfyMetadata(content, node_metadata);
    return { node_metadata, candidates: [], node_count: 1, slots: { node_count: 1, image_slots: [], video_slots: [], unknown_video_like: [], params: [] } };
  });
  const fetchMedia = vi.fn(async () => { expect(parse).toHaveBeenCalledOnce(); return new Blob(['fake']); });
  const run = vi.fn(async () => ({ outputs: [], prompt_id: 'synthetic' }));
  const execute = executeSceneComfy({ cardId: 'c', cards: [card, ref], edges: [{ id: 'e', from: 'r', to: 'c' }], genData: {}, refParents: {}, varySeed: false }, { parse, fetchMedia, run });
  if (recovered) { await execute; expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledOnce(); }
  else { await expect(execute).rejects.toThrow('현재 노드 정보를 확인하지 못했습니다'); expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled(); }
  expect(parse).toHaveBeenCalledExactlyOnceWith(content, [], true);
  expect(card.comfyCfg!.paramValues).toEqual({});
});

it("linked_selector_uses_effective_branch_for_manual_edit_keys", async () => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const content = JSON.stringify({ "1": { class_type: "Switch", inputs: { model: "a", "model.left": 1, "model.right": 2, seed: 7 } } });
  cacheComfyMetadata(content, { Switch: { input_types: { model: "STRING", seed: "INT" }, outputs: [], api_node: true,
    input_definitions: [{ field: "model", type: "STRING", widget: true, required: true, forceInput: false, options: [
      { key: "a", inputs: [{ field: "left", type: "INT", widget: true, required: true, forceInput: false }] },
      { key: "b", inputs: [{ field: "right", type: "INT", widget: true, required: true, forceInput: false }] },
    ] }, { field: "seed", type: "INT", widget: true, required: true, forceInput: false }] } });
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 2,
    inputRoles: { "1|model": "prompt" }, paramValues: { "1|model": "a", "1|model.left": 10, "1|model.right": 20, "1|seed": 9 } } },
    { id: "t", kind: "text", x: 0, y: 0, text: "b" }];
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  await executeSceneComfy({ cardId: "c", cards, edges: [{ id: "text", from: "t", to: "c", role: "text", comfyInput: "1|model" }],
    genData: {}, refParents: {}, varySeed: true }, { run, randomizeParams: value => value, randomizeContent: value => value });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[1]).toMatchObject({ "1|model": "b", "1|model.right": 20 });
  expect(args[6]?.editedKeys).toEqual(["1|model.right"]);
});

it("redacted_inputs_require_replacement_before_run even without node metadata", async () => {
  const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"private.png"}}}';
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: publicComfyConfig({ content }) };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  const options = { cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false };
  await expect(executeSceneComfy(options, { run })).rejects.toThrow("그대로 다시 실행할 수 없는 입력 있음");
  expect(run).not.toHaveBeenCalled();
  card.comfyCfg!.content = card.comfyCfg!.content!.replace('"image":""', '"image":"new.png"');
  await executeSceneComfy(options, { run });
  expect(run).toHaveBeenCalledOnce();
  card.comfyCfg!.content = card.comfyCfg!.content!.replace("new.png", "");
  await expect(executeSceneComfy(options, { run })).rejects.toThrow("그대로 다시 실행할 수 없는 입력 있음");
  expect(run).toHaveBeenCalledOnce();
});

it('H5 certain hidden public input beats simultaneous cut and role metadata errors before any side effect', async () => {
  setHubFeatures(['comfy_input_binding_v1', 'comfy_canvas_runs_v1']);
  const raw = '{"1":{"class_type":"LoadImage","inputs":{"image":"private.png"}},"2":{"class_type":"Sink","inputs":{"image":["1",0]}}}';
  const cfg = publicComfyConfig({ content: raw, inputBindingVersion: 2, inputRoles: { '2|missing': 'multimodal' }, cutLinks: ['2|image'] });
  cacheComfyMetadata(cfg.content!, { Sink: { api_node: null, input_types: {}, outputs: [], incomplete: true } });
  const card: SceneCard = { id: 'c', kind: 'comfy', x: 0, y: 0, comfyCfg: cfg };
  saveScenes(null, [{ id: 'h5-public', name: 'H5', cards: [card], edges: [], created_at: 1 }]);
  await settleSceneStoreForTest();
  const document = createCanvasDocumentPort({ flushPending: () => {} });
  const reserve = vi.spyOn(document, 'reserveComfyAttempt');
  const parse = vi.fn(), fetchMedia = vi.fn(), run = vi.fn();
  await expect(executeSceneComfy({ cardId: 'c', cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false,
    canvas: { sceneId: 'h5-public', runGroupId: crypto.randomUUID(), copyIndex: 0, document } },
    { parse, fetchMedia, run })).rejects.toThrow('그대로 다시 실행할 수 없는 입력 있음');
  for (const effect of [parse, fetchMedia, reserve, run]) expect(effect).not.toHaveBeenCalled();
});

afterEach(async () => {
  vi.restoreAllMocks();
  failSceneStoreWritesForTest(false); delaySceneStoreWritesForTest(0); await settleSceneStoreForTest();
  setHubFeatures([]); setAccountScope("");
});

it.each([100, 101, "control"])("set_tags_reject_total_over_100_and_controls_before_fetch (%s)", async count => {
  setHubFeatures(["comfy_set_destination_v1"]);
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 300, y: 0,
    comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    { id: "r", kind: "reference", x: -100, y: 0, refs: [{ type: "image", file_path: "/fake.png" }] },
    ...Array.from({ length: 4 }, (_, group): SceneCard => ({ id: `s${group}`, kind: "set", x: 0, y: group * 100,
      setCfg: { tagsText: count === "control" ? "bad\u007ftag" : Array.from({ length: group === 3 ? count - 96 : 32 }, (_, index) => `tag-${group * 32 + index}`).join(",") } }))];
  const edges: SceneEdge[] = [{ id: "ref", from: "r", to: "c", role: "ref" },
    ...cards.slice(2).map(source => ({ id: source.id, from: source.id, to: "c", role: "set" as const }))];
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" })), fetchMedia = vi.fn(async () => new Blob(["fake"]));
  const pending = executeSceneComfy({ cardId: "c", cards, edges, genData: {}, refParents: {}, varySeed: false }, { run, fetchMedia });
  if (count === 100) {
    await pending;
    expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledOnce();
    const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
    expect(args[6]?.destination?.tags).toHaveLength(100);
  } else {
    // H1 태그 초과 안내는 합친 실제 개수와 상한을 함께 보여 준다.
    await expect(pending).rejects.toThrow(count === 101 ? "현재 101개 / 최대 100개" : "제어 문자");
    expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  }
});

it.each([
  ["success", 101], ["success", "control"], ["failure", 101], ["failure", "control"], ["failure", "unchanged"],
] as const)("set_tag_edits_during_run_do_not_replace_outcome_with_validation_error (%s, %s)", async (outcome, edit) => {
  setHubFeatures(["comfy_set_destination_v1"]);
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 300, y: 0,
    comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    ...Array.from({ length: 4 }, (_, group): SceneCard => ({ id: `s${group}`, kind: "set", x: 0, y: group * 100,
      setCfg: { tagsText: Array.from({ length: group === 3 ? 4 : 32 }, (_, index) => `tag-${group * 32 + index}`).join(",") } }))];
  const edges: SceneEdge[] = cards.slice(1).map(source => ({ id: source.id, from: source.id, to: "c", role: "set" }));
  const outputs = [{ kind: "text" as const, text: "completed" }];
  let finish!: (value: { outputs: typeof outputs; prompt_id: string }) => void;
  let fail!: (error: Error) => void;
  const run = vi.fn(() => new Promise<{ outputs: typeof outputs; prompt_id: string }>((resolve, reject) => { finish = resolve; fail = reject; }));
  const pending = executeSceneComfy({ cardId: "c", cards, edges, genData: {}, refParents: {}, varySeed: false }, { run });
  expect(run).toHaveBeenCalledOnce();
  if (edit !== "unchanged") cards[4].setCfg!.tagsText = edit === 101 ? "tag-96,tag-97,tag-98,tag-99,tag-100" : "bad\ttag";
  if (outcome === "success") {
    finish({ outputs, prompt_id: "fake" });
    const result = await pending;
    expect(result.outputs).toEqual(outputs); expect(result.superseded).toBe(true);
    expect(result.inputSnapshot.destination?.tags).toHaveLength(100);
  } else {
    const error = new Error("original run failure");
    fail(error);
    if (edit === "unchanged") await expect(pending).rejects.toBe(error);
    else await expect(pending).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
  }
});

it("blocks_set_without_destination_capability", async () => {
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    { id: "s", kind: "set", x: 0, y: 0 }];
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  await expect(executeSceneComfy({ cardId: "c", cards, edges: [{ id: "e", from: "s", to: "c", role: "set" }], genData: {}, refParents: {}, varySeed: false }, { run })).rejects.toThrow("SET");
  expect(run).not.toHaveBeenCalled();
});

it("set_destination_is_frozen_and_fingerprinted", async () => {
  setHubFeatures(["comfy_set_destination_v1"]);
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "start" } }];
  const run = vi.fn(async () => { cards[1].setCfg!.tagsText = "changed"; return { outputs: [], prompt_id: "fake" }; });
  const result = await executeSceneComfy({ cardId: "c", cards, edges: [{ id: "e", from: "s", to: "c", role: "set" }], genData: {}, refParents: {}, varySeed: false }, { run });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[6]?.destination).toEqual({ project_id: null, folder_path: null, tags: ["start"] });
  expect(result.inputSnapshot.destination?.tags).toEqual(["start"]);
  expect(result.superseded).toBe(true);
});

it("set_destination_is_frozen_and_fingerprinted falls back to the starting project", async () => {
  setHubFeatures(["comfy_set_destination_v1"]);
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "start" } }];
  const options = { cardId: "c", cards, edges: [{ id: "e", from: "s", to: "c", role: "set" as const }],
    genData: {}, refParents: {}, varySeed: false, projectId: "P" };
  const run = vi.fn(async () => { options.projectId = "changed"; return { outputs: [], prompt_id: "fake" }; });
  const result = await executeSceneComfy(options, { run });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[3]).toBe("P");
  expect(args[6]?.destination).toEqual({ project_id: "P", folder_path: null, tags: ["start"], project_from_set: false });
  expect(result.inputSnapshot.destination).toEqual(args[6]?.destination);
});

it("3A combined cuts, workspace and only manual edited keys share one request", async () => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.reference_images.image_1", "7|model.prompt"];
  cfg.paramValues = { "7|model.prompt": "manual", "2|text": "edited source" };
  const workspace = { scope: "team" as const, id: "team-a", name: "Team A" };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "p" }));
  await executeSceneComfy({ cardId: f.card.id, cards: [f.card, f.ref], edges: f.edges, genData: {}, refParents: {},
    varySeed: true, workspace, sceneWorkspace: workspace },
  { run, fetchMedia: async () => new Blob(["fake"]), randomizeContent: value => value,
    randomizeParams: value => value });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(JSON.parse(args[0])["7"].inputs).not.toHaveProperty("model.prompt");
  expect(args[6]).toMatchObject({ workspace, editedKeys: ["2|text"] });
  expect(cfg.paramValues).toEqual({ "7|model.prompt": "manual", "2|text": "edited source" });
});

it("3A blocks a mismatched scene before fetching files and blocks a space change before submission", async () => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = cutFixture(), workspace = { scope: "team" as const, id: "a", name: "A" };
  f.card.comfyCfg!.cutLinks = ["7|model.reference_images.image_1"];
  let current = workspace;
  const options = { cardId: f.card.id, cards: [f.card, f.ref], edges: f.edges, genData: {}, refParents: {}, varySeed: false,
    workspace, sceneWorkspace: { ...workspace, id: "b" }, getLiveWorkspace: () => current };
  const run = vi.fn(), fetchMedia = vi.fn(async () => { current = { ...workspace, id: "b" }; return new Blob(["fake"]); });
  await expect(executeSceneComfy(options, { run, fetchMedia })).rejects.toThrow("워크스페이스");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  await expect(executeSceneComfy({ ...options, sceneWorkspace: workspace }, { run, fetchMedia })).rejects.toThrow("워크스페이스");
  expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).not.toHaveBeenCalled();
});

it("3A unknown workspace is allowed and external text keys are not manual edits", async () => {
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"file"}}}';
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content,
    paramValues: { "1|text": "manual" }, params: [{ key: "1|text", label: "Text", type: "text" }] } };
  const text: SceneCard = { id: "t", kind: "text", x: 0, y: 0, text: "outside" };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "p" }));
  await executeSceneComfy({ cardId: "c", cards: [card, text], edges: [{ id: "e", from: "t", to: "c" }], genData: {}, refParents: {},
    varySeed: false, workspace: { scope: "unknown", id: null, name: null }, sceneWorkspace: { scope: "team", id: "a", name: "A" } }, { run });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[6]?.editedKeys).toEqual([]);
});

it("3A randomized manual seed keys are not counted as manual values in the submitted run", async () => {
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: {
    content: '{"1":{"class_type":"Sampler","inputs":{"seed":7,"steps":20}}}', paramValues: { "1|seed": 9, "1|steps": 20 } } };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "p" }));
  await executeSceneComfy({ cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: true }, { run });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[6]?.editedKeys).toEqual([]);
});

it.each([1, 2] as const)("3A edited keys match inside chips, excluding exposed and unchanged values (v%s)", async version => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: {
    content: '{"1":{"class_type":"Sampler","inputs":{"seed":7,"steps":20,"visible":4,"cfg":4,"denoise":1,"prompt":"file"}}}',
    inputBindingVersion: version, paramExposed: ["1|steps", "1|visible"],
    inputRoles: version === 2 ? { "1|prompt": "prompt" } : undefined,
    params: [{ key: "1|prompt", label: "Prompt", type: "text", inputType: "STRING" }],
    paramValues: { "1|seed": 9, "1|steps": 20, "1|visible": 5, "1|cfg": 5, "1|denoise": 1, "1|prompt": "edited" } } };
  const run = vi.fn();
  run.mockResolvedValue({ outputs: [], prompt_id: "p" });
  await executeSceneComfy({ cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false }, { run });
  expect(run.mock.calls[0][6]).toEqual({ workspace: { scope: "unknown", id: null, name: null },
    editedKeys: version === 2 ? ["1|cfg", "1|seed"] : ["1|cfg", "1|prompt", "1|seed"], isCurrent: expect.any(Function) });
});

it.each([false, true])("2D submits a cut copy with upstream nodes kept (varySeed=%s)", async varySeed => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.reference_images.image_1", "7|model.prompt"];
  cfg.paramValues = { "7|model.prompt": "replacement" };
  const before = cfg.content, run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  await executeSceneComfy({ cardId: f.card.id, cards: [f.card, f.ref], edges: f.edges, genData: {}, refParents: {}, varySeed },
    { run, fetchMedia: async () => new Blob(["fake"]), randomizeContent: value => value, randomizeParams: value => value });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  const submitted = JSON.parse(args[0]);
  expect(submitted["7"].inputs).not.toHaveProperty("model.reference_images.image_1");
  expect(submitted["7"].inputs).not.toHaveProperty("model.prompt");
  expect(submitted["1"].inputs.image).toBe("old.png"); expect(submitted["2"].class_type).toBe("TextSource");
  expect(args[2]?.map(item => item.target)).toEqual([{ node_id: "7", field: "model.reference_images.image_1" }, { node_id: "7", group: "model.reference_images" }]);
  expect(cfg.content).toBe(before);
});

it("2D changing cuts while files are fetched prevents submission, including an in-place edit", async () => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.reference_images.image_1"];
  const run = vi.fn(), fetchMedia = vi.fn(async () => { if (Array.isArray(cfg.cutLinks)) cfg.cutLinks.push("7|model.reference_images.image_2"); return new Blob(["fake"]); });
  await expect(executeSceneComfy({ cardId: f.card.id, cards: [f.card, f.ref], edges: f.edges, genData: {}, refParents: {}, varySeed: false }, { run, fetchMedia }))
    .rejects.toBeInstanceOf(SceneComfyRunSupersededError);
  expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).not.toHaveBeenCalled();
});

it("sends_binding_v1_for_v2_with_zero_media", async () => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"original.png"}}}';
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content, inputBindingVersion: 2, inputRoles: {}, params: [], paramValues: {} } };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" })), fetchMedia = vi.fn();
  await executeSceneComfy({ cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false }, { run, fetchMedia });
  expect(run).toHaveBeenCalledWith(content, {}, [], undefined, undefined, 1, expect.objectContaining({ editedKeys: [] }));
  expect(fetchMedia).not.toHaveBeenCalled();
});

it("blocks_undefined_dynamic_destinations_before_media_fetch — 메타 없는 목적은 C3도 추측하지 않음", async () => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const cards: SceneCard[] = [
    { id: "c", kind: "comfy", x: 200, y: 0, comfyCfg: { content: '{"7":{"class_type":"Video","inputs":{}}}', inputBindingVersion: 2,
      inputRoles: { "7|first_frame": "multimodal" } } },
    { id: "r", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/a.png" }] },
  ];
  const run = vi.fn(), fetchMedia = vi.fn();
  await expect(executeSceneComfy({ cardId: "c", cards, edges: [{ id: "e", from: "r", to: "c" }], genData: {}, refParents: {}, varySeed: false },
    { run, fetchMedia })).rejects.toThrow("아직 지원하지 않습니다");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

it("C1 미디어를 받는 동안 역할을 바꾸면 제출하지 않는다", async () => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const cards: SceneCard[] = [
    { id: "c", kind: "comfy", x: 200, y: 0, comfyCfg: { content: '{"1":{"class_type":"LoadImage","inputs":{"image":"file.png"}}}', inputBindingVersion: 2, inputRoles: { "1|image": "multimodal" } } },
    { id: "r", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/a.png" }] },
  ];
  const run = vi.fn();
  const fetchMedia = vi.fn(async () => { cards[0].comfyCfg = { ...cards[0].comfyCfg, inputRoles: {} }; return new Blob(["fake"]); });
  await expect(executeSceneComfy({ cardId: "c", cards, getLiveCards: () => cards, edges: [{ id: "e", from: "r", to: "c" }], genData: {}, refParents: {}, varySeed: false },
    { run, fetchMedia })).rejects.toThrow();
  expect(fetchMedia).toHaveBeenCalledOnce(); expect(run).not.toHaveBeenCalled();
});

describe("영속 Comfy 제출", () => {
  async function fixture() {
    setHubFeatures(["comfy_canvas_runs_v1"]);
    const scene: Scene = { id: "s", name: "s", cards: [comfyCard()], edges: [], created_at: 1 };
    saveScenes(null, [scene]); await settleSceneStoreForTest();
    const document = createCanvasDocumentPort({ flushPending: () => {} });
    const run = vi.fn(async () => ({ outputs: [], prompt_id: "p" }));
    const origin = vi.fn(async () => ({ hub_id: "h", device_id: "d" }));
    const options = { cardId: "comfy", cards: scene.cards, edges: [], genData: {}, refParents: {}, varySeed: false,
      canvas: { sceneId: "s", runGroupId: crypto.randomUUID(), copyIndex: 0, document } };
    return { scene, document, run, origin, options };
  }
  it("콜백과 예약 저장이 확정되기 전에는 /run을 보내지 않는다", async () => {
    const f = await fixture();
    let release!: () => void;
    const onRunPrepared = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const pending = executeSceneComfy({ ...f.options, onRunPrepared }, { run: f.run, origin: f.origin });
    expect(f.run).not.toHaveBeenCalled(); expect(f.origin).not.toHaveBeenCalled();
    delaySceneStoreWritesForTest(40); release();
    await vi.waitFor(() => expect(f.origin).toHaveBeenCalledOnce());
    expect(f.run).not.toHaveBeenCalled();
    const result = await pending;
    expect(result.serverManaged).toBe(true);
    const submitted = f.run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
    const mark = listPersistedScenes(null)[0].comfyRuns![0];
    expect(mark.localState).toBe("submitted");
    expect(submitted[4]?.canvas_run).toMatchObject({ attempt_id: mark.attemptId, run_group_id: mark.runGroupId,
      group_seq: mark.groupSeq, copy_index: 0, scene_id: "s", card_id: "comfy", config_fp: mark.configFp, input_fp: mark.inputFp });
  });
  it.each(["input", "account", "window"])("콜백 대기 중 %s 변경은 예약·제출을 막는다", async changed => {
    const f = await fixture(); let current = true; let release!: () => void;
    const pending = executeSceneComfy({ ...f.options, isRunCurrent: () => current,
      onRunPrepared: () => new Promise<void>(resolve => { release = resolve; }) }, { run: f.run, origin: f.origin });
    const rejected = expect(pending).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
    if (changed === "input") f.scene.cards[0].comfyCfg!.paramValues = { prompt: "edited" };
    else if (changed === "account") setAccountScope("different");
    else current = false;
    release(); await rejected;
    expect(f.run).not.toHaveBeenCalled(); expect(f.origin).not.toHaveBeenCalled();
  });
  it("예약 연산은 큐에 들어갔지만 다른 창이 이겼으면 /run은 없다", async () => {
    const f = await fixture(); delaySceneStoreWritesForTest(30);
    const pending = executeSceneComfy(f.options, { run: f.run, origin: f.origin });
    const rejected = expect(pending).rejects.toMatchObject({ status: "conflict" });
    await vi.waitFor(() => expect(f.origin).toHaveBeenCalled());
    writeSceneStoreAsOtherWindowForTest(all => {
      all[`${getAccountNamespace()}::_none`] = [{ ...f.scene,
        comfyRuns: [{ version: 1, attemptId: "other", runGroupId: "other", groupSeq: 1, copyIndex: 0, cardId: "comfy",
          originHubId: "h", originDeviceId: "d", localState: "submitted", ...comfySceneFingerprints(f.scene, "comfy")! }],
        comfyCardRuns: { comfy: { groupId: "other", groupSeq: 1 } } }];
    });
    await rejected; expect(f.run).not.toHaveBeenCalled();
  });
  it.each(["storage_failed", "missing-owner"])("%s이면 성공 모양의 예약에도 제출하지 않는다", async reason => {
    const f = await fixture();
    if (reason === "storage_failed") failSceneStoreWritesForTest(true);
    else {
      const read = f.document.snapshot;
      f.document.snapshot = (target, persisted) => persisted ? { ...f.scene, comfyRuns: [] } : read(target, persisted);
    }
    await expect(executeSceneComfy(f.options, { run: f.run, origin: f.origin })).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
    expect(listPersistedScenes(null)[0].comfyRuns || []).toEqual([]);
  });
  it.each(["window", "submit-storage"])("예약 후 %s 실패는 보내지 않은 자기 항목을 정리한다", async failure => {
    const f = await fixture(); let current = true;
    const reserve = f.document.reserveComfyAttempt;
    f.document.reserveComfyAttempt = async (...args) => {
      const result = await reserve(...args);
      if (failure === "window") current = false;
      return result;
    };
    const commit = f.document.commit;
    f.document.commit = (target, command) => command.type === "submitComfy" && failure === "submit-storage"
      ? { queued: false, confirmed: Promise.resolve(false) } : commit(target, command);
    await expect(executeSceneComfy({ ...f.options, isRunCurrent: () => current }, { run: f.run, origin: f.origin })).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
    expect(listPersistedScenes(null)[0].comfyRuns).toEqual([]);
  });
  it("전송 응답 대기까지 attempt를 보호하고, 응답 유실은 예약을 즉시 지우지 않는다", async () => {
    const f = await fixture(); let attemptId = "";
    const run = vi.fn(async (...args: Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>) => {
      attemptId = args[4]!.canvas_run.attempt_id;
      expect(isComfyAttemptActive(getAccountNamespace(), attemptId)).toBe(true);
      throw new Error("response lost");
    });
    await expect(executeSceneComfy(f.options, { run, origin: f.origin })).rejects.toThrow("response lost");
    expect(isComfyAttemptActive(getAccountNamespace(), attemptId)).toBe(false);
    expect(listPersistedScenes(null)[0].comfyRuns![0].attemptId).toBe(attemptId);
  });
  it("옛 허브에서는 원본 조회·예약 없이 예전 /run 인자를 유지한다", async () => {
    const f = await fixture(); setHubFeatures([]);
    const reserve = vi.spyOn(f.document, "reserveComfyAttempt");
    await executeSceneComfy({ ...f.options, canvas: undefined }, { run: f.run, origin: f.origin });
    expect(reserve).not.toHaveBeenCalled(); expect(f.origin).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledExactlyOnceWith("workflow", { prompt: "hello" }, [], undefined, undefined, undefined,
      { workspace: { scope: "unknown", id: null, name: null }, editedKeys: [], isCurrent: expect.any(Function) });
  });
  it("예약 후 확정 문서의 입력이 바뀌면 attempt가 남아 있어도 제출하지 않는다", async () => {
    const f = await fixture();
    const reserve = f.document.reserveComfyAttempt;
    f.document.reserveComfyAttempt = async (...args) => {
      const reserved = await reserve(...args);
      updateScene(null, "s", { cards: [comfyCard({ comfyCfg: { content: "changed" } })] });
      await settleSceneStoreForTest();
      return reserved;
    };
    await expect(executeSceneComfy(f.options, { run: f.run, origin: f.origin })).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
    expect(f.run).not.toHaveBeenCalled();
    expect(listPersistedScenes(null)[0].comfyRuns).toEqual([]);
  });
});

const comfyCard = (overrides: Partial<SceneCard> = {}): SceneCard =>
  ({
    id: "comfy",
    kind: "comfy",
    x: 100,
    y: 0,
    comfyCfg: { content: "workflow", paramValues: { prompt: "hello" } },
    ...overrides,
  }) as SceneCard;

describe("executeSceneComfy", () => {
  it("실행 입력과 무관한 상태 변경은 허용하고 워크플로·파라미터 교체만 감지한다", () => {
    const snapshot = { content: "workflow", paramValues: { prompt: "hello" } };

    expect(
      isSceneComfyConfigCurrent(
        [comfyCard({ comfyCfg: { ...snapshot, status: "running", outputs: [] } })],
        "comfy",
        snapshot,
      ),
    ).toBe(true);
    expect(
      isSceneComfyConfigCurrent(
        [comfyCard({ comfyCfg: { content: "new-workflow", paramValues: snapshot.paramValues } })],
        "comfy",
        snapshot,
      ),
    ).toBe(false);
    expect(
      isSceneComfyConfigCurrent(
        [comfyCard({ comfyCfg: { content: snapshot.content, paramValues: { prompt: "changed" } } })],
        "comfy",
        snapshot,
      ),
    ).toBe(false);
  });

  it("현재 워크플로우와 파라미터로 API를 실행하고 출력만 반환한다", async () => {
    const run = vi.fn().mockResolvedValue({ outputs: [{ kind: "text", text: "ok" }], prompt_id: "p1" });
    const cards = [comfyCard()];
    const getLiveCards = vi.fn().mockReturnValue(cards);
    const getLiveEdges = vi.fn().mockReturnValue([]);

    const execution = await executeSceneComfy(
      {
        cardId: "comfy",
        cards,
        edges: [],
        genData: {},
        refParents: {},
        varySeed: false,
        getLiveCards,
        getLiveEdges,
      },
      { run },
    );

    expect(execution).toMatchObject({
      outputs: [{ kind: "text", text: "ok" }],
      superseded: false,
      inputSnapshot: {
        drivenParamValues: { prompt: "hello" },
        executedParamValues: { prompt: "hello" },
      },
    });
    expect(getLiveCards).toHaveBeenCalledTimes(2); // API 직전 + 완료 후 입력 지문 재검사
    expect(getLiveEdges).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith("workflow", { prompt: "hello" }, [], undefined, undefined, undefined, expect.objectContaining({ editedKeys: [] }));
  });

  it("연결된 미디어를 모두 받은 뒤 API에 전달한다", async () => {
    const reference = {
      id: "reference",
      kind: "reference",
      x: 0,
      y: 0,
      refs: [{ file_path: "/input.png", name: "input.png" }],
    } as SceneCard;
    const edges: SceneEdge[] = [{ id: "edge", from: "reference", to: "comfy" }];
    const blob = new Blob(["image"]);
    const fetchMedia = vi.fn().mockResolvedValue(blob);
    const run = vi.fn().mockResolvedValue({ outputs: [], prompt_id: "p2" });

    await executeSceneComfy(
      {
        cardId: "comfy",
        cards: [reference, comfyCard()],
        edges,
        genData: {},
        refParents: {},
        varySeed: false,
      },
      { fetchMedia, run },
    );

    expect(fetchMedia).toHaveBeenCalledWith("/input.png", "image1.png");
    expect(run).toHaveBeenCalledWith("workflow", { prompt: "hello" }, [
      { type: "image", name: "image1.png", blob, source_url: "/input.png", source_gen_id: undefined, role: "@Image1" },
    ], undefined, undefined, undefined, expect.objectContaining({ editedKeys: [] }));
  });

  it("입력 하나라도 받지 못하면 부분 입력으로 실행하지 않는다", async () => {
    const reference = {
      id: "reference",
      kind: "reference",
      x: 0,
      y: 0,
      refs: [{ file_path: "/missing.png", name: "missing.png" }],
    } as SceneCard;
    const edges: SceneEdge[] = [{ id: "edge", from: "reference", to: "comfy" }];
    const run = vi.fn();

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: [reference, comfyCard()],
          edges,
          genData: {},
          refParents: {},
          varySeed: false,
        },
        { fetchMedia: vi.fn().mockResolvedValue(null), run },
      ),
    ).rejects.toThrow("입력을 불러오지 못했습니다: image1.png");
    expect(run).not.toHaveBeenCalled();
  });

  it("미디어를 받는 동안 실행 설정이 바뀌면 API 호출 전에 중단한다", async () => {
    const reference = {
      id: "reference",
      kind: "reference",
      x: 0,
      y: 0,
      refs: [{ file_path: "/input.png", name: "input.png" }],
    } as SceneCard;
    const edges: SceneEdge[] = [{ id: "edge", from: "reference", to: "comfy" }];
    let current = true;
    const run = vi.fn();

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: [reference, comfyCard()],
          edges,
          genData: {},
          refParents: {},
          varySeed: false,
          isRunCurrent: () => current,
        },
        {
          fetchMedia: vi.fn().mockImplementation(async () => {
            current = false;
            return new Blob(["image"]);
          }),
          run,
        },
      ),
    ).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
    expect(run).not.toHaveBeenCalled();
  });

  it("미디어를 받는 동안 연결이 바뀌면 받은 파일로 API를 실행하지 않는다", async () => {
    const reference = {
      id: "reference",
      kind: "reference",
      x: 0,
      y: 0,
      refs: [{ file_path: "/input.png", type: "image", name: "input.png" }],
    } as SceneCard;
    const edges: SceneEdge[] = [{ id: "edge", from: "reference", to: "comfy", role: "ref" }];
    let liveEdges = edges;
    const run = vi.fn();

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: [reference, comfyCard()],
          edges,
          genData: {},
          refParents: {},
          varySeed: false,
          getLiveEdges: () => liveEdges,
        },
        {
          fetchMedia: vi.fn().mockImplementation(async () => {
            liveEdges = [];
            return new Blob(["image"]);
          }),
          run,
        },
      ),
    ).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
    expect(run).not.toHaveBeenCalled();
  });

  it("API 실행 중 설정이 교체되어도 완료 결과와 실행 입력을 superseded로 반환한다", async () => {
    let current = true;
    const run = vi.fn().mockImplementation(async () => {
      current = false;
      return { outputs: [{ kind: "text", text: "old" }], prompt_id: "stale" };
    });

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: [comfyCard()],
          edges: [],
          genData: {},
          refParents: {},
          varySeed: false,
          isRunCurrent: () => current,
        },
        { run },
      ),
    ).resolves.toMatchObject({
      outputs: [{ kind: "text", text: "old" }],
      superseded: true,
      inputSnapshot: {
        executedParamValues: { prompt: "hello" },
      },
    });
  });

  it("API 실행 중 연결 텍스트가 바뀌면 성공 결과를 superseded로 반환한다", async () => {
    const target = comfyCard({
      comfyCfg: {
        content: "workflow",
        paramValues: { "1|prompt": "manual" },
        params: [{ key: "1|prompt", label: "Prompt", type: "text" }],
      },
    });
    let liveCards = [
      { id: "text", kind: "text", x: 0, y: 0, text: "old" } as SceneCard,
      target,
    ];
    const edges: SceneEdge[] = [{ id: "text-edge", from: "text", to: "comfy", role: "text" }];
    const run = vi.fn().mockImplementation(async () => {
      liveCards = [{ ...liveCards[0], text: "new" }, target];
      return { outputs: [{ kind: "text", text: "old result" }], prompt_id: "stale-text" };
    });

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: liveCards,
          edges,
          genData: {},
          refParents: {},
          varySeed: false,
          getLiveCards: () => liveCards,
        },
        { run },
      ),
    ).resolves.toMatchObject({
      outputs: [{ kind: "text", text: "old result" }],
      superseded: true,
      inputSnapshot: { executedParamValues: { "1|prompt": "old" } },
    });
    expect(run).toHaveBeenCalledWith("workflow", { "1|prompt": "old" }, [], undefined, undefined, undefined, expect.objectContaining({ editedKeys: [] }));
  });

  it("상류 pending 생성물의 URL만 실행 중 해소되어도 superseded로 처리하지 않는다", async () => {
    const source = {
      id: "generation",
      kind: "generation",
      x: 0,
      y: 0,
      genId: "pending-generation",
      genIds: ["pending-generation"],
    } as SceneCard;
    const cards = [source, comfyCard()];
    const edges: SceneEdge[] = [{ id: "edge", from: "generation", to: "comfy", role: "ref" }];
    let liveGenData = {};
    const run = vi.fn().mockImplementation(async () => {
      liveGenData = {
        "pending-generation": {
          id: "pending-generation",
          assets: [{ type: "image", file_path: "/resolved.png", source_url: "/resolved.png" }],
        },
      };
      return { outputs: [{ kind: "text", text: "ok" }], prompt_id: "resolved" };
    });

    const execution = await executeSceneComfy(
      {
        cardId: "comfy",
        cards,
        edges,
        genData: liveGenData,
        refParents: {},
        varySeed: false,
        getLiveGenData: () => liveGenData,
      },
      { run },
    );

    expect(execution.superseded).toBe(false);
    expect(execution.outputs).toEqual([{ kind: "text", text: "ok" }]);
    expect(execution.inputSnapshot.media).toEqual([]); // 실제 API 호출 당시에는 아직 pending 이었다.
  });

  it("API 실행 중 입력 엣지가 바뀌면 결과를 superseded로 반환해 카드 연결을 막는다", async () => {
    const reference = {
      id: "reference",
      kind: "reference",
      x: 0,
      y: 0,
      refs: [{ file_path: "/input.png", type: "image", name: "input.png" }],
    } as SceneCard;
    let liveEdges: SceneEdge[] = [{ id: "edge", from: "reference", to: "comfy", role: "ref" }];
    const run = vi.fn().mockImplementation(async () => {
      liveEdges = [];
      return { outputs: [{ kind: "image", url: "/old.png" }], prompt_id: "old-edge" };
    });

    const execution = await executeSceneComfy(
      {
        cardId: "comfy",
        cards: [reference, comfyCard()],
        edges: liveEdges,
        genData: {},
        refParents: {},
        varySeed: false,
        getLiveEdges: () => liveEdges,
      },
      { fetchMedia: vi.fn().mockResolvedValue(new Blob(["image"])), run },
    );

    expect(execution).toMatchObject({
      outputs: [{ kind: "image", url: "/old.png" }],
      superseded: true,
    });
  });

  it("API 실패 중 연결 입력이 바뀌면 옛 실패 대신 교체 오류로 처리한다", async () => {
    const target = comfyCard({
      comfyCfg: {
        content: "workflow",
        paramValues: { "1|prompt": "manual" },
        params: [{ key: "1|prompt", label: "Prompt", type: "text" }],
      },
    });
    let liveCards = [
      { id: "text", kind: "text", x: 0, y: 0, text: "old" } as SceneCard,
      target,
    ];
    const edges: SceneEdge[] = [{ id: "text-edge", from: "text", to: "comfy", role: "text" }];
    const run = vi.fn().mockImplementation(async () => {
      liveCards = [{ ...liveCards[0], text: "new" }, target];
      throw new Error("old run failed");
    });

    await expect(
      executeSceneComfy(
        {
          cardId: "comfy",
          cards: liveCards,
          edges,
          genData: {},
          refParents: {},
          varySeed: false,
          getLiveCards: () => liveCards,
        },
        { run },
      ),
    ).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
  });

  it("배치 복사본은 전달된 시드 변환 결과로 실행한다", async () => {
    const source = comfyCard();
    const manual = JSON.stringify(source.comfyCfg);
    const run = vi.fn().mockResolvedValue({ outputs: [], prompt_id: "p3" });
    const randomizeContent = vi.fn().mockReturnValue("random-workflow");
    const randomizeParams = vi.fn().mockReturnValue({ prompt: "random" });
    let prepared: { executedParamValues: Record<string, string | number | boolean> } | undefined;

    await executeSceneComfy(
      {
        cardId: "comfy",
        cards: [source],
        edges: [],
        genData: {},
        refParents: {},
        varySeed: true,
        onRunPrepared: (snapshot) => {
          prepared = snapshot;
        },
      },
      { run, randomizeContent, randomizeParams },
    );

    expect(randomizeContent).toHaveBeenCalledWith("workflow");
    expect(randomizeParams).toHaveBeenCalledWith({ prompt: "hello" });
    expect(run).toHaveBeenCalledWith("random-workflow", { prompt: "random" }, [], undefined, undefined, undefined, expect.objectContaining({ editedKeys: [] }));
    expect(prepared?.executedParamValues).toEqual({ prompt: "random" });
    expect(JSON.stringify(source.comfyCfg)).toBe(manual); // 자동 변경은 안쪽 수동 편집으로 저장되지 않는다.
  });
});

it("자리 move/import/reset은 실행 지문·배치 실행과 영속 결과 연결을 바꾸지 않는다", async () => {
  const { applyCanvasComfyCommand, applyComfyResolution } = await import("../src/features/canvas/comfyCommands");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const content = '{"1":{"class_type":"A","inputs":{"seed":7}}}';
  let scene: Scene = { id: "layout-runtime", name: "runtime", created_at: 1, cards: [comfyCard({ comfyCfg: { content } })], edges: [] };
  const before = comfySceneFingerprints(scene, "comfy")!;
  scene.comfyCardRuns = { comfy: { groupId: "g", groupSeq: 1 } };
  scene.comfyRuns = [{ version: 1, attemptId: "a", runGroupId: "g", groupSeq: 1, copyIndex: 0, cardId: "comfy", originHubId: "h", originDeviceId: "d", localState: "submitted", ...before }];
  const layout = { v: 1 as const, source: "comfyui" as const, contentKey: comfyContentKey(content), nodes: { "1": { x: 500, y: 200 } } };
  const commands = [
    { type: "moveComfyInsideNodes" as const, cardId: "comfy", expectedContent: content, positions: { "1": { x: 10, y: 20 } } },
    { type: "importComfyLayout" as const, cardId: "comfy", expectedContent: content, layout },
    { type: "resetComfyLayout" as const, cardId: "comfy", expectedContent: content },
  ];
  let at = 0;
  const run = vi.fn(async () => {
    const cardsRef = { current: scene.cards };
    expect(applyCanvasComfyCommand(commands[at++], { sceneId: scene.id, scene, cardsRef,
      input: { applyCards: (cards) => { scene = { ...scene, cards }; } }, history: { propagateGenIdsToHistory: vi.fn() } })).toBe(true);
    expect(comfySceneFingerprints(scene, "comfy")).toEqual(before);
    return { outputs: [{ kind: "text" as const, text: "ok" }], prompt_id: "p" };
  });
  for (let i = 0; i < 3; i++) {
    const result = await executeSceneComfy({ cardId: "comfy", cards: scene.cards, edges: [], genData: {}, refParents: {}, varySeed: false,
      getLiveCards: () => scene.cards, getLiveEdges: () => [] }, { run });
    expect(result.superseded).toBe(false);
  }
  expect(run).toHaveBeenCalledTimes(3);
  const resolved = applyComfyResolution(scene, { attempt_id: "a", run_group_id: "g", group_seq: 1, copy_index: 0,
    result_revision: 1, origin: { hub_id: "h", device_id: "d" }, state: "saved", disposition: "attached",
    outputs: [{ output_key: "image:0", kind: "image", url: "/synthetic.png", generation_id: "result", state: "saved" }] } as never);
  expect(resolved.receipt?.disposition).toBe("attached"); expect(resolved.scene.cards[0].genId).toBe("result");
});

it("blocks_dynamic_inputs_without_capability_before_media_fetch", async () => {
  const f = dynamicFixture();
  setHubFeatures(["comfy_input_binding_v1"]);
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" })), fetchMedia = vi.fn(async () => new Blob(["fake"]));
  const options = { cardId: f.card.id, cards: [f.card, f.ref], edges: f.edges, genData: {}, refParents: {}, varySeed: false };
  await expect(executeSceneComfy(options, { run, fetchMedia })).rejects.toThrow("허브");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  await executeSceneComfy(options, { run, fetchMedia });
  expect((run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>)[2]).toMatchObject([{ target: { node_id: "7", group: "model.reference_images" } }, { target: { node_id: "7", group: "model.reference_images" } }]);
});

it("option_change_during_media_fetch_blocks_submission_and_preserves_roles", async () => {
  const f = dynamicFixture(); setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const cards = [f.card, f.ref], run = vi.fn();
  const fetchMedia = vi.fn(async () => { f.card.comfyCfg!.paramValues = { "7|model": "other" }; return new Blob(["fake"]); });
  await expect(executeSceneComfy({ cardId: f.card.id, cards, getLiveCards: () => cards, edges: f.edges, genData: {}, refParents: {}, varySeed: false }, { run, fetchMedia })).rejects.toThrow();
  expect(run).not.toHaveBeenCalled(); expect(f.card.comfyCfg!.inputRoles!["7|model.reference_images"]).toBe("multimodal");
});

it("v1_existing_loader_and_existing_dot_scalar_need_only_binding_v1", async () => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const card: SceneCard = { id: "v1-dot", kind: "comfy", x: 100, y: 0, comfyCfg: { inputBindingVersion: 1,
    content: JSON.stringify({ "1": { class_type: "LoadImage", inputs: { image: "original.png" } }, "7": { class_type: "Video", inputs: { "model.prompt": "file" } } }),
    paramExposed: [], paramValues: { "7|model.prompt": "edited" } } };
  const ref: SceneCard = { id: "v1-ref", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/v1.png" }] };
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" })), fetchMedia = vi.fn(async () => new Blob(["fake"]));
  await executeSceneComfy({ cardId: card.id, cards: [card, ref], edges: [{ id: "v1-edge", from: ref.id, to: card.id }], genData: {}, refParents: {}, varySeed: false }, { run, fetchMedia });
  const args = run.mock.calls[0] as unknown as Parameters<typeof import("../src/lib/comfyApi").comfyApi.run>;
  expect(args[1]).toEqual({ "7|model.prompt": "edited" });
  expect(args[2]).toMatchObject([{ target: { node_id: "1", field: "image" } }]); expect(args[5]).toBe(1);
});

it.each(["missing", "unknown"])("v3 소속 %s는 미디어 받기·run 전에 실행을 거절한다", async damage => {
  setHubFeatures(["comfy_input_binding_v1"]);
  const f = v3Fixture();
  if (damage === "missing") delete f.card.comfyCfg!.inputNodeOf!["7|model.reference_images"];
  else f.card.comfyCfg!.inputNodeOf!["7|model.reference_images"] = "absent";
  const fetchMedia = vi.fn(), run = vi.fn();
  await expect(executeSceneComfy({ cardId: f.card.id, cards: f.cards, edges: f.edges, genData: {}, refParents: {}, varySeed: false }, { fetchMedia, run })).rejects.toThrow("손상");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

it("v3 스냅샷은 소속 변경을 잡고 자리 변경을 허용한다", () => {
  const f = v3Fixture(), cfg = f.card.comfyCfg!;
  const snapshot = { content: cfg.content!, paramValues: { ...cfg.paramValues }, inputBindingVersion: 3,
    inputRoles: { ...cfg.inputRoles }, inputNodes: structuredClone(cfg.inputNodes), inputNodeOf: { ...cfg.inputNodeOf } };
  expect(isSceneComfyConfigCurrent(f.cards, f.card.id, snapshot)).toBe(true);
  cfg.inputNodes![0].y += 20;
  expect(isSceneComfyConfigCurrent(f.cards, f.card.id, snapshot)).toBe(true);
  cfg.inputNodeOf!["7|model.reference_images"] = "r2";
  expect(isSceneComfyConfigCurrent(f.cards, f.card.id, snapshot)).toBe(false);
});

it("v3도 run 버전 1·실제 글 칸을 보내고 연결된 칸을 editedKeys에서 뺀다", async () => {
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = v3Fixture(); f.card.comfyCfg!.paramValues = { "7|model.prompt": "manual" };
  const fetchMedia = vi.fn(async () => new Blob(["fake"])), run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  await executeSceneComfy({ cardId: f.card.id, cards: f.cards, edges: f.edges, genData: {}, refParents: {}, varySeed: false }, { fetchMedia, run });
  const args = run.mock.calls[0] as unknown as Parameters<typeof comfyApi.run>;
  expect(args[5]).toBe(1);
  expect(args[1]).toMatchObject({ "7|model.prompt": "first linked", "8|text": "second linked" });
  expect(args[6]?.editedKeys).not.toContain("7|model.prompt");
});


it.each([false, true])("rename r8 execution body/currentness and in-flight results survive labels (batch seed=%s)", async varySeed => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const { applyComfyResolution } = await import("../src/features/canvas/comfyCommands");
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  const f = namedV3Fixture(), cfg = f.card.comfyCfg!, snapshot = { ...structuredClone(cfg), content: cfg.content!, paramValues: { ...cfg.paramValues } };
  let scene: Scene = { id: "rename-execution", name: "rename", created_at: 0, cards: f.cards, edges: f.edges };
  const fp = comfySceneFingerprints(scene, f.card.id)!;
  scene.comfyCardRuns = { [f.card.id]: { groupId: "g", groupSeq: 1 } };
  scene.comfyRuns = [{ version: 1, attemptId: "a", runGroupId: "g", groupSeq: 1, copyIndex: 0, cardId: f.card.id, originHubId: "h", originDeviceId: "d", localState: "submitted", ...fp, configSnapshot: snapshot } as never];
  let rename = false;
  const fetchMedia = vi.fn(async () => {
    if (rename) { scene = { ...scene, cards: scene.cards.map(card => card.id === f.card.id ? { ...card, comfyCfg: { ...card.comfyCfg, inputNodes: card.comfyCfg!.inputNodes!.map(node => ({ ...node, label: "新しい名前" })) } } : card) }; }
    return new Blob(["fake"]);
  });
  const run = vi.fn(async () => ({ outputs: [{ kind: "text" as const, text: "ok" }], prompt_id: "fake" }));
  const execute = () => executeSceneComfy({ cardId: f.card.id, cards: scene.cards, getLiveCards: () => scene.cards, edges: f.edges, getLiveEdges: () => f.edges, genData: {}, refParents: {}, varySeed, configSnapshot: snapshot },
    { fetchMedia, run, randomizeContent: content => content, randomizeParams: params => params });
  expect((await execute()).superseded).toBe(false); rename = true;
  expect((await execute()).superseded).toBe(false);
  const calls = run.mock.calls as unknown as Parameters<typeof comfyApi.run>[];
  expect(calls[1].slice(0, 6)).toEqual(calls[0].slice(0, 6));
  // isCurrent는 요청 본문이 아니라 실행마다 새로 만드는 함수다.
  expect({ ...calls[1][6], isCurrent: undefined }).toEqual({ ...calls[0][6], isCurrent: undefined });
  expect(calls[1][6]?.isCurrent?.()).toBe(true); expect(isSceneComfyConfigCurrent(scene.cards, f.card.id, snapshot)).toBe(true);
  expect(comfySceneFingerprints(scene, f.card.id)).toEqual(fp); expect(snapshot.inputNodes![0].label).toBe("같은 이름");
  expect((scene.comfyRuns![0] as unknown as { configSnapshot: typeof snapshot }).configSnapshot.inputNodes).toEqual(cfg.inputNodes);
  const result = applyComfyResolution(scene, { attempt_id: "a", result_revision: 1, origin: { hub_id: "h", device_id: "d" }, state: "saved",
    outputs: [{ output_key: "text:0", kind: "text", text: "completed", state: "text" }] } as never);
  expect(result.receipt?.disposition).toBe("attached"); expect(result.scene.cards[0].comfyCfg!.outputs![0].text).toBe("completed");
  expect(result.scene.cards[0].comfyCfg!.inputNodes![0].label).toBe("新しい名前");
});
