import { cacheComfyMetadata, invalidateComfyMetadata, type ComfyInputDefinition, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";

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
