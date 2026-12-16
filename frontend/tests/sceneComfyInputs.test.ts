import { cutFixture, dynamicFixture, v3Fixture, v3ImageRefsFixture } from "./comfyDynamicFixture";
import { cacheComfyMetadata, comfyGroupDefinition, comfyGroupPlanError, editWorkflowNumbers, invalidateComfyMetadata, publicComfyConfig, type ComfyInputDefinition } from "../src/lib/comfyWorkflow";
// sceneComfyInputs 순수 이동 계약 — 세부 그래프 로직은 sceneEdges.test 가 커버, 여기선 경계·위임 계약만.
import { describe, it, expect } from "vitest";
import {
  driveTextParams,
  gatherComfyMedia,
  hasTextConnection,
  prepareSceneComfyInputs,
  samePreparedSceneComfyInputs,
  comfySceneFingerprints,
  comfyMediaAssignment,
} from "../src/lib/sceneComfyInputs";
import type { SceneCard, Scene } from "../src/lib/scenes";
import type { Generation } from "../src/types";
import { comfyInputPromptTextOf } from "../src/lib/sceneEdges";

it("gap plan: no-plan fingerprints retain the exact 28be1ac4 bytes", () => {
  const scene: Scene = { id: "fixed", name: "fixed", created_at: 1, edges: [], cards: [{ id: "c", kind: "comfy", x: 0, y: 0,
    comfyCfg: { name: "fixed", content: '{"1":{"class_type":"LoadImage","inputs":{"image":"file.png"}}}', inputBindingVersion: 3,
      inputNodes: [{ id: "r", kind: "ref", x: 0, y: 0 }], inputNodeOf: { "1|image": "r" }, inputRoles: { "1|image": "multimodal" }, paramValues: {}, paramExposed: [] } }] };
  // Captured from git show 28be1ac4:frontend/src/lib/sceneComfyInputs.ts.
  expect(comfySceneFingerprints(scene, "c")).toEqual({
    configFp: "966f1c8b3098d66b57c44ad51463ea12244dd75cb0f54bed75bca0c041ecc373",
    inputFp: "655f1e180291392f55b9c140f340d12777f160007a18d541beae27b5de0e2b8e" });
});

it("gap plan: required gaps, active links and cut precedence share the same physical slots", () => {
  const f = cutFixture(), key = "7|model.reference_images", cfg = f.card.comfyCfg!;
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: 0, y: 0 }];
  cfg.inputRoles = { [key]: "multimodal" }; cfg.inputNodeOf = { [key]: "r" };
  const definitionKey = comfyGroupDefinition(cfg, key, f.metadata)!.definitionKey;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { delete copy["7"].inputs["model.reference_images.image_1"]; });
  cfg.cutLinks = undefined;
  cfg.inputGroupPlan = { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"], required: ["model.reference_images.image_1"], end: 1, definitionKey } };
  cacheComfyMetadata(cfg.content!, f.metadata);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card], [], {}, {})).toThrow("값 입력 필요: 7|model.reference_images.image_1 — Ref를 연결하세요");
  const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "/media/ref.png" }] };
  const edges = [{ id: "e", from: "r", to: f.card.id, comfyInput: "$ref|r", role: "ref" as const }];
  const prepare = () => prepareSceneComfyInputs(f.card.id, {}, [f.card, ref], edges, {}, {});
  expect(prepare().media[0].target).toEqual({ node_id: "7", field: "model.reference_images.image_1" });
  cfg.cutLinks = ["7|model.reference_images.image_2"];
  ref.refs!.push({ type: "image", file_path: "/media/second.png" });
  expect(prepare().media.map(item => item.target?.field)).toEqual(["model.reference_images.image_2", "model.reference_images.image_1"]);
  cfg.cutLinks = undefined;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { copy["7"].inputs["model.reference_images.image_1"] = ["1", 0]; });
  cacheComfyMetadata(cfg.content!, f.metadata); ref.refs = ref.refs!.slice(0, 1);
  expect(prepare().media[0].target?.field).toBe("model.reference_images.image_3");
  cfg.inputGroupPlan[key].definitionKey = "0".repeat(64);
  expect(() => prepare()).toThrow("API");
  expect(comfyGroupPlanError(cfg)).toContain("Ref");
});

it("B review 2a·2c 같은 종류의 Ref도 자기 칸에만 배정하고 선 없는 Text는 파일 값을 유지한다", () => {
  const f = v3ImageRefsFixture();
  const assigned = comfyMediaAssignment(f.card.id, f.cards, f.edges, {});
  expect(assigned.media).toMatchObject([{ url: "/media/ref2.png", target: { node_id: "2", field: "image" } }]);
  expect(assigned.rows.find(row => row.key === "1|image")).toMatchObject({ mode: "파일 그대로", item: undefined });
  const prepared = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {});
  expect(prepared.media).toEqual(assigned.media);
  expect(prepared.drivenParamValues["3|text"]).toBe("file text");
  expect(f.card.comfyCfg!.paramValues).toEqual({});
});

it("B review 2b 영상 Ref에 이은 그림은 남으며 다른 Ref의 그림 칸으로 새지 않는다", () => {
  const f = v3Fixture();
  const edges = [{ ...f.edges[0], comfyInput: "$ref|r2" }];
  const assigned = comfyMediaAssignment(f.card.id, f.cards, edges, {});
  expect(assigned.media).toEqual([]);
  expect(assigned.extras).toHaveLength(f.ref.refs!.length);
  expect(assigned.rows.filter(row => row.type === "image").every(row => row.mode === "파일 그대로" && !row.item)).toBe(true);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, f.cards, edges, {}, {})).toThrow(/Ref 2/);
});

it('H5 unconnected hidden public input is checked before stale roles, while manual replacement reaches ordinary validation', () => {
  const cfg = publicComfyConfig({ content: '{"1":{"class_type":"LoadImage","inputs":{"image":"private.png"}}}', inputBindingVersion: 2,
    inputRoles: { '9|missing': 'multimodal' } });
  const card: SceneCard = { id: 'c', kind: 'comfy', x: 0, y: 0, comfyCfg: cfg };
  expect(() => prepareSceneComfyInputs('c', {}, [card], [], {}, {})).toThrow('그대로 다시 실행할 수 없는 입력 있음');
  cfg.content = cfg.content!.replace('"image":""', '"image":"replacement.png"');
  expect(() => prepareSceneComfyInputs('c', {}, [card], [], {}, {})).toThrow('저장된 역할');
  cfg.content = cfg.content.replace('replacement.png', '');
  const ref: SceneCard = { id: 'ref', kind: 'reference', x: 0, y: 0, refs: [{ type: 'image', file_path: '/media/new.png' }] };
  expect(() => prepareSceneComfyInputs('c', {}, [card, ref], [{ id: 'e', from: 'ref', to: 'c' }], {}, {})).toThrow('저장된 역할');
});

it.each([100, 101, "control"])("set_tag_snapshots_preserve_invalid_edits_for_current_input_comparison (%s)", count => {
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 300, y: 0,
    comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    ...Array.from({ length: 4 }, (_, group): SceneCard => ({ id: `s${group}`, kind: "set", x: 0, y: group * 100,
      setCfg: { tagsText: count === "control" ? "bad\u0001tag" : Array.from({ length: group === 3 ? count - 96 : 32 }, (_, index) => `tag-${group * 32 + index}`).join(",") } }))];
  const edges = cards.slice(1).map(source => ({ id: source.id, from: source.id, to: "c", role: "set" as const }));
  const prepare = () => prepareSceneComfyInputs("c", {}, cards, edges, {}, {});
  // A10 검사는 제출 전에만 한다. 입력 재확인은 잘못된 태그도 보존해 지문 차이로 판정한다.
  const prepared = prepare();
  expect(prepared.destination?.tags).toHaveLength(typeof count === "number" ? count : 1);
  if (count === "control") expect(prepared.destination?.tags).toEqual(["bad\u0001tag"]);
  cards[1].setCfg!.tagsText = "changed";
  expect(prepare().inputFingerprint).not.toBe(prepared.inputFingerprint);
});

it("set_destination_is_frozen_and_fingerprinted", () => {
  const cards: SceneCard[] = [{ id: "c", kind: "comfy", x: 300, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
    { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "A, a, B", folder: { projectId: "p", path: " shots\\one// ", projectName: "P" } } }];
  const edges = [{ id: "e", from: "s", to: "c", role: "set" as const }];
  const first = prepareSceneComfyInputs("c", {}, cards, edges, {}, {});
  expect(first.destination).toEqual({ project_id: "p", folder_path: "shots/one", tags: ["A", "B"] });
  cards[1].setCfg!.tagsText = "changed";
  const second = prepareSceneComfyInputs("c", {}, cards, edges, {}, {});
  expect(second.inputFingerprint).not.toBe(first.inputFingerprint);
  expect(first.destination?.tags).toEqual(["A", "B"]);
  const scene = { id: "s", name: "s", cards, edges } as Scene;
  const fp = comfySceneFingerprints(scene, "c");
  cards[1].setCfg!.tagsText = "again";
  expect(comfySceneFingerprints(scene, "c")?.inputFp).not.toBe(fp?.inputFp);
  cards[1].setCfg!.tagsText = "A, a, B";
  cards.push({ id: "last-folder", kind: "set", x: 0, y: 30, setCfg: { tagsText: "b, C", folder: { projectId: "last", path: "last" } } },
    { id: "tags-only", kind: "set", x: 0, y: 40, setCfg: { tagsText: "c, D" } });
  edges.push({ id: "e2", from: "last-folder", to: "c", role: "set" }, { id: "e3", from: "tags-only", to: "c", role: "set" });
  expect(() => prepareSceneComfyInputs("c", {}, cards, edges, {}, {})).toThrow("라이브러리 폴더는 한 곳만");
  cards[2].setCfg!.folder = { projectId: "p", path: "shots/one" };
  expect(prepareSceneComfyInputs("c", {}, cards, edges, {}, {}).destination).toEqual({ project_id: "p", folder_path: "shots/one", tags: ["A", "B", "C", "D"] });
});

it("2D fills cut physical group holes before append and blocks missing cut STRING/media values", () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.reference_images.image_1", "7|model.prompt"];
  cfg.inputRoles!["7|model.prompt"] = "prompt";
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card, f.ref], f.edges, {}, {})).toThrow("7|model.prompt");
  cfg.paramValues = { "7|model.prompt": "manual" };
  const result = prepareSceneComfyInputs(f.card.id, cfg.paramValues, [f.card, f.ref], f.edges, {}, {});
  expect(result.media.map(item => item.target)).toEqual([
    { node_id: "7", field: "model.reference_images.image_1" }, { node_id: "7", group: "model.reference_images" },
  ]);
  expect(result.drivenParamValues["7|model.prompt"]).toBe("manual");
  expect(() => prepareSceneComfyInputs(f.card.id, cfg.paramValues!, [f.card], [], {}, {})).toThrow("7|model.reference_images.image_1");
  invalidateComfyMetadata();
  expect(() => prepareSceneComfyInputs(f.card.id, cfg.paramValues!, [f.card, f.ref], f.edges, {}, {})).toThrow("ComfyUI 노드 정보 필요");
  expect(cfg.cutLinks).toEqual(["7|model.reference_images.image_1", "7|model.prompt"]);
});

it("2D review 2 reports a restored wire's manual value before submission and accepts explicit deletion", () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.prompt";
  cfg.inputRoles = {}; cfg.cutLinks = [key]; cfg.paramValues = { [key]: "manual" };
  expect(prepareSceneComfyInputs(f.card.id, cfg.paramValues, [f.card], [], {}, {}).drivenParamValues[key]).toBe("manual");
  delete cfg.cutLinks;
  expect(() => prepareSceneComfyInputs(f.card.id, cfg.paramValues!, [f.card], [], {}, {})).toThrow("적용할 수 없는 저장 값");
  expect(cfg.paramValues[key]).toBe("manual");
  delete cfg.paramValues[key];
  expect(prepareSceneComfyInputs(f.card.id, cfg.paramValues, [f.card], [], {}, {}).drivenParamValues[key]).toBeUndefined();
  expect(JSON.parse(cfg.content!)["7"].inputs["model.prompt"]).toEqual(["2", 0]);
});

it("2D inactive cuts do not block execution and become active again when the option returns", () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  cfg.cutLinks = ["7|model.prompt"]; cfg.inputRoles = {};
  cfg.paramValues = { "7|model": "other" };
  expect(prepareSceneComfyInputs(f.card.id, cfg.paramValues, [f.card], [], {}, {}).media).toEqual([]);
  cfg.paramValues = { "7|model": "Seedance 2.0" };
  expect(() => prepareSceneComfyInputs(f.card.id, cfg.paramValues!, [f.card], [], {}, {})).toThrow("값 입력 필요");
  cfg.paramValues["7|model.prompt"] = "manual";
  expect(prepareSceneComfyInputs(f.card.id, cfg.paramValues, [f.card], [], {}, {}).drivenParamValues["7|model.prompt"]).toBe("manual");
  expect(cfg.cutLinks).toEqual(["7|model.prompt"]);
});

it.each([null, "bad", ["missing|wire"], ["7|model.prompt", 5]])("2D raw damaged cuts block before assigning inputs (%j)", cutLinks => {
  const f = cutFixture(); f.card.comfyCfg!.cutLinks = cutLinks;
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card], [], {}, {})).toThrow("손상");
  expect(f.card.comfyCfg!.cutLinks).toEqual(cutLinks);
});

it("assigns_only_marked_active_destinations_in_stage_order — C1 기존 로더·점 경로 Prompt", () => {
  const cards: SceneCard[] = [
    { id: "c", kind: "comfy", x: 300, y: 0, comfyCfg: { inputBindingVersion: 2,
      content: JSON.stringify({ "1": { class_type: "LoadImage", inputs: { image: "one.png" } }, "2": { class_type: "LoadImage", inputs: { image: "two.png" } },
        "7": { class_type: "Seedance", inputs: { "model.prompt": "file", model: "video" } }, "8": { class_type: "Sink", inputs: { ref_0: ["2", 0], ref_1: ["1", 0] } } }),
      inputRoles: { "1|image": "multimodal", "2|image": "multimodal", "7|model.prompt": "prompt" }, paramExposed: ["7|model"],
      params: [{ key: "7|model.prompt", type: "text", label: "prompt", inputType: "STRING" }, { key: "7|model", type: "text", label: "model", choices: ["video"] }] } },
    { id: "r", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "https://example.invalid/a.png" }, { type: "image", file_path: "https://example.invalid/b.png" }] },
    { id: "t", kind: "text", x: 0, y: 0, text: "linked" },
  ];
  const edges = [{ id: "m", from: "r", to: "c" }, { id: "p", from: "t", to: "c", comfyInput: "7|model.prompt" }];
  const assigned = comfyMediaAssignment("c", cards, edges, {});
  expect(assigned.rows.map(row => row.key)).toEqual(["2|image", "1|image"]);
  expect(assigned.media.map(item => item.target?.node_id)).toEqual(["2", "1"]);
  const snapshot = prepareSceneComfyInputs("c", { "7|model": "video" }, cards, edges, {}, {});
  expect(snapshot.textParamKeys).toEqual(["7|model.prompt"]);
  expect(snapshot.drivenParamValues).toEqual({ "7|model": "video", "7|model.prompt": "linked" });
  expect(comfyInputPromptTextOf("c", new Map(cards.map(card => [card.id, card])), edges)).toBe("linked");
  delete cards[0].comfyCfg!.inputRoles!["2|image"];
  expect(() => prepareSceneComfyInputs("c", {}, cards, edges, {}, {})).toThrow("2/1");
  expect(comfyMediaAssignment("c", cards, edges, {}).rows.map(row => row.key)).toEqual(["1|image"]);
});

it("문서 입력 지문은 seed·연결 텍스트·상류 묶음을 구분하고 자기 묶음과 같은 묶음 copy 출력은 제외한다", () => {
  const scene: Scene = { id: "s", name: "s", created_at: 1, cards: [
    { id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}", paramValues: { seed: 1, "1|text": "manual" },
      params: [{ key: "1|text", type: "text", label: "Text" }] } },
    { id: "up", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}", outputs: [{ kind: "text", text: "copy0" }] } },
    { id: "t", kind: "text", x: 0, y: 0, text: "prompt" },
  ], edges: [{ from: "up", to: "c", role: "text" }, { from: "t", to: "c", role: "text" }],
    comfyCardRuns: { c: { groupId: "self", groupSeq: 1 }, up: { groupId: "up1", groupSeq: 1 } } };
  const first = comfySceneFingerprints(scene, "c")!;
  scene.comfyCardRuns!.c = { groupId: "self2", groupSeq: 2 };
  scene.cards[1].comfyCfg!.outputs = [{ kind: "text", text: "copy2" }];
  expect(comfySceneFingerprints(scene, "c")).toEqual(first);
  scene.cards[0].comfyCfg!.paramValues!.seed = 2;
  expect(comfySceneFingerprints(scene, "c")!.inputFp).not.toBe(first.inputFp);
  scene.cards[0].comfyCfg!.paramValues!.seed = 1;
  scene.cards[2].text = "changed";
  expect(comfySceneFingerprints(scene, "c")!.inputFp).not.toBe(first.inputFp);
  scene.cards[2].text = "prompt";
  scene.comfyCardRuns!.up.groupId = "up2";
  expect(comfySceneFingerprints(scene, "c")!.inputFp).not.toBe(first.inputFp);
});

it("복구된 상류의 generation 참조를 입력 미디어로 읽고 copy overlay에는 섞지 않는다", () => {
  const up = { id: "up", kind: "comfy", x: 0, y: 0, comfyCfg: { outputs: [{ kind: "image", saved_generation_id: "saved" }] } } as SceneCard;
  const target = { id: "c", kind: "comfy", x: 1, y: 0 } as SceneCard;
  const gens = { saved: { assets: [{ type: "image", file_path: "/media/saved.png" }] } as Generation };
  const edges = [{ from: "up", to: "c" }];
  expect(gatherComfyMedia("c", [up, target], edges, gens)).toMatchObject([{ source_gen_id: "saved", url: "/media/saved.png" }]);
  expect(gatherComfyMedia("c", [up, target], edges, gens, {})).toEqual([]);
});

it("앞 노드의 실행 결과(서버 run_status 의 {kind,url})가 뒤 노드 입력이 된다 — 영수증 모양이면 입력이 비었다(최종 검토 C-05)", () => {
  const up = { id: "up", kind: "comfy", x: 0, y: 0 } as SceneCard;
  const target = { id: "c", kind: "comfy", x: 1, y: 0 } as SceneCard;
  const edges = [{ from: "up", to: "c" }];
  const media = gatherComfyMedia("c", [up, target], edges, {}, { up: [{ kind: "image", url: "/media/comfy/a.png" }, { kind: "text", text: "글" }] });
  expect(media).toMatchObject([{ type: "image", url: "/media/comfy/a.png" }]);
});

const comfy = (id: string, o: Partial<SceneCard> = {}): SceneCard => ({ id, kind: "comfy", x: 0, y: 0, ...o }) as SceneCard;

describe("sceneComfyInputs", () => {
  it("입력 엣지가 없으면 수집 미디어 없음", () => {
    expect(gatherComfyMedia("c", [comfy("c")], [], {})).toEqual([]);
  });
  it("텍스트 연결 엣지가 없으면 hasTextConnection=false", () => {
    expect(hasTextConnection("c", new Map([["c", comfy("c")]]), [], {})).toBe(false);
  });
  it("텍스트 연결이 없으면 driveTextParams 는 baseParams 를 그대로(참조 동일) 반환", () => {
    const base = { text: "hi", model: "m" };
    const out = driveTextParams("c", base, [{ key: "text", type: "text" }], [comfy("c")], [], {});
    expect(out).toBe(base); // 연결 없음 → 원본 편집값 유지(불필요 복사 없음)
  });
  it("실제 미디어·텍스트 값만 비교하고 결과에 영향 없는 카드 이동은 무시한다", () => {
    const reference = {
      id: "ref",
      kind: "reference",
      x: 10,
      y: 20,
      refs: [{ file_path: "https://cdn/input.png", type: "image", name: "input.png" }],
    } as SceneCard;
    const text = { id: "text", kind: "text", x: 0, y: 0, text: "old prompt" } as SceneCard;
    const target = comfy("c", {
      comfyCfg: {
        content: "workflow",
        paramValues: { "1|prompt": "manual" },
        params: [{ key: "1|prompt", label: "Prompt", type: "text" }],
      },
    });
    const edges = [
      { id: "ref-edge", from: "ref", to: "c", role: "ref" as const },
      { id: "text-edge", from: "text", to: "c", role: "text" as const },
    ];
    const initial = prepareSceneComfyInputs(
      "c",
      { "1|prompt": "manual" },
      [reference, text, target],
      edges,
      {},
      {},
    );
    const moved = prepareSceneComfyInputs(
      "c",
      { "1|prompt": "manual" },
      [{ ...reference, x: 999 }, text, target],
      edges,
      {},
      {},
    );
    const edited = prepareSceneComfyInputs(
      "c",
      { "1|prompt": "manual" },
      [reference, { ...text, text: "new prompt" }, target],
      edges,
      {},
      {},
    );

    expect(initial.media).toMatchObject([
      { type: "image", url: "https://cdn/input.png", source_gen_id: undefined },
    ]);
    expect(initial.drivenParamValues["1|prompt"]).toBe("old prompt");
    expect(samePreparedSceneComfyInputs(initial, moved)).toBe(true);
    expect(samePreparedSceneComfyInputs(initial, edited)).toBe(false);
  });
});

it("assigns_only_marked_active_destinations_in_stage_order — C3 로더·빈 일반 칸·단일 묶음", () => {
  const f = dynamicFixture();
  const raw = JSON.parse(f.content);
  raw["1"] = { class_type: "LoadImage", inputs: { image: "one.png" } };
  raw["2"] = { class_type: "LoadImage", inputs: { image: "two.png" } };
  raw["5"] = { class_type: "Blank", inputs: { occupied: null } };
  raw["8"] = { class_type: "Sink", inputs: { ref_0: ["2", 0], ref_1: ["1", 0] } };
  f.metadata.Blank = { input_types: {}, outputs: [], api_node: true, input_definitions: [
    { field: "first_frame", type: "IMAGE", required: false, widget: false, forceInput: false },
    { field: "occupied", type: "IMAGE", required: false, widget: false, forceInput: false },
    { field: "unmarked", type: "IMAGE", required: false, widget: false, forceInput: false },
  ] };
  const cfg = f.card.comfyCfg!;
  cfg.content = JSON.stringify(raw);
  cfg.inputRoles = { "1|image": "multimodal", "2|image": "multimodal", "5|first_frame": "multimodal", "7|model.reference_images": "multimodal" };
  cacheComfyMetadata(cfg.content, f.metadata);
  f.ref.refs = Array.from({ length: 5 }, (_, i) => ({ type: "image", file_path: `/media/${i}.png` }));
  const result = comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}, undefined, true);
  expect(result.media.map(item => item.target)).toEqual([
    { node_id: "2", field: "image" }, { node_id: "1", field: "image" }, { node_id: "5", field: "first_frame" },
    { node_id: "7", group: "model.reference_images" }, { node_id: "7", group: "model.reference_images" },
  ]);
  expect(result.rows.map(row => row.key)).toEqual(["2|image", "1|image", "5|first_frame", "7|model.reference_images.image_1", "7|model.reference_images.image_2"]);
  expect(result.rows.map(row => row.item?.url)).toEqual(result.media.map(item => item.url));
  expect(result.counts.image).toBe(5); expect(result.over).toBeNull(); expect(result.extras).toEqual([]);
  f.ref.refs.push(...Array.from({ length: 2 }, (_, i) => ({ type: "image" as const, file_path: `/media/extra${i}.png` })));
  expect(() => comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}, undefined, true)).toThrow("7/6");
});

it("ignores_full_or_inactive_groups_when_selecting_single_group", () => {
  const f = dynamicFixture();
  const raw = JSON.parse(f.content);
  raw["9"] = { class_type: "Full", inputs: { "frames.last": null } };
  f.card.comfyCfg!.content = JSON.stringify(raw);
  f.card.comfyCfg!.inputRoles!["9|frames"] = "multimodal";
  const definition: ComfyInputDefinition = { field: "frames", type: "COMFY_AUTOGROW_V3", required: false, widget: false, forceInput: false,
    autogrow: { names: ["first", "last"], min: 0, type: "IMAGE", injectable: true, template_required: true } };
  f.metadata.Full = { input_types: {}, outputs: [], api_node: true, input_definitions: [definition] };
  cacheComfyMetadata(f.card.comfyCfg!.content, f.metadata);
  const result = comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}, undefined, true);
  expect(result.media.map(item => item.target)).toEqual([{ node_id: "7", group: "model.reference_images" }, { node_id: "7", group: "model.reference_images" }]);
  expect(result.selectionNeeded).toBe(false);
  delete raw["9"].inputs["frames.last"];
  f.card.comfyCfg!.content = JSON.stringify(raw);
  cacheComfyMetadata(f.card.comfyCfg!.content, f.metadata);
  const ambiguous = comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {});
  expect(ambiguous.media).toEqual([]); expect(ambiguous.selectionNeeded).toBe(true);
  expect(ambiguous.extras.map(item => item.reason)).toEqual(["묶음 선택 필요", "묶음 선택 필요"]);
  expect(ambiguous.overflowReason).toContain("묶음 선택 필요");
  expect(() => comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}, undefined, true)).toThrow("묶음 선택 필요");
  f.card.comfyCfg!.paramValues = { "7|model": "other" };
  const inactive = comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {});
  expect(inactive.media).toHaveLength(2);
  expect(inactive.media.every(item => item.target?.group === "frames")).toBe(true);
  expect(() => prepareSceneComfyInputs(f.card.id, f.card.comfyCfg!.paramValues!, [f.card, f.ref], f.edges, {}, {})).toThrow("저장된 역할");
});

it("never_reclassifies_missing_loader_files_or_existing_values_as_blank_destinations", () => {
  const f = dynamicFixture();
  const raw = { "1": { class_type: "LoadImage", inputs: {} }, "7": { class_type: "Blank", inputs: { first_frame: null } } };
  f.card.comfyCfg = { content: JSON.stringify(raw), inputBindingVersion: 2, inputRoles: { "1|image": "multimodal", "7|first_frame": "multimodal" } };
  const socket: ComfyInputDefinition = { field: "image", type: "IMAGE", required: false, widget: false, forceInput: false };
  cacheComfyMetadata(f.card.comfyCfg.content!, { LoadImage: { input_types: {}, outputs: [], api_node: false, input_definitions: [socket] },
    Blank: { input_types: {}, outputs: [], api_node: false, input_definitions: [{ ...socket, field: "first_frame" }] } });
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card, f.ref], f.edges, {}, {})).toThrow("저장된 역할");
  expect(comfyMediaAssignment(f.card.id, [f.card, f.ref], f.edges, {}).media).toEqual([]);
});

it("prepared_inputs_detect_changed_destinations_even_when_the_document_is_identical", () => {
  const base = { inputFingerprint: "same-document", drivenParamValues: {}, textParamKeys: [] };
  const item = { type: "image" as const, name: "one.png", url: "/media/one.png" };
  expect(samePreparedSceneComfyInputs({ ...base, media: [{ ...item, target: { node_id: "7", field: "first_frame" } }] },
    { ...base, media: [{ ...item, target: { node_id: "7", field: "last_frame" } }] })).toBe(false);
});

it("a_marked_full_group_reports_quantity_overflow_instead_of_a_missing_role", () => {
  const f = dynamicFixture();
  const raw = JSON.parse(f.content); raw["7"].inputs["model.reference_images.image_3"] = null;
  f.card.comfyCfg!.content = JSON.stringify(raw); cacheComfyMetadata(f.card.comfyCfg!.content, f.metadata);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card, f.ref], f.edges, {}, {})).toThrow("2/0");
});

it("리스트에서 결과 ID가 없는 생성 카드도 실행을 막고 바인딩에 경고한다", () => {
  const cards = [{ id: "g1", kind: "generation", genId: "a" }, { id: "g2", kind: "generation" },
    { id: "l", kind: "list" }, { id: "c", kind: "comfy" }] as SceneCard[];
  const edges = [["g1","l"], ["g2","l"], ["l","c"]].map(([from,to], order) => ({ from, to, order, id: from + to }));
  const data = { a: { id: "a", assets: [{ type: "image", file_path: "/media/a.png" }] } } as Record<string, Generation>;
  const run = () => gatherComfyMedia("c", cards, edges, data, undefined, true);
  expect.soft(run).toThrow("연결된 생성물 미디어를 아직 얻지 못했습니다");
  cards[3].comfyCfg = v3ImageRefsFixture().card.comfyCfg;
  Object.assign(edges[2], { comfyInput: "$ref|r2" });
  expect(comfyMediaAssignment("c", cards, edges, data).issues).toContainEqual(expect.objectContaining({ kind: "missing-media" }));
  expect(run).toThrow("연결된 미디어를 아직 얻지 못했습니다");
});

it("혼합 리스트에서 펼친 결과의 눈과 이번 실행의 Comfy 출력을 함께 반영한다", () => {
  const cards = [{ id: "g", kind: "generation", genId: "a", genIds: ["a","b"] },
    { id: "inner", kind: "list", listSplit: ["g"], listHidden: ["a"] }, { id: "outer", kind: "list" },
    { id: "ref", kind: "reference", refs: [{ file_path: "/media/x.png", type: "image" }] },
    { id: "src", kind: "comfy", genId: "old", comfyCfg: { status: "idle" } },
    { id: "dst", kind: "comfy", comfyCfg: { status: "idle" } }] as SceneCard[];
  const edges = [["g","inner"], ["inner","outer"], ["src","outer"], ["ref","outer"], ["outer","dst"]]
    .map(([from,to],order) => ({ from, to, order, id: from + to }));
  const media = (id: string) => ({ id, assets: [{ type: "image", file_path: "/media/" + id + ".png" }] });
  const data = { a: media("a"), b: media("b"), old: media("old") } as unknown as Record<string, Generation>;
  const overlay = { src: [{ kind: "image" as const, url: "/media/new.png" }] };
  expect(gatherComfyMedia("dst", cards, edges, data, overlay).map(item => item.url)).toEqual(["/media/b.png", "/media/new.png", "/media/x.png"]);
});
