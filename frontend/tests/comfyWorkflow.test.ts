import { expect, it } from "vitest";
import {
  COMFY_LARGE_INTEGER, comfyChangedKeys, comfyDisplayOrder, comfyFileValues, comfyLayoutShape, comfyMediaInput, comfyTypeColor, comfyValueLabel, layoutComfyWorkflow, parseComfyWorkflow,
  type ComfyMetadata,
} from "../src/lib/comfyWorkflow";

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

it("영상 노드의 미디어 칸은 백엔드처럼 글자 값인 첫 칸이다", () => {
  const graph = parseComfyWorkflow(JSON.stringify({ "0": { class_type: "Source", inputs: {} },
    "1": { class_type: "LoadVideo", inputs: { video: ["0", 0], file: "clip.mp4", path: "other.mp4" } } }));
  const node = graph.nodes.find((item) => item.id === "1")!;
  expect(["video", "file", "path"].filter((field) => comfyMediaInput(node, field))).toEqual(["file"]);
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
