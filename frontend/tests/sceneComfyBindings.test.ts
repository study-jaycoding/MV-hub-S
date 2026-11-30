// @vitest-environment jsdom
import { saveSceneComfyToLibrary } from "../src/lib/sceneComfyLibrary";
import { cacheComfyMetadata, comfyGroupDefinition, comfyGroupPlanError, comfyMetadataFor, invalidateComfyMetadata, parseComfyWorkflow, type ComfyMetadata } from "../src/lib/comfyWorkflow";
import { setAuthToken, getAuthToken } from "../src/lib/http";
import { setAccountScope, getAccountScope } from "../src/lib/accountScope";
import { cutFixture, dynamicFixture, v3Fixture } from "./comfyDynamicFixture";
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { useCanvasSession } from "../src/features/canvas/useCanvasSession";
import { buildEdgeGeometry, comfyInputPorts, comfyMinCardHeight, comfyMediaSlots, comfyPortDelta, comfyVisibleExposed, resolvePortEdges, comfyMultimodalCandidates, comfyInputPromptTextOf, comfyConnectionReason } from "../src/lib/sceneEdges";
import { comfyMediaAssignment, comfySceneFingerprints, driveTextParams, prepareSceneComfyInputs, upgradeComfyInputBindings, upgradeComfyInputNodes } from "../src/lib/sceneComfyInputs";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { cleanSceneComfyBindings, exportSceneText, parseSceneImport, readStoredScene, saveScenes, listPersistedScenes, mergeScenesFromBackup, type Scene, type SceneCard, type SceneEdge } from "../src/lib/scenes";
import { restoreCanvasDocuments } from "../src/features/canvas/api";
import { getAccountNamespace } from "../src/lib/accountScope";
import { initSceneStore, reloadSceneStoreForTest, settleSceneStoreForTest } from "../src/lib/sceneStore";
import { clearSceneHistory } from "../src/lib/sceneUndoStore";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { executeSceneComfy, SceneComfyRunSupersededError } from "../src/lib/sceneComfyExecutor";
import { comfyApi } from "../src/lib/comfyApi";
import { setLang } from "../src/lib/i18n";

it("gap plan: stored damaged data is preserved, blocks execution and describes the definition remedy in both languages", () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.reference_images";
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: 0, y: 0 }];
  cfg.inputNodeOf = { [key]: "r" }; cfg.inputRoles = { [key]: "multimodal" };
  cfg.inputGroupPlan = { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"], required: ["model.reference_images.image_1"], end: 1,
    definitionKey: comfyGroupDefinition(cfg, key)!.definitionKey } };
  const value: Scene = { id: "s", name: "s", created_at: 1, cards: [f.card], edges: [] };
  const before = comfySceneFingerprints(value, f.card.id)!;
  cfg.inputGroupPlan[key].definitionKey = "0".repeat(64);
  const changed = comfySceneFingerprints(value, f.card.id)!;
  expect(changed.configFp).not.toBe(before.configFp); expect(changed.inputFp).not.toBe(before.inputFp);
  const stored = structuredClone(cfg);
  expect(readStoredScene(value)?.cards[0].comfyCfg?.inputGroupPlan).toEqual(stored.inputGroupPlan);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, [f.card], [], {}, {})).toThrow("API");
  expect(cfg).toEqual(stored);
  try {
    setLang("ko"); expect(comfyGroupPlanError(cfg)).toMatch(/옵션.*Ref.*API.*업데이트/);
    setLang("en"); expect(comfyGroupPlanError(cfg)).toMatch(/options.*Ref role.*API.*updates/);
  } finally { setLang("ko"); }
});
import { cacheComfyDisplayMetadata, comfyDisplayMetadataFor } from '../src/lib/comfyDisplayMetadata';

it('H5 explicit display ports and INPUT assignment survive incomplete inspection without authorizing connections', () => {
  const f = dynamicFixture(), cfg = f.card.comfyCfg!;
  cacheComfyDisplayMetadata(f.content, { node_metadata: f.metadata });
  const relay: SceneCard = { id: 'relay', kind: 'input', x: 50, y: 0 };
  const output: SceneCard = { id: 'out', kind: 'output', x: 20, y: 0 };
  relay.channel = output.id;
  const cards = [f.card, f.ref, relay, output];
  const edges = [{ id: 'to-output', from: f.ref.id, to: output.id }, { id: 'to-comfy', from: relay.id, to: f.card.id }];
  const before = comfyMediaAssignment(f.card.id, cards, edges, {}, undefined, false, comfyDisplayMetadataFor(f.content));
  cacheComfyMetadata(f.content, { ByteDance2ReferenceNodeV2: { ...f.metadata.ByteDance2ReferenceNodeV2, incomplete: true } });
  cacheComfyDisplayMetadata(f.content, { node_metadata: comfyMetadataFor(f.content) });
  const display = comfyDisplayMetadataFor(f.content);
  expect(comfyInputPorts(cfg, display)[0].enabled).toBe(true);
  expect(comfyInputPorts(cfg)[0].enabled).toBe(false);
  expect(comfyConnectionReason(f.ref, f.card, new Map(cards.map(card => [card.id, card])), [], '')).toBeTruthy();
  expect(comfyMediaAssignment(f.card.id, cards, edges, {}, undefined, false, display).rows).toEqual(before.rows);
  expect(before.rows.filter(row => row.item)).toHaveLength(2);
  expect(comfyMediaAssignment(f.card.id, cards, edges, {}, undefined, true, display).rows.filter(row => row.item)).toHaveLength(0);
  cacheComfyMetadata(f.content, f.metadata);
  cfg.paramValues = { '7|model': 'other' };
  expect(comfyInputPorts(cfg, comfyDisplayMetadataFor(f.content))[0].enabled).toBe(false);
});

const content = JSON.stringify({
  "1": { class_type: "LoadImage", inputs: { image: "one.png" } },
  "2": { class_type: "LoadImage", inputs: { image: "two.png" } },
  "3": { class_type: "VHS_LoadVideo", inputs: { video: "one.mp4" } },
  "4": { class_type: "LoadVideo", inputs: { file: "two.mp4" } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "positive" } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "negative" } },
  "8": { class_type: "KSampler", inputs: { seed: 42 } },
  "9": { class_type: "Sink", inputs: { image_1: ["2", 0], image_2: ["1", 0] } },
});
const target = (legacy = false): SceneCard => ({ id: "c", kind: "comfy", x: 300, y: 10, w: 180, h: 150, comfyCfg: {
  content, ...(legacy ? {} : { inputBindingVersion: 1 as const }),
  paramExposed: ["2|image", "1|image", "3|video", "4|file", "6|text", "7|text", "8|seed"],
  paramValues: { "6|text": "manual positive", "7|text": "manual negative", "8|seed": 42 },
  params: [{ key: "6|text", label: "text", type: "text" }, { key: "7|text", label: "text", type: "text" }, { key: "8|seed", label: "seed", type: "number" }],
} });
const text: SceneCard = { id: "t", kind: "text", x: 0, y: 0, text: "linked" };

it.each([undefined, 1, 2])("set_connections_preserve_role_and_geometry v%s", version => {
  const c = target(true); c.comfyCfg!.inputBindingVersion = version;
  if (version === 2) c.comfyCfg!.inputRoles = {};
  const s: SceneCard = { id: "s", kind: "set", x: 0, y: 0 };
  const s2: SceneCard = { ...s, id: "s2", y: 20 };
  const snapshot = { cards: [c, s, s2], edges: [], groups: [] };
  const next = applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["s", "c"], ["s2", "c"]] }, {})!.snapshot;
  expect(next.edges.map(e => ({ from: e.from, role: e.role, comfyInput: e.comfyInput }))).toEqual([
    { from: "s", role: "set", comfyInput: undefined }, { from: "s2", role: "set", comfyInput: undefined },
  ]);
  expect(next.cards).toEqual([{ ...c, h: Math.max(c.h!, comfyMinCardHeight(c.comfyCfg)) }, s, s2]); // D1: SET 연결 편집은 높이만 늘리고 나머지 값은 보존한다.
  const fitted = next.cards[0], setY = fitted.h! / 2 + comfyPortDelta(fitted, "$set");
  const hitRadius = 16.5;
  expect(setY - hitRadius).toBeGreaterThanOrEqual(0);
  expect(setY + hitRadius).toBeLessThanOrEqual(fitted.h!);
  expect(prepareSceneComfyInputs("c", {}, next.cards, next.edges, {}, {}).media).toEqual([]);
  expect(comfyInputPorts(c.comfyCfg).find(p => p.key === "$set")).toMatchObject({ enabled: true });
  expect(comfyPortDelta(c, "$set")).not.toBe(comfyPortDelta(c, ""));
  const clipboard = copySceneSelection(next.cards, next.edges, new Set(next.cards.map(card => card.id)));
  let id = 0;
  const pasted = pasteSceneClipboard([], [], clipboard, () => `set-copy-${++id}`);
  expect(pasted.edges).toHaveLength(2);
  expect(pasted.edges.every(e => e.role === "set" && e.comfyInput === undefined)).toBe(true);
});

it.each([undefined, 1, 2])("set_connections_preserve_role_and_geometry rejects non-SET on the SET port v%s", version => {
  const c = target(true); c.comfyCfg!.inputBindingVersion = version;
  if (version === 2) c.comfyCfg!.inputRoles = {};
  const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 0 };
  const s: SceneCard = { id: "s", kind: "set", x: 0, y: 0 };
  const cards = [c, ref, s], byId = new Map(cards.map(card => [card.id, card]));
  expect(comfyConnectionReason(ref, c, byId, [], "$set")).toBeTruthy();
  expect(applyCanvasEdit({ cards, edges: [], groups: [] }, { type: "connectCards", pairs: [["r", "c"]], comfyInput: "$set" }, {})).toBeNull();
  expect(comfyConnectionReason(s, c, byId, [], "$set")).toBeUndefined();
  expect(applyCanvasEdit({ cards, edges: [], groups: [] }, { type: "connectCards", pairs: [["s", "c"]], comfyInput: "$set" }, {})!.snapshot.edges[0]).toMatchObject({ role: "set" });
  if (version === undefined) expect(applyCanvasEdit({ cards, edges: [], groups: [] }, { type: "connectCards", pairs: [["r", "c"]], comfyInput: "" }, {})!.snapshot.edges).toHaveLength(1);
});

it("migrate_v1_keeps_set_edges", () => {
  const c = target();
  const s: SceneCard = { id: "s", kind: "set", x: 0, y: 0 };
  const e: SceneEdge = { id: "set", from: "s", to: "c", role: "set" };
  const upgraded = upgradeComfyInputBindings("c", [c, s], [e], {});
  expect(upgraded.edges).toEqual([e]);
  expect(upgraded.cfg.inputRoles).toEqual({ "1|image": "multimodal", "2|image": "multimodal", "3|video": "multimodal", "4|file": "multimodal", "6|text": "prompt", "7|text": "prompt" });
});
const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 20, refs: [{ type: "image", file_path: "/media/one.png" }] };
const edge = (key: string, from = "t", index?: number): SceneEdge => ({ id: `e-${key}-${from}`, from, to: "c", comfyInput: key,
  ...(index !== undefined ? { comfySourceIndex: index } : {}) });
const scene = (cards = [target(), text, ref], edges: SceneEdge[] = []): Scene => ({ id: "bindings", name: "bindings", cards, edges, created_at: 1 });
const prepared = (cards: SceneCard[], edges: SceneEdge[]) => prepareSceneComfyInputs("c", cards.find(card => card.id === "c")?.comfyCfg?.paramValues || {}, cards, edges, {}, {});
const v2Target = (): SceneCard => {
  const c = target();
  return { ...c, comfyCfg: { ...c.comfyCfg, inputBindingVersion: 2,
    inputRoles: { "2|image": "multimodal", "6|text": "prompt", "7|text": "prompt" }, paramExposed: ["8|seed"],
    params: c.comfyCfg!.params!.map(param => param.type === "text" ? { ...param, inputType: "STRING" } : param) } };
};
const runOptions = (cards: SceneCard[], edges: SceneEdge[]) => ({ cardId: "c", cards, edges, genData: {}, refParents: {}, varySeed: false });

it("2D candidate cache includes in-place cuts and leaves a shared source active", () => {
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  const before = comfyMultimodalCandidates(cfg);
  cfg.cutLinks = ["7|model.reference_images.image_1"];
  const after = comfyMultimodalCandidates(cfg);
  expect(after).not.toBe(before);
  expect(after.find(slot => slot.key === "7|model.reference_images")).toMatchObject({ capacity: 2,
    cutFields: ["model.reference_images.image_1"], fields: ["model.reference_images.image_1", "model.reference_images.image_3"] });
  expect(after.some(slot => slot.key === "1|image")).toBe(true);
  cfg.cutLinks.push("7|model.reference_images.image_2");
  expect(comfyMultimodalCandidates(cfg).some(slot => slot.key === "1|image")).toBe(false);
});

it("2D cutting a sparse last group slot appends after that slot once it has been filled", () => {
  const f = cutFixture(), raw = JSON.parse(f.content);
  delete raw["7"].inputs["model.reference_images.image_2"];
  raw["7"].inputs["model.reference_images.image_3"] = ["1", 0];
  const content = JSON.stringify(raw); cacheComfyMetadata(content, f.metadata);
  const cfg = { ...f.card.comfyCfg!, content, cutLinks: ["7|model.reference_images.image_3"] };
  expect(comfyMultimodalCandidates(cfg).find(slot => slot.key === "7|model.reference_images")).toMatchObject({ capacity: 1,
    fields: ["model.reference_images.image_3"], cutFields: ["model.reference_images.image_3"] });
});

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); setHubFeatures(["comfy_input_binding_v1"]);
  invalidateComfyMetadata();
  // H4 h4-run-boundary: missing inspection metadata is refreshed through a fake, never the network.
  vi.spyOn(comfyApi, "parse").mockImplementation(async content => {
    const node_metadata: ComfyMetadata = {};
    const nodes = parseComfyWorkflow(content).nodes;
    for (const node of nodes) {
      const definitions = node.inputs.map(input => ({ field: input.field,
        type: input.link ? "IMAGE" : typeof input.value === "number" ? "INT" : typeof input.value === "boolean" ? "BOOLEAN" : "STRING",
        required: true, widget: !input.link, forceInput: !!input.link }));
      node_metadata[node.classType] = { api_node: false, outputs: [], input_types: Object.fromEntries(definitions.map(definition => [definition.field, definition.type])), input_definitions: definitions };
    }
    cacheComfyMetadata(content, node_metadata);
    return { node_metadata, candidates: [], node_count: nodes.length, slots: { node_count: nodes.length, image_slots: [], video_slots: [], unknown_video_like: [], params: [] } };
  });
});
afterEach(async () => {
  if (root) act(() => root!.unmount()); root = undefined;
  setHubFeatures([]); vi.unstubAllGlobals(); vi.restoreAllMocks(); await settleSceneStoreForTest();
});

it.each([undefined, 1, 2])("blocks unapplied saved values with field names before media fetch (version=%s)", async version => {
  const f = dynamicFixture();
  f.card.comfyCfg!.inputBindingVersion = version;
  if (version !== 2) delete f.card.comfyCfg!.inputRoles;
  f.card.comfyCfg!.paramValues = { "7|removed": "saved" };
  const run = vi.fn(), fetchMedia = vi.fn(), before = JSON.stringify(f.card);
  await expect(executeSceneComfy({ ...runOptions([f.card, f.ref], f.edges), cardId: f.card.id }, { run, fetchMedia }))
    .rejects.toThrow("적용할 수 없는 저장 값: 7|removed");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  expect(JSON.stringify(f.card)).toBe(before); // 실행 시 자동 삭제하지 않고 안쪽에서 직접 지운다.
});

it("C1 v2는 표시한 기존 로더만 배정·용량 계산하고 넘치면 Blob·제출 0", async () => {
  const c = v2Target();
  const links = [{ id: "auto", from: "r", to: "c", role: "ref" as const }];
  const assigned = comfyMediaAssignment("c", [c, ref], links, {});
  expect(assigned.rows.map(row => row.key)).toEqual(["2|image"]);
  expect(assigned.media[0].target).toEqual({ node_id: "2", field: "image" });
  expect(assigned.counts).toEqual({ image: 1, video: 0, audio: 0 });
  const many = { ...ref, refs: [...ref.refs!, ...ref.refs!] };
  const run = vi.fn(), fetchMedia = vi.fn();
  await expect(executeSceneComfy(runOptions([c, many], links), { run, fetchMedia })).rejects.toThrow("2/1");
  expect(run).not.toHaveBeenCalled(); expect(fetchMedia).not.toHaveBeenCalled();
  const fewer = comfyMediaAssignment("c", [c], [], {});
  expect(fewer.rows[0].mode).toBe("파일 그대로"); expect(fewer.media).toEqual([]);
});

it("preserves_v1_assignment_until_explicit_conversion — 고정 X→B·자동 Y의 뒤바뀜은 거절", () => {
  const c = target(); c.comfyCfg!.paramExposed = ["1|image"];
  const x = { ...ref, id: "x", y: 0 }, y = { ...ref, id: "y", y: 50, refs: [{ type: "image", file_path: "/y.png" }] };
  const links = [edge("1|image", "x"), { id: "auto", from: "y", to: "c" }];
  const before = JSON.stringify([c, links]);
  expect(prepared([c, x, y], links).media.map(item => [item.target?.node_id, item.url])).toMatchObject([["1", expect.any(String)], ["2", expect.any(String)]]);
  expect(() => upgradeComfyInputBindings("c", [c, x, y], links, {})).toThrow("전환하지 않았습니다");
  expect(JSON.stringify([c, links])).toBe(before);
  // 고정 X가 첫 소비 슬롯 #2이면 순서가 같아 안전하게 전환한다.
  c.comfyCfg!.paramExposed = ["2|image"];
  const safe = upgradeComfyInputBindings("c", [c, x, y], [edge("2|image", "x"), links[1]], {});
  expect(safe.cfg.inputBindingVersion).toBe(2);
  expect(safe.edges.every(item => item.comfyInput === undefined)).toBe(true);
});

it("C1 회색 점·모호한 Prompt는 명령·선택 연결·붙여넣기·무선에서 새 선 0", async () => {
  const { buildSelectedConnections } = await import("../src/lib/sceneInteractions");
  const c = v2Target(); c.comfyCfg!.inputRoles = {};
  const cards = [c, ref, text];
  for (const key of [undefined, "", "$prompt", "$set"])
    expect(applyCanvasEdit({ cards, edges: [], groups: [] }, { type: "connectCards", pairs: [["r", "c"]], comfyInput: key }, {})).toBeNull();
  expect(buildSelectedConnections(cards, [], new Set(["r", "c"]), () => "unused")).toEqual([]);
  const pasted = pasteSceneClipboard([ref], [], copySceneSelection(cards, [{ id: "bad", from: "r", to: "c" }], ["c"]), () => "copy");
  expect(pasted.edges).toEqual([]);
  const wireless: SceneCard[] = [c, ref, { id: "out", kind: "output", x: 0, y: 0 }, { id: "in", kind: "input", x: 0, y: 0, channel: "out" }];
  expect(resolvePortEdges(new Map(wireless.map(item => [item.id, item])), [{ id: "source", from: "r", to: "out" }, { id: "bad", from: "in", to: "c" }]).map(item => item.id)).toEqual(["source"]);
  const multi = [v2Target(), text];
  expect(applyCanvasEdit({ cards: multi, edges: [], groups: [] }, { type: "connectCards", pairs: [["t", "c"]] }, {})).toBeNull();
  expect(applyCanvasEdit({ cards: multi, edges: [], groups: [] }, { type: "connectCards", pairs: [["t", "c"]], comfyInput: "6|text" }, {})?.snapshot.edges[0].comfyInput).toBe("6|text");
});

it("C1 역할은 파일·씬·IDB·백업·복사와 두 지문에 남고 알 수 없는 버전은 실행 차단", async () => {
  const value = scene([v2Target(), text], [edge("6|text")]);
  const original = value.cards[0].comfyCfg!.inputRoles;
  for (const copy of [readStoredScene(value), parseSceneImport(exportSceneText(value)), cleanSceneComfyBindings(value)])
    expect(copy.cards[0].comfyCfg?.inputRoles).toEqual(original);
  saveScenes(null, [value]); await settleSceneStoreForTest(); await reloadSceneStoreForTest();
  await initSceneStore(() => ({}), { state: "committed", generation: "c1-test" }, () => true);
  expect(listPersistedScenes(null)[0].cards[0].comfyCfg?.inputRoles).toEqual(original);
  expect(mergeScenesFromBackup(null, [{ ...value, id: "roles-backup" }]).ok).toBe(true);
  expect(restoreCanvasDocuments(getAccountNamespace(), [{ ...value, id: "roles-full" }]).ok).toBe(true);
  await settleSceneStoreForTest();
  for (const id of ["roles-backup", "roles-full"]) expect(listPersistedScenes(null).find(item => item.id === id)?.cards[0].comfyCfg?.inputRoles).toEqual(original);
  let n = 0;
  const pasted = pasteSceneClipboard([], [], copySceneSelection(value.cards, value.edges, ["c", "t"]), () => `copy-${++n}`);
  expect(pasted.cards.find(item => item.kind === "comfy")?.comfyCfg?.inputRoles).toEqual(original);
  const first = comfySceneFingerprints(value, "c")!;
  value.cards[0].comfyCfg!.inputRoles = { ...original, "1|image": "multimodal" };
  const second = comfySceneFingerprints(value, "c")!;
  expect(second.configFp).not.toBe(first.configFp); expect(second.inputFp).not.toBe(first.inputFp);
  value.cards[0].comfyCfg!.inputBindingVersion = 42;
  const unknown = parseSceneImport(exportSceneText(value));
  expect(unknown.cards[0].comfyCfg?.inputBindingVersion).toBe(42);
  expect(() => prepared(unknown.cards, unknown.edges)).toThrow("지원하지 않는");
});

it("C1 역할 검사: 점 경로는 보존, 잘못된 키·값은 버리고 역할만 있는 버전 없는 문서는 실행 거절", () => {
  const value = scene([v2Target()]);
  value.cards[0].comfyCfg!.inputRoles = { "7|model.prompt": "prompt", broken: "prompt", "1|image": "unknown" } as never;
  for (const copy of [cleanSceneComfyBindings(value), parseSceneImport(exportSceneText(value))])
    expect(copy.cards[0].comfyCfg?.inputRoles).toEqual({ "7|model.prompt": "prompt" });
  delete value.cards[0].comfyCfg!.inputBindingVersion;
  const copy = cleanSceneComfyBindings(value);
  expect(copy.cards[0].comfyCfg?.inputBindingVersion).toBe(-1);
  expect(() => prepared(copy.cards, [])).toThrow("지원하지 않는");
});

it("C1 API 직렬화도 미디어 0개인 저장 v2를 요청 버전 1로 보낸다", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ prompt_id: "fake", outputs: [] }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  await comfyApi.run(content, {}, [], undefined, undefined, 2);
  const body = fetch.mock.calls[0][1].body as FormData;
  expect(body.get("input_binding_version")).toBe("1");
  expect(JSON.parse(body.get("media_meta") as string)).toEqual([]);
});

it("C1 새 카드는 v2의 회색 세 영역, v1은 레퍼런스(자동)와 고정 점 계약 유지", () => {
  const created = applyCanvasEdit({ cards: [], edges: [], groups: [] }, { type: "createNode", id: "c", kind: "comfy", position: { x: 0, y: 0 } }, {})!;
  expect(created.snapshot.cards[0].comfyCfg?.inputBindingVersion).toBe(2);
  expect(comfyInputPorts(created.snapshot.cards[0].comfyCfg)).toMatchObject([
    { key: "", label: "Multimodal", enabled: false }, { key: "$prompt", label: "Prompt", enabled: false }, { key: "$set", label: "SET", enabled: true },
  ]);
  expect(comfyInputPorts(target().comfyCfg).map(port => [port.key, port.lane])).toEqual([
    ["", "ref"], ["2|image", "ref"], ["1|image", "ref"], ["3|video", "ref"], ["4|file", "ref"], ["6|text", "text"], ["7|text", "text"], ["$set", "set"],
  ]);
});

it("창 '입력' 줄 이름(label)은 파일 경로의 # 를 지키고 주소일 때만 ?·# 뒤를 뺀다(2A-1 합의 지적)", () => {
  const free = { ...target(), comfyCfg: { ...target().comfyCfg!, paramExposed: [] } }; // 고정 칸 없음 — 그림 둘 다 자동
  const hashRef: SceneCard = { id: "h", kind: "reference", x: 0, y: 0, refs: [{ type: "image", file_path: "D:/media/photo#1.png" }] };
  const up = { id: "u", kind: "comfy", x: 0, y: 40, comfyCfg: { content: "{}", outputs: [{ kind: "image", url: "/media/out.png?v=2#frag" }] } } as unknown as SceneCard;
  const labels = comfyMediaAssignment("c", [free, hashRef, up], [{ id: "a1", from: "h", to: "c" }, { id: "a2", from: "u", to: "c" }], {})
    .rows.flatMap(row => row.item ? [row.item.label] : []);
  expect(labels).toEqual(["photo#1.png", "out.png"]);
});

it("같은 글 카드에서 두 목적 칸으로 연결하고 한 목적 칸의 두 번째 입력은 거절한다", () => {
  let snapshot: CanvasSnapshot = { cards: [target(), text, { ...text, id: "t2" }], edges: [], groups: [] };
  for (const key of ["6|text", "7|text"]) snapshot = applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["t", "c"]], comfyInput: key }, {})!.snapshot;
  expect(snapshot.edges.map(item => item.comfyInput)).toEqual(["6|text", "7|text"]);
  expect(applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["t2", "c"]], comfyInput: "6|text" }, {})).toBeNull();
  expect(driveTextParams("c", target().comfyCfg!.paramValues!, target().comfyCfg!.params, snapshot.cards, [snapshot.edges[0]], {}))
    .toEqual({ "6|text": "linked", "7|text": "manual negative", "8|seed": 42 });
  expect(prepared(snapshot.cards, snapshot.edges).drivenParamValues["7|text"]).toBe("linked");
  expect(() => prepared(snapshot.cards, [...snapshot.edges, edge("6|text", "t2")])).toThrow("둘 이상");
});

it("K5 목적 없는 글 자동 호출은 후보가 하나일 때만 연결한다", () => {
  const snapshot = { cards: [target(), text], edges: [], groups: [] };
  expect(applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["t", "c"]] }, {})).toBeNull();
  snapshot.cards[0].comfyCfg!.paramExposed = ["6|text"];
  expect(applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["t", "c"]] }, {})!.snapshot.edges[0].comfyInput).toBe("6|text");
});

it("K1 자동 선은 소스별로 중복을 막고 같은 소스의 고정 선·무선·복사·저장과 함께 남는다", () => {
  const c = target(); c.comfyCfg!.paramExposed = ["1|image"]; // 점 켠 칸은 선 없이도 고정이므로 자동용 #2를 남긴다.
  const snapshot = { cards: [c, ref], edges: [] as SceneEdge[], groups: [] };
  const automatic = applyCanvasEdit(snapshot, { type: "connectCards", pairs: [["r", "c"]] }, {})!.snapshot;
  expect(automatic.edges[0]).not.toHaveProperty("comfyInput");
  expect(applyCanvasEdit(automatic, { type: "connectCards", pairs: [["r", "c"]] }, {})).toBeNull();
  const fixed = applyCanvasEdit(automatic, { type: "connectCards", pairs: [["r", "c"]], comfyInput: "1|image" }, {})!.snapshot;
  expect(fixed.edges).toHaveLength(2);
  const wireless: SceneCard[] = [...fixed.cards, { id: "out", kind: "output", x: 0, y: 0 }, { id: "in", kind: "input", channel: "out", x: 0, y: 0 }];
  const links = [...fixed.edges, { id: "o", from: "r", to: "out" }, { id: "i", from: "in", to: "c" }];
  expect(resolvePortEdges(new Map(wireless.map(card => [card.id, card])), links).filter(edge => edge.to === "c")).toHaveLength(2);
  expect(prepared(wireless, links).media).toHaveLength(2); // 같은 자동 소스는 무선 해석 뒤 한 번만 수집
  expect(applyCanvasEdit({ ...fixed, cards: wireless, edges: [...fixed.edges, links[2]] }, { type: "connectCards", pairs: [["in", "c"]] }, {})).toBeNull();
  const value = scene(fixed.cards, fixed.edges);
  expect(parseSceneImport(exportSceneText(value)).edges).toEqual(fixed.edges);
  const clipboard = copySceneSelection(fixed.cards, fixed.edges, ["c", "r"]);
  let id = 0;
  const pasted = pasteSceneClipboard([], [], clipboard, () => `auto-copy-${++id}`);
  expect(pasted.edges.map(edge => edge.comfyInput)).toEqual([undefined, "1|image"]);
  const first = comfySceneFingerprints(value, "c")!.inputFp;
  expect(comfySceneFingerprints(scene(fixed.cards, [fixed.edges[1]]), "c")!.inputFp).not.toBe(first);
});

const audioContent = JSON.stringify({ ...JSON.parse(content),
  "10": { class_type: "LoadAudio", inputs: { audio: "original.wav" } },
  "11": { class_type: "LoadAudio", inputs: { audio: "second.wav" } },
});
const audioTarget = (): SceneCard => ({ ...target(), comfyCfg: { ...target().comfyCfg!, content: audioContent,
  paramExposed: ["2|image", "6|text", "7|text", "8|seed"] } }); // 리뷰 1: 자동이 채울 칸의 점은 끈다.
const autoEdge: SceneEdge = { id: "auto", from: "r", to: "c", role: "ref" };

it("K2·K3 섞어 이은 그림·영상·소리 → 종류별·칸 순서 target · 고정 칸 제외 · 덜 이으면 남은 칸 미전송", () => {
  const mixed: SceneCard = { ...ref, refs: [
    { type: "audio", file_path: "/media/voice.wav" }, { type: "video", file_path: "/media/clip.mp4" },
    { type: "image", file_path: "/media/first.png" },
  ] };
  const cards = [audioTarget(), mixed, { ...ref, id: "fixed", y: 100 }];
  const links = [autoEdge, edge("2|image", "fixed")];
  const assignment = comfyMediaAssignment("c", cards, links, {});
  expect(assignment.media.map(item => [item.type, item.target])).toEqual([
    ["image", { node_id: "2", field: "image" }], ["audio", { node_id: "10", field: "audio" }],
    ["video", { node_id: "3", field: "video" }], ["image", { node_id: "1", field: "image" }],
  ]);
  expect(prepared(cards, links).media).toEqual(assignment.media);
  expect(assignment.rows.filter(row => row.mode === "파일 그대로").map(row => row.key)).toEqual(["4|file", "11|audio"]);
  expect(assignment.rows.find(row => row.key === "2|image")?.mode).toBe("고정");
  const list: SceneCard = { id: "mixed-list", kind: "list", x: 0, y: 20 };
  const listLinks = [{ ...autoEdge, from: list.id }, { id: "member", from: "r", to: list.id }, edge("2|image", "fixed")];
  expect(prepared([...cards, list], listLinks).media).toEqual(assignment.media); // 같은 혼합 입력을 리스트로 묶어도 같음
  const legacy = { ...audioTarget(), comfyCfg: { ...audioTarget().comfyCfg! } };
  delete legacy.comfyCfg.inputBindingVersion;
  const before = JSON.stringify(legacy);
  expect(prepared([legacy, mixed], [autoEdge]).media.map(item => item.type)).toEqual(["video", "image"]);
  expect(JSON.stringify(legacy)).toBe(before);
});

it("K2 리스트 순서로 모으고 그림은 소비 소켓 번호순으로 넣으며 자동 미디어가 없으면 멈춘다", () => {
  const list: SceneCard = { id: "list", kind: "list", x: 0, y: 0, listOrder: ["r2", "r"] };
  const r2 = { ...ref, id: "r2", refs: [{ type: "image", file_path: "/media/two.png" }] };
  const c = target(); c.comfyCfg!.paramExposed = [];
  const cards = [c, ref, r2, list];
  const links = [{ ...autoEdge, from: "list" }, { id: "lr", from: "r", to: "list" }, { id: "lr2", from: "r2", to: "list" }];
  expect(prepared(cards, links).media.map(item => [item.url, item.target?.node_id])).toEqual([["/media/two.png", "2"], ["/media/one.png", "1"]]);
  expect(() => prepared([c, ref, { ...r2, refs: [] }, list], links)).toThrow("미디어"); // 일부 항목만 빠져도 제출 안 함
  expect(() => prepared([c, { ...ref, refs: [] }], [autoEdge])).toThrow("미디어");
});

it("리뷰 1: 점만 켠 #1은 파일 그대로, 자동 그림은 #2로 가며 점 둘+자동 둘은 전송 전에 넘침", async () => {
  const c = target(); c.comfyCfg!.paramExposed = ["1|image"];
  const assignment = comfyMediaAssignment("c", [c, ref], [autoEdge], {});
  expect(assignment.media.map(item => item.target)).toEqual([{ node_id: "2", field: "image" }]);
  expect(assignment.rows.find(row => row.key === "1|image")).toMatchObject({ mode: "파일 그대로", item: undefined });
  expect(assignment.counts.image).toBe(2); // 점 켠 칸 하나 + 자동 한 장
  expect(assignment.over).toBeNull();
  c.comfyCfg!.paramExposed = ["1|image", "2|image"];
  const r = { ...ref, refs: [...ref.refs!, ...ref.refs!] };
  const over = comfyMediaAssignment("c", [c, r], [autoEdge], {});
  expect(over.media).toEqual([]);
  expect(over.counts.image).toBe(4);
  expect(over.extras).toHaveLength(2);
  const fetchMedia = vi.fn(), run = vi.fn();
  await expect(executeSceneComfy(runOptions([c, r], [autoEdge]), { fetchMedia, run })).rejects.toThrow(over.overflowReason);
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

it("리뷰 1: 파일을 받는 동안 미디어 점만 바뀌어도 입력 지문이 달라져 제출을 멈춘다", async () => {
  const c = target(); c.comfyCfg!.paramExposed = [];
  const cards = [c, ref];
  const run = vi.fn();
  const before = comfySceneFingerprints(scene(cards, [autoEdge]), "c")!.inputFp;
  await expect(executeSceneComfy(runOptions(cards, [autoEdge]), { run, fetchMedia: async () => {
    c.comfyCfg!.paramExposed = ["1|image"];
    return new Blob(["bytes"]);
  } })).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
  // #2 배정은 그대로여도 미디어 점 목록 변경 자체가 지문에 들어간다.
  expect(comfySceneFingerprints(scene(cards, [autoEdge]), "c")!.inputFp).not.toBe(before);
  expect(run).not.toHaveBeenCalled();
});

it("리뷰 재확인 낮음 3: 상류 Comfy 카드의 미디어 점만 바뀌면 아래 카드 입력 지문은 그대로다", () => {
  const c = target(); c.comfyCfg!.paramExposed = [];
  const up: SceneCard = { id: "u", kind: "comfy", x: 0, y: 0, comfyCfg: { content, inputBindingVersion: 1, paramExposed: [],
    outputs: [{ kind: "image", url: "/media/out.png" }] } };
  const links = [{ ...autoEdge, from: "u" }];
  const before = comfySceneFingerprints(scene([c, up], links), "c")!.inputFp;
  up.comfyCfg!.paramExposed = ["1|image"];
  expect(comfySceneFingerprints(scene([c, up], links), "c")!.inputFp).toBe(before);
  c.comfyCfg!.paramExposed = ["1|image"];
  expect(comfySceneFingerprints(scene([c, up], links), "c")!.inputFp).not.toBe(before); // 실행할 카드의 점은 들어간다
});

it("리뷰 4·6: 선으로 이어진 미디어 칸은 자동 후보에서 빼고 같은 원문의 슬롯 결과는 재사용한다", () => {
  const c = target(); c.comfyCfg!.paramExposed = [];
  const first = comfyMediaSlots(c.comfyCfg);
  expect(comfyMediaSlots(c.comfyCfg)).toBe(first);
  const workflow = JSON.parse(content);
  workflow["2"].inputs.image = ["8", 0]; // 워크플로 안에 있는 노드에서 온 선(없는 노드 번호는 선으로 읽지 않는다)
  c.comfyCfg!.content = JSON.stringify(workflow);
  expect(comfyMediaSlots(c.comfyCfg)).not.toBe(first);
  expect(comfyMediaSlots(c.comfyCfg).map(slot => slot.key)).not.toContain("2|image");
  expect(prepared([c, ref], [autoEdge]).media[0].target).toEqual({ node_id: "1", field: "image" });
});

it("K4 넘치면 개수 줄(소리 포함)과 같은 이유로 누를 때 업로드·제출 0, K3 Cloud 소리도 전송 전 중단", async () => {
  const audio: SceneCard = { ...ref, refs: [1, 2, 3].map(index => ({ type: "audio", file_path: `/media/${index}.wav` })) };
  const cards = [audioTarget(), audio];
  const assignment = comfyMediaAssignment("c", cards, [autoEdge], {});
  expect(assignment.over).toContainEqual(expect.objectContaining({ kind: "audio", count: 3, max: 2, over: true }));
  const fetchMedia = vi.fn(), run = vi.fn();
  await expect(executeSceneComfy(runOptions(cards, [autoEdge]), { fetchMedia, run })).rejects.toThrow(assignment.overflowReason);
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  audio.refs = audio.refs!.slice(0, 1);
  const settings = vi.fn<typeof comfyApi.settings>().mockResolvedValue({ comfy_target: "cloud" } as Awaited<ReturnType<typeof comfyApi.settings>>);
  await expect(executeSceneComfy(runOptions(cards, [autoEdge]), { fetchMedia, run, settings })).rejects.toThrow("Cloud 소리");
  expect(fetchMedia).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

it("K3 로컬 소리는 Blob·@Audio 역할·직렬화 target까지 보존하고 옛 소리는 요청에 넣지 않는다", async () => {
  const audio: SceneCard = { ...ref, refs: [{ type: "audio", file_path: "/media/voice.wav" }] };
  const run = vi.fn<typeof comfyApi.run>().mockResolvedValue({ outputs: [], prompt_id: "audio" });
  const fetchMedia = vi.fn(async () => new Blob(["sound"], { type: "audio/wav" }));
  const settings = vi.fn<typeof comfyApi.settings>().mockResolvedValue({ comfy_target: "local" } as Awaited<ReturnType<typeof comfyApi.settings>>);
  await executeSceneComfy(runOptions([audioTarget(), audio], [autoEdge]), { run, fetchMedia, settings });
  expect(run.mock.calls[0][2]![0]).toMatchObject({ type: "audio", role: "@Audio1", target: { node_id: "10", field: "audio" }, blob: expect.any(Blob) });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ outputs: [], prompt_id: "p" }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  await comfyApi.run(audioContent, {}, run.mock.calls[0][2], undefined, undefined, 1);
  const form = fetch.mock.calls[0][1]!.body as FormData;
  expect(JSON.parse(form.get("media_meta") as string)[0]).toMatchObject({ type: "audio", role: "@Audio1", target: { node_id: "10", field: "audio" } });
  const legacy = audioTarget(); delete legacy.comfyCfg!.inputBindingVersion;
  run.mockClear(); fetchMedia.mockClear(); settings.mockClear();
  await executeSceneComfy(runOptions([legacy, audio], [autoEdge]), { run, fetchMedia, settings });
  expect(run.mock.calls[0]).toEqual([audioContent, legacy.comfyCfg!.paramValues, [], undefined, undefined, undefined,
    { workspace: { scope: "unknown", id: null, name: null }, editedKeys: [], isCurrent: expect.any(Function) }]);
  expect(run.mock.calls[0][2]).toEqual([]);
  expect(fetchMedia).not.toHaveBeenCalled(); expect(settings).not.toHaveBeenCalled();
});

it("무선 해석은 목적 칸과 선택 항목 번호로 중복을 구분한다", () => {
  const cards: SceneCard[] = [target(), ref, { id: "out", kind: "output", x: 0, y: 0 }, { id: "in", kind: "input", x: 0, y: 0, channel: "out" }];
  const edges = [{ id: "wireless", from: "r", to: "out" }, edge("1|image", "in", 0), edge("2|image", "in", 0)];
  const resolved = resolvePortEdges(new Map(cards.map(card => [card.id, card])), [...edges, { ...edges[1], id: "duplicate" }]);
  expect(resolved.filter(item => item.to === "c")).toMatchObject([
    { from: "r", comfyInput: "1|image", comfySourceIndex: 0 }, { from: "r", comfyInput: "2|image", comfySourceIndex: 0 },
  ]);
  expect(prepared(cards, edges).media.map(item => item.target?.node_id)).toEqual(["1", "2"]);
});

it("파일·씬·백업용 직렬화와 복사/잘라내기 후 붙여넣기가 목적과 항목 번호를 보존한다", () => {
  const original = scene([target(), ref], [edge("2|image", "r", 0), edge("1|image", "r", 0)]);
  const restored = readStoredScene({ ...original, ...JSON.parse(exportSceneText(original)).scene });
  expect(restored.cards[0].comfyCfg?.inputBindingVersion).toBe(1);
  expect(restored.edges).toEqual(original.edges);
  expect(parseSceneImport(exportSceneText(original)).edges).toEqual(original.edges);
  let id = 0;
  const clipboard = copySceneSelection(original.cards, original.edges, ["r", "c"]);
  for (const cut of [false, true]) {
    const pasted = pasteSceneClipboard(cut ? [] : original.cards, cut ? [] : original.edges, clipboard, () => `paste-${++id}`);
    expect(pasted.edges.slice(-2).map(item => [item.comfyInput, item.comfySourceIndex])).toEqual([["2|image", 0], ["1|image", 0]]);
    expect(pasted.cards.find(card => pasted.pastedCardIds.has(card.id) && card.kind === "comfy")?.comfyCfg?.inputBindingVersion).toBe(1);
  }
});

it("C1 잘못된 버전·목적 표식도 파일과 IDB·허브 수신에서 보존해 옛 자동 주입으로 돌리지 않는다", () => {
  const bad = scene([target()], [{ ...edge("1|image"), comfyInput: 1, comfySourceIndex: -1 } as unknown as SceneEdge]);
  bad.cards[0].comfyCfg!.inputBindingVersion = "1" as unknown as 1;
  for (const value of [cleanSceneComfyBindings(bad), readStoredScene(bad), parseSceneImport(exportSceneText(bad))]) {
    expect(value.cards[0].comfyCfg?.inputBindingVersion).toBe(-1);
    expect(value.edges[0]).toMatchObject({ comfyInput: "!invalid", comfySourceIndex: -1 });
    expect(() => prepared(value.cards, value.edges)).toThrow();
  }
  expect(cleanSceneComfyBindings(scene())).toEqual(scene());
});

it("리뷰 5: 깨진 cards·edges 목록은 던지지 않고 원문 그대로 두며(비우면 다음 저장에 원문이 덮임) 정상 씬도 그대로 둔다", () => {
  const good = scene();
  for (const shape of [{ cards: undefined, edges: null }, { cards: {}, edges: "broken" }, { cards: good.cards, edges: "broken" }]) {
    const broken = { ...good, ...shape } as unknown as Scene;
    expect(cleanSceneComfyBindings(broken)).toBe(broken);
  }
  // IDB 씬 열쇠의 null 은 조립(sceneStore assembleScenes)이 조용히 버린다 — 여기서 던지면 모든 씬 불러오기가 막힌다(리뷰 재확인 낮음 1).
  expect(cleanSceneComfyBindings(null as unknown as Scene)).toBeNull();
  expect(cleanSceneComfyBindings(good)).toBe(good);
});

it("저장·IDB 재열기 뒤에도 목적과 버전이 남고 정상 옛 씬은 읽기 검사로 변하지 않는다", async () => {
  const value = scene([target(), ref], [edge("2|image", "r", 0)]);
  saveScenes(null, [value]); await settleSceneStoreForTest();
  await reloadSceneStoreForTest(); await initSceneStore(() => ({}), { state: "committed", generation: "bindings-test" }, () => true);
  expect(listPersistedScenes(null)[0].edges).toEqual(value.edges);
  expect(listPersistedScenes(null)[0].cards[0].comfyCfg?.inputBindingVersion).toBe(1);
  expect(restoreCanvasDocuments(getAccountNamespace(), [{ ...value, id: "full-bindings" }]).ok).toBe(true);
  expect(mergeScenesFromBackup(null, [{ ...value, id: "backup-bindings" }]).ok).toBe(true);
  await settleSceneStoreForTest();
  for (const id of ["full-bindings", "backup-bindings"])
    expect(listPersistedScenes(null).find(item => item.id === id)?.edges).toEqual(value.edges);
  const legacy = scene([target(true), ref], [{ id: "old", from: "r", to: "c" }]);
  expect(cleanSceneComfyBindings(legacy)).toBe(legacy);
  const before = JSON.stringify(legacy);
  expect(comfyVisibleExposed(legacy.cards[0], new Map(legacy.cards.map(card => [card.id, card])), legacy.edges)).toContain("2|image");
  prepared(legacy.cards, legacy.edges);
  expect(JSON.stringify(legacy)).toBe(before);
});

it("목적·항목 번호·listOrder·실제 y→x 수집 순서가 실행 지문에 들어간다", () => {
  const cards = [target(), ref, { ...ref, id: "r2", y: 40 }, { id: "list", kind: "list" as const, x: 0, y: 0, listOrder: ["r", "r2"] }];
  const links = [edge("2|image", "list", 0), { id: "lr", from: "r", to: "list", order: 0 }, { id: "lr2", from: "r2", to: "list", order: 1 }];
  const fingerprint = (es = links) => comfySceneFingerprints(scene(cards, es), "c")!.inputFp;
  const first = fingerprint();
  expect(fingerprint([{ ...links[0], comfyInput: "1|image" }, ...links.slice(1)])).not.toBe(first);
  expect(fingerprint([{ ...links[0], comfySourceIndex: 1 }, ...links.slice(1)])).not.toBe(first);
  cards[3].listOrder = ["r2", "r"];
  expect(fingerprint()).not.toBe(first);
  const direct = [edge("1|image", "r"), { ...edge("2|image", "r2"), order: 1 }];
  const prior = fingerprint(direct);
  cards[1].y = 100;
  expect(fingerprint(direct)).not.toBe(prior); // edge.order가 있어도 미디어는 y→x
});

it("SVG·GPU가 함께 쓰는 선 기하는 각 목적 입력점의 높이로 끝난다", () => {
  const c = target(), cards = [c, text], edges = [edge("6|text"), edge("7|text")];
  const geometry = buildEdgeGeometry({ edges, cardsById: new Map(cards.map(card => [card.id, card])),
    cardSize: card => ({ w: card.w || 152, h: card.h || 130 }), laneDelta: () => 0,
    edgeRoles: new Map(edges.map(item => [item.id, "text"])), inEdges: new Map(), inEdgesLaned: new Map(), outEdges: new Map() });
  expect(geometry.edges.map(item => item.y2)).toEqual(edges.map(item => Math.round(c.y + 75 + comfyPortDelta(c, item.comfyInput!))));
  expect(geometry.edges[0].y2).not.toBe(geometry.edges[1].y2);
});

it("K7 옛 복수 미디어 선은 나누지 않고 자동 선으로 전환하며 출력 전 상류 Comfy도 허용한다", () => {
  const c = target(true); c.comfyCfg!.paramExposed = ["6|text", "7|text"];
  const r = { ...ref, refs: [...ref.refs!, { type: "image", file_path: "/media/two.png" }, { type: "video", file_path: "/media/clip.mp4" }] };
  const edges = [{ id: "old", from: "r", to: "c" }, { id: "text", from: "t", to: "c" }];
  const before = JSON.stringify([c, edges]);
  const upgraded = upgradeComfyInputBindings("c", [c, r, text], edges, {});
  expect(upgraded.edges.filter(item => item.from === "r").map(item => [item.comfyInput, item.comfySourceIndex])).toEqual([
    [undefined, undefined], // K7이 1차 구현의 목적별 선 나누기를 대체한다.
  ]);
  expect(upgraded.edges.filter(item => item.from === "t").map(item => item.comfyInput)).toEqual(["6|text", "7|text"]);
  expect(JSON.stringify([c, edges])).toBe(before);
  const media = prepared([{ ...c, comfyCfg: upgraded.cfg }, r, text], upgraded.edges).media;
  expect(media.map(item => [item.target?.node_id, item.comfySourceIndex])).toEqual([["2", undefined], ["1", undefined], ["3", undefined]]);
  const pending = upgradeComfyInputBindings("c", [c, { id: "up", kind: "comfy", x: 0, y: 0 }], [{ id: "pending", from: "up", to: "c" }], {});
  expect(pending.edges).toEqual([{ id: "pending", from: "up", to: "c", role: "ref" }]);
});

it("연결됐지만 미디어가 없거나 여러 개인 경우·번호가 범위를 벗어나면 실행하지 않는다", async () => {
  for (const refs of [[], [...ref.refs!, ...ref.refs!]]) {
    const run = vi.fn();
    await expect(executeSceneComfy(runOptions([target(), { ...ref, refs }], [edge("2|image", "r")]), { run })).rejects.toThrow("입력");
    expect(run).not.toHaveBeenCalled();
  }
  expect(() => prepared([target(), ref], [edge("2|image", "r", 1)])).toThrow("입력");
  expect(() => prepared([target(), text], [{ id: "missing", from: "t", to: "c" }])).toThrow("목적 칸");
  expect(() => prepared([target(), { id: "in", kind: "input", x: 0, y: 0 }], [edge("2|image", "in")])).toThrow("입력을 찾을 수");
});

it("글 출력이 아직 없는 Comfy·텍스트 리스트는 실행을 멈추고 빈 글 출력은 그대로 넣는다", () => {
  const up: SceneCard = { id: "up", kind: "comfy", x: 0, y: 0, comfyCfg: {
    content: '{"1":{"class_type":"ShowText","inputs":{"text":"파일 글"}}}',
    paramValues: { "1|text": "입력 글로 대체하면 안 됨" }, params: [{ key: "1|text", label: "text", type: "text" }],
  } };
  expect(() => prepared([target(), up], [edge("6|text", "up")])).toThrow("글을 아직");
  up.comfyCfg!.outputs = [{ kind: "text", text: "" }];
  expect(prepared([target(), up], [edge("6|text", "up")]).drivenParamValues["6|text"]).toBe("");
  const list: SceneCard = { id: "texts", kind: "list", x: 0, y: 0 };
  const edges = [edge("6|text", "texts"), { id: "up-list", from: "up", to: "texts" }];
  up.comfyCfg!.outputs = [];
  expect(() => prepared([target(), up, list], edges)).toThrow("글을 아직");
  const blank = { ...text, text: "" };
  expect(prepared([target(), blank, ref], [edge("6|text"), { id: "ref-text", from: "r", to: "t" }])
    .drivenParamValues["6|text"]).toBe(""); // 글 카드의 레퍼런스 선은 글 입력이 아니다
});

it("미디어 0개는 파일값을 유지하고 Blob부터 직렬화까지 목적·항목 번호를 보존한다", async () => {
  const run = vi.fn<typeof comfyApi.run>().mockResolvedValue({ outputs: [], prompt_id: "p" });
  const fetchMedia = vi.fn(async () => new Blob(["bytes"]));
  await executeSceneComfy(runOptions([target()], []), { run, fetchMedia });
  expect(run.mock.calls[0]).toEqual([content, target().comfyCfg!.paramValues, [], undefined, undefined, 1,
    { workspace: { scope: "unknown", id: null, name: null }, editedKeys: [], isCurrent: expect.any(Function) }]);
  const boundMedia = await executeSceneComfy(runOptions([target(), ref], [edge("2|image", "r", 0)]), { run, fetchMedia });
  expect(boundMedia.inputSnapshot.media[0]).toMatchObject({ target: { node_id: "2", field: "image" }, comfySourceIndex: 0 });
  expect(run.mock.calls[1][2]![0]).toMatchObject({ target: { node_id: "2", field: "image" }, comfySourceIndex: 0, blob: expect.any(Blob) });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ outputs: [], prompt_id: "p" }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  await comfyApi.run(content, {}, run.mock.calls[1][2], undefined, undefined, 1);
  const form = fetch.mock.calls[0][1]!.body as FormData;
  expect(form.get("input_binding_version")).toBe("1");
  expect(JSON.parse(form.get("media_meta") as string)).toMatchObject([{ target: { node_id: "2", field: "image" }, source_index: 0 }]);
});

it("목적 칸만 다운로드 중에 바뀌어도 제출을 멈추고 옛 허브에는 버전 1 요청을 보내지 않는다", async () => {
  let edges = [edge("2|image", "r")];
  const run = vi.fn();
  await expect(executeSceneComfy({ ...runOptions([target(), ref], edges), getLiveEdges: () => edges }, {
    run, fetchMedia: async () => { edges = [edge("1|image", "r")]; return new Blob(["b"]); },
  })).rejects.toBeInstanceOf(SceneComfyRunSupersededError);
  setHubFeatures([]);
  await expect(executeSceneComfy(runOptions([target()], []), { run })).rejects.toThrow("지원하지 않습니다");
  expect(run).not.toHaveBeenCalled();
  await executeSceneComfy(runOptions([target(true)], []), { run: vi.fn(async () => ({ outputs: [], prompt_id: "p" })) });
});

it("옛 카드 실행 요청에는 목적·버전·선택 항목을 새로 붙이지 않는다", async () => {
  const cards = [target(true), text, ref], edges = [{ id: "r", from: "r", to: "c" }, { id: "t", from: "t", to: "c" }];
  const before = JSON.stringify([cards, edges]);
  const run = vi.fn<typeof comfyApi.run>().mockResolvedValue({ outputs: [], prompt_id: "p" });
  setHubFeatures([]);
  await executeSceneComfy(runOptions(cards, edges), { run, fetchMedia: async () => new Blob(["b"]) });
  expect(run.mock.calls[0]).toHaveLength(7);
  expect(run.mock.calls[0].slice(3)).toEqual([undefined, undefined, undefined,
    { workspace: { scope: "unknown", id: null, name: null }, editedKeys: [], isCurrent: expect.any(Function) }]);
  expect(run.mock.calls[0][1]).toMatchObject({ "6|text": "linked", "7|text": "linked" });
  expect(run.mock.calls[0][2]![0]).not.toHaveProperty("target");
  expect(run.mock.calls[0][2]![0]).not.toHaveProperty("comfySourceIndex");
  expect(JSON.stringify([cards, edges])).toBe(before);
  const shape = JSON.parse(prepared(cards, edges).inputFingerprint);
  expect(Object.keys(shape)).toEqual(["edges", "cards", "drivenParamValues", "textParamKeys"]);
});

it("C1 역할 해제만 선을 같은 Undo로 지우며 P·메타·API 교체는 무효 선도 보존한다", async () => {
  await comfyApi.parse(content); // L5: 실제 첫 역할 편집처럼 현재 노드 정보를 준비한다.
  const c = target(true); c.comfyCfg!.paramExposed = ["6|text"];
  const r = { ...ref, refs: [...ref.refs!, { type: "image", file_path: "/media/two.png" }] };
  let current: CanvasSnapshot = { cards: [c, r], edges: [{ id: "old", from: "r", to: "c" }], groups: [] };
  let session!: ReturnType<typeof useCanvasSession>;
  const save = vi.fn(); const error = vi.fn();
  const before = JSON.stringify(current);
  const baseline = upgradeComfyInputBindings("c", current.cards, current.edges, {});
  const baselineCards = current.cards.map(card => card.id === "c" ? { ...card, comfyCfg: baseline.cfg } : card);
  const assignedBefore = prepared(baselineCards, baseline.edges);
  clearSceneHistory("binding-session");
  function Harness() {
    const [cards, setCards] = useState(current.cards), [edges, setEdges] = useState(current.edges);
    const [groups, setGroups] = useState(current.groups);
    const cardsRef = useRef(cards), edgesRef = useRef(edges), groupsRef = useRef(groups);
    cardsRef.current = cards; edgesRef.current = edges; groupsRef.current = groups;
    current = { cards, edges, groups };
    session = useCanvasSession({ sceneId: "binding-session", initialSnapshot: JSON.parse(before), sceneIdRef: useRef("binding-session"),
      cardsRef, edgesRef, groupsRef, setCards, setEdges, setGroups, frozenRef: useRef(false), layerMoveRef: useRef(null),
      clearSelection: () => {}, onChange: save, onComfyLayoutError: error });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  await act(async () => {});
  expect(save).not.toHaveBeenCalled(); // 보기만 해서는 저장·Undo 없음
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "c", expectedContent: content,
    key: "7|text", role: "prompt", param: { key: "7|text", label: "negative", type: "text", inputType: "STRING" } }); });
  expect(error).not.toHaveBeenCalled();
  expect(current.cards[0].comfyCfg).toMatchObject({ inputBindingVersion: 3, inputRoles: {
    "1|image": "multimodal", "2|image": "multimodal", "3|video": "multimodal", "4|file": "multimodal", "6|text": "prompt", "7|text": "prompt",
  } }); // 옛 카드 첫 역할 편집은 모든 로더를 표시한다(K7).
  expect(current.edges).toEqual([{ id: "old", from: "r", to: "c", role: "ref", comfyInput: `$ref|${current.cards[0].comfyCfg!.inputNodeOf!["1|image"]}` }]);
  expect(prepared(current.cards, current.edges).media).toEqual(assignedBefore.media);
  expect(prepared(current.cards, current.edges).drivenParamValues).toEqual(assignedBefore.drivenParamValues);
  const converted = JSON.stringify(current);
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(before);
  act(() => { session.redo(); }); expect(JSON.stringify(current)).toBe(converted);
  const savedBeforeRefusal = save.mock.calls.length;
  act(() => { session.commit({ type: "connectCards", pairs: [["r", "c"]], comfyInput: "1|image" }); });
  expect(JSON.stringify(current)).toBe(converted); // v2는 고정 미디어 점을 만들지 않는다.
  expect(save.mock.calls.length).toBe(savedBeforeRefusal);
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(before); // 거절은 Undo 칸도 만들지 않는다.
  act(() => { session.redo(); }); expect(JSON.stringify(current)).toBe(converted);
  for (const key of ["1|image", "2|image", "3|video"]) act(() => {
    session.commit({ type: "setComfyInputRole", cardId: "c", expectedContent: content, key });
  });
  expect(current.edges).toHaveLength(1); // 마지막 Multimodal 해제 전에는 보존
  const beforeOff = JSON.stringify(current);
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "c", expectedContent: content, key: "4|file" }); });
  expect(current.edges).toEqual([]);
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(beforeOff);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c", cfg: { paramExposed: [], params: [] } }); });
  expect(current.cards[0].comfyCfg?.inputRoles?.["7|text"]).toBe("prompt");
  expect(current.edges).toHaveLength(1);
  act(() => { session.commit({ type: "refreshComfyMetadata", cardId: "c", expectedContent: content, nodeCount: 9, choices: {} }); });
  expect(current.cards[0].comfyCfg?.inputRoles?.["7|text"]).toBe("prompt");
  const beforeReplace = JSON.stringify(current);
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "c", workflow: { content, name: "replacement", nodeCount: 9 } }); });
  expect(current.edges).toHaveLength(1); // 무효 Multimodal 선도 보존하고 실행만 막는다.
  expect(() => prepared(current.cards, current.edges)).toThrow();
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(beforeReplace);
});

it.each(["media", "text", "wireless"])("리뷰 2: 옛 카드 seed 노출 저장은 전환 없이 선 그대로·저장 한 번 (%s)", async (kind) => {
  const c = target(true); c.comfyCfg!.paramExposed = ["6|text"];
  const source: SceneCard = kind === "wireless" ? { id: "in", kind: "input", x: 0, y: 0 }
    : kind === "text" ? text : { ...ref, refs: [...ref.refs!, { type: "audio", file_path: "/media/voice.wav" }] };
  const links: SceneEdge[] = kind === "text" ? [{ id: "a", from: "t", to: "c" }, { id: "b", from: "t2", to: "c" }]
    : [{ id: "old", from: source.id, to: "c" }];
  let current: CanvasSnapshot = { cards: [c, source, ...(kind === "text" ? [{ ...text, id: "t2" }] : [])], edges: links, groups: [] };
  const before = JSON.stringify(current), save = vi.fn(), error = vi.fn();
  const sceneId = `seed-only-${kind}`;
  let session!: ReturnType<typeof useCanvasSession>;
  clearSceneHistory(sceneId);
  function Harness() {
    const [cards, setCards] = useState(current.cards), [edges, setEdges] = useState(current.edges), [groups, setGroups] = useState(current.groups);
    const cardsRef = useRef(cards), edgesRef = useRef(edges), groupsRef = useRef(groups);
    cardsRef.current = cards; edgesRef.current = edges; groupsRef.current = groups;
    current = { cards, edges, groups };
    session = useCanvasSession({ sceneId, initialSnapshot: JSON.parse(before), sceneIdRef: useRef(sceneId), cardsRef, edgesRef, groupsRef,
      setCards, setEdges, setGroups, frozenRef: useRef(false), layerMoveRef: useRef(null), clearSelection: () => {}, onChange: save, onComfyLayoutError: error });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  await act(async () => {});
  save.mockClear();
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c", cfg: {
    paramExposed: ["6|text", "8|seed"], params: c.comfyCfg!.params,
  } }); });
  expect(error).not.toHaveBeenCalled();
  // 첫 편집 때 세션이 편집 전 판을 한 번 더 쓴다(2A-1 밖 기존 동작) — 횟수가 아니라 어느 저장에도 전환·선 변화가 없음을 본다.
  expect(save).toHaveBeenCalled();
  for (const [snap] of save.mock.calls) {
    expect(snap.cards[0].comfyCfg).not.toHaveProperty("inputBindingVersion");
    expect(snap.edges).toEqual(links);
  }
  expect(save.mock.calls.at(-1)![0].cards[0].comfyCfg?.paramExposed).toEqual(["6|text", "8|seed"]);
  expect(current.cards[0].comfyCfg).not.toHaveProperty("inputBindingVersion");
  expect(current.edges).toEqual(links);
  expect(current.cards[0].comfyCfg?.paramExposed).toEqual(["6|text", "8|seed"]);
  act(() => { session.undo(); });
  expect(JSON.stringify(current)).toBe(before);
});

it("keeps_inactive_bindings_across_option_switch_save_and_undo", async () => {
  const f = dynamicFixture();
  let current: CanvasSnapshot = { cards: [f.card, f.ref], edges: f.edges, groups: [] };
  const before = JSON.stringify(current), save = vi.fn();
  let session!: ReturnType<typeof useCanvasSession>;
  const sceneId = "dynamic-binding-undo";
  clearSceneHistory(sceneId);
  function Harness() {
    const [cards, setCards] = useState(current.cards), [edges, setEdges] = useState(current.edges), [groups, setGroups] = useState(current.groups);
    const cardsRef = useRef(cards), edgesRef = useRef(edges), groupsRef = useRef(groups);
    cardsRef.current = cards; edgesRef.current = edges; groupsRef.current = groups; current = { cards, edges, groups };
    session = useCanvasSession({ sceneId, initialSnapshot: JSON.parse(before), sceneIdRef: useRef(sceneId), cardsRef, edgesRef, groupsRef,
      setCards, setEdges, setGroups, frozenRef: useRef(false), layerMoveRef: useRef(null), clearSelection: () => {}, onChange: save });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(Harness)));
  expect(save).not.toHaveBeenCalled();
  act(() => { session.commit({ type: "editComfyParam", cardId: f.card.id, key: "7|model", value: "other" }); session.flush(); });
  expect(current.edges).toEqual(f.edges);
  expect(current.cards[0].comfyCfg!.inputRoles!["7|model.reference_images"]).toBe("multimodal");
  expect(comfyInputPorts(current.cards[0].comfyCfg)[0].enabled).toBe(false);
  expect(() => prepareSceneComfyInputs(f.card.id, current.cards[0].comfyCfg!.paramValues!, current.cards, current.edges, {}, {})).toThrow("저장된 역할");
  const value: Scene = { id: sceneId, name: sceneId, created_at: 1, ...current };
  const reopened = readStoredScene({ ...value, ...parseSceneImport(exportSceneText(value)) });
  expect(reopened.edges).toEqual(f.edges);
  expect(reopened.cards[0].comfyCfg!.inputRoles).toEqual(f.card.comfyCfg!.inputRoles);
  const clipboard = copySceneSelection(current.cards, current.edges, new Set(current.cards.map(card => card.id)));
  expect(JSON.stringify(clipboard)).toContain("model.reference_images");
  act(() => { session.undo(); });
  expect(current.edges).toEqual(f.edges);
  expect(comfyInputPorts(current.cards[0].comfyCfg)[0].enabled).toBe(true);
  expect(prepareSceneComfyInputs(f.card.id, {}, current.cards, current.edges, {}, {}).media).toHaveLength(2);
});

it("metadata_cache_is_scoped_to_account_and_authentication_without_scene_writes", () => {
  const account = getAccountScope(), token = getAuthToken();
  const f = dynamicFixture(), before = JSON.stringify(f.card);
  try {
    setAccountScope("metadata-a"); setAuthToken("fake-a"); cacheComfyMetadata(f.content, f.metadata);
    expect(comfyMetadataFor(f.content)).toBe(f.metadata);
    setAccountScope("metadata-b"); expect(comfyMetadataFor(f.content)).toBeUndefined();
    setAccountScope("metadata-a"); setAuthToken("fake-b"); expect(comfyMetadataFor(f.content)).toBeUndefined();
    setAuthToken("fake-a"); expect(comfyMetadataFor(f.content)).toBe(f.metadata);
    expect(JSON.stringify(f.card)).toBe(before);
  } finally { setAccountScope(account); setAuthToken(token); invalidateComfyMetadata(); }
});

it("persisted_fingerprints_do_not_depend_on_transient_metadata_or_new_prompt_fields", () => {
  const f = dynamicFixture();
  const raw = JSON.parse(f.content); delete raw["7"].inputs["model.prompt"];
  f.card.comfyCfg!.content = JSON.stringify(raw);
  f.card.comfyCfg!.inputRoles = { "7|model.prompt": "prompt" };
  cacheComfyMetadata(f.card.comfyCfg!.content!, f.metadata);
  const value: Scene = { id: "metadata-fp", name: "fp", created_at: 1, cards: [f.card], edges: [] };
  const before = comfySceneFingerprints(value, f.card.id);
  invalidateComfyMetadata();
  expect(comfySceneFingerprints(value, f.card.id)).toEqual(before);
  cacheComfyMetadata(f.card.comfyCfg!.content!, {});
  expect(comfySceneFingerprints(value, f.card.id)).toEqual(before);
});

it("persisted_fingerprints_keep_wireless_dynamic_edges_when_metadata_is_unavailable", () => {
  const f = dynamicFixture();
  const value: Scene = { id: "wireless-metadata-fp", name: "fp", created_at: 1,
    cards: [f.card, f.ref, { id: "out", kind: "output", x: 0, y: 0 }, { id: "in", kind: "input", x: 50, y: 0, channel: "out" }],
    edges: [{ id: "to-out", from: f.ref.id, to: "out" }, { id: "wireless-to-comfy", from: "in", to: f.card.id }] };
  const before = comfySceneFingerprints(value, f.card.id);
  expect(prepareSceneComfyInputs(f.card.id, {}, value.cards, value.edges, {}, {}).media).toHaveLength(2);
  invalidateComfyMetadata();
  expect(comfySceneFingerprints(value, f.card.id)).toEqual(before);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, value.cards, value.edges, {}, {})).toThrow("저장된 역할");
});

it.each(["manual", "file"])("review v2: one of two Prompt bindings changes only its destination (%s fallback)", async fallback => {
  const c = v2Target();
  if (fallback === "file") delete c.comfyCfg!.paramValues!["7|text"];
  const cards = [c, text], edges = [edge("6|text")], untouched = fallback === "manual" ? "manual negative" : "negative";
  const expected = { "6|text": "linked", "7|text": untouched, "8|seed": 42 };
  const before = JSON.stringify(c.comfyCfg);
  const input = prepared(cards, edges);
  expect(input.drivenParamValues).toEqual(expected);
  const rows = comfyInputPorts(c.comfyCfg).filter(port => port.type === "text").map(port => [port.key,
    driveTextParams(c.id, c.comfyCfg!.paramValues!, c.comfyCfg!.params, cards, edges, {})[port.key]]);
  expect(rows).toEqual([["6|text", "linked"], ["7|text", untouched]]); // 바깥 입력 행과 같은 목록/값 함수
  expect(comfyInputPromptTextOf(c.id, new Map(cards.map(card => [card.id, card])), edges)).toBe(`linked\n${untouched}`);
  const outputs = [{ kind: "image" as const, url: "/synthetic-result.png" }];
  const run = vi.fn<typeof comfyApi.run>().mockResolvedValue({ outputs, prompt_id: "synthetic" });
  const executed = await executeSceneComfy(runOptions(cards, edges), { run });
  expect(run.mock.calls[0][1]).toEqual(expected);
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  const context = { sceneIdRef: { current: "two-prompts" }, cardsRef: { current: cards }, edgesRef: { current: edges },
    genDataRef: { current: {} }, refParents: {}, commitDocument: vi.fn(() => true), isOperationCurrent: () => true };
  await saveSceneComfyToLibrary(c.id, { silent: true, outputs }, context);
  await saveSceneComfyToLibrary(c.id, { silent: true, outputs, inputSnapshot: executed.inputSnapshot }, context);
  expect(save.mock.calls.map(([payload]) => payload.prompt)).toEqual([`linked\n${untouched}`, `linked\n${untouched}`]);
  expect(JSON.stringify(c.comfyCfg)).toBe(before);
});

it.each([true, false])("review B4: Option toggles keep legacy/v1 version, edges, values and one Undo (legacy=%s)", legacy => {
  const c = target(legacy); c.comfyCfg!.paramExposed = ["2|image", "6|text"];
  const links = [edge("2|image", "r")];
  let current: CanvasSnapshot = { cards: [c, ref], edges: links, groups: [] };
  const before = JSON.stringify(current), sceneId = `option-only-${legacy}`, save = vi.fn(), error = vi.fn();
  let session!: ReturnType<typeof useCanvasSession>;
  clearSceneHistory(sceneId);
  function Harness() {
    const [cards, setCards] = useState(current.cards), [edges, setEdges] = useState(current.edges), [groups, setGroups] = useState(current.groups);
    const cardsRef = useRef(cards), edgesRef = useRef(edges), groupsRef = useRef(groups);
    cardsRef.current = cards; edgesRef.current = edges; groupsRef.current = groups; current = { cards, edges, groups };
    session = useCanvasSession({ sceneId, initialSnapshot: JSON.parse(before), sceneIdRef: useRef(sceneId), cardsRef, edgesRef, groupsRef,
      setCards, setEdges, setGroups, frozenRef: useRef(false), layerMoveRef: useRef(null), clearSelection: () => {}, onChange: save, onComfyLayoutError: error });
    return null;
  }
  root = createRoot(document.createElement("div")); act(() => root!.render(createElement(Harness)));
  const option = { type: "setComfyInputRole" as const, cardId: "c", expectedContent: content, key: "8|seed", optionOnly: true as const,
    param: { key: "8|seed", label: "seed", type: "number" as const, inputType: "INT" } };
  act(() => { expect(session.commit({ ...option, role: "option" })).toBe(true); });
  expect(current.cards[0].comfyCfg?.inputBindingVersion).toBe(legacy ? undefined : 1);
  expect(current.cards[0].comfyCfg).not.toHaveProperty("inputRoles");
  expect(current.cards[0].comfyCfg?.paramExposed).toContain("8|seed");
  expect(current.cards[0].comfyCfg?.paramValues).toEqual(c.comfyCfg!.paramValues); expect(current.edges).toEqual(links);
  const enabled = JSON.stringify(current);
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(before);
  act(() => { session.redo(); }); expect(JSON.stringify(current)).toBe(enabled);
  act(() => { expect(session.commit(option)).toBe(true); });
  expect(current.cards[0].comfyCfg?.paramExposed).not.toContain("8|seed");
  expect(current.cards[0].comfyCfg?.inputBindingVersion).toBe(legacy ? undefined : 1);
  expect(current.edges).toEqual(links); expect(error).not.toHaveBeenCalled();
  act(() => { session.undo(); }); expect(JSON.stringify(current)).toBe(enabled);
});

it("review B2: v2 ports and candidates reuse cfg caches and invalidate for values, roles, metadata and auth", () => {
  const f = dynamicFixture(), cfg = f.card.comfyCfg!;
  const ports = comfyInputPorts(cfg), candidates = comfyMultimodalCandidates(cfg);
  expect(comfyInputPorts(cfg)).toBe(ports); expect(comfyMultimodalCandidates(cfg)).toBe(candidates);
  cfg.paramValues = { "7|model": "other" };
  const switched = comfyInputPorts(cfg);
  expect(switched).not.toBe(ports); expect(switched[0].enabled).toBe(false);
  expect(comfyInputPorts(cfg)).toBe(switched); expect(comfyMultimodalCandidates(cfg)).not.toBe(candidates);
  cfg.paramValues = {}; delete cfg.inputRoles!["7|model.reference_images"];
  const cleared = comfyInputPorts(cfg); expect(cleared[0].enabled).toBe(false); expect(cleared[0].reason).not.toContain("현재 옵션");
  cfg.inputRoles!["7|model.reference_images"] = "multimodal";
  const restored = comfyInputPorts(cfg); expect(restored[0].enabled).toBe(true);
  cacheComfyMetadata(f.content, f.metadata); // 같은 메타 객체라도 개정 번호가 바뀌면 새로 계산한다.
  expect(comfyInputPorts(cfg)).not.toBe(restored); expect(comfyMultimodalCandidates(cfg)).not.toBe(candidates);
  const token = getAuthToken();
  try { setAuthToken("fake-cache-switch"); expect(comfyInputPorts(cfg)[0].enabled).toBe(false); }
  finally { setAuthToken(token); }
  expect(comfyInputPorts(cfg)[0].enabled).toBe(true);
});

it("v3 Ref별 묶음과 Text별 실제 칸을 독립 배정한다", () => {
  const f = v3Fixture(), result = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {});
  expect(result.media.map(item => [item.type, item.target])).toEqual([
    ["image", { node_id: "7", group: "model.reference_images" }], ["image", { node_id: "7", group: "model.reference_images" }],
    ["video", { node_id: "7", group: "model.reference_videos" }],
  ]);
  expect(result.drivenParamValues).toMatchObject({ "7|model.prompt": "first linked", "8|text": "second linked" });
  expect(Object.keys(result.drivenParamValues).some(key => key.startsWith("$"))).toBe(false);
  expect(result.textParamKeys).toEqual(["7|model.prompt", "8|text"]);
  f.card.comfyCfg!.inputNodeOf!["8|text"] = "t1";
  const shared = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges.filter(edge => edge.id !== "text2"), {}, {});
  expect(shared.drivenParamValues).toMatchObject({ "7|model.prompt": "first linked", "8|text": "first linked" });
});

it("v3 Ref 여러 소스 허용·같은 소스 중복 거절·Text 한 선·목적 없는 연결 거절", () => {
  const f = v3Fixture(), map = new Map(f.cards.map(card => [card.id, card]));
  const snapshot = { cards: f.cards, edges: [], groups: [] };
  expect(applyCanvasEdit(snapshot, { type: "connectCards", pairs: [[f.ref.id, f.card.id]] }, {})).toBeNull();
  const one = applyCanvasEdit(snapshot, { type: "connectCards", pairs: [[f.ref.id, f.card.id]], comfyInput: "$ref|r1" }, {})!.snapshot;
  expect(applyCanvasEdit(one, { type: "connectCards", pairs: [[f.ref.id, f.card.id]], comfyInput: "$ref|r1" }, {})).toBeNull();
  expect(applyCanvasEdit(one, { type: "connectCards", pairs: [[f.ref.id, f.card.id]], comfyInput: "$ref|r2" }, {})!.snapshot.edges).toHaveLength(2);
  expect(applyCanvasEdit(one, { type: "connectCards", pairs: [[f.video.id, f.card.id]], comfyInput: "$ref|r1" }, {})!.snapshot.edges).toHaveLength(2);
  expect(comfyConnectionReason(f.ref, f.card, map, [])).toContain("목적");
  expect(() => prepareSceneComfyInputs(f.card.id, {}, f.cards, [...f.edges, { ...f.edges[0], id: "duplicate" }], {}, {})).toThrow("둘 이상");
  expect(() => prepareSceneComfyInputs(f.card.id, {}, f.cards, [...f.edges, { id: "duplicate-text", from: f.text2.id, to: f.card.id, comfyInput: "$text|t1" }], {}, {})).toThrow("둘 이상");
});

it("v3 넘침은 해당 Ref 번호로 안내하고 빈 노드의 선을 실행하지 않는다", () => {
  const f = v3Fixture();
  f.ref.refs!.push({ type: "image", file_path: "/media/third.png" }, { type: "image", file_path: "/media/fourth.png" });
  expect(() => prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {})).toThrow(/Ref 1/);
  f.card.comfyCfg!.inputRoles = { "7|model.prompt": "prompt" };
  f.card.comfyCfg!.inputNodeOf = { "7|model.prompt": "t1" };
  expect(comfyInputPorts(f.card.comfyCfg)[0]).toMatchObject({ enabled: false, reason: "안쪽 Ref 1 에 이은 칸이 없습니다" });
  expect(() => prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {})).toThrow("안쪽 Ref 1");
});

it("v2→v3 전환은 묶음 목적·같은 묶음 안 순서·글 출처를 보존한다", () => {
  const f = dynamicFixture();
  f.card.comfyCfg!.inputRoles!["7|model.prompt"] = "prompt";
  const text: SceneCard = { id: "text", kind: "text", x: 0, y: 100, text: "linked" };
  const cards = [f.card, f.ref, text], edges = [...f.edges, { id: "text", from: text.id, to: f.card.id, comfyInput: "7|model.prompt" }];
  const before = prepareSceneComfyInputs(f.card.id, {}, cards, edges, {}, {});
  const converted = upgradeComfyInputNodes(f.card.id, cards, edges, {});
  const nextCards = cards.map(card => card === f.card ? { ...card, comfyCfg: converted.cfg } : card);
  const after = prepareSceneComfyInputs(f.card.id, {}, nextCards, converted.edges, {}, {});
  expect(after.media).toEqual(before.media);
  expect(after.drivenParamValues).toEqual(before.drivenParamValues);
  expect(converted.edges.find(edge => edge.id === "text")).toMatchObject({ from: text.id, comfyInput: `$text|${converted.cfg.inputNodeOf!["7|model.prompt"]}` });
  expect(Object.keys(converted.cfg.insideLayout?.inputs ?? {})).toHaveLength(0);
  invalidateComfyMetadata();
  expect(() => upgradeComfyInputNodes(f.card.id, cards, edges, {})).toThrow("현재 노드 정보");
});

it("v3 지문은 노드 소속·kind에 반응하고 자리 이동에는 같으며 포트 캐시는 갱신된다", () => {
  const f = v3Fixture(), scene: Scene = { id: "v3-fp", name: "v3", created_at: 0, cards: f.cards, edges: f.edges };
  const before = comfySceneFingerprints(scene, f.card.id);
  f.card.comfyCfg!.inputNodes![0].x += 20;
  expect(comfySceneFingerprints(scene, f.card.id)).toEqual(before);
  const ports = comfyInputPorts(f.card.comfyCfg);
  f.card.comfyCfg!.inputNodeOf!["7|model.reference_images"] = "r2";
  expect(comfySceneFingerprints(scene, f.card.id)).not.toEqual(before);
  expect(comfyInputPorts(f.card.comfyCfg)).not.toEqual(ports);
});

it("v1 넘침도 배정과 남는 자산을 바꾸지 않고 v3로 옮기며 실행은 막는다", () => {
  const c = target(), refs = { ...ref, refs: Array.from({ length: 4 }, (_, index) => ({ type: "image" as const, file_path: `/media/${index}.png` })) };
  cacheComfyMetadata(content, Object.fromEntries(parseComfyWorkflow(content).nodes.map(node => [node.classType, { input_types: {}, outputs: [], api_node: false }])));
  c.comfyCfg!.paramExposed = []; c.comfyCfg!.params = [];
  const cards = [c, refs], edges: SceneEdge[] = [{ id: "auto", from: refs.id, to: c.id }];
  const before = comfyMediaAssignment(c.id, cards, edges, {});
  const converted = upgradeComfyInputNodes(c.id, cards, edges, {}), next = [{ ...c, comfyCfg: converted.cfg }, refs];
  const after = comfyMediaAssignment(c.id, next, converted.edges, {});
  expect(after.media).toEqual(before.media); expect(after.extras).toEqual(before.extras);
  expect(() => comfyMediaAssignment(c.id, next, converted.edges, {}, undefined, true)).toThrow();
});

it("묶음 선택 필요도 같은 목적 후보·남는 미디어를 보존한 채 전환한다", () => {
  const f = dynamicFixture(), raw = JSON.parse(f.content); raw["8"] = structuredClone(raw["7"]);
  const content = JSON.stringify(raw), cfg = { ...f.card.comfyCfg!, content,
    inputRoles: { "7|model.reference_images": "multimodal" as const, "8|model.reference_images": "multimodal" as const } };
  const card = { ...f.card, comfyCfg: cfg }; cacheComfyMetadata(content, f.metadata);
  const before = comfyMediaAssignment(card.id, [card, f.ref], f.edges, {});
  const converted = upgradeComfyInputNodes(card.id, [card, f.ref], f.edges, {});
  const after = comfyMediaAssignment(card.id, [{ ...card, comfyCfg: converted.cfg }, f.ref], converted.edges, {});
  expect(before.selectionNeeded).toBe(true); expect(after.selectionNeeded).toBe(true); expect(after.extras).toEqual(before.extras);
  expect(() => comfyMediaAssignment(card.id, [{ ...card, comfyCfg: converted.cfg }, f.ref], converted.edges, {}, undefined, true)).toThrow("묶음 선택 필요");
});

it("rename r5/r8 refreshes display cache only, preserving fingerprints and all assignment", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), cfg = f.card.comfyCfg!, scene: Scene = { id: "named", name: "named", created_at: 0, cards: f.cards, edges: f.edges };
  const ports = comfyInputPorts(cfg), before = comfySceneFingerprints(scene, f.card.id), assigned = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {});
  expect(ports.map(port => port.name)).toEqual(["같은 이름", "Ref 2", "같은 이름", "😀".repeat(20), "SET"]);
  expect(ports[0].title).toBe("같은 이름 · Ref 1 → 7|model.reference_images"); expect(ports[2].title).toBe("같은 이름 · Text 1 → 7|model.prompt 외 1"); expect(ports[1].title).toBe("Ref 2 · 7|model.reference_videos");
  cfg.inputNodes![0].label = "새 그림"; expect(comfyInputPorts(cfg)).not.toBe(ports); expect(comfyInputPorts(cfg)[0].name).toBe("새 그림");
  expect(comfySceneFingerprints(scene, f.card.id)).toEqual(before); expect(prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {})).toEqual(assigned);
});
