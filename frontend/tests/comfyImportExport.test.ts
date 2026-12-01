// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { attachComfyEnvelope, comfyExportFilename, exportComfyWorkflow, readComfyEnvelope, sameComfyWorkflow, strippedComfyConfig } from "../src/lib/comfyImportExport";
import { cacheComfyMetadata, cleanComfyInsideLayout, comfyContentKey, comfyMetadataFor, editWorkflowNumbers, invalidateComfyMetadata, publicComfyConfig, stripComfyEnvelope, COMFY_SECRET_NAMES, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import { comfyApi } from "../src/lib/comfyApi";
import { comfyMediaAssignment, collectSceneComfyValues, prepareSceneComfyInputs } from "../src/lib/sceneComfyInputs";
import type { SceneCard, SceneComfyCfg } from "../src/lib/scenes";
import { v3Fixture, cutFixture } from "./comfyDynamicFixture";
import { setLang } from "../src/lib/i18n";
import { comfyMultimodalSlots } from "../src/lib/sceneEdges";

afterEach(() => { vi.restoreAllMocks(); invalidateComfyMetadata(); setLang("ko"); });

function gapCard() {
  const f = cutFixture(), key = "7|model.reference_images", raw = JSON.parse(f.content);
  const grow = f.metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs.find(input => input.field === "reference_images")!.autogrow!;
  grow.names.push("image_4", "image_5");
  raw["7"].inputs[`${key.split("|")[1]}.image_3`] = ["1", 0];
  const content = JSON.stringify(raw);
  const card: SceneCard = { ...f.card, comfyCfg: { content, inputBindingVersion: 3,
    cutLinks: [`${key}.image_1`], inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }],
    inputRoles: { [key]: "multimodal" }, inputNodeOf: { [key]: "r" } } };
  cacheComfyMetadata(content, f.metadata);
  vi.spyOn(comfyApi, "export").mockImplementation(async source => ({ content: source, node_metadata: f.metadata }));
  return { ...f, card, content, key, grow };
}

it("gap plan: physical targets and final provider order survive repeated export, active wires and cuts", async () => {
  const f = gapCard(), original = structuredClone(f.card);
  const first = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
  const cfg = readComfyEnvelope(first.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  cacheComfyMetadata(cfg.content!, f.metadata);
  const ref: SceneCard = { id: "refs", kind: "reference", x: 0, y: 0,
    refs: ["A", "B", "C"].map(name => ({ type: "image", file_path: `/media/${name}.png` })) };
  const edges = [{ id: "e", from: ref.id, to: f.card.id, role: "ref" as const, comfyInput: "$ref|r" }];
  const prepare = (config: SceneComfyCfg) => comfyMediaAssignment(f.card.id, [{ ...f.card, comfyCfg: config }, ref], edges, {}, undefined, true);
  const before = prepare(original.comfyCfg!), after = prepare(cfg);
  expect(after.media.map(item => item.target)).toEqual([1, 4, 5].map(i => ({ node_id: "7", field: `model.reference_images.image_${i}` })));
  // Fixed dynamic-input names order, including original image_2/image_3 wires.
  const provider = (config: SceneComfyCfg, items: typeof after.media) => {
    const inputs = { ...JSON.parse(config.content!)["7"].inputs };
    for (const cut of config.cutLinks as string[] ?? []) delete inputs[cut.split("|")[1]];
    for (const item of items) {
      const field = item.target!.field ?? f.grow.names.map(name => `model.reference_images.${name}`).find(path => !(path in inputs))!;
      // Legacy group injection starts after the last occupied slot.
      if (item.target!.group) {
        const last = Math.max(-1, ...f.grow.names.flatMap((name, i) => `model.reference_images.${name}` in inputs ? [i] : []));
        inputs[`model.reference_images.${f.grow.names[last + 1]}`] = item.url;
      } else inputs[field] = item.url;
    }
    return f.grow.names.map(name => inputs[`model.reference_images.${name}`]);
  };
  expect(provider(cfg, after.media)).toEqual(provider(original.comfyCfg!, before.media));
  expect(provider(cfg, after.media)).toEqual([expect.stringContaining("A.png"), ["1", 0], ["1", 0], expect.stringContaining("B.png"), expect.stringContaining("C.png")]);
  const wired = { ...cfg, content: editWorkflowNumbers(cfg.content!, copy => { copy["7"].inputs["model.reference_images.image_1"] = ["1", 0]; }) };
  cacheComfyMetadata(wired.content!, f.metadata);
  expect(comfyMultimodalSlots(wired)[0].fields).toEqual(["model.reference_images.image_4", "model.reference_images.image_5"]);
  const oneRef = { ...ref, refs: ref.refs!.slice(0, 1) };
  const assigned = comfyMediaAssignment(f.card.id, [{ ...f.card, comfyCfg: wired }, oneRef], edges, {}, undefined, true);
  expect(assigned.media[0].target).toEqual({ node_id: "7", field: "model.reference_images.image_4" });
  const recut = { ...wired, cutLinks: ["7|model.reference_images.image_1"] };
  expect(comfyMultimodalSlots(recut)[0].fields).toEqual(cfg.inputGroupPlan![f.key].fields);
  const noGap = await exportComfyWorkflow(f.card.id, [{ ...f.card, comfyCfg: wired }], [], {}, {});
  expect(readComfyEnvelope(noGap.content, { candidates: [], node_metadata: f.metadata }).cfg).toMatchObject({ inputBindingVersion: 3 });
  expect(wired.inputBindingVersion).toBe(4); expect(wired.inputGroupPlan).toEqual(cfg.inputGroupPlan);
  expect(f.card).toEqual(original);
});

it.each(["duplicate", "foreign", "end", "required", "definition", "label", "coordinate", "role", "missing-meta", "missing-plan", "version", "extra", "depth"])("gap plan: v2 %s fails instead of discarding metadata", async damage => {
  const f = gapCard(), out = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
  const raw = JSON.parse(out.content), envelope = Object.values(raw).map((node: any) => node._meta?.mvhub).find(Boolean);
  const plan = envelope.inputGroupPlan[f.key];
  if (damage === "duplicate") plan.fields.push(plan.fields[0]);
  if (damage === "foreign") plan.fields[0] = "other.image_1";
  if (damage === "end") plan.end = 100;
  if (damage === "required") plan.required = ["model.reference_images.image_5", plan.fields[0]];
  if (damage === "definition") plan.definitionKey = "0".repeat(64);
  if (damage === "label") envelope.inputNodes[0].label = "";
  if (damage === "coordinate") envelope.inputNodes[0].x = 1e9;
  if (damage === "role") envelope.inputRoles[f.key] = "prompt";
  if (damage === "missing-plan") delete envelope.inputGroupPlan;
  if (damage === "version") envelope.inputBindingVersion = 3;
  if (damage === "extra") envelope.extra = true;
  if (damage === "depth") envelope.extra = [[[[[[[[[{}]]]]]]]]];
  expect(() => readComfyEnvelope(JSON.stringify(raw), { candidates: [], node_metadata: damage === "missing-meta" ? {} : f.metadata })).toThrow();
});

it.each([true, false])("gap plan: multiple holes including the final slot, template required=%s", async required => {
  const f = gapCard(); f.grow.template_required = required;
  const cfg = f.card.comfyCfg!;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { copy["7"].inputs["model.reference_images.image_5"] = ["1", 0]; });
  cfg.cutLinks = ["7|model.reference_images.image_1", "7|model.reference_images.image_3", "7|model.reference_images.image_5"];
  cacheComfyMetadata(cfg.content!, f.metadata);
  const out = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
  const imported = readComfyEnvelope(out.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(imported.inputGroupPlan![f.key]).toMatchObject({ end: 4,
    fields: [1, 3, 5].map(i => `model.reference_images.image_${i}`), required: required ? [1, 3, 5].map(i => `model.reference_images.image_${i}`) : [] });
});

it.each([{ cuts: [3] }, { cuts: [2, 3] }])("gap plan: optional tail-only cuts $cuts stay v1", async ({ cuts }) => {
  const f = gapCard(), cfg = f.card.comfyCfg!;
  f.grow.template_required = false;
  cfg.cutLinks = cuts.map(index => `7|model.reference_images.image_${index}`);
  const original = structuredClone(f.card);
  const exported = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
  const envelope = Object.values(JSON.parse(exported.content)).map((node: any) => node._meta?.mvhub).find(Boolean);
  expect(envelope.v).toBe(1);
  const imported = readComfyEnvelope(exported.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(imported.inputBindingVersion).toBe(3); expect(imported.inputGroupPlan).toBeUndefined();
  cacheComfyMetadata(imported.content!, f.metadata);
  expect(comfyMultimodalSlots(imported)[0].fields).toEqual(comfyMultimodalSlots(cfg)[0].fields);
  expect(f.card).toEqual(original);
});

it.each([true, false])("gap plan: optional tail export preserves physical order after a new cut (existing plan=%s)", async planned => {
  const f = gapCard(); f.grow.template_required = false;
  if (planned) {
    f.card.comfyCfg!.cutLinks = ["7|model.reference_images.image_2"];
    const first = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
    f.card.comfyCfg = readComfyEnvelope(first.content, { candidates: [], node_metadata: f.metadata }).cfg!;
    expect(f.card.comfyCfg.inputGroupPlan![f.key].fields).toEqual([2, 4, 5].map(i => `model.reference_images.image_${i}`));
  } else {
    f.card.comfyCfg!.content = editWorkflowNumbers(f.content, copy => { delete copy["7"].inputs["model.reference_images.image_2"]; });
  }
  const cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.reference_images.image_3"];
  cacheComfyMetadata(cfg.content!, f.metadata);
  const original = structuredClone(f.card);
  const ref: SceneCard = { id: "refs", kind: "reference", x: 0, y: 0,
    refs: ["A", "B"].map(name => ({ type: "image", file_path: `/media/${name}.png` })) };
  const edges = [{ id: "e", from: ref.id, to: f.card.id, role: "ref" as const, comfyInput: "$ref|r" }];
  const injected = (config: SceneComfyCfg) => {
    const assignment = comfyMediaAssignment(f.card.id, [{ ...f.card, comfyCfg: config }, ref], edges, {}, undefined, true);
    expect(assignment.error).toBeUndefined(); expect(assignment.media).toHaveLength(2);
    const inputs = { ...JSON.parse(config.content!)["7"].inputs }, fields: string[] = [];
    for (const cut of config.cutLinks as string[] ?? []) delete inputs[cut.split("|")[1]];
    for (const item of assignment.media) {
      const last = Math.max(-1, ...f.grow.names.flatMap((name, index) => `model.reference_images.${name}` in inputs ? [index] : []));
      const field = item.target!.field ?? `model.reference_images.${f.grow.names[last + 1]}`;
      expect(field in inputs).toBe(false);
      inputs[field] = item.url; fields.push(field);
    }
    return { fields, refs: f.grow.names.map(name => inputs[`model.reference_images.${name}`]) };
  };
  const before = injected(cfg);
  expect(before.fields).toEqual((planned ? [3, 2] : [3, 4]).map(i => `model.reference_images.image_${i}`));
  expect(before.refs).toEqual(planned
    ? [["1", 0], expect.stringContaining("B.png"), expect.stringContaining("A.png"), undefined, undefined]
    : [["1", 0], undefined, expect.stringContaining("A.png"), expect.stringContaining("B.png"), undefined]);
  const exported = await exportComfyWorkflow(f.card.id, [f.card], [], {}, {});
  const imported = readComfyEnvelope(exported.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(imported.inputBindingVersion).toBe(4);
  cacheComfyMetadata(imported.content!, f.metadata);
  expect(comfyMultimodalSlots(imported)[0].fields).toEqual(comfyMultimodalSlots(cfg)[0].fields);
  expect(injected(imported)).toEqual(before);
  const second = await exportComfyWorkflow(f.card.id, [{ ...f.card, comfyCfg: imported }], [], {}, {});
  const again = readComfyEnvelope(second.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(again.inputGroupPlan).toEqual(imported.inputGroupPlan);
  cacheComfyMetadata(again.content!, f.metadata); expect(injected(again)).toEqual(before);
  expect(f.card).toEqual(original);
});

it("gap plan: missing group node in the export response reports an input error", async () => {
  const f = gapCard(), original = structuredClone(f.card);
  vi.mocked(comfyApi.export).mockImplementation(async source => ({
    content: editWorkflowNumbers(source, copy => { delete copy["7"]; }), node_metadata: f.metadata,
  }));
  await expect(exportComfyWorkflow(f.card.id, [f.card], [], {}, {})).rejects.toThrow('"ByteDance2ReferenceNodeV2" 노드의 "model.reference_images" 입력을 확인하세요');
  expect(f.card).toEqual(original);
});

it("gap plan: full groups stay capacity zero, do not create another selectable group", () => {
  const f = gapCard(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = undefined;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { for (const name of f.grow.names) copy["7"].inputs[`model.reference_images.${name}`] = ["1", 0]; });
  cacheComfyMetadata(cfg.content!, f.metadata);
  expect(comfyMultimodalSlots(cfg)[0].capacity).toBe(0);
  expect(comfyMultimodalSlots(cfg)[0].fields).toEqual([]);
});

async function secureExport(source: string, definitions: ComfyMetadata = {}) {
  cacheComfyMetadata(source, definitions);
  const target: SceneCard = { id: "secure", kind: "comfy", x: 0, y: 0, comfyCfg: { content: source,
    inputBindingVersion: 3, inputNodes: [], inputNodeOf: {}, inputRoles: {}, paramExposed: [], paramValues: {} } };
  const before = structuredClone(target);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content: source, node_metadata: definitions });
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(target).toEqual(before);
  const restored = readComfyEnvelope(result.content, { candidates: [], node_metadata: definitions });
  expect(restored.cfg).toBeDefined();
  return { ...result, raw: JSON.parse(result.content), cfg: restored.cfg! };
}

it("sec-export: strips node metadata and aliases, blocks each redacted top-level input after Import", async () => {
  const aliases = ["openai_api_key", "auth_token", "private_key", "access_key", "passwd", "bearer", "client_credential", "request_authorization", "http_cookie", "client_secret"];
  const inputs = { ...Object.fromEntries(aliases.map((field, i) => [field, `SENSITIVE_INPUT_${i}`])),
    image_path: "C:\\private\\picture.png", file_path: "\\\\machine\\private\\file", directory: "/private/output",
    settings: { openai_api_key: "NESTED_SECRET", rows: [{ auth_token: "ARRAY_SECRET", max_tokens: 512, token_enabled: true }] },
    api_key: 5, token: true, prompt: "보통 글 https://example.invalid/?page=1", filename_prefix: "ComfyUI", relative_path: "models/model.bin", seed: "RAW_NUMBER" };
  const source = JSON.stringify({ "1": { class_type: "Node", inputs,
    _meta: { title: "제목", comfy_api_key: "META_KEY", local_path: "META_PATH", account_email: "META_MAIL", server_address: "META_SERVER" },
    private_field: "NODE_PRIVATE" } }).replace('"RAW_NUMBER"', "18446744073709551615");
  const result = await secureExport(source);
  for (const value of [...aliases.map((_, i) => `SENSITIVE_INPUT_${i}`), "NESTED_SECRET", "ARRAY_SECRET", "picture.png", "machine", "/private/output", "META_", "NODE_PRIVATE"]) expect(result.content).not.toContain(value);
  expect(Object.keys(result.raw["1"]).sort()).toEqual(["_meta", "class_type", "inputs"]);
  expect(Object.keys(result.raw["1"]._meta).sort()).toEqual(["mvhub", "title"]);
  expect(result.raw["1"]._meta.title).toBe("제목");
  expect(result.content).toContain("18446744073709551615");
  for (const field of [...aliases, "image_path", "file_path", "directory", "api_key", "token"]) expect(result.raw["1"].inputs[field]).toBe("");
  expect(result.raw["1"].inputs.settings).toEqual({ openai_api_key: "<redacted>", rows: [{ auth_token: "<redacted>", max_tokens: 512, token_enabled: true }] });
  expect(result.raw["1"].inputs).toMatchObject({ prompt: inputs.prompt, filename_prefix: "ComfyUI", relative_path: "models/model.bin" });
  const fields = [...aliases, "image_path", "file_path", "directory", "settings", "api_key", "token"].sort();
  expect(result.cfg.comfyPublic).toMatchObject({ rerun_blocked: true });
  expect(result.cfg.comfyPublic!.redacted_slots.map(slot => slot.field).sort()).toEqual(fields);
  expect(result.cfg.comfyPublic!.redacted_slots.every(slot => slot.kind === "input")).toBe(true);
  expect(result.inputsNeeded).toBe(fields.length); expect(result.redacted).toBe(true);
  expect(() => prepareSceneComfyInputs("secure", {}, [{ id: "secure", kind: "comfy", x: 0, y: 0, comfyCfg: result.cfg }], [], {}, {})).toThrow();
});

it("sec-export: preserves actual wires, empty secrets and numeric aliases before name checks", async () => {
  const result = await secureExport(JSON.stringify({ "1": { class_type: "Source", inputs: {} }, "7": { class_type: "Node", inputs: {
    api_key: ["1", 0], auth_token: [1, 0], password: "", token: null, max_tokens: 512, secret_enabled: false,
    settings: { token: ["1", 0], auth_token: [1, 0], max_tokens: 512, token_enabled: true },
  } } }));
  expect(result.raw["7"].inputs).toEqual({ api_key: ["1", 0], auth_token: [1, 0], password: "", token: null,
    max_tokens: 512, secret_enabled: false, settings: { token: ["1", 0], auth_token: [1, 0], max_tokens: 512, token_enabled: true } });
  expect(result.inputsNeeded).toBe(0); expect(result.redacted).toBe(false); expect(result.cfg.comfyPublic).toBeUndefined();
});

it("sec-export: nested exact secrets are marked on their parent while nested wires survive", async () => {
  const result = await secureExport('{"1":{"class_type":"Source","inputs":{}},"7":{"class_type":"Node","inputs":{"settings":{"token":["1",0],"password":"NESTED_PASSWORD","api_key":5}}}}');
  expect(result.raw["7"].inputs.settings).toEqual({ token: ["1", 0], password: "<redacted>", api_key: "<redacted>" });
  expect(result.cfg.comfyPublic!.redacted_slots).toEqual([{ node_id: "7", field: "settings", kind: "input" }]);
  expect(result.inputsNeeded).toBe(1);
});

it("nested paths use the same 0545 notation and input count in Export and public copies", async () => {
  const source = '{"7":{"class_type":"Node","inputs":{"settings":{"cache_path":"C:/PRIVATE_CACHE","directory":"/PRIVATE_DIR","rows":[{"my_api_key":"PRIVATE_ALIAS"}]}}}}';
  const result = await secureExport(source), shared = publicComfyConfig({ content: source });
  expect(result.raw["7"].inputs.settings).toEqual({ cache_path: "<redacted>", directory: "<redacted>", rows: [{ my_api_key: "<redacted>" }] });
  expect(JSON.parse(shared.content!)["7"].inputs).toEqual(result.raw["7"].inputs);
  expect(shared.comfyPublic).toEqual(result.cfg.comfyPublic);
  expect(result.inputsNeeded).toBe(1);
});

it("Export still redacts sensitive dotted inputs before requiring dynamic classification", async () => {
  const result = await secureExport('{"7":{"class_type":"Node","inputs":{"model.my_api_key":"PRIVATE_KEY","model.cache_path":"C:/PRIVATE_CACHE"}}}');
  expect(result.raw["7"].inputs).toEqual({ "model.my_api_key": "", "model.cache_path": "" });
  expect(result.inputsNeeded).toBe(2);
});

it("sec-export: already empty nested secrets add neither redaction marks nor refill notices", async () => {
  const result = await secureExport('{"1":{"class_type":"Node","inputs":{"settings":{"api_key":null,"token":"","openai_api_key":""}}}}');
  expect(result.inputsNeeded).toBe(0); expect(result.redacted).toBe(false); expect(result.cfg.comfyPublic).toBeUndefined();
});

it.each([false, true])("sec-export R1: restores empty nested values after public cleanup without restoring real secrets (%s)", async secret => {
  const settings = { api_key: null, Token: "", rows: [{ password: null, client_secret: "", openai_api_key: "", ordinary: "<redacted>" }],
    ...(secret ? { auth_token: "REAL_SECRET" } : {}) };
  const source = JSON.stringify({ "1": { class_type: "Node", inputs: { settings, seed: "RAW_NUMBER" } } }).replace('"RAW_NUMBER"', "18446744073709551615");
  const result = await secureExport(source);
  expect(result.raw["1"].inputs.settings).toEqual({ ...settings, ...(secret ? { auth_token: "<redacted>" } : {}) });
  expect(result.content).toContain("18446744073709551615"); expect(result.content).not.toContain("REAL_SECRET");
  expect(result.inputsNeeded).toBe(secret ? 1 : 0); expect(result.redacted).toBe(secret);
  if (secret) expect(result.cfg.comfyPublic).toMatchObject({ rerun_blocked: true, redacted_slots: [{ node_id: "1", field: "settings", kind: "input" }] });
  else expect(result.cfg.comfyPublic).toBeUndefined();
  const shared = JSON.parse(publicComfyConfig({ content: source }).content!)["1"].inputs.settings;
  expect(shared).toEqual(result.raw["1"].inputs.settings);
});

it("sec-export R2: shared exact secret names retain normalized matching and numeric redaction", async () => {
  expect([...COMFY_SECRET_NAMES]).toEqual(["key", "apikey", "token", "accesstoken", "refreshtoken", "authtoken", "password", "secret", "clientsecret", "authorization", "cookie", "credential", "credentials"]);
  const inputs = Object.fromEntries([...COMFY_SECRET_NAMES].map(name => [name.toUpperCase().split("").join("_"), 5]));
  const source = JSON.stringify({ "1": { class_type: "Node", inputs } });
  const result = await secureExport(source), shared = JSON.parse(publicComfyConfig({ content: source }).content!);
  expect(result.raw["1"].inputs).toEqual(Object.fromEntries(Object.keys(inputs).map(field => [field, ""])));
  expect(result.raw["1"].inputs).toEqual(shared["1"].inputs); expect(result.inputsNeeded).toBe(COMFY_SECRET_NAMES.size);
});

it("sec-export: only trusted active COMBO choices exempt suspected secrets, never paths or uploads", async () => {
  const inputs = { token_normalization: "length", auth_token: "NOT_A_CHOICE", working_dir: "left", model_path: "C:\\private\\model.bin", image: "private.png" };
  const definitions: ComfyMetadata = { LoadImage: { api_node: false, outputs: [], input_types: {}, input_definitions: [
    ...Object.entries(inputs).map(([field, value]) => ({ field, type: "COMBO", required: false, widget: true, forceInput: false,
      choices: [field === "auth_token" ? "safe" : value], ...(field === "image" ? { upload: true } : {}) })),
  ] } };
  const result = await secureExport(JSON.stringify({ "1": { class_type: "LoadImage", inputs } }), definitions);
  expect(result.raw["1"].inputs).toEqual({ token_normalization: "length", auth_token: "", working_dir: "left", model_path: "", image: "" });
  expect(result.cfg.comfyPublic!.redacted_slots.map(slot => slot.field).sort()).toEqual(["auth_token", "image", "model_path"]);
  expect(result.inputsNeeded).toBe(3);
});

it.each([{}, { incomplete: true }])("sec-export: missing or incomplete definitions cannot approve a secret COMBO (%j)", async state => {
  const definitions: ComfyMetadata = Object.keys(state).length ? { Node: { api_node: false, outputs: [], input_types: {}, ...state,
    input_definitions: [{ field: "token_normalization", type: "COMBO", required: false, widget: true, forceInput: false, choices: ["length"] }] } } : {};
  const result = await secureExport('{"1":{"class_type":"Node","inputs":{"token_normalization":"length"}}}', definitions);
  expect(result.raw["1"].inputs.token_normalization).toBe(""); expect(result.inputsNeeded).toBe(1);
});

it("sec-export: sanitized dynamic content retains trusted definitions and imports its redaction marks", async () => {
  const f = v3Fixture(), raw = JSON.parse(f.content); raw["7"].inputs.openai_api_key = "DYNAMIC_SECRET"; raw["7"]._meta = { private: "DYNAMIC_META" };
  const source = JSON.stringify(raw), target = { ...f.card, comfyCfg: { ...f.card.comfyCfg!, content: source } }, before = structuredClone(target);
  cacheComfyMetadata(source, f.metadata);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content: source, node_metadata: f.metadata });
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(comfyMetadataFor(stripComfyEnvelope(result.content))).toBe(f.metadata);
  expect(result.content).not.toContain("DYNAMIC_"); expect(target).toEqual(before);
  const restored = readComfyEnvelope(result.content, { candidates: [], node_metadata: f.metadata });
  expect(restored.cfg?.inputRoles).toEqual(target.comfyCfg.inputRoles);
  expect(restored.cfg?.comfyPublic?.redacted_slots).toContainEqual({ node_id: "7", field: "openai_api_key", kind: "input" });
});

it.each(["META_ONLY_TITLE", 42, null])("sec-export: metadata-only removal adds no refill notice and keeps string titles (%s)", async title => {
  const result = await secureExport(JSON.stringify({ "1": { class_type: "Node", inputs: { prompt: "ordinary" },
    _meta: { title, local_path: "META_ONLY_PRIVATE" }, extra: "EXTRA_PRIVATE" } }));
  expect(result.content).not.toContain("PRIVATE"); expect(result.redacted).toBe(false); expect(result.inputsNeeded).toBe(0);
  expect(result.cfg.comfyPublic).toBeUndefined();
  expect(result.raw["1"]._meta.title).toBe(typeof title === "string" ? title : undefined);
});
const content = '{"9007199254740993":{"class_type":"Node","_meta":{"title":"Title","other":1e-9},"inputs":{"text":"file","count":3,"seed":18446744073709551615,"precise":0.123456789012345678901}},"2":{"class_type":"LoadImage","inputs":{"image":"C:\\\\private\\\\photo.png"}}}';
const id = "9007199254740993";
const metadata: ComfyMetadata = {
  Node: { input_types: { text: "STRING", count: "INT", seed: "INT" }, outputs: [], api_node: false,
    input_definitions: ["text", "count", "seed", "precise"].map(field => ({ field, type: field === "text" ? "STRING" : "INT", required: false, widget: true, forceInput: false })) },
  LoadImage: { input_types: { image: "COMBO" }, outputs: [{ index: 0, name: "IMAGE", type: "IMAGE" }], api_node: false,
    input_definitions: [{ field: "image", type: "COMBO", upload: true, widget: true, required: true, forceInput: false }] },
};
const envelope = () => ({ v: 1, inputBindingVersion: 3,
  inputNodes: [{ id: "r", kind: "ref", x: -300, y: 0, label: "그림" }, { id: "t", kind: "text", x: -300, y: 120, label: "장면" }],
  inputNodeOf: { "2|image": "r", [`${id}|text`]: "t" }, inputRoles: { "2|image": "multimodal", [`${id}|text`]: "prompt" },
  paramExposed: [`${id}|count`], insideLayout: { v: 1, source: "manual", contentKey: comfyContentKey(content), nodes: { "2": { x: 17, y: 42 } } } });
function card(): SceneCard {
  cacheComfyMetadata(content, metadata);
  return { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { ...envelope(), content, paramValues: { [`${id}|text`]: "manual", [`${id}|count`]: 5 },
    params: [{ key: `${id}|text`, label: "Text", type: "text", inputType: "STRING" }] } as SceneComfyCfg };
}
const read = (value: unknown = envelope(), source = content) => readComfyEnvelope(attachComfyEnvelope(source, value), { candidates: [], node_metadata: metadata });

it("io-format: actual node only, deterministic carrier, existing metadata and raw numbers survive", () => {
  const file = attachComfyEnvelope(content, envelope());
  const raw = JSON.parse(file);
  expect(Object.keys(raw)).toEqual(["2", id]);
  expect(raw["2"]._meta.mvhub).toEqual(envelope());
  expect(raw[id]._meta.title).toBe("Title");
  for (const token of ["18446744073709551615", "0.123456789012345678901", "1e-9"]) expect(file).toContain(token);
  expect(stripComfyEnvelope(file)).not.toContain('"mvhub"');
  expect(read().cfg?.insideLayout?.contentKey).toBe(comfyContentKey(read().content));
});

it("io-format: stale envelopes are all stripped before attaching one", () => {
  const one = attachComfyEnvelope(content, envelope());
  const two = editWorkflowNumbers(one, copy => { copy[id]._meta = { mvhub: { v: 99 }, title: "Title" }; });
  const exported = attachComfyEnvelope(two, envelope());
  expect(exported.match(/"mvhub"/g)).toHaveLength(1);
  expect(readComfyEnvelope(two, { candidates: [], node_metadata: metadata }).cfg).toBeUndefined();
  expect(stripComfyEnvelope(two).match(/"mvhub"/g)).toBeNull();
});

it("io-format: a label resembling the number editor token stays a string", () => {
  const value = envelope(), label = "\u0000comfy-number:0";
  value.inputNodes[0].label = label;
  const file = attachComfyEnvelope(content, value);
  expect(JSON.parse(file)["2"]._meta.mvhub.inputNodes[0].label).toBe(label);
  expect(file).toContain("18446744073709551615");
});

it.each(["\t이름", "이름\n", "\uFEFF이름", "가\u202E나", "가\u200B나", "가\u2028나", "가\u2029나",
  "\u115F", "\u1160", "\u3164", "\uFFA0", "\u2800"])(
  "label-chars: Import discards an invalid envelope and Export omits its stored label (%#)", async label => {
    const value = envelope(); value.inputNodes[0].label = label;
    const imported = read(value);
    expect(imported.cfg).toBeUndefined(); expect(imported.message).toContain("워크플로만");
    expect(imported.content).toBe(stripComfyEnvelope(attachComfyEnvelope(content, value))); expect(imported.content).not.toContain('"mvhub"');
    const target = card(); target.comfyCfg!.inputNodes![0].label = label;
    const before = structuredClone(target);
    vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
    const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
    const restored = readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata }).cfg!;
    expect(restored.inputNodes![0]).toEqual({ id: "r", kind: "ref", x: -300, y: 0 });
    expect(restored.inputNodeOf).toEqual(target.comfyCfg!.inputNodeOf); expect(restored.inputRoles).toEqual(target.comfyCfg!.inputRoles);
    expect(target).toEqual(before);
  });

it("label-chars: ZWJ emoji and Korean names survive Import and Export", async () => {
  const target = card(); target.comfyCfg!.inputNodes![0].label = "👩‍👩‍👧‍👦"; target.comfyCfg!.inputNodes![1].label = "한글 이름";
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata }).cfg!.inputNodes).toEqual(target.comfyCfg!.inputNodes);
});

it.each([
  ["CON.json", "_CON.json"], ["name.json.JSON", "name.json"], [" a:b?. ", "a_b_.json"],
  ["NUL.txt", "_NUL.txt.json"], ["...", "ComfyUI.json"], ["한글", "한글.json"], ["a\u0000b", "a_b.json"],
])("io-format: filename %s → %s", (name, expected) => expect(comfyExportFilename(name)).toBe(expected));

it("io-format: stripped comparisons and layout contentKey preserve old scene settings", () => {
  const source = attachComfyEnvelope(content, envelope());
  const cfg = { ...card().comfyCfg, content: source, insideLayout: { ...envelope().insideLayout, contentKey: comfyContentKey(source) } } as SceneComfyCfg;
  const next = strippedComfyConfig(cfg);
  expect(sameComfyWorkflow(source, content)).toBe(true);
  expect(next.insideLayout?.nodes).toEqual(cfg.insideLayout?.nodes);
  expect(next.insideLayout?.contentKey).toBe(comfyContentKey(next.content!));
  const stale = strippedComfyConfig({ ...cfg, insideLayout: { ...cfg.insideLayout!, contentKey: "wrong" } });
  expect(stale.insideLayout?.contentKey).toBe("wrong");
});

it("io-trust: reconstructs settings from workflow values and current definitions", () => {
  const result = read();
  expect(result.cfg).toMatchObject({ inputBindingVersion: 3, inputNodes: envelope().inputNodes, inputNodeOf: envelope().inputNodeOf,
    paramValues: { [`${id}|text`]: "file", [`${id}|count`]: 3 } });
  expect(result.cfg?.params?.find(param => param.key === `${id}|text`)?.inputType).toBe("STRING");
  expect(result.message).toContain("옵션 1 · 입력 2 · Ref 그림 1개");
});

it("io-ui: English import notices stay concise", () => {
  setLang("en");
  expect(read().message).toContain("Options 1 · Inputs 2 · Ref images needed: 1");
  expect(read({ ...envelope(), v: 3 }).message).toBe("Workflow loaded; update to restore settings");
});

it.each([
  (v: ReturnType<typeof envelope>) => ({ ...v, injected: true }),
  (v: ReturnType<typeof envelope>) => ({ ...v, paramValues: { secret: "bad" } }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputBindingVersion: 4 }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodeOf: { ...v.inputNodeOf, "missing|field": "r" } }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodeOf: { ...v.inputNodeOf, "2|image": "t" } }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputRoles: { ...v.inputRoles, "2|image": "prompt" } }),
  (v: ReturnType<typeof envelope>) => ({ ...v, paramExposed: ["absent|input"] }),
  (v: ReturnType<typeof envelope>) => ({ ...v, paramExposed: [`${id}|count`, `${id}|count`] }),
  (v: ReturnType<typeof envelope>) => ({ ...v, paramExposed: [`${id}|text`] }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: v.inputNodes.map(n => ({ ...n, label: " " })) }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: v.inputNodes.map(n => ({ ...n, label: "가".repeat(21) })) }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: v.inputNodes.map(n => ({ ...n, x: 1000001 })) }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: [...v.inputNodes, v.inputNodes[0]] }),
  (v: ReturnType<typeof envelope>) => ({ ...v, insideLayout: { ...v.insideLayout, nodes: { x: { x: 0, y: Infinity } } } }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: Array.from({ length: 33 }, (_, n) => ({ id: `r${n}`, kind: "ref", x: 0, y: 0 })) }),
  (v: ReturnType<typeof envelope>) => ({ ...v, inputNodes: v.inputNodes.map(n => ({ ...n, label: "x".repeat(300000) })) }),
])("io-trust: rejects whole envelope (%#) and strips it", change => {
  const result = read(change(envelope()));
  expect(result.cfg).toBeUndefined(); expect(result.message).toBeTruthy(); expect(result.content).not.toContain('"mvhub"');
});

it.each(["__proto__", "constructor", "prototype"])("io-trust: rejects dangerous key %s at any depth", key => {
  const v = envelope();
  const source = attachComfyEnvelope(content, JSON.parse(JSON.stringify(v).replace('"label":"그림"', `"label":"그림","${key}":{}`)));
  expect(readComfyEnvelope(source, { candidates: [], node_metadata: metadata }).cfg).toBeUndefined();
  expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
});

it("io-trust: future version and missing definitions fall back with notice", () => {
  expect(read({ ...envelope(), v: 3 }).message).toContain("새 판");
  const source = attachComfyEnvelope(content, envelope());
  expect(readComfyEnvelope(source, { candidates: [], node_metadata: {} }).cfg).toBeUndefined();
  expect(readComfyEnvelope("not json", { candidates: [] })).toEqual({ content: "not json" });
});

it("io-trust: rejects a redaction marker pointing outside the workflow", () => {
  const result = read({ ...envelope(), comfyPublic: { v: 1, redacted: true, rerun_blocked: true,
    redacted_slots: [{ node_id: "absent", field: "secret", kind: "input" }] } });
  expect(result.cfg).toBeUndefined(); expect(result.message).toBeTruthy();
});

it("io-values/public: live blank Text wins; original cards/edges stay unchanged; known file is redacted", async () => {
  const target = card(), text: SceneCard = { id: "text", kind: "text", x: 0, y: 0, text: "" };
  const cards = [target, text], edges = [{ id: "e", from: "text", to: "c", comfyInput: "$text|t" }];
  const before = JSON.stringify({ cards, edges });
  const api = vi.spyOn(comfyApi, "export").mockImplementation(async (source, values) => ({ content: editWorkflowNumbers(source, copy => {
    copy[id].inputs.text = values[`${id}|text`]; copy[id].inputs.count = values[`${id}|count`];
  }), node_metadata: metadata }));
  const result = await exportComfyWorkflow("c", cards, edges, {}, {});
  expect(api.mock.calls[0][1]).toMatchObject({ [`${id}|text`]: "", [`${id}|count`]: 5 });
  expect(result.content).not.toContain("private"); expect(result.redacted).toBe(true);
  expect(JSON.stringify({ cards, edges })).toBe(before);
  const restored = readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata });
  expect(restored.cfg?.comfyPublic?.rerun_blocked).toBe(true);
  expect(() => prepareSceneComfyInputs("c", {}, [{ ...target, comfyCfg: restored.cfg }], [], {}, {})).toThrow();
});

it("io-values: execution and Export use the same collector without requiring Ref", () => {
  const f = v3Fixture();
  const edges = f.edges.filter(edge => !edge.comfyInput?.startsWith("$ref"));
  expect(collectSceneComfyValues(f.card.id, {}, f.cards, edges, {}).drivenParamValues).toMatchObject({ "7|model.prompt": "first linked", "8|text": "second linked" });
  const pending: SceneCard = { id: "pending", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveText","inputs":{}}}' } };
  expect(() => collectSceneComfyValues(f.card.id, {}, [...f.cards, pending], [{ id: "bad", from: pending.id, to: f.card.id, comfyInput: "$text|t1" }], {})).toThrow();
});

it("io-values: failed Export API and late scope response do not produce a file", async () => {
  const target = card();
  vi.spyOn(comfyApi, "export").mockRejectedValueOnce(new Error("offline"));
  await expect(exportComfyWorkflow("c", [target], [], {}, {})).rejects.toThrow("offline");
  vi.spyOn(comfyApi, "export").mockImplementationOnce(async () => { invalidateComfyMetadata(); return { content, node_metadata: metadata }; });
  await expect(exportComfyWorkflow("c", [target], [], {}, {})).rejects.toMatchObject({ name: "AbortError" });
});

it.each([undefined, 1, 2])("io-values: v%s conversion is a candidate only and keeps persisted cards/edges", async version => {
  const f = v3Fixture();
  const cfg = { ...f.card.comfyCfg!, inputBindingVersion: version, inputNodes: undefined, inputNodeOf: undefined,
    ...(version !== 2 ? { inputRoles: undefined, paramExposed: [], params: [] } : {}) };
  const target = { ...f.card, comfyCfg: cfg }, before = JSON.stringify(target);
  const api = vi.spyOn(comfyApi, "export").mockResolvedValue({ content: f.content, node_metadata: f.metadata });
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(api.mock.calls[0][2]).toBe(version !== undefined);
  expect(JSON.stringify(target)).toBe(before); expect(result.content).toContain('"inputBindingVersion":3');
});

it("io-cuts: cut Text is supplied and cut Ref is empty in the exported request", async () => {
  const f = cutFixture();
  const target = { ...f.card, comfyCfg: { ...f.card.comfyCfg!, inputBindingVersion: 3, cutLinks: ["7|model.prompt", "7|model.reference_images.image_1"],
    inputNodes: [{ id: "r", kind: "ref" as const, x: 0, y: 0 }, { id: "t", kind: "text" as const, x: 0, y: 100 }],
    inputRoles: { "7|model.prompt": "prompt" as const, "7|model.reference_images": "multimodal" as const },
    inputNodeOf: { "7|model.prompt": "t", "7|model.reference_images": "r" }, paramValues: { "7|model.prompt": "manual" } } };
  const api = vi.spyOn(comfyApi, "export").mockImplementation(async (source, values) => ({ content: editWorkflowNumbers(source, copy => { copy["7"].inputs["model.prompt"] = values["7|model.prompt"]; }), node_metadata: f.metadata }));
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(JSON.parse(api.mock.calls[0][0])["7"].inputs["model.reference_images.image_1"]).toBeUndefined();
  expect(JSON.parse(api.mock.calls[0][0])["7"].inputs["model.prompt"]).toBeUndefined();
  expect(JSON.parse(result.content)["7"].inputs["model.prompt"]).toBe("manual");
  expect(result.content).not.toContain("cutLinks");
});

it("io-cuts: a cut ordinary IMAGE socket remains absent and restores a usable Ref", async () => {
  const content = JSON.stringify({ "1": { class_type: "Producer", inputs: {} }, "2": { class_type: "Sink", inputs: { image: ["1", 0] } } });
  const metadata: ComfyMetadata = {
    Producer: { input_types: {}, input_definitions: [], outputs: [{ index: 0, name: "IMAGE", type: "IMAGE" }], api_node: false },
    Sink: { input_types: { image: "IMAGE" }, input_definitions: [{ field: "image", type: "IMAGE", required: true, widget: false, forceInput: false }], outputs: [], api_node: false },
  };
  cacheComfyMetadata(content, metadata);
  const target: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content, inputBindingVersion: 3, cutLinks: ["2|image"],
    inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }], inputRoles: { "2|image": "multimodal" }, inputNodeOf: { "2|image": "r" } } };
  vi.spyOn(comfyApi, "export").mockImplementation(async source => ({ content: source, node_metadata: metadata }));
  const result = await exportComfyWorkflow("c", [target], [], {}, {});
  expect(JSON.parse(result.content)["2"].inputs).not.toHaveProperty("image");
  expect(readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata }).cfg?.inputRoles).toEqual({ "2|image": "multimodal" });
});

it("io-cuts: an autogrow middle gap is restored as a fillable slot after import (ComfyUI wiring identical)", async () => {
  const f = cutFixture(), raw = JSON.parse(f.content);
  const group = f.metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs.find(input => input.field === "reference_images")!;
  group.autogrow!.names.push("image_4", "image_5");
  raw["7"].inputs["model.reference_images.image_3"] = ["1", 0];
  const content = JSON.stringify(raw);
  cacheComfyMetadata(content, f.metadata);
  const target: SceneCard = { ...f.card, comfyCfg: { content, inputBindingVersion: 3, cutLinks: ["7|model.reference_images.image_1"],
    inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }], inputRoles: { "7|model.reference_images": "multimodal" }, inputNodeOf: { "7|model.reference_images": "r" } } };
  const api = vi.spyOn(comfyApi, "export").mockImplementation(async source => ({ content: source, node_metadata: f.metadata }));
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  const restored = readComfyEnvelope(result.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(restored.cutLinks).toBeUndefined();
  expect(result.content).not.toContain('"cutLinks"');
  const inputs = JSON.parse(result.content)["7"].inputs;
  expect(inputs).toEqual(JSON.parse(api.mock.calls[0][0])["7"].inputs);
  expect(JSON.parse(restored.content!)["7"].inputs).toEqual(inputs);
  expect(inputs).not.toHaveProperty("model.reference_images.image_1");
  expect(inputs["model.reference_images.image_2"]).toEqual(["1", 0]);
  expect(inputs["model.reference_images.image_3"]).toEqual(["1", 0]);
  expect(comfyMultimodalSlots(restored, f.metadata).find(slot => slot.key === "7|model.reference_images")?.fields)
    .toEqual(["model.reference_images.image_1", "model.reference_images.image_4", "model.reference_images.image_5"]);
  expect(restored.inputBindingVersion).toBe(4);
  expect(restored.inputGroupPlan?.["7|model.reference_images"]).toMatchObject({ end: 2,
    fields: ["model.reference_images.image_1", "model.reference_images.image_4", "model.reference_images.image_5"],
    required: ["model.reference_images.image_1"] });
  cacheComfyMetadata(restored.content!, f.metadata);
  const again = await exportComfyWorkflow(target.id, [{ ...target, comfyCfg: restored }], [], {}, {});
  const restoredAgain = readComfyEnvelope(again.content, { candidates: [], node_metadata: f.metadata }).cfg!;
  expect(restoredAgain.inputGroupPlan).toEqual(restored.inputGroupPlan);
  expect(JSON.parse(again.content)["1"]._meta.mvhub.v).toBe(2);
});

it("io-review-3: combo switch exports without inactive exposed fields and leaves the card intact", async () => {
  const f = v3Fixture(), target: SceneCard = { ...f.card, comfyCfg: { ...f.card.comfyCfg!, inputNodes: [], inputNodeOf: {}, inputRoles: {},
    paramExposed: ["7|model.prompt"], paramValues: { "7|model": "other" } } };
  const before = JSON.stringify(target);
  vi.spyOn(comfyApi, "export").mockImplementation(async (source, values) => ({ content: editWorkflowNumbers(source, copy => {
    copy["7"].inputs.model = values["7|model"]; delete copy["7"].inputs["model.prompt"];
  }), node_metadata: f.metadata }));
  const result = await exportComfyWorkflow(target.id, [target], [], {}, {});
  expect(JSON.parse(result.content)["7"].inputs).not.toHaveProperty("model.prompt");
  expect(readComfyEnvelope(result.content, { candidates: [], node_metadata: f.metadata }).cfg?.paramExposed).toEqual([]);
  expect(JSON.stringify(target)).toBe(before);
});

it("io-review-3: legacy exposed media is omitted from the exported options", async () => {
  const target = card(); target.comfyCfg!.paramExposed!.push("2|image");
  const before = JSON.stringify(target);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const result = await exportComfyWorkflow("c", [target], [], {}, {});
  expect(readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata }).cfg?.paramExposed).toEqual([`${id}|count`]);
  expect(JSON.stringify(target)).toBe(before);
});

it.each(["", "   ", "가".repeat(21), 42])("io-review-3: invalid stored label %s exports with the default name without editing the card", async label => {
  const target = card(); target.comfyCfg!.inputNodes![0].label = label as string;
  const before = JSON.stringify(target);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const result = await exportComfyWorkflow("c", [target], [], {}, {});
  expect(JSON.parse(result.content)["2"]._meta.mvhub.inputNodes[0]).not.toHaveProperty("label");
  expect(JSON.stringify(target)).toBe(before);
});

it.each([false, true])("io-review-6: rejected input names its node and field without internal keys (role=%s)", async role => {
  const source = '{"7":{"class_type":"Node","_meta":{"title":"장면 설정"},"inputs":{"count":1,"seed":2}}}';
  const definitions: ComfyMetadata = structuredClone(metadata);
  definitions.Node.input_definitions!.find(input => input.field === "text")!.required = true;
  cacheComfyMetadata(source, definitions);
  const target: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: source, inputBindingVersion: 3,
    inputNodes: role ? [{ id: "t", kind: "text", x: 0, y: 0 }] : [], inputRoles: role ? { "7|absent": "prompt" } : {},
    inputNodeOf: role ? { "7|absent": "t" } : {}, params: [{ key: role ? "7|absent" : "7|text", label: "설명", type: "text" }] } };
  const before = JSON.stringify(target), api = vi.spyOn(comfyApi, "export");
  await expect(exportComfyWorkflow("c", [target], [], {}, {})).rejects.toThrow('"장면 설정" 노드의 "설명" 입력을 확인하세요');
  expect(api).not.toHaveBeenCalled(); expect(JSON.stringify(target)).toBe(before);
});

it("io-review-9: proto key inside layout nodes is rejected independently of envelope allowlists", () => {
  const value = envelope();
  value.insideLayout.nodes = JSON.parse('{"__proto__":{"x":0,"y":0}}');
  expect(cleanComfyInsideLayout(value.insideLayout)).toBeTruthy();
  expect(read(value).cfg).toBeUndefined();
});

it("io-review-9: depth nine in ignored layout data rejects the whole envelope", () => {
  const value = envelope();
  Object.assign(value.insideLayout.nodes["2"], { extra: { a: { b: { c: { d: { e: "depth nine" } } } } } });
  expect(cleanComfyInsideLayout(value.insideLayout)).toBeTruthy();
  expect(read(value).cfg).toBeUndefined();
});

it("io-review-9: byte size alone rejects otherwise valid names and layout", () => {
  const value = { ...envelope(), insideLayout: { ...envelope().insideLayout,
    groups: Array.from({ length: 500 }, () => ({ title: "가".repeat(200), x: 0, y: 0, w: 20, h: 20 })) } };
  expect(new TextEncoder().encode(JSON.stringify(value)).length).toBeGreaterThan(256 * 1024);
  expect(cleanComfyInsideLayout(value.insideLayout)).toBeTruthy();
  expect(read(value).cfg).toBeUndefined();
});

it("io-review-10: Export uses cleaned saved layout and Import without Ref omits the reconnect notice", async () => {
  const target = card(), layout = { ...envelope().insideLayout, extra: "not exported" };
  Object.assign(layout.nodes["2"], { extra: "not exported" });
  target.comfyCfg!.insideLayout = layout;
  const before = JSON.stringify(target);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const result = await exportComfyWorkflow("c", [target], [], {}, {});
  const exported = JSON.parse(result.content)["2"]._meta.mvhub.insideLayout;
  expect(exported).not.toHaveProperty("extra"); expect(exported.nodes["2"]).not.toHaveProperty("extra");
  expect(JSON.stringify(target)).toBe(before);
  const value = envelope();
  value.inputNodes = value.inputNodes.filter(node => node.kind !== "ref");
  delete (value.inputRoles as Record<string, string>)["2|image"]; delete (value.inputNodeOf as Record<string, string>)["2|image"];
  expect(read(value).message).toBe("ComfyUI 파일을 넣었습니다 · 옵션 1 · 입력 1");
});

it.each(['"mvhub"', '"\\u006dvhub"'])("io-review-7: unreadable JSON with encoded metadata key %s is rejected", key => {
  const source = '{"7":{"class_type":"Node","inputs":{"n":NaN},"_meta":{' + key + ':{}}}}';
  expect(() => stripComfyEnvelope(source)).toThrow("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
});

it("io-review2-2: unreadable JSON containing mvhub only as a value is left for the existing parser", () => {
  const source = '{"7":{"class_type":"Node","inputs":{"text":"mvhub","n":NaN}}}';
  expect(stripComfyEnvelope(source)).toBe(source);
  expect(() => stripComfyEnvelope(source.replace('"text":"mvhub"', '"mvhub":{}'))).toThrow("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
});

it.each(["node-fields", "owner-keys", "coordinates"])("io-review2-3: Export cleans %s on a copy", async change => {
  const target = card(), cfg = target.comfyCfg!;
  if (change === "node-fields") Object.assign(cfg.inputNodes![0], { unknown: "not exported" });
  if (change === "owner-keys") cfg.inputNodeOf!["absent|field"] = "missing-owner";
  if (change === "coordinates") Object.assign(cfg.inputNodes![0], { x: -1000001, y: 1000001 });
  const before = JSON.stringify(target);
  vi.spyOn(comfyApi, "export").mockResolvedValue({ content, node_metadata: metadata });
  const result = await exportComfyWorkflow("c", [target], [], {}, {});
  const exported = JSON.parse(result.content)["2"]._meta.mvhub;
  expect(Object.keys(exported.inputNodes[0]).sort()).toEqual(["id", "kind", "label", "x", "y"]);
  expect(Object.keys(exported.inputNodeOf).sort()).toEqual(Object.keys(cfg.inputRoles!).sort());
  if (change === "coordinates") expect(exported.inputNodes[0]).toMatchObject({ x: -1000000, y: 1000000 });
  expect(readComfyEnvelope(result.content, { candidates: [], node_metadata: metadata }).cfg).toBeTruthy();
  expect(JSON.stringify(target)).toBe(before);
});

it("io-review2-5: input error key 11|seed does not match 1|seed", async () => {
  const source = JSON.stringify({
    "1": { class_type: "Node", _meta: { title: "다른 노드" }, inputs: { text: "file", seed: 1 } },
    "11": { class_type: "Node", _meta: { title: "확인할 노드" }, inputs: { text: "file" } },
  });
  const definitions = structuredClone(metadata);
  definitions.Node.input_definitions!.find(input => input.field === "seed")!.required = true;
  cacheComfyMetadata(source, definitions);
  const target: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: source, inputBindingVersion: 3,
    inputNodes: [], inputNodeOf: {}, inputRoles: {}, paramValues: { "1|seed": 2 },
    params: [{ key: "1|seed", label: "다른 칸", type: "number" }, { key: "11|seed", label: "시드", type: "number" }] } };
  const api = vi.spyOn(comfyApi, "export");
  await expect(exportComfyWorkflow("c", [target], [], {}, {})).rejects.toThrow('"확인할 노드" 노드의 "시드" 입력을 확인하세요');
  expect(api).not.toHaveBeenCalled();
});
