// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { api } from "../src/api";
import { comfyApi } from "../src/lib/comfyApi";
import { ComfyRunWorkflowView } from "../src/components/ComfyRunWorkflowView";
import { buildComfyRunScene } from "../src/lib/sceneComfyLibrary";
import { prepareSceneComfyInputs } from "../src/lib/sceneComfyInputs";
import { executeSceneComfy } from "../src/lib/sceneComfyExecutor";
import { publicComfyConfig, cacheComfyMetadata, comfyMetadataFor, comfyMetadataRevision, invalidateComfyMetadata, type ComfyPublic, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import { exportSceneText, exportSceneKeepText, parseSceneImport, type Scene, type SceneCard, type SceneComfyCfg } from "../src/lib/scenes";
import { applyCanvasComfyCommand } from "../src/features/canvas/comfyCommands";
import { setHubFeatures } from "../src/lib/hubFeatures";
import type { Generation } from "../src/types";
import { dynamicFixture } from "./comfyDynamicFixture";
import { cacheComfyDisplayMetadata } from '../src/lib/comfyDisplayMetadata';

const vectorPath = "../../backend/tests/fixtures/comfy_public_vectors.json";
const publicVectors = JSON.parse(readFileSync(new URL(vectorPath, import.meta.url), "utf8"));
it.each(publicVectors)("shared public vector: $id", vector => {
  const cfg: SceneComfyCfg = { ...vector.metadata, content: typeof vector.workflow === "string" ? vector.workflow : JSON.stringify(vector.workflow),
    paramValues: vector.flat, params: vector.descriptions, ...(vector.previous ? { comfyPublic: vector.previous } : {}) };
  const before = structuredClone(cfg), safe = publicComfyConfig(cfg);
  const expected = vector.expected;
  expect({ workflow: safe.content ? JSON.parse(safe.content) : null, flat: safe.paramValues,
    descriptions: safe.params, marker: safe.comfyPublic ?? null,
    ...(vector.metadata ? { metadata: Object.fromEntries(Object.keys(vector.metadata).map(key => [key, (safe as unknown as Record<string, unknown>)[key]])) } : {}) }).toEqual({ ...expected,
    workflow: typeof expected.workflow === "string" ? JSON.parse(expected.workflow) : expected.workflow });
  if (vector.integer) expect(safe.content).toContain(vector.integer);
  expect(publicComfyConfig(safe)).toEqual(safe);
  expect(cfg).toEqual(before);
});

it("R2: generic path scrubbing preserves binding maps and free text", () => {
  const cfg = { content: '{"7":{"class_type":"Node","inputs":{}}}', name: "C:/kept/name",
    inputRoles: { "7|my_api_key": "prompt" as const }, inputNodeOf: { "7|my_api_key": "text" } };
  const safe = publicComfyConfig(cfg);
  expect(safe.inputRoles).toEqual(cfg.inputRoles);
  expect(safe.inputNodeOf).toEqual(cfg.inputNodeOf);
  expect(safe.name).toBe(cfg.name);
  expect(safe.comfyPublic).toBeUndefined();
});

it.each([1, true, { value: "C:/private/x" }, "C:/private/x", 2.5])("non-list description choices drop the row instead of throwing (%s)", choices => {
  // 배포 검토 01a22cb7: 손상·위조된 설명 행 하나가 공개 사본 만들기를 멈추게 하면 안 된다 — 백엔드와 같은 규칙
  const cfg = { content: '{"7":{"class_type":"Node","inputs":{"count":3}}}',
    params: [{ key: "7|count", label: "count", type: "number", choices }, { key: "7|steps", label: "steps", type: "number", choices: [10, 20] }] } as unknown as SceneComfyCfg;
  const before = structuredClone(cfg);
  const safe = publicComfyConfig(cfg);
  expect(safe.params?.map(param => param.key)).toEqual(["7|steps"]);
  expect(JSON.stringify(safe)).not.toContain("private");
  expect(publicComfyConfig(safe)).toEqual(safe);
  expect(cfg).toEqual(before);
});

it("public COMBO copies ignore cached choices; Export alone may trust explicit definitions", () => {
  const content = '{"7":{"class_type":"Node","inputs":{"token_normalization":"length","tokenizer":"clip"}}}';
  const metadata: ComfyMetadata = { Node: { api_node: false, input_types: {}, outputs: [], input_definitions:
    ["token_normalization", "tokenizer"].map(field => ({ field, type: "COMBO", required: false, widget: true, forceInput: false,
      choices: [field === "tokenizer" ? "clip" : "length"] })) } };
  cacheComfyMetadata(content, metadata);
  expect(JSON.parse(publicComfyConfig({ content }).content!)["7"].inputs).toEqual({ token_normalization: "", tokenizer: "" });
  const exported = publicComfyConfig({ content }, metadata);
  expect(JSON.parse(exported.content!)["7"].inputs).toEqual({ token_normalization: "length", tokenizer: "clip" });
  expect(exported.comfyPublic).toBeUndefined();
});

it("public copies do not cache derived dynamic content; explicit definitions keep repeated classification stable", () => {
  const cfg = { content: '{"7":{"class_type":"Node","inputs":{"model.prompt":"keep","tokenizer":"clip"},"extra":"PRIVATE_META"}}' };
  const metadata: ComfyMetadata = { Node: { api_node: false, input_types: {}, outputs: [], input_definitions: [
    { field: "model.prompt", type: "STRING", required: true, widget: true, forceInput: false },
    { field: "tokenizer", type: "COMBO", required: true, widget: true, forceInput: false, choices: ["clip"] },
  ] } };
  cacheComfyMetadata(cfg.content, metadata);
  const safe = publicComfyConfig(cfg);
  expect(safe.content).toContain('"model.prompt":"keep"');
  expect(safe.content).not.toContain("clip");
  expect(comfyMetadataFor(safe.content)).toBeUndefined();
  expect(publicComfyConfig(safe, metadata)).toEqual(safe);
});

it("L1: saving 65 public Comfy cards does not write or evict live node definitions", () => {
  invalidateComfyMetadata();
  const contents = Array.from({ length: 65 }, (_, index) => JSON.stringify({ "7": { class_type: "Node", inputs: { count: index }, extra: "private" } }));
  const metadata: ComfyMetadata = { Node: { input_types: {}, outputs: [], api_node: false, input_definitions: [] } };
  contents.slice(0, 64).forEach(content => cacheComfyMetadata(content, metadata));
  const revision = comfyMetadataRevision();
  exportSceneText({ id: "many", name: "Many", created_at: 1, edges: [], cards: contents.map((content, index) => ({
    id: String(index), kind: "comfy", x: 0, y: 0, comfyCfg: { content } })) });
  expect(comfyMetadataRevision()).toBe(revision);
  contents.slice(0, 64).forEach(content => expect(comfyMetadataFor(content)).toBe(metadata));
});

it("L1: rewriting an existing metadata cache entry does not evict the oldest entry", () => {
  invalidateComfyMetadata();
  const contents = Array.from({ length: 64 }, (_, index) => `content-${index}`);
  contents.forEach(content => cacheComfyMetadata(content, {}));
  cacheComfyMetadata(contents[63], {});
  expect(comfyMetadataFor(contents[0])).toEqual({});
});

it('H4 display memory cannot authorize disclosure of an unclassified input', () => {
  invalidateComfyMetadata();
  // H4 h4-public-scrub follows H3: unclassified dynamic dotted fields require current evidence.
  const content = '{"1":{"class_type":"Unknown","inputs":{"model.file":"private-file"}}}';
  cacheComfyDisplayMetadata(content, { display_metadata: { scope: 'opaque', metadata: { Unknown: {
    api_node: null, input_types: { 'model.file': 'STRING' }, outputs: [], input_definitions: [{ field: 'model.file', type: 'STRING', required: true, forceInput: false, widget: true, choices: ['MEMORY_ONLY_OPTION'] }],
  } }, sources: { Unknown: { source: 'memory', checked_at: 1 } } } });
  const safe = publicComfyConfig({ content });
  expect(JSON.stringify(safe)).not.toContain('private-file');
  expect(JSON.stringify(safe)).not.toContain('MEMORY_ONLY_OPTION');
  expect(safe.comfyPublic?.rerun_blocked).toBe(true);
});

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
  expect(raw["2"]._meta).toBeUndefined();
  expect(raw["2"].token).toBeUndefined();
  expect(safe.paramValues).toEqual({ "2|api_key": "" });
  expect(safe.comfyPublic?.redacted_slots).toHaveLength(4);
  expect(safe.comfyPublic?.rerun_blocked).toBe(true);
  expect(publicComfyConfig(safe)).toEqual(safe);
  expect(cfg).toEqual(before);
});

it.each(["workflow", "override", "incomplete"])("H3 missing current metadata closes dynamic %s values despite old parameter descriptions", mode => {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  if (mode === "override") raw["7"].inputs["model.prompt"] = "";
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

it("H3 upload COMBO inside a dynamic option is redacted and blocked like the server copy", () => {
  const cfg = { content: '{"7":{"class_type":"X","inputs":{"model":"a","model.image":"mvhub/job-0-portrait.png"}}}',
    paramValues: { "7|model.image": "mvhub/job-0-portrait.png" } };
  const metadata: ComfyMetadata = { X: { input_types: { model: "COMFY_DYNAMICCOMBO_V3", "model.image": "COMBO" }, outputs: [], api_node: false,
    incomplete: false, input_definitions: [{ field: "model", type: "COMFY_DYNAMICCOMBO_V3", required: true, forceInput: false, widget: true,
      options: [{ key: "a", inputs: [{ field: "image", type: "COMBO", required: true, forceInput: false, widget: true, upload: true }] }] }] } };
  cacheComfyMetadata(cfg.content, metadata);
  const before = structuredClone(cfg), safe = publicComfyConfig(cfg);
  expect(JSON.parse(safe.content!)["7"].inputs["model.image"]).toBe("");
  expect(safe.paramValues?.["7|model.image"]).toBe("");
  expect(safe.comfyPublic).toMatchObject({ rerun_blocked: true, redacted_slots: [{ node_id: "7", field: "model.image", kind: "input" }] });
  expect(cfg).toEqual(before);
  expect(publicComfyConfig(safe)).toEqual(safe);
});

it.each(["COMBO", "FILE", "CUSTOM"])("H3 autogrow %s without template upload evidence is not public classification", type => {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  raw["7"].inputs["model.reference_assets.asset_1"] = "private.png";
  const metadata = structuredClone(f.metadata);
  const grow = metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs.find(input => input.field === "reference_assets")!;
  grow.autogrow!.type = type;
  const value = JSON.stringify(raw);
  cacheComfyMetadata(value, metadata);
  const safe = publicComfyConfig({ content: value });
  expect(safe.content).toBe("");
  expect(safe.comfyPublic).toMatchObject({ reason: "unparsed", rerun_blocked: true });
});

it("H3 null secret and media inputs do not create a rerun block", () => {
  const cfg = { content: '{"1":{"class_type":"LoadImage","inputs":{"image":null,"api_key":null}}}' };
  const safe = publicComfyConfig(cfg);
  expect(JSON.parse(safe.content!)).toEqual(JSON.parse(cfg.content));
  expect(safe.comfyPublic).toBeUndefined();
});

it.each(["workflow", "override"])("H3 unclassified numeric and boolean %s values remain public", location => {
  const inputs = { "model.duration": 5, "model.ratio": 1.5, "model.enabled": true, "model.disabled": false, "model.zero": 0 };
  const cfg: SceneComfyCfg = { content: JSON.stringify({ "7": { class_type: "X", inputs: location === "workflow" ? inputs : {} } }),
    paramValues: location === "override" ? Object.fromEntries(Object.entries(inputs).map(([key, value]) => [`7|${key}`, value])) : {} };
  const safe = publicComfyConfig(cfg);
  expect(JSON.parse(safe.content!)).toEqual(JSON.parse(cfg.content!));
  expect(safe.paramValues).toEqual(cfg.paramValues);
  expect(safe.comfyPublic).toBeUndefined();
});

it.each([{ value: "x" }, { value: ["private.png"] }, { value: { file: "private.png" } }, { value: null }])("H3 unclassified nonnumeric dynamic values are blocked: $value", ({ value }) => {
  const safe = publicComfyConfig({ content: JSON.stringify({ "7": { class_type: "X", inputs: { "model.prompt": value } } }) });
  expect(safe.content).toBe("");
  expect(safe.comfyPublic).toMatchObject({ reason: "unparsed", rerun_blocked: true });
});

it("nested secrets mark their top-level input while numeric exact secrets still block rerun", () => {
  const cfg = { content: '{"7":{"class_type":"X","inputs":{"settings":{"api_key":"fake","rows":[{"token":"fake"}],"token_count":5},"seed":18446744073709551615}}}' };
  const before = structuredClone(cfg), safe = publicComfyConfig(cfg);
  expect(JSON.parse(safe.content!)["7"].inputs.settings).toEqual({ api_key: "<redacted>", rows: [{ token: "<redacted>" }], token_count: 5 });
  expect(safe.content).toContain("18446744073709551615");
  expect(safe.comfyPublic?.rerun_blocked).toBe(true);
  expect(cfg).toEqual(before);
  expect(publicComfyConfig(safe)).toEqual(safe);
  const secrets = publicComfyConfig({ content: '{"7":{"class_type":"X","inputs":{"api_key":5,"token":true,"token_count":5}}}' });
  expect(JSON.parse(secrets.content!)["7"].inputs).toEqual({ api_key: "", token: "", token_count: 5 });
  expect(secrets.comfyPublic?.rerun_blocked).toBe(true);
});

it("H3 structured secret-named wires keep their binding", () => {
  const cfg = { content: JSON.stringify({ "1": { class_type: "Source", inputs: {} },
    "7": { class_type: "X", inputs: { settings: { token: ["1", 0], password: "fake" } } } }) };
  const safe = publicComfyConfig(cfg);
  expect(JSON.parse(safe.content!)["7"].inputs.settings).toEqual({ token: ["1", 0], password: "<redacted>" });
  expect(safe.comfyPublic?.rerun_blocked).toBe(true);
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

it.each(["0.0.0.1", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.1.1",
  "172.16.0.1", "192.0.0.8", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.1",
  "203.0.113.1", "240.0.0.1", "255.255.255.255", "[::]", "[::1]", "[::ffff:100.64.0.1]", "[::ffff:10.0.0.1]",
  "[64:ff9b:1::1]", "[100::1]", "[2001:2::1]", "[2001:db8::1]", "[2002::1]", "[3fff::1]", "[fc00::1]", "[fdff::1]", "[fe80::1]", "[febf::1]"])
  ("H3 non-global IP output range is hidden: %s", host => {
    const url = `https://${host}/a`, output = { kind: "image" as const, url };
    const safe = publicComfyConfig({ content: "", output, outputs: [{ ...output, saved_generation_id: "saved" }] });
    expect(safe.output).toBeNull();
    expect(safe.outputs).toEqual([{ kind: "image", saved_generation_id: "saved" }]);
  });

it.each(["8.8.8.8", "100.63.255.255", "100.128.0.0", "192.0.0.9", "192.0.0.10", "198.17.255.255", "198.20.0.0",
  "223.255.255.255", "224.0.0.1", "239.255.255.255", "[2606:4700:4700::1111]", "[::ffff:8.8.8.8]", "[64:ff9b::1]",
  "[2001:1::1]", "[2001:1::2]", "[2001:3::1]", "[2001:4:112::1]", "[2001:20::1]", "[2001:30::1]", "[fec0::1]", "[ff00::1]"])
  ("H3 Python global IP exceptions and range boundaries stay public: %s", host => {
    const output = { kind: "image" as const, url: `https://${host}/a` };
    expect(publicComfyConfig({ content: "", output, outputs: [output] }).outputs).toEqual([output]);
    expect(publicComfyConfig({ content: "", output }).output).toEqual(output);
  });

it("redacted_inputs_require_replacement_before_run: none, partial, all, and Undo with no metadata", async () => {
  const card = privateCard();
  card.comfyCfg = publicComfyConfig(card.comfyCfg!);
  const run = vi.fn(async () => ({ outputs: [], prompt_id: "fake" }));
  const parse = vi.spyOn(comfyApi, 'parse');
  const prepare = () => prepareSceneComfyInputs("c", card.comfyCfg!.paramValues || {}, [card], [], {}, {});
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  await expect(executeSceneComfy({ cardId: "c", cards: [card], edges: [], genData: {}, refParents: {}, varySeed: false }, { run })).rejects.toThrow("그대로 다시 실행할 수 없는 입력 있음");
  expect(run).not.toHaveBeenCalled();
  expect(parse).not.toHaveBeenCalled();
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
