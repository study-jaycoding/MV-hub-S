import { cacheComfyMetadata, invalidateComfyMetadata, type ComfyInputDefinition, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";

/** 두 Ref가 같은 종류의 칸을 가져야 종류별 배정 회귀를 가려낼 수 있다. */
export function v3ImageRefsFixture() {
  const content = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "first.png" } },
    "2": { class_type: "LoadImage", inputs: { image: "second.png" } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: "file text" } },
  });
  const metadata: ComfyMetadata = {
    LoadImage: { input_types: { image: "COMBO" }, outputs: [], api_node: false,
      input_definitions: [{ field: "image", type: "COMBO", required: true, widget: true, forceInput: false, upload: true }] },
    CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false,
      input_definitions: [{ field: "text", type: "STRING", required: true, widget: true, forceInput: false }] },
  };
  const card: SceneCard = { id: "c", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 3,
    inputNodes: [{ id: "r1", kind: "ref", x: -300, y: 0 }, { id: "r2", kind: "ref", x: -300, y: 112 }, { id: "t1", kind: "text", x: -300, y: 224 }],
    inputRoles: { "1|image": "multimodal", "2|image": "multimodal", "3|text": "prompt" },
    inputNodeOf: { "1|image": "r1", "2|image": "r2", "3|text": "t1" },
    params: [{ key: "3|text", label: "text", type: "text", inputType: "STRING" }], paramValues: {} } };
  const ref: SceneCard = { id: "picture", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/ref2.png" }] };
  const edges: SceneEdge[] = [{ id: "e", from: ref.id, to: card.id, comfyInput: "$ref|r2" }];
  cacheComfyMetadata(content, metadata);
  return { content, metadata, card, ref, cards: [card, ref], edges };
}

export function cutFixture() {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  raw["1"] = { class_type: "LoadImage", inputs: { image: "old.png" } };
  raw["2"] = { class_type: "TextSource", inputs: { text: "old" } };
  raw["7"].inputs["model.reference_images.image_1"] = ["1", 0];
  raw["7"].inputs["model.reference_images.image_2"] = ["1", 0];
  raw["7"].inputs["model.prompt"] = ["2", 0];
  const content = JSON.stringify(raw);
  cacheComfyMetadata(content, f.metadata);
  return { ...f, content, card: { ...f.card, comfyCfg: { ...f.card.comfyCfg!, content } } };
}

export function dynamicFixture() {
  invalidateComfyMetadata();
  const grow = (field: string, type: string, names: string[]): ComfyInputDefinition => ({ field, type: "COMFY_AUTOGROW_V3", required: true, forceInput: false, widget: false,
    autogrow: { names, type, min: 0, template_required: true, injectable: type !== "STRING" } });
  const metadata: ComfyMetadata = { ByteDance2ReferenceNodeV2: { input_types: { model: "COMFY_DYNAMICCOMBO_V3", "model.prompt": "STRING" }, outputs: [], api_node: true, incomplete: false,
    input_definitions: [{ field: "model", type: "COMFY_DYNAMICCOMBO_V3", required: true, forceInput: false, widget: true, options: [
      { key: "Seedance 2.0", inputs: [
        { field: "prompt", type: "STRING", required: true, widget: true, forceInput: false },
        grow("reference_images", "IMAGE", ["image_1", "image_2", "image_3"]),
        grow("reference_videos", "VIDEO", ["video_1"]), grow("reference_audios", "AUDIO", ["audio_1"]),
        grow("reference_assets", "STRING", ["asset_1"]),
      ] },
      { key: "other", inputs: [{ field: "first_frame", type: "IMAGE", required: false, widget: false, forceInput: false }] },
    ] }] },
    LoadImage: { input_types: { image: "COMBO" }, outputs: [{ index: 0, name: "IMAGE", type: "IMAGE" }], api_node: false, input_definitions: [] } };
  const content = JSON.stringify({ "7": { class_type: "ByteDance2ReferenceNodeV2", inputs: { model: "Seedance 2.0", "model.prompt": "file" } } });
  const card: SceneCard = { id: "dynamic", kind: "comfy", x: 100, y: 0, comfyCfg: { content, inputBindingVersion: 2, inputRoles: { "7|model.reference_images": "multimodal" }, paramExposed: [], paramValues: {} } };
  const ref: SceneCard = { id: "dynamic-ref", kind: "reference", x: 0, y: 0,
    refs: [{ type: "image", file_path: "/media/first.png" }, { type: "image", file_path: "/media/second.png" }] };
  const edges: SceneEdge[] = [{ id: "dynamic-edge", from: ref.id, to: card.id }];
  cacheComfyMetadata(content, metadata);
  return { metadata, content, card, ref, edges };
}

/** v3는 기존 fixture 내보내기를 바꾸지 않고 별도로 만든다. */
export function v3Fixture() {
  const f = dynamicFixture(), raw = JSON.parse(f.content);
  raw["8"] = { class_type: "CLIPTextEncode", inputs: { text: "second file" } };
  const content = JSON.stringify(raw);
  const metadata: ComfyMetadata = { ...f.metadata, CLIPTextEncode: { input_types: { text: "STRING" }, api_node: false, outputs: [],
    input_definitions: [{ field: "text", type: "STRING", required: true, widget: true, forceInput: false }] } };
  const card: SceneCard = { ...f.card, comfyCfg: { ...f.card.comfyCfg, content, inputBindingVersion: 3,
    inputNodes: [{ id: "r1", kind: "ref", x: -300, y: 0 }, { id: "r2", kind: "ref", x: -300, y: 112 },
      { id: "t1", kind: "text", x: -300, y: 224 }, { id: "t2", kind: "text", x: -300, y: 336 }],
    inputRoles: { "7|model.reference_images": "multimodal", "7|model.reference_videos": "multimodal", "7|model.prompt": "prompt", "8|text": "prompt" },
    inputNodeOf: { "7|model.reference_images": "r1", "7|model.reference_videos": "r2", "7|model.prompt": "t1", "8|text": "t2" },
  } };
  const video: SceneCard = { id: "video", kind: "reference", x: 0, y: 100, refs: [{ type: "video", file_path: "/media/movie.mp4" }] };
  const text1: SceneCard = { id: "text1", kind: "text", x: 0, y: 200, text: "first linked" };
  const text2: SceneCard = { id: "text2", kind: "text", x: 0, y: 300, text: "second linked" };
  const edges: SceneEdge[] = [{ id: "ref1", from: f.ref.id, to: card.id, comfyInput: "$ref|r1" },
    { id: "ref2", from: video.id, to: card.id, comfyInput: "$ref|r2" },
    { id: "text1", from: text1.id, to: card.id, comfyInput: "$text|t1" }, { id: "text2", from: text2.id, to: card.id, comfyInput: "$text|t2" }];
  cacheComfyMetadata(content, metadata);
  return { ...f, content, metadata, card, video, text1, text2, edges, cards: [card, f.ref, video, text1, text2] };
}

/** 이름 회귀 전용: 묶음 Ref·여러 칸 Text·같은 이름·기본 이름을 함께 둔다. */
export function namedV3Fixture() {
  const f = v3Fixture(), raw = JSON.parse(f.content);
  raw["9"] = { class_type: "CLIPTextEncode", inputs: { text: "third file" } };
  const content = JSON.stringify(raw), cfg = f.card.comfyCfg!;
  const card: SceneCard = { ...f.card, comfyCfg: { ...cfg, content,
    inputNodes: cfg.inputNodes!.map(node => node.id === "r1" || node.id === "t1" ? { ...node, label: "같은 이름" }
      : node.id === "t2" ? { ...node, label: "😀".repeat(20) } : { ...node }),
    inputRoles: { ...cfg.inputRoles, "9|text": "prompt" },
    inputNodeOf: { ...cfg.inputNodeOf, "8|text": "t1", "9|text": "t2" },
  } };
  cacheComfyMetadata(content, f.metadata);
  return { ...f, content, card, cards: f.cards.map(item => item === f.card ? card : item) };
}
