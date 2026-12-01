import { cutFixture, dynamicFixture, v3Fixture } from "./comfyDynamicFixture";
import { comfyInputNodesError, comfyDisplayInputNodes, cleanComfyCutLinks, comfyRunContent, comfyCutGraph, comfyCutStatus, comfyCuttableKeys, cleanSceneComfyBindings } from "../src/lib/comfyWorkflow";
import { comfyActiveGraph, comfyIsSocket, resolveComfyInputs, cacheComfyMetadata, comfyMetadataFor, comfyMetadataScope, invalidateComfyMetadata, comfyPromptKeys, comfyNeedsDynamicInputs, comfyUnappliedValueKeys } from "../src/lib/comfyWorkflow";
import { getConnectionKey, setConnectionKey } from "../src/lib/accountScope";
import { expect, it } from "vitest";
import {
  cleanComfyInsideLayout, comfyContentKey, comfySavedLayout, comfyPositionedNodes, importComfyUILayout, COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, COMFY_VALUE_HEIGHT, COMFY_LARGE_INTEGER, comfyChangedKeys, comfyDisplayOrder, comfyFileValues, comfyLayoutShape, comfyMediaInput, comfyTypeColor, comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow, publicComfyConfig,
  type ComfyMetadata,
} from "../src/lib/comfyWorkflow";

it("2D cut copies remove only receiving keys; holes, STRING roles and invalid cuts survive cleaning", () => {
  const f = cutFixture(), cuts = ["7|model.prompt", "7|model.reference_images.image_1"];
  const cfg = { ...f.card.comfyCfg!, cutLinks: cuts, inputRoles: { "7|model.prompt": "prompt" as const } };
  const before = cfg.content;
  const copy = JSON.parse(comfyRunContent(cfg));
  expect(copy["1"].inputs.image).toBe("old.png");
  expect(copy["7"].inputs).not.toHaveProperty("model.prompt");
  expect(copy["7"].inputs["model.reference_images.image_2"]).toEqual(["1", 0]);
  expect(cfg.content).toBe(before);
  expect(comfyCuttableKeys(f.card.comfyCfg!)).toEqual(new Set(["7|model.prompt", "7|model.reference_images.image_1", "7|model.reference_images.image_2"]));
  expect(comfyCuttableKeys(f.card.comfyCfg!, {})).toEqual(new Set());
  expect(comfyCutGraph(cfg).nodes.find(node => node.id === "7")!.inputs.find(input => input.field === "model.reference_images.image_1"))
    .toMatchObject({ missing: true, group: "model.reference_images", injectable: true });
  expect(comfyPromptKeys(cfg)).toEqual(new Set(["7|model.prompt"]));
  expect(cleanComfyCutLinks([...cuts, cuts[0]], f.content)).toEqual([...cuts].sort());
  for (const invalid of [null, "bad", ["7|model"], ["no|field"], [cuts[0], 5]]) {
    const cutLinks = cleanComfyCutLinks(invalid, f.content);
    expect(cutLinks).toEqual(invalid);
    expect(() => comfyRunContent({ ...cfg, cutLinks })).toThrow(/API/);
  }
  const insideLayout = { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -50, y: 20 }, text: { x: -50, y: 120 } } };
  expect(cleanComfyInsideLayout(insideLayout)).toEqual(insideLayout);
  expect(cleanComfyInsideLayout({ ...insideLayout, inputs: { ref: { x: Infinity, y: 0 } } })).toBeUndefined();
  const scene = { id: "cuts", name: "cuts", created_at: 1, cards: [{ ...f.card, comfyCfg: { ...cfg, insideLayout } }], edges: [] };
  expect(cleanSceneComfyBindings(JSON.parse(JSON.stringify(scene))).cards[0].comfyCfg).toMatchObject({ cutLinks: [...cuts].sort(), insideLayout });
});

it("2D a cut forceInput STRING becomes an editable empty value and still accepts Prompt", () => {
  const f = cutFixture();
  const definition = f.metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs[0];
  definition.widget = false; definition.forceInput = true;
  const cfg = { ...f.card.comfyCfg!, cutLinks: ["7|model.prompt"], inputRoles: { "7|model.prompt": "prompt" as const } };
  cacheComfyMetadata(f.content, f.metadata);
  const input = comfyCutGraph(cfg).nodes.find(node => node.id === "7")!.inputs.find(input => input.field === "model.prompt")!;
  expect(comfyIsSocket(input)).toBe(false); expect(input.missing).toBe(true);
  expect(comfyPromptKeys(cfg)).toEqual(new Set(["7|model.prompt"]));
});

it("mixed_cut_errors_name_all_affected_keys — storage preserves unsupported and inactive cuts", () => {
  const f = cutFixture(), cutLinks = ["7|model.prompt"];
  const cfg = { ...f.card.comfyCfg!, cutLinks, inputRoles: {}, paramValues: { "7|model": "other" } };
  expect(cleanComfyCutLinks(cutLinks, f.content)).toEqual(cutLinks);
  expect(comfyCutStatus(cfg)).toEqual({ error: undefined, inactive: cutLinks });
  expect(comfyCutStatus({ ...cfg, paramValues: {} })).toEqual({ error: undefined, inactive: [] });
  const raw = JSON.parse(f.content);
  raw["7"].inputs.unsupported = ["1", 0];
  const content = JSON.stringify(raw);
  const meta = structuredClone(f.metadata);
  meta.ByteDance2ReferenceNodeV2.input_definitions!.push({ field: "unsupported", type: "MODEL", required: false, widget: false, forceInput: false });
  cacheComfyMetadata(content, meta);
  const unsupported = { ...cfg, content, paramValues: {}, cutLinks: ["7|unsupported"] };
  expect(cleanComfyCutLinks(unsupported.cutLinks, content)).toEqual(unsupported.cutLinks);
  expect(comfyCutStatus(unsupported).error).toContain("Ref·Text");
  expect(comfyCutStatus(unsupported).damaged).toBe(true);
  raw["8"] = { class_type: "Unknown", inputs: { image: ["1", 0] } };
  const mixed = { ...unsupported, content: JSON.stringify(raw), cutLinks: ["7|unsupported", "8|image"] };
  expect(comfyCutStatus(mixed, meta).error).toContain("ComfyUI 노드 정보 필요");
  // A5 두 종류 끊김을 모두 안내한다.
  expect(comfyCutStatus(mixed, meta).error).toContain("8|image");
  expect(comfyCutStatus(mixed, meta).error).toContain("7|unsupported");
  expect(comfyCutStatus(mixed, meta).damaged).toBe(true);
  expect(comfyCutStatus({ ...mixed, cutLinks: ["8|image"] }, meta).damaged).not.toBe(true);
  expect(comfyCutStatus({ ...cfg, cutLinks: { damaged: cutLinks } }).error).toContain("손상");
});

it("2D review 2 requires node information without calling valid cuts damaged", () => {
  const f = cutFixture(), cfg = { ...f.card.comfyCfg!, cutLinks: ["7|model.prompt"] };
  for (const metadata of [{}, { ...f.metadata, ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } }]) {
    expect(comfyCutStatus(cfg, metadata).error).toContain("ComfyUI 노드 정보 필요");
    expect(comfyCutStatus(cfg, metadata).damaged).not.toBe(true);
  }
  expect(comfyCutStatus({ ...cfg, cutLinks: ["missing|wire"] }, {}).damaged).toBe(true);
});

it("2D review 2 exposes saved values on restored wires, preserving cut and inactive branch values", () => {
  const f = cutFixture(), values = { "7|model.prompt": "manual" }, cuts = ["7|model.prompt"];
  const before = JSON.stringify(values);
  expect(comfyUnappliedValueKeys(f.content, values, f.metadata, cuts)).toEqual([]);
  expect(comfyUnappliedValueKeys(f.content, values, f.metadata)).toEqual(cuts);
  expect(comfyUnappliedValueKeys(f.content, values, {})).toEqual(cuts);
  expect(comfyUnappliedValueKeys(f.content, { ...values, "7|model": "other" }, f.metadata)).toEqual([]);
  expect(JSON.stringify(values)).toBe(before);
});

it("2D cut copies preserve numeric tokens, escaped strings and node IDs without placeholder collisions", () => {
  const content = '{"1":{"class_type":"Source","inputs":{"large":9007199254740993,"precise":0.123456789012345678901,"exp":1e+100,"negative":-0,"literal":"\\u0000comfy-number:0","quoted":"123 \\\"456\\\""}},"2":{"class_type":"Sink","inputs":{"text":["1",0],"keep":true}}}';
  const result = comfyRunContent({ content, cutLinks: ["2|text"] });
  expect(result).toContain('"large":9007199254740993');
  expect(result).toContain('"precise":0.123456789012345678901');
  expect(result).toContain('"exp":1e+100'); expect(result).toContain('"negative":-0');
  const parsed = JSON.parse(result);
  expect(parsed["1"].inputs.literal).toBe("\u0000comfy-number:0");
  expect(parsed["1"].inputs.quoted).toBe('123 "456"');
  expect(parsed["2"].inputs).toEqual({ keep: true });
});

it("unapplied saved values exclude API fields, active definitions and known inactive branches", () => {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  delete raw["7"].inputs["model.prompt"];
  raw["7"].inputs.legacy = "API-only";
  const content = JSON.stringify(raw), values = { "7|legacy": "kept", "7|model.prompt": "active",
    "7|model.first_frame": "inactive", "7|removed": "orphan", "99|gone": 1 };
  const before = JSON.stringify(values);
  expect(comfyUnappliedValueKeys(content, values, f.metadata)).toEqual(["7|removed", "99|gone"]);
  expect(comfyUnappliedValueKeys(content, { ...values, "7|model": "other" }, f.metadata)).toEqual(["7|removed", "99|gone"]);
  expect(JSON.stringify(values)).toBe(before);
  expect(comfyUnappliedValueKeys(content, values, {})).toEqual(["99|gone"]); // 메타 실패만으로 노드의 값을 삭제 대상으로 보지 않는다.
  expect(comfyUnappliedValueKeys(content, values, { ...f.metadata,
    // A7 명시적 incomplete에서는 API에도 없는 저장 키를 지울 수 있어야 한다.
    ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } })).toEqual(["7|model.prompt", "7|model.first_frame", "7|removed", "99|gone"]);
});

it("주황 집계는 파일과 다른 비노출 수동값만 세며 사용자가 직접 바꾼 seed도 포함한다", () => {
  const content = JSON.stringify({ "1": { class_type: "Source", inputs: { seed: 7, gain: .5, text: "file" } },
    "2": { class_type: "LoadImage", inputs: { image: "file.png" } } });
  const graph = parseComfyWorkflow(content);
  const manual = { "1|seed": 7, "1|gain": .7, "1|text": "manual", "2|image": "other.png", gone: 3 };
  expect(comfyChangedKeys(graph, manual, ["1|text"])).toEqual(["1|gain"]);
  expect(comfyFileValues(graph)["1|gain"]).toBe(.5);
  expect(comfyChangedKeys(graph, { "1|seed": 8 })).toEqual(["1|seed"]);
});

it("칸 순서는 ComfyUI 처럼 연결 칸 먼저·노드 정의 순서·정의 밖은 파일 순서다(Jay 11-26)", () => {
  const graph = parseComfyWorkflow(JSON.stringify({ "0": { class_type: "Src", inputs: {} },
    "1": { class_type: "KSampler", inputs: { seed: 42, extra: 1, steps: 8, model: ["0", 0], positive: ["0", 0] } } }));
  const fields = (metadata: ComfyMetadata) => comfyDisplayOrder(graph, metadata).nodes.find((node) => node.id === "1")!.inputs.map((input) => input.field);
  expect(fields({})).toEqual(["model", "positive", "seed", "extra", "steps"]); // 정보 없음 = 연결 칸 먼저·파일 순서
  const meta = { KSampler: { input_types: { positive: "CONDITIONING", model: "MODEL", steps: "INT", seed: "INT" }, outputs: [], api_node: null } };
  expect(fields(meta)).toEqual(["positive", "model", "steps", "seed", "extra"]);
  expect(graph.nodes.find((node) => node.id === "1")!.inputs.map((input) => input.field)).toEqual(["seed", "extra", "steps", "model", "positive"]); // 원본은 그대로
});

it("선이 꽂힌 값 칸은 선 전용 칸 뒤, 늘어나는 칸은 묶음 이름 자리다 — ComfyUI 의 MiniMax 화면 순서(Jay 11-27)", () => {
  const src = ["0", 0];
  const graph = parseComfyWorkflow(JSON.stringify({ "0": { class_type: "Src", inputs: {} },
    "1": { class_type: "MiniMaxH3ReferenceToVid", inputs: { prompt: src, width: src, height: src, length: src, ref_image_size: "match",
      clip: src, vae: src, audio_vae: src, "ref_images.ref_image_0": src, "ref_images.ref_image_1": src } } }));
  const fields = (input_types: Record<string, string>) => comfyDisplayOrder(graph, { MiniMaxH3ReferenceToVid: { input_types, outputs: [], api_node: null } })
    .nodes.find((node) => node.id === "1")!.inputs.map((input) => input.field);
  const types = { clip: "CLIP", prompt: "STRING", width: "INT", height: "INT", length: "INT", vae: "VAE", audio_vae: "VAE",
    ref_images: "COMFY_AUTOGROW_V3", ref_image_size: "COMBO" };
  expect(fields(types)).toEqual(["clip", "vae", "audio_vae", "ref_images.ref_image_0", "ref_images.ref_image_1",
    "prompt", "width", "height", "length", "ref_image_size"]);
  const { ref_images, ...rest } = types; // 묶음을 vae 앞에 정의하면 늘어나는 칸도 그 자리로
  expect(fields({ clip: "CLIP", ref_images, ...rest })).toEqual(["clip", "ref_images.ref_image_0", "ref_images.ref_image_1", "vae", "audio_vae",
    "prompt", "width", "height", "length", "ref_image_size"]);
});

it("영상 노드의 미디어 칸은 백엔드처럼 글자 값인 첫 칸이다", () => {
  const graph = parseComfyWorkflow(JSON.stringify({ "0": { class_type: "Source", inputs: {} },
    "1": { class_type: "LoadVideo", inputs: { video: ["0", 0], file: "clip.mp4", path: "other.mp4" } } }));
  const node = graph.nodes.find((item) => item.id === "1")!;
  expect(["video", "file", "path"].filter((field) => comfyMediaInput(node, field))).toEqual(["file"]);
  // H3: 실행 슬롯은 첫 문자열 칸, 공개 가림은 모든 후보 칸(배선 보존).
  const safe = publicComfyConfig({ content: JSON.stringify({ "0": { class_type: "Source", inputs: {} },
    "1": { class_type: "LoadVideo", inputs: { video: ["0", 0], file: "clip.mp4", path: "other.mp4" } } }) });
  expect(JSON.parse(safe.content!)["1"].inputs).toEqual({ video: ["0", 0], file: "", path: "" });
});

const workflow = {
  "1": { class_type: "Source", _meta: { title: "그림" }, inputs: { seed: 7 } },
  "2": { class_type: "Sink", inputs: {
    image: ["1", 0], numericId: [1, 2], missing: ["9", 0], negative: ["1", -1],
    fraction: ["1", 0.5], stringSlot: ["1", "0"], extra: ["1", 0, 1], array: [1, 2, 3],
    object: { value: 2 }, null: null, boolean: true, booleanId: [true, 0], objectId: [{}, 0],
  } },
};

it("존재하는 노드와 정수 출력 번호만 연결로 읽고 나머지는 원래 값으로 남긴다", () => {
  const content = JSON.stringify(workflow);
  const graph = parseComfyWorkflow(content);
  expect(graph.drawable).toBe(true);
  expect(graph.links).toEqual([
    { from: "1", output: 0, to: "2", field: "image" },
    { from: "1", output: 2, to: "2", field: "numericId" },
  ]);
  expect(graph.nodes.map((node) => node.title)).toEqual(["그림", "Sink"]);
  expect(graph.nodes[1].inputs.find((input) => input.field === "object")?.value).toEqual({ value: 2 });
  expect(graph.nodes[1].inputs.find((input) => input.field === "array")?.link).toBeUndefined();
  expect(content).toBe(JSON.stringify(workflow));
});

it.each(["{", "null", "[]", "{}", '{"nodes":[]}', '{"1":{"inputs":{}}}', '{"1":{"class_type":42}}'])
("깨진 JSON과 UI 형식은 그릴 수 없음이다: %s", (content) => {
  expect(parseComfyWorkflow(content)).toEqual({ drawable: false, nodes: [], links: [] });
});

it("안전 정수 경계는 기존 모달과 같고 구조 값 안의 큰 정수도 잘못된 숫자로 표시하지 않는다", () => {
  const content = '{"1":{"class_type":"Seed","inputs":{"seed":9007199254740993,"safe":9007199254740991,"negative":-9007199254740993,"object":{"seed":9007199254740993}}}}';
  const inputs = parseComfyWorkflow(content).nodes[0].inputs;
  expect(comfyValueLabel(inputs[0].value)).toBe(COMFY_LARGE_INTEGER);
  expect(comfyValueLabel(inputs[1].value)).toBe("9007199254740991");
  expect(comfyValueLabel(inputs[2].value)).toBe(COMFY_LARGE_INTEGER);
  expect(comfyValueLabel(inputs[3].value)).toContain(COMFY_LARGE_INTEGER);
  expect(content).toContain("9007199254740993");
  expect(comfyValueLabel(JSON.parse("1e999"))).toBe("표시할 수 없는 숫자 — 워크플로 값 그대로");
});

it("프로토타입 이름인 class_type도 메타 없는 일반 노드로 읽는다", () => {
  const graph = parseComfyWorkflow('{"1":{"class_type":"constructor","inputs":{"value":1}}}');
  expect(layoutComfyWorkflow(comfyLayoutShape(graph, {}))).toHaveLength(1);
});

it("배치는 노드별 크기로 결정적이며 같은 열과 다른 열의 상자가 겹치지 않는다", () => {
  const graph = parseComfyWorkflow(JSON.stringify({ ...workflow, "3": { class_type: "Source", inputs: {} },
    "4": { class_type: "Sink", inputs: { image: ["3", 0], second: ["1", 0] } } }));
  const metadata: ComfyMetadata = { Source: { input_types: {}, api_node: null,
    outputs: Array.from({ length: 20 }, (_, index) => ({ index, name: null, type: "IMAGE" })) } };
  const shape = comfyLayoutShape(graph, metadata);
  expect(shape.nodes[1].y).toBeGreaterThan(shape.nodes[0].y + shape.nodes[0].h);
  const layout = layoutComfyWorkflow(shape);
  expect(layout).toEqual(layoutComfyWorkflow(comfyLayoutShape(graph, metadata)));
  for (const a of layout) for (const b of layout) {
    if (a.id === b.id) continue;
    expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
  }
  const changedValue = parseComfyWorkflow(JSON.stringify({ ...workflow, "1": { ...workflow["1"], inputs: { seed: 99 } },
    "3": { class_type: "Source", inputs: {} }, "4": { class_type: "Sink", inputs: { image: ["3", 0], second: ["1", 0] } } }));
  expect(comfyLayoutShape(changedValue, metadata)).toEqual(shape);
});

it("uses ComfyUI's default slot colors and gray for unknown or missing types", () => {
  expect(comfyTypeColor("CONDITIONING")).toBe("#FFA931");
  expect(comfyTypeColor("MODEL")).toBe("#B39DDB");
  expect(comfyTypeColor("STRING")).toBe("var(--muted)");
  expect(comfyTypeColor("constructor")).toBe("var(--muted)");
  expect(comfyTypeColor(null)).toBe("var(--muted)");
});

const layoutContent = JSON.stringify({ "1": { class_type: "A", inputs: { seed: 7 } }, "2": { class_type: "B", inputs: { link: ["1", 0] } },
  "10:1": { class_type: "Inner", inputs: {} } });
const uiNode = (id: number | string, type = "A", extra = {}) => ({ id, type, pos: [100, 200], size: [320, 100], flags: {}, ...extra });
const validLayout = () => ({ v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(layoutContent), nodes: { "1": { x: 1, y: 2 } } });

it("배치 검사는 알려진 칸만 복사하고 contentKey가 다르면 원본을 지우지 않고 무시한다", () => {
  const raw = { ...validLayout(), unknown: "gone", nodes: { "1": { x: -1e6, y: 1e6, w: 20, h: 20000, collapsed: true, unknown: 1 } },
    groups: [{ title: "그룹", x: 0, y: -30, w: 300, h: 300, color: "#123", unknown: true }] };
  const clean = cleanComfyInsideLayout(raw)!;
  expect(clean).toEqual({ ...validLayout(), nodes: { "1": { x: -1e6, y: 1e6, w: 20, h: 20000, collapsed: true } },
    groups: [{ title: "그룹", x: 0, y: -30, w: 300, h: 300, color: "#123" }] });
  expect(comfySavedLayout(raw, "other")).toBeUndefined();
  expect(raw.unknown).toBe("gone");
  expect(comfyPositionedNodes([{ id: "1", x: 0, y: 0, w: 300, h: 100 }], clean)[0]).toMatchObject({ w: 300, h: 20000, collapsed: true });
});

it.each([
  { v: 2 }, { source: "other" }, { contentKey: "x".repeat(65) }, { nodes: [] },
  { nodes: { "1": { x: Infinity, y: 0 } } }, { nodes: { "1": { x: 1e6 + 1, y: 0 } } },
  { nodes: { "1": { x: 0, y: 0, w: 19 } } }, { nodes: { "1": { x: 0, y: 0, h: 20001 } } },
  { nodes: { "1": { x: 0, y: 0, collapsed: false } } }, { nodes: { ["x".repeat(65)]: { x: 0, y: 0 } } },
  { nodes: Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [String(i), { x: 0, y: 0 }])) },
  { groups: Array.from({ length: 501 }, () => ({ title: "g", x: 0, y: 0, w: 30, h: 30 })) },
  { groups: [{ title: "x".repeat(201), x: 0, y: 0, w: 30, h: 30 }] },
  { groups: [{ title: "g", x: NaN, y: 0, w: 30, h: 30 }] },
  { groups: [{ title: "g", x: 0, y: 0, w: 30, h: 30, color: "x".repeat(33) }] },
])("손상 배치는 통째로 거절한다: %j", (invalid) => {
  expect(cleanComfyInsideLayout({ ...validLayout(), ...invalid })).toBeUndefined();
});

it("ComfyUI 짝은 최상위 id+종류이며 50%는 허용하고 접힘·제목·그룹·오른쪽 열을 보존한다", () => {
  const imported = importComfyUILayout({ nodes: [uiNode(1, "A", { flags: { collapsed: true } }), uiNode(2, "Wrong"),
    uiNode(10, "Inner"), uiNode(40, "Note"), uiNode(41, "MarkdownNote"), uiNode(42, "A", { mode: 2 }),
    uiNode(43, "B", { mode: 4 }), uiNode(44, "Reroute")],
    groups: [{ title: "group", color: "#123", bounding: [10, 20, 500, 400] }], definitions: { subgraphs: [{ nodes: [uiNode(1, "Inner")] }] } }, layoutContent);
  expect(imported.layout?.nodes["1"]).toEqual({ x: 100, y: 170, w: 320, h: 130, collapsed: true });
  expect(imported.layout?.nodes["2"].x).toBe(480);
  expect(imported.layout?.nodes["10:1"].x).toBe(480);
  expect(imported.layout!.nodes["10:1"].y).toBeGreaterThan(imported.layout!.nodes["2"].y);
  expect(imported.layout?.groups?.[0]).toEqual({ title: "group", color: "#123", x: 10, y: 20, w: 500, h: 400 });
  expect(imported.message).toContain("메모 2개·꺼 둔 노드 2개");
  expect(imported.message).toContain("서브그래프라 v1 미지원 1개");
  expect(imported.message).toContain("짝 없는 노드 1개");
});

it("50% 미만·최상위 없음·중복 id·잘못된 좌표는 저장하지 않는다", () => {
  expect(importComfyUILayout({ nodes: [uiNode(1, "Wrong")] }, layoutContent).message).toContain("맞는 노드 0/2");
  const three = JSON.stringify({ "1": { class_type: "A" }, "2": { class_type: "B" }, "3": { class_type: "C" } });
  expect(importComfyUILayout({ nodes: [uiNode(1)] }, three).layout).toBeUndefined();
  expect(importComfyUILayout({ nodes: [uiNode(1)] }, '{"10:1":{"class_type":"A"}}').message).toContain("최상위 API 노드가 없습니다");
  expect(importComfyUILayout({ nodes: [uiNode(1), uiNode("1")] }, layoutContent).message).toContain("번호가 겹치는");
  expect(importComfyUILayout({ nodes: [uiNode(1, "A", { pos: [NaN, 0] })] }, layoutContent).layout).toBeUndefined();
  expect(importComfyUILayout({ nodes: [uiNode(1)] }, "").message).toContain("API 파일을 먼저");
  expect(importComfyUILayout({ nodes: [uiNode(1, "A", { mode: 4 })] }, layoutContent).layout).toBeUndefined();
});

it("가져오기 알림은 0개인 항목을 적지 않는다(Claude 화면 확인 11-26)", () => {
  const imported = importComfyUILayout({ nodes: [uiNode(1, "A"), uiNode(2, "B")] }, JSON.stringify({ "1": { class_type: "A" }, "2": { class_type: "B" } }));
  expect(imported.layout).toBeDefined();
  expect(imported.message).toBe("노드 2개 자리를 가져왔습니다");
});

it("ComfyUI 모양은 제목 30·소켓 20·값 22와 긴 글 최소 높이를 쓴다", () => {
  expect([COMFY_HEADER_HEIGHT, COMFY_ROW_HEIGHT, COMFY_VALUE_HEIGHT]).toEqual([30, 20, 22]);
  const short = parseComfyWorkflow('{"1":{"class_type":"A","inputs":{"value":7}}}');
  expect(comfyLayoutShape(short, {}).nodes[0].h).toBe(30 + 28 + 10);
  const long = parseComfyWorkflow(JSON.stringify({ "1": { class_type: "A", inputs: { text: "x".repeat(100) } } }));
  expect(comfyLayoutShape(long, {}).nodes[0].h).toBe(30 + 106 + 10);
});

it("resolves_only_selected_option_and_preserves_template_order", () => {
  const { content, metadata } = dynamicFixture();
  const raw = JSON.parse(content);
  raw["7"].inputs["model.reference_images.image_1"] = ["1", 0];
  raw["7"].inputs["model.reference_images.image_3"] = null;
  const original = parseComfyWorkflow(JSON.stringify(raw));
  const graph = comfyActiveGraph(original, metadata);
  const inputs = graph.nodes[0].inputs;
  expect(inputs.filter(input => input.group === "model.reference_images").map(input => input.field)).toEqual(["model.reference_images.image_1", "model.reference_images.image_3"]);
  expect(inputs.find(input => input.field === "model.reference_assets.asset_1")).toMatchObject({ missing: true, injectable: false });
  const switched = comfyActiveGraph(original, metadata, { "7|model": "other" });
  expect(switched.nodes[0].inputs.map(input => input.field)).toEqual(["model", "model.first_frame"]);
  expect(switched.nodes[0].inputs.find(input => input.field === "model.first_frame")).toMatchObject({ missing: true, socket: true, injectable: true });
  expect(resolveComfyInputs(metadata.ByteDance2ReferenceNodeV2, { model: ["1", 0] }).error).toContain("모델 선택값");
  expect(original.nodes[0].inputs).toHaveLength(4);
  const empty = comfyActiveGraph(parseComfyWorkflow(content), metadata);
  expect(empty.nodes[0].inputs.filter(comfyIsSocket)).toHaveLength(4);
  expect(comfyLayoutShape(empty, metadata).nodes[0].h).toBeGreaterThan(comfyLayoutShape(parseComfyWorkflow(content), metadata).nodes[0].h);
});


it("metadata_scope_rejects_other_connections_and_invalidates_settings_epoch", () => {
  const { content, metadata } = dynamicFixture();
  const scope = comfyMetadataScope();
  expect(comfyMetadataFor(content)).toBe(metadata);
  const previous = getConnectionKey();
  setConnectionKey("other-connection");
  expect(comfyMetadataFor(content)).toBeUndefined();
  setConnectionKey(previous);
  cacheComfyMetadata(content, metadata);
  invalidateComfyMetadata();
  expect(comfyMetadataScope()).not.toBe(scope);
  expect(comfyMetadataFor(content)).toBeUndefined();
});

it("prompt_roles_follow_active_STRING_definitions_including_new_option_fields", () => {
  const { content, metadata, card } = dynamicFixture();
  card.comfyCfg!.inputRoles = { "7|model.prompt": "prompt", "7|model": "prompt" };
  expect([...comfyPromptKeys(card.comfyCfg)]).toEqual(["7|model.prompt"]);
  card.comfyCfg!.paramValues = { "7|model": "other" };
  expect([...comfyPromptKeys(card.comfyCfg)]).toEqual([]);
  cacheComfyMetadata(content, { ...metadata, ByteDance2ReferenceNodeV2: { ...metadata.ByteDance2ReferenceNodeV2, incomplete: true } });
  expect([...comfyPromptKeys(card.comfyCfg)]).toEqual([]);
  expect(card.comfyCfg!.inputRoles["7|model.prompt"]).toBe("prompt");
});

it("dynamic_capability_tracks_nested_selectors_but_not_existing_dot_scalar_edits", () => {
  const { card, metadata } = dynamicFixture();
  const definition = metadata.ByteDance2ReferenceNodeV2.input_definitions![0];
  definition.options![0].inputs.push({ field: "mode", type: "COMFY_DYNAMICCOMBO_V3", widget: true, required: false, forceInput: false,
    options: [{ key: "A", inputs: [] }, { key: "B", inputs: [] }] });
  const raw = JSON.parse(card.comfyCfg!.content!); raw["7"].inputs["model.mode"] = "A";
  const content = JSON.stringify(raw); cacheComfyMetadata(content, metadata);
  expect(comfyNeedsDynamicInputs(content, { "7|model.prompt": "edited" }, [])).toBe(false);
  expect(comfyNeedsDynamicInputs(content, { "7|model.mode": "B" }, [])).toBe(true);
});

it("STRING_upload_fields_are_never_Prompt_destinations", () => {
  const f = dynamicFixture();
  f.metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs[0].upload = true;
  f.card.comfyCfg!.inputRoles = { "7|model.prompt": "prompt" };
  expect([...comfyPromptKeys(f.card.comfyCfg)]).toEqual([]);
});

it.each(["duplicate", "bad-id", "kind", "coordinate", "limit", "missing-owner", "unknown-owner", "wrong-kind", "role", "version"])("v3 손상 %s 원문은 보존하고 별도 검사로 거절한다", damage => {
  const f = v3Fixture(), cfg = f.card.comfyCfg!;
  if (damage === "duplicate") cfg.inputNodes!.push({ ...cfg.inputNodes![0] });
  if (damage === "bad-id") cfg.inputNodes![0].id = "bad|id";
  if (damage === "kind") (cfg.inputNodes![0] as { kind: string }).kind = "unknown";
  if (damage === "coordinate") cfg.inputNodes![0].x = Infinity;
  if (damage === "limit") cfg.inputNodes = Array.from({ length: 33 }, (_, index) => ({ id: `r${index}`, kind: "ref", x: 0, y: 0 }));
  if (damage === "missing-owner") delete cfg.inputNodeOf!["7|model.reference_images"];
  if (damage === "unknown-owner") cfg.inputNodeOf!["7|model.reference_images"] = "absent";
  if (damage === "wrong-kind") cfg.inputNodeOf!["7|model.reference_images"] = "t1";
  if (damage === "role") (cfg.inputRoles as Record<string, string>)["7|model.prompt"] = "damaged";
  if (damage === "version") cfg.inputBindingVersion = 2;
  const before = structuredClone(cfg);
  const scene = { id: "raw-v3", name: "raw", created_at: 0, cards: [f.card], edges: f.edges };
  expect(cleanSceneComfyBindings(scene).cards[0].comfyCfg).toEqual(before);
  expect(comfyInputNodesError(cfg)).toContain("손상");
});

it("v3 불필요 소속 항목도 원문에 남기고 v2 Prompt 순서마다 Text를 파생한다", () => {
  const f = v3Fixture(); f.card.comfyCfg!.inputNodeOf!["99|unused"] = "r1";
  const scene = { id: "raw-v3", name: "raw", created_at: 0, cards: [f.card], edges: f.edges };
  expect(cleanSceneComfyBindings(scene).cards[0].comfyCfg).toEqual(f.card.comfyCfg);
  const cfg = { ...f.card.comfyCfg, inputBindingVersion: 2, inputNodes: undefined, inputNodeOf: undefined };
  expect(comfyDisplayInputNodes(cfg).map(node => [node.id, node.kind])).toEqual([["$ref", "ref"], ["$text", "text"], ["$text2", "text"]]);
  expect(cfg.inputNodes).toBeUndefined();
});

it("rename r1 reads trim and 20 code points, ignores malformed labels without mutating identity", async () => {
  const { comfyInputNodeName, comfyInputNodeIdentity, comfyInputNodesError } = await import("../src/lib/comfyWorkflow");
  const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const cfg = namedV3Fixture().card.comfyCfg!, before = comfyInputNodeIdentity(cfg);
  for (const label of [undefined, "", "  ", 123, {}, "x".repeat(21)]) {
    const node = { ...cfg.inputNodes![0], label } as unknown as NonNullable<typeof cfg.inputNodes>[number], raw = JSON.stringify(label);
    expect(comfyInputNodeName(node, 1)).toBe("Ref 2"); expect(JSON.stringify(label)).toBe(raw);
    expect(comfyInputNodesError({ ...cfg, inputNodes: [node, ...cfg.inputNodes!.slice(1)] })).toBeUndefined();
  }
  expect(comfyInputNodeName({ kind: "text", label: "  " + "😀".repeat(20) + "  " }, 2)).toBe("😀".repeat(20));
  expect(comfyInputNodeName({ kind: "text", label: "  같은 이름  " }, 2)).toBe("같은 이름");
  cfg.inputNodes = cfg.inputNodes!.map(node => ({ ...node, label: "다른 이름" })); expect(comfyInputNodeIdentity(cfg)).toEqual(before);
});

it("rename review 12 one label predicate handles valid and malformed names", async () => {
  const { comfyInputNodeNamed } = await import("../src/lib/comfyWorkflow");
  for (const label of [undefined, null, 42, "", "  ", "x".repeat(21)]) expect(comfyInputNodeNamed({ label } as { label?: string })).toBe(false);
  for (const label of ["Ref 1", "  이름  ", "😀".repeat(20)]) expect(comfyInputNodeNamed({ label })).toBe(true);
});

it.each([0, 9, 10, 13, 0x7f, 0x85, 0x61c, 0x200b, 0x200c, 0x200e, 0x200f, 0x2028, 0x2029,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xad, 0xfeff, 0xe0067,
  0x115f, 0x1160, 0x3164, 0xffa0, 0x2800])(
  "label-chars: U+%i is rejected before trimming and stored labels fall back without changing identity", async point => {
    const { comfyInputNameHasInvalidChars, comfyInputNodeNamed, comfyInputNodeName, comfyInputNodeIdentity } = await import("../src/lib/comfyWorkflow");
    const label = String.fromCodePoint(point) + "이름", node = { id: "r", kind: "ref" as const, x: 1, y: 2, label }, cfg = { inputNodes: [node], inputNodeOf: { "1|image": "r" } };
    const before = structuredClone(cfg), identity = comfyInputNodeIdentity(cfg);
    expect(comfyInputNameHasInvalidChars(label)).toBe(true); expect(comfyInputNameHasInvalidChars(label)).toBe(true);
    expect(comfyInputNodeNamed(node)).toBe(false); expect(comfyInputNodeName(node, 0)).toBe("Ref 1");
    expect(cfg).toEqual(before); expect(comfyInputNodeIdentity(cfg)).toEqual(identity);
  });

it.each(["  한글 이름  ", "가운데 공백", "👩‍👩‍👧‍👦", "😀".repeat(20)])("label-chars: normal name %s remains usable", async label => {
  const { comfyInputNameHasInvalidChars, comfyInputNodeNamed, comfyInputNodeName } = await import("../src/lib/comfyWorkflow");
  expect(comfyInputNameHasInvalidChars(label)).toBe(false); expect(comfyInputNodeNamed({ label })).toBe(true);
  expect(comfyInputNodeName({ kind: "text", label }, 0)).toBe(label.trim());
});

it("gap plan: definition identity ignores wiring and titles but detects active options and group schema changes", async () => {
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyGroupDefinition, editWorkflowNumbers } = await import("../src/lib/comfyWorkflow");
  const f = cutFixture(), key = "7|model.reference_images", cfg = f.card.comfyCfg!;
  const before = comfyGroupDefinition(cfg, key)!.definitionKey;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { copy["7"]._meta = { title: "other title" }; delete copy["7"].inputs["model.reference_images.image_1"]; });
  expect(comfyGroupDefinition(cfg, key, f.metadata)!.definitionKey).toBe(before);
  const metadata = structuredClone(f.metadata);
  const grow = metadata.ByteDance2ReferenceNodeV2.input_definitions![0].options![0].inputs.find(input => input.field === "reference_images")!.autogrow!;
  grow.names.reverse(); expect(comfyGroupDefinition(cfg, key, metadata)!.definitionKey).not.toBe(before);
  cfg.paramValues = { "7|model": "other" }; expect(comfyGroupDefinition(cfg, key, f.metadata)).toBeUndefined();
});

it.each([undefined, 1, 2, 3, 4, 5])("gap plan: version %s cannot silently accept a missing or mixed plan", async version => {
  const { comfyInputNodesError } = await import("../src/lib/comfyWorkflow");
  const base = { inputBindingVersion: version, inputNodes: [], inputNodeOf: {}, inputRoles: {} };
  const plan = { "7|images": { fields: ["images.image_1"], required: [], end: 1, definitionKey: "0".repeat(64) } };
  expect(!!comfyInputNodesError({ ...base, inputGroupPlan: plan })).toBe(version !== 4);
  if (version === 4) expect(comfyInputNodesError(base)).toBeTruthy();
});
