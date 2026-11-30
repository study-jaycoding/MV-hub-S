// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { attachComfyEnvelope, comfyExportFilename, exportComfyWorkflow, readComfyEnvelope, sameComfyWorkflow, strippedComfyConfig } from "../src/lib/comfyImportExport";
import { cacheComfyMetadata, cleanComfyInsideLayout, comfyContentKey, editWorkflowNumbers, invalidateComfyMetadata, stripComfyEnvelope, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import { comfyApi } from "../src/lib/comfyApi";
import { collectSceneComfyValues, prepareSceneComfyInputs } from "../src/lib/sceneComfyInputs";
import type { SceneCard, SceneComfyCfg } from "../src/lib/scenes";
import { v3Fixture, cutFixture } from "./comfyDynamicFixture";
import { setLang } from "../src/lib/i18n";
import { comfyMultimodalSlots } from "../src/lib/sceneEdges";

afterEach(() => { vi.restoreAllMocks(); invalidateComfyMetadata(); setLang("ko"); });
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
  expect(read({ ...envelope(), v: 2 }).message).toBe("Workflow loaded; update to restore settings");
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
  expect(read({ ...envelope(), v: 2 }).message).toContain("새 판");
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

it("io-cuts: an autogrow middle gap is not restored as a fillable slot after import (known limit, ComfyUI wiring identical)", async () => {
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
    .toEqual(["model.reference_images.image_4", "model.reference_images.image_5"]);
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
