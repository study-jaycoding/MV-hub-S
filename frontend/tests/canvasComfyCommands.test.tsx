// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { cutFixture, v3Fixture } from "./comfyDynamicFixture";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCanvasSession } from "../src/features/canvas/useCanvasSession";
import type { SceneCard, SceneEdge, SceneGroup } from "../src/lib/scenes";
import { clearSceneHistory, takeSceneHistory } from "../src/lib/sceneUndoStore";
import { markCardGenerationsRemoved, reviveCardGenerations } from "../src/lib/sceneCardLinks";
import { saveSceneComfyToLibrary } from "../src/lib/sceneComfyLibrary";
import { comfyApi } from "../src/lib/comfyApi";
import { setAccountScope } from "../src/lib/accountScope";
import { useSceneComfyExecution } from "../src/lib/useSceneComfyExecution";
import { useSceneCardRecovery } from "../src/lib/useSceneCardRecovery";
import type { Generation, WorkspaceContext } from "../src/types";
import * as flash from "../src/lib/flash";
import * as runState from "../src/lib/comfyRunState";
import { applyComfyResolution } from "../src/features/canvas/comfyCommands";
import { comfySceneFingerprints, prepareSceneComfyInputs, upgradeComfyInputBindings, upgradeComfyInputNodes } from "../src/lib/sceneComfyInputs";
import { cacheComfyMetadata, comfyGroupDefinition, comfyInputNodesError, editWorkflowNumbers, invalidateComfyMetadata, comfyContentKey } from "../src/lib/comfyWorkflow";
import { setLang } from "../src/lib/i18n";
import { comfyCardRuntime, type ComfyCanvasResolution } from "../src/lib/comfyRunState";
import type { Scene } from "../src/lib/scenes";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { comfyInputPorts, comfyMinCardHeight, comfyPortDelta } from "../src/lib/sceneEdges";
import { CARD_H } from "../src/lib/sceneDerive";
import { attachComfyEnvelope } from "../src/lib/comfyImportExport";

function plannedFixture() {
  const f = cutFixture(), cfg = f.card.comfyCfg!, key = "7|model.reference_images";
  const definitionKey = comfyGroupDefinition(cfg, key, f.metadata)!.definitionKey;
  cfg.inputBindingVersion = 4; cfg.inputNodes = [{ id: "r", kind: "ref", x: 0, y: 0 }];
  cfg.inputRoles = { [key]: "multimodal" }; cfg.inputNodeOf = { [key]: "r" };
  cfg.inputGroupPlan = { [key]: { fields: ["model.reference_images.image_1", "model.reference_images.image_3"], required: ["model.reference_images.image_1"], end: 1, definitionKey } };
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { delete copy["7"].inputs["model.reference_images.image_1"]; });
  cfg.cutLinks = undefined;
  cacheComfyMetadata(cfg.content!, f.metadata);
  return f;
}

it.each(["replaceComfyWorkflow", "role", "node"])("gap plan: %s prunes the plan and v4 in one Undo/Redo", action => {
  const f = plannedFixture(), before = structuredClone(f.card);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.card], edges: [] }} />));
  const command = action === "replaceComfyWorkflow" ? { type: "replaceComfyWorkflow" as const, cardId: f.card.id, workflow: { content: f.card.comfyCfg!.content!, name: "replacement", nodeCount: 2 } }
    : action === "role" ? { type: "setComfyInputRole" as const, cardId: f.card.id, expectedContent: f.card.comfyCfg!.content!, key: "7|model.reference_images" }
    : { type: "deleteComfyInputNodes" as const, cardId: f.card.id, expectedContent: f.card.comfyCfg!.content!, kinds: ["ref" as const], nodeIds: ["r"] };
  act(() => expect(session.commit(command)).toBe(true));
  expect(readCards()[0].comfyCfg?.inputGroupPlan).toBeUndefined();
  expect(readCards()[0].comfyCfg?.inputBindingVersion).toBe(3);
  act(() => session.undo()); expect(readCards()[0].comfyCfg).toEqual(before.comfyCfg);
  act(() => session.redo()); expect(readCards()[0].comfyCfg?.inputGroupPlan).toBeUndefined();
});

it.each(["ko", "en"] as const)("gap plan: corrupt-plan edits show the execution remedy (%s) without changing cards or Undo", lang => {
  setLang(lang);
  try {
    const f = plannedFixture(), cfg = f.card.comfyCfg!;
    cfg.inputGroupPlan!["7|model.reference_images"].fields = null as never;
    const before = structuredClone(f.card), error = comfyInputNodesError(cfg)!;
    expect(error).toBe(lang === "ko" ? "Comfy 입력 채움 계획이 손상되었습니다 — API 파일을 다시 넣으세요"
      : "Comfy input fill plan is damaged — import the API file again");
    act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.card], edges: [] }} />));
    const commands = [
      { type: "editComfyParam" as const, cardId: f.card.id, key: "7|model", value: "other" },
      { type: "saveComfyConfig" as const, cardId: f.card.id, cfg: { paramExposed: [] } },
      { type: "moveComfyInsideNodes" as const, cardId: f.card.id, expectedContent: cfg.content!, positions: { "7": { x: 1, y: 2 } } },
      { type: "importComfyLayout" as const, cardId: f.card.id, expectedContent: cfg.content!, layout: { v: 1 as const, contentKey: comfyContentKey(cfg.content!), source: "comfyui" as const, nodes: { "7": { x: 1, y: 2 } } } },
      { type: "resetComfyLayout" as const, cardId: f.card.id, expectedContent: cfg.content! },
    ];
    for (const command of commands) {
      layoutErrors.mockClear(); act(() => expect(session.commit(command)).toBe(false));
      expect(layoutErrors).toHaveBeenCalledExactlyOnceWith(error);
    }
    expect(readCards()[0]).toEqual(before); expect(changed).not.toHaveBeenCalled();
    expect(takeSceneHistory("comfy-session-a", session.snapshot()!)?.undo ?? []).toHaveLength(0);
  } finally { setLang("ko"); }
});

it("A11: v1 parameter edit and minimum height share one deferred Undo", () => {
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"old"}}}';
  const card: SceneCard = { id: "c", kind: "comfy", x: 0, y: 0, h: 40, comfyCfg: { content, inputBindingVersion: 1,
    paramExposed: ["1|text"], params: [{ key: "1|text", label: "Text", type: "text", inputType: "STRING" }], paramValues: { "1|text": "old" } } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [card], edges: [] }} />));
  expect(changed).not.toHaveBeenCalled();
  act(() => { expect(session.commit({ type: "editComfyParam", cardId: "c", key: "1|text", value: "new" })).toBe(true); session.flush(); });
  expect(readCards()[0].h).toBe(comfyMinCardHeight(readCards()[0].comfyCfg));
  expect(readCards()[0].comfyCfg?.paramValues?.["1|text"]).toBe("new");
  act(() => session.undo()); expect(readCards()[0]).toEqual(card);
  act(() => session.redo()); expect(readCards()[0].h).toBeGreaterThan(40);
});

it.each([false, true])("gap plan: batch execution snapshots accept the plan and reject changes during execution (%s)", async change => {
  const notices = vi.spyOn(flash, "flashMsg");
  // No external media is needed: an active workflow wire satisfies the required gap.
  const f = plannedFixture(), cfg = f.card.comfyCfg!;
  cfg.content = editWorkflowNumbers(cfg.content!, copy => { copy["7"].inputs["model.reference_images.image_1"] = ["1", 0]; });
  cacheComfyMetadata(cfg.content!, f.metadata);
  const out: SceneCard = { id: "other", kind: "generation", x: 900, y: 0 };
  const second: SceneCard = { id: "second", kind: "comfy", x: 500, y: 0,
    comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } };
  cacheComfyMetadata(second.comfyCfg!.content!, { SaveImage: { api_node: false, input_types: {}, input_definitions: [], outputs: [] } });
  setHubFeatures(["comfy_input_binding_v1", "comfy_dynamic_inputs_v1"]);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.card, second, out], edges: [{ id: "chain", from: f.card.id, to: "second" }, { id: "out", from: "second", to: "other" }] }} />));
  let release!: (result: Awaited<ReturnType<typeof comfyApi.run>>) => void;
  apiRun.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue({ outputs: [], prompt_id: "second" });
  let pending!: Promise<void>;
  await act(async () => { pending = execution.orchestrateGenerate("other"); });
  expect(apiRun).toHaveBeenCalledTimes(1);
  if (change) {
    const current = liveCardsRef.current.find(card => card.id === f.card.id)!;
    const plan = structuredClone(current.comfyCfg!.inputGroupPlan!); plan["7|model.reference_images"].fields.reverse();
    liveCardsRef.current = liveCardsRef.current.map(card => card === current ? { ...card, comfyCfg: { ...card.comfyCfg, inputGroupPlan: plan } } : card);
  }
  await act(async () => { release({ outputs: [], prompt_id: "first" }); await pending; });
  expect(apiRun).toHaveBeenCalledTimes(change ? 1 : 2);
  if (!change) expect(notices).not.toHaveBeenCalled();
  setHubFeatures([]);
});

it.each([false, true])("io-atomic: same content=%s restores settings and removes incoming inputs in one Undo/Redo", same => {
  const f = v3Fixture(), target = f.card;
  const set: SceneCard = { id: "settings", kind: "set", x: 0, y: 0 };
  const out: SceneCard = { id: "out", kind: "output", x: 100, y: 0 };
  const edges: SceneEdge[] = [...f.edges, { id: "set", from: set.id, to: target.id }, { id: "out", from: target.id, to: out.id }];
  const cards = [...f.cards, set, out];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards, edges }} />));
  const content = same ? f.content : f.content.replace("second file", "new file");
  const imported = { ...target.comfyCfg!, content, paramValues: { "8|text": "new file" }, inputNodes: target.comfyCfg!.inputNodes!.map(node => ({ ...node, label: "새 이름" })) };
  act(() => expect(session.commit({ type: "importComfyWorkflow", cardId: target.id, workflow: { name: "new", content, nodeCount: 2 }, imported })).toBe(true));
  expect(changed).toHaveBeenCalledOnce();
  expect(readCards().find(card => card.id === target.id)?.comfyCfg).toMatchObject({ content, inputNodes: imported.inputNodes, paramValues: imported.paramValues });
  expect(session.snapshot()!.edges.map(edge => edge.id)).toEqual(["set", "out"]);
  act(() => session.undo()); expect(readCards()).toMatchObject(cards); expect(session.snapshot()!.edges).toEqual(edges);
  act(() => session.redo()); expect(session.snapshot()!.edges.map(edge => edge.id)).toEqual(["set", "out"]);
});

it.each(["replaceComfyWorkflow", "saveComfyConfig"] as const)("io-format: %s strips old envelope without resetting settings/layout", type => {
  const f = v3Fixture(), source = attachComfyEnvelope(f.content, { v: 1 });
  const cfg = { ...f.card.comfyCfg!, content: source, cutLinks: [], paramValues: { "8|text": "manual" },
    insideLayout: { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(source), nodes: { "8": { x: 123, y: 456 } } },
    comfyPublic: { v: 1 as const, redacted: true as const, rerun_blocked: true, redacted_slots: [] } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [{ ...f.card, comfyCfg: cfg }], edges: [] }} />));
  act(() => session.commit(type === "replaceComfyWorkflow" ? { type, cardId: f.card.id, workflow: { name: "same", content: source, nodeCount: 2 } }
    : { type, cardId: f.card.id, cfg: { content: source, paramExposed: [], params: [] } }));
  const result = readCards()[0].comfyCfg!;
  expect(result.content).not.toContain('"mvhub"');
  expect(result).toMatchObject({ inputNodes: cfg.inputNodes, inputNodeOf: cfg.inputNodeOf, inputRoles: cfg.inputRoles,
    paramValues: cfg.paramValues, cutLinks: [], comfyPublic: cfg.comfyPublic });
  expect(result.insideLayout).toMatchObject({ nodes: cfg.insideLayout.nodes, contentKey: comfyContentKey(result.content!) });
});

it("io-review-1: first P save on an old envelope card applies exposure edits and preserves values, roles and layout", () => {
  const f = v3Fixture(), source = attachComfyEnvelope(f.content, { v: 1 });
  const cfg = { ...f.card.comfyCfg!, content: source, paramExposed: ["7|model"], paramValues: { "8|text": "manual" },
    insideLayout: { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(source), nodes: { "8": { x: 123, y: 456 } } } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [{ ...f.card, comfyCfg: cfg }], edges: [] }} />));
  act(() => { session.commit({ type: "saveComfyConfig", cardId: f.card.id, cfg: { content: f.content, paramExposed: [], params: [] } }); });
  const result = readCards()[0].comfyCfg!;
  expect(result.paramExposed).toEqual([]);
  expect(result.params).toEqual(cfg.params?.filter(param => cfg.inputRoles?.[param.key] === "prompt") ?? []);
  expect(result).toMatchObject({ inputNodes: cfg.inputNodes, inputRoles: cfg.inputRoles, inputNodeOf: cfg.inputNodeOf, paramValues: cfg.paramValues });
  expect(result.content).not.toContain('"mvhub"');
  expect(result.insideLayout).toEqual({ ...cfg.insideLayout, contentKey: comfyContentKey(result.content!) });
});

it("io-review-2: different workflow Import carries result removal through one Undo and Redo", () => {
  const f = v3Fixture(), target = { ...f.card, genId: "saved", genIds: ["saved"] };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target], edges: [] }} />));
  const content = f.content.replace("second file", "different workflow");
  act(() => { session.commit({ type: "importComfyWorkflow", cardId: target.id, workflow: { content, name: "new", nodeCount: 2 }, imported: { ...target.comfyCfg!, content } }); });
  expect(changed).toHaveBeenCalledOnce();
  expect(readCards()[0].genIds).toEqual([]);
  expect(markCardGenerationsRemoved).toHaveBeenCalledExactlyOnceWith("comfy-session-a", target.id, ["saved"]);
  act(() => { session.undo(); });
  expect(readCards()[0]).toMatchObject({ genId: "saved", genIds: ["saved"], comfyCfg: { content: f.content } });
  expect(reviveCardGenerations).toHaveBeenCalledExactlyOnceWith("comfy-session-a", target.id, ["saved"]);
  act(() => { session.redo(); });
  expect(readCards()[0].genIds).toEqual([]);
  expect(markCardGenerationsRemoved).toHaveBeenCalledTimes(2);
  expect(linkState.rows.find(row => row.card_id === target.id && row.generation_id === "saved")?.removed_at).toBe("removed");
});

it.each(["replaceComfyWorkflow", "saveComfyConfig", "importComfyWorkflow"] as const)("io-review-7: unreadable envelope is rejected before %s can save", type => {
  const f = v3Fixture();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  const before = structuredClone(session.snapshot()), content = '{"7":{"class_type":"Node","inputs":{"seed":NaN},"_meta":{"mvhub":{}}}}';
  const command = type === "saveComfyConfig" ? { type, cardId: f.card.id, cfg: { content } }
    : type === "importComfyWorkflow" ? { type, cardId: f.card.id, workflow: { content, name: "bad", nodeCount: 1 }, imported: f.card.comfyCfg! }
      : { type, cardId: f.card.id, workflow: { content, name: "bad", nodeCount: 1 } };
  act(() => { expect(session.commit(command)).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
  expect(layoutErrors).toHaveBeenCalledExactlyOnceWith("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
  expect(takeSceneHistory("comfy-session-a", session.snapshot()!)?.undo ?? []).toHaveLength(0);
});

it("io-review-7: a valid replacement can recover a previously stored unreadable envelope", () => {
  const f = v3Fixture(), bad = '{"7":{"class_type":"Node","inputs":{"n":NaN},"_meta":{"mvhub":{}}}}';
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [{ ...f.card, comfyCfg: { ...f.card.comfyCfg!, content: bad } }], edges: [] }} />));
  act(() => { expect(session.commit({ type: "replaceComfyWorkflow", cardId: f.card.id, workflow: { content: f.content, name: "valid", nodeCount: 2 } })).toBe(true); });
  expect(readCards()[0].comfyCfg?.content).toBe(f.content); expect(changed).toHaveBeenCalledOnce();
});

it("io-review2-4: v1 role editing rejects an unreadable stored envelope without changing state", () => {
  const content = '{"7":{"class_type":"Node","inputs":{"n":NaN},"_meta":{"mvhub":{}}}}';
  const card: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { content, inputBindingVersion: 1,
    paramExposed: ["7|seed"], params: [{ key: "7|seed", label: "seed", type: "number", inputType: "INT" }] } };
  const text: SceneCard = { id: "text", kind: "text", x: 0, y: 0, text: "linked" };
  const edges: SceneEdge[] = [{ id: "in", from: text.id, to: card.id, role: "text" }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [card, text], edges }} />));
  const before = structuredClone(session.snapshot());
  act(() => { expect(session.commit({ type: "setComfyInputRole", cardId: card.id, expectedContent: content, key: "7|seed", optionOnly: true })).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
  expect(layoutErrors).toHaveBeenCalledExactlyOnceWith("파일을 읽지 못했습니다 — 올바른 ComfyUI 파일인지 확인하세요");
  expect(takeSceneHistory("comfy-session-a", session.snapshot()!)?.undo ?? []).toHaveLength(0);
});

it("B review 1 v2 Option 켬·끔은 메타 없이 버전과 선을 보존하고 한 Undo로 끄기를 되돌린다", () => {
  const content = '{"1":{"class_type":"Sampler","inputs":{"seed":7}}}';
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0,
    comfyCfg: { content, inputBindingVersion: 2, inputRoles: {}, paramExposed: [], params: [] } };
  invalidateComfyMetadata();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target], edges: [] }} />));
  const command = { type: "setComfyInputRole" as const, cardId: target.id, expectedContent: content, key: "1|seed",
    param: { key: "1|seed", type: "number" as const, label: "seed", inputType: "INT" } };
  act(() => expect(session.commit({ ...command, role: "option" })).toBe(true));
  const enabled = session.snapshot(); changed.mockClear();
  act(() => expect(session.commit(command)).toBe(true));
  expect(readCards()[0].comfyCfg).toMatchObject({ inputBindingVersion: 2, paramExposed: [], inputRoles: {} });
  expect(readCards()[0].comfyCfg).not.toHaveProperty("inputNodes");
  expect(readCards()[0].comfyCfg).not.toHaveProperty("inputNodeOf");
  expect(session.snapshot()!.edges).toEqual([]); expect(changed).toHaveBeenCalledOnce();
  act(() => session.undo()); expect(session.snapshot()).toEqual(enabled);
});

it.each(["1|image", "9|unknown"])("B review 6 옛 목적 %s는 Prompt 사상 단계에서 명시 거절한다", key => {
  const f = cutFixture(), cfg = f.card.comfyCfg!;
  const edges = [{ id: "bad", from: f.ref.id, to: f.card.id, comfyInput: key }];
  const before = structuredClone({ cfg, edges });
  expect(() => upgradeComfyInputNodes(f.card.id, [f.card, f.ref], edges, {})).toThrow("목적이 Prompt 칸이 아닙니다");
  expect({ cfg, edges }).toEqual(before);
});

it.each([1, 2])("B review 4·10 v%s Text 2 편집은 노출 순서·무효 역할과 무관하게 두 번째 유효 Prompt에 적용한다", version => {
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"first","prompt":"second","seed":7}}}';
  cacheComfyMetadata(content, { CLIPTextEncode: { input_types: { text: "STRING", prompt: "STRING" }, outputs: [], api_node: false } });
  const card: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { content, inputBindingVersion: version,
    inputRoles: version === 2 ? { "1|seed": "prompt", "1|prompt": "prompt", "1|text": "prompt" } : undefined,
    paramExposed: ["1|text", "1|prompt"], params: ["1|prompt", "1|text"].map(key => ({ key, type: "text", label: key, inputType: "STRING" })) } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [card], edges: [] }} />));
  act(() => expect(session.commit({ type: "moveComfyInsideNodes", cardId: card.id, expectedContent: content, positions: { "1": { x: 0, y: 0 } },
    inputPositions: { "$text2": { x: -700, y: 500 } } })).toBe(true));
  const cfg = readCards()[0].comfyCfg!;
  expect(cfg.inputNodes!.find(node => node.id === cfg.inputNodeOf!["1|text"])).toMatchObject({ x: -700, y: 500 });
  expect(cfg.inputNodeOf!["1|prompt"]).not.toBe(cfg.inputNodeOf!["1|text"]);
});

it("B review 7 음수 그래프의 Text 2 이동은 다른 파생 노드를 화면 자리 그대로 전환한다", () => {
  const f = v3Fixture(), cfg = { ...f.card.comfyCfg!, inputBindingVersion: 2 };
  delete cfg.inputNodes; delete cfg.inputNodeOf;
  cfg.insideLayout = { v: 1, source: "manual", contentKey: comfyContentKey(f.content), nodes: { "7": { x: -600, y: 0 }, "8": { x: -400, y: 100 } } };
  const card = { ...f.card, comfyCfg: cfg };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [card], edges: [] }} />));
  act(() => expect(session.commit({ type: "moveComfyInsideNodes", cardId: card.id, expectedContent: f.content,
    positions: {}, inputPositions: { "$text2": { x: -1000, y: 400 } } })).toBe(true));
  const next = readCards()[0].comfyCfg!;
  expect(next.inputNodes!.find(node => node.id === next.inputNodeOf!["7|model.reference_images"])).toMatchObject({ x: -840, y: 0 });
  expect(next.inputNodes!.find(node => node.id === next.inputNodeOf!["7|model.prompt"])).toMatchObject({ x: -840, y: 112 });
  expect(next.inputNodes!.find(node => node.id === next.inputNodeOf!["8|text"])).toMatchObject({ x: -1000, y: 400 });
});

it.each([1, 2] as const)("H1 v%s API 교체·같은 내용 교체·입력 편집은 SET 클릭 영역까지 늘리고 편집 상태를 보존한다", version => {
  const content = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "one", prompt: "two" } } });
  const keys = ["1|text", "1|prompt"];
  const cfg: NonNullable<SceneCard["comfyCfg"]> = { content, inputBindingVersion: version,
    paramExposed: version === 1 ? keys : [], inputRoles: version === 2 ? Object.fromEntries(keys.map(key => [key, "prompt" as const])) : undefined,
    params: keys.map(key => ({ key, label: key, type: "text", inputType: "STRING" })), paramValues: { "1|text": "manual" },
    insideLayout: { v: 1, source: "manual", contentKey: comfyContentKey(content), nodes: { "1": { x: 10, y: 20 } } }, cutLinks: [] };
  const short: SceneCard = { id: "comfy", kind: "comfy", x: 0, y: 0, h: 40, comfyCfg: cfg };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [short], edges: [] }} />));
  expect(changed).not.toHaveBeenCalled();
  const fits = () => {
    const current = readCards()[0];
    for (const port of comfyInputPorts(current.comfyCfg)) {
      const y = current.h! / 2 + comfyPortDelta(current, port.key), radius = 16.5;
      expect(y - radius).toBeGreaterThanOrEqual(0); expect(y + radius).toBeLessThanOrEqual(current.h!);
    }
  };
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "same", content, nodeCount: 1 } }); });
  fits();
  expect(layoutCfg()).toMatchObject({ ...cfg, name: "same" });
  act(() => { session.undo(); }); expect(readCards()[0]).toEqual(short);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", inputEdit: true, cfg: { params: cfg.params, paramExposed: cfg.paramExposed } }); });
  fits();
  act(() => { session.undo(); });
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "new", content: content.replace("one", "new"), nodeCount: 1 } }); });
  fits();
});

it.each([["connectCards", 1], ["connectSelectedCards", 1], ["connectCards", 2], ["connectSelectedCards", 2]] as const)("H1 %s SET 연결은 짧은 v%s 높이를 같은 Undo로 보정한다", (type, version) => {
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, h: 40, comfyCfg: { inputBindingVersion: version, content: "{}",
    ...(version === 2 ? { inputRoles: {} } : {}) } };
  const set: SceneCard = { id: "set", kind: "set", x: 0, y: 0 };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [set, target], edges: [] }} />));
  act(() => { session.commit(type === "connectCards" ? { type, pairs: [["set", "comfy"]] } : { type, cardIds: ["set", "comfy"] }); });
  const current = readCards().find(item => item.id === "comfy")!;
  expect(session.snapshot()!.edges).toHaveLength(1);
  expect(current.h! / 2 + comfyPortDelta(current, "$set") + 16.5).toBeLessThanOrEqual(current.h!);
  act(() => { session.undo(); }); expect(readCards()).toEqual([set, target]); expect(session.snapshot()!.edges).toEqual([]);
});

it.each(["same", "replace", "input", "set", "selected-set", "place", "restore"] as const)("H1 높이 없는 v1 카드는 %s 편집에서 화면 기본 높이 130을 기준으로 맞춘다", action => {
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"file"}}}';
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 1,
    paramExposed: ["1|text"], params: [{ key: "1|text", label: "text", type: "text", inputType: "STRING" }], cutLinks: [] } };
  const set: SceneCard = { id: "set", kind: "set", x: 0, y: 0 };
  expect(CARD_H).toBe(130); expect(comfyMinCardHeight(target.comfyCfg)).toBeLessThanOrEqual(CARD_H);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, set], edges: [] }} />));
  if (action === "place") cacheComfyMetadata(content, { CLIPTextEncode: { input_types: { text: "STRING" }, outputs: [], api_node: false } });
  const commands: Record<typeof action, Parameters<typeof session.commit>[0]> = {
    same: { type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "same", content, nodeCount: 1 } },
    replace: { type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "new", content: content.replace("file", "new"), nodeCount: 1 } },
    input: { type: "saveComfyConfig", cardId: "comfy", inputEdit: true, cfg: { paramExposed: ["1|text"], params: target.comfyCfg!.params } },
    set: { type: "connectCards", pairs: [["set", "comfy"]] },
    "selected-set": { type: "connectSelectedCards", cardIds: ["set", "comfy"] },
    place: { type: "placeComfyInputNode", cardId: "comfy", expectedContent: content, kind: "ref", position: { x: -20, y: 10 } },
    restore: { type: "restoreComfyLinks", cardId: "comfy", expectedContent: content },
  };
  act(() => { expect(session.commit(commands[action])).toBe(true); });
  expect(readCards().find(item => item.id === "comfy")!.h ?? CARD_H).toBe(CARD_H);
  act(() => { session.undo(); });
  expect(readCards()).toEqual([action === "replace"
    ? { ...target, comfyCfg: { ...target.comfyCfg, status: "idle", error: null } } : target, set]); // useSceneHistory.ts:79-92·335의 keepRunMarks는 현재 실행 상태를 Undo 뒤에도 보존한다.
});

it("H1 v1 마지막 글 칸 해제는 낡은 목적 선도 모두 정리하고 Undo 한 번으로 복원한다", () => {
  const content = '{"1":{"class_type":"CLIPTextEncode","inputs":{"text":"first"}},"2":{"class_type":"CLIPTextEncode","inputs":{"text":"second"}}}';
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 1,
    paramExposed: ["2|text"], params: [{ key: "2|text", label: "text", type: "text", inputType: "STRING" }] } };
  const text: SceneCard = { id: "text", kind: "text", x: 0, y: 0, text: "linked" };
  const other: SceneCard = { id: "other", kind: "generation", x: 600, y: 0 };
  const edges: SceneEdge[] = [
    { id: "stale", from: "text", to: "comfy", role: "text", comfyInput: "1|text" },
    { id: "current", from: "text", to: "comfy", role: "text", comfyInput: "2|text" },
    { id: "legacy", from: "text", to: "comfy", role: "text" },
    { id: "unrelated", from: "text", to: "other", role: "text" },
  ];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, text, other], edges }} />));
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: content, key: "2|text", optionOnly: true }); });
  expect(session.snapshot()!.edges).toEqual([edges[3]]);
  act(() => { session.undo(); }); expect(session.snapshot()!.edges).toEqual(edges); expect(readCards()).toEqual([target, text, other]);
});

it("H1 v1 글 칸 일부 해제는 대상 선만 정리하고 옛 자동 선은 마지막 칸까지 보존한다", () => {
  const content = JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "first" } }, "2": { class_type: "CLIPTextEncode", inputs: { text: "second" } } });
  const keys = ["1|text", "2|text"];
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, comfyCfg: { content, inputBindingVersion: 1, paramExposed: keys,
    params: keys.map(key => ({ key, label: key, type: "text", inputType: "STRING" })), paramValues: { "1|text": "manual" } } };
  const text: SceneCard = { id: "text", kind: "text", x: 0, y: 0, text: "linked" };
  const edges: SceneEdge[] = keys.map((key, i) => ({ id: `e${i}`, from: "text", to: "comfy", role: "text", comfyInput: key }));
  edges.push({ id: "legacy", from: "text", to: "comfy", role: "text" });
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, text], edges }} />));
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: content, key: keys[0], optionOnly: true }); });
  expect(session.snapshot()!.edges).toEqual(edges.slice(1)); expect(layoutCfg().inputBindingVersion).toBe(1);
  expect(layoutCfg().paramValues).toEqual({ "1|text": "manual", "2|text": "second" }); // comfyCommands.ts의 기존 [P] 저장 규칙: 남은 노출 칸의 빈 값은 파일 값으로 채운다.
  act(() => { session.undo(); }); expect(session.snapshot()!.edges).toEqual(edges); expect(layoutCfg().paramExposed).toEqual(keys);
  act(() => { session.redo(); session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: content, key: keys[1], optionOnly: true }); });
  expect(session.snapshot()!.edges).toEqual([]);
});

function durableScene(): Scene {
  const scene: Scene = { id: "durable", name: "durable", cards: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}" } }], edges: [], created_at: 1,
    comfyCardRuns: { c: { groupId: "g", groupSeq: 2 } } };
  scene.comfyRuns = [0, 1, 2].map(copyIndex => ({ version: 1, attemptId: `a${copyIndex}`, runGroupId: "g", groupSeq: 2, copyIndex, cardId: "c",
    originHubId: "h", originDeviceId: "d", localState: "submitted", ...comfySceneFingerprints(scene, "c")! }));
  return scene;
}
function resolved(copy: number, patch: Partial<ComfyCanvasResolution> = {}): ComfyCanvasResolution {
  return { attempt_id: `a${copy}`, state: "saved", result_revision: 3, origin: { hub_id: "h", device_id: "d" },
    outputs: [{ output_key: "text:0", kind: "text", text: `copy-${copy}`, state: "text" },
      { output_key: "image:0", kind: "image", generation_id: `gen-${copy}`, state: "saved" }], ...patch };
}
it("역순 완료·ACK 정리·재부팅 뒤 작은 copy는 큰 copy 대표를 바꾸지 않는다", () => {
  let scene = applyComfyResolution(durableScene(), resolved(2)).scene;
  scene = JSON.parse(JSON.stringify({ ...scene, comfyRuns: scene.comfyRuns!.filter(run => run.attemptId !== "a2") }));
  scene = applyComfyResolution(scene, resolved(0)).scene;
  scene = applyComfyResolution(scene, resolved(1)).scene;
  expect(scene.cards[0].genId).toBe("gen-2");
  expect(scene.cards[0].genIds).toEqual(["gen-2", "gen-0", "gen-1"]);
  expect(scene.cards[0].comfyCfg?.outputs?.[0].text).toBe("copy-2");
  expect(comfyCardRuntime(scene, "c")).toMatchObject({ status: "done", representative: { copyIndex: 2 } });
  expect(scene.cards[0].comfyCfg).not.toHaveProperty("status");
});
it("실패 사유가 카드 소유자에 남아 표시되고 다음 실행의 소유자에는 없다 · 다른 복사본이 성공하면 완료다", () => {
  const failed = (copy: number) => resolved(copy, { state: "failed", outputs: [], message: "ComfyUI 오류: 없는 노드" });
  let scene = applyComfyResolution({ ...durableScene(), comfyRuns: durableScene().comfyRuns!.slice(0, 1) }, failed(0)).scene;
  expect(scene.comfyCardRuns!.c).toMatchObject({ settledState: "failed", failureMessage: "ComfyUI 오류: 없는 노드" });
  expect(comfyCardRuntime(scene, "c")).toMatchObject({ status: "failed", message: "ComfyUI 오류: 없는 노드" });
  scene = applyComfyResolution(applyComfyResolution(durableScene(), failed(0)).scene, resolved(1)).scene;
  scene = applyComfyResolution(scene, failed(2)).scene;
  expect(comfyCardRuntime(scene, "c")).toMatchObject({ status: "done", message: undefined });
});
it.each(["config", "input", "old-group"])("%s 변경 뒤 옛 결과는 superseded 영수증만 남긴다", reason => {
  const scene = durableScene();
  if (reason === "config") scene.cards[0].comfyCfg!.content = "changed";
  if (reason === "input") { scene.cards.push({ id: "text", kind: "text", x: 0, y: 0, text: "new" }); scene.edges.push({ id: "e", from: "text", to: "c", role: "text" }); }
  if (reason === "old-group") scene.comfyCardRuns!.c = { groupId: "new", groupSeq: 3, settledState: "done" };
  const result = applyComfyResolution(scene, resolved(0));
  expect(result.receipt).toEqual({ attemptId: "a0", resultRevision: 3, disposition: "superseded" });
  expect(result.scene.cards).toBe(scene.cards);
  expect(result.scene.comfyCardRuns).toBe(scene.comfyCardRuns);
});
it("카드 삭제는 card_missing이고 같은 영수증을 다시 적용해도 문서를 바꾸지 않는다", () => {
  const first = applyComfyResolution({ ...durableScene(), cards: [] }, resolved(0));
  expect(first.receipt?.disposition).toBe("card_missing");
  const second = applyComfyResolution(first.scene, resolved(0));
  expect(second.scene).toBe(first.scene); expect(second.receipt).toBe(first.receipt);
});
it("진행 중·다른 원본·옛 revision은 적용/ACK 영수증을 만들지 않는다", () => {
  const scene = durableScene();
  expect(applyComfyResolution(scene, resolved(0, { state: "needs_collect" })).receipt).toBeNull();
  expect(applyComfyResolution(scene, resolved(0, { origin: { hub_id: "other", device_id: "d" } })).receipt).toBeNull();
  const first = applyComfyResolution(scene, resolved(0));
  expect(applyComfyResolution(first.scene, resolved(0)).scene).toBe(first.scene);
  expect(applyComfyResolution(first.scene, resolved(0, { result_revision: 2 })).receipt).toBeNull();
});
it("서버가 이미 linked로 확인한 영수증은 카드 삭제 뒤에도 같은 disposition을 유지한다", () => {
  const scene = { ...durableScene(), cards: [] };
  const result = applyComfyResolution(scene, resolved(0, { state: "linked", disposition: "attached" }));
  expect(result.receipt).toEqual({ attemptId: "a0", resultRevision: 3, disposition: "attached" });
  expect(result.scene.cards).toBe(scene.cards);
});
it.each(["text", "deleted"])("큰 copy가 %s 출력이어도 작은 media copy를 대표로 되살리지 않는다", kind => {
  let scene = applyComfyResolution(durableScene(), resolved(0)).scene;
  const outputs: ComfyCanvasResolution["outputs"] = kind === "text"
    ? [{ output_key: "text:0", kind: "text", text: "new text", state: "text" }]
    : [{ output_key: "image:0", kind: "image", generation_id: "deleted-gen", state: "deleted" }];
  scene = applyComfyResolution(scene, resolved(2, { outputs })).scene;
  scene = applyComfyResolution(scene, resolved(1)).scene;
  expect(scene.comfyCardRuns!.c.representative?.copyIndex).toBe(2);
  expect(scene.cards[0].genId).toBeNull();
  expect(scene.cards[0].genIds).not.toContain("deleted-gen");
  expect(scene.cards[0].comfyCfg?.outputs).toEqual(kind === "text" ? [{ kind: "text", text: "new text" }] : []);
});
it("지문은 자기 실행 소유를 빼고 상류 묶음의 영속 ID를 비교한다", () => {
  const scene = durableScene(); const before = comfySceneFingerprints(scene, "c");
  scene.cards[0].comfyCfg!.runId = 999; scene.comfyCardRuns!.c.groupId = "self-changed";
  expect(comfySceneFingerprints(scene, "c")).toEqual(before);
  scene.cards.push({ id: "up", kind: "comfy", x: 0, y: 0, comfyCfg: { content: "{}" } });
  scene.edges = [{ id: "edge", from: "up", to: "c", role: "ref" }];
  scene.comfyCardRuns!.up = { groupId: "up1", groupSeq: 1 };
  const upstream = comfySceneFingerprints(scene, "c");
  scene.comfyCardRuns!.up = { groupId: "up2", groupSeq: 2 };
  expect(comfySceneFingerprints(scene, "c")?.inputFp).not.toBe(upstream?.inputFp);
});

const linkState = vi.hoisted(() => ({ rows: [] as { scene_id: string; card_id: string; generation_id: string; removed_at: string | null }[] }));
const apiRun = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/comfyApi", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/lib/comfyApi")>();
  return { ...actual, comfyApi: { ...actual.comfyApi, run: apiRun } };
});
vi.mock("../src/lib/sceneCardLinks", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/sceneCardLinks")>(),
  markCardGenerationsRemoved: vi.fn((scene_id: string, card_id: string, ids: string[]) => {
    for (const generation_id of ids) {
      linkState.rows = linkState.rows.filter(row => row.card_id !== card_id || row.generation_id !== generation_id);
      linkState.rows.push({ scene_id, card_id, generation_id, removed_at: "removed" });
    }
  }),
  reviveCardGenerations: vi.fn((scene_id: string, card_id: string, ids: string[]) => {
    for (const generation_id of ids) {
      linkState.rows = linkState.rows.filter(row => row.card_id !== card_id || row.generation_id !== generation_id);
      linkState.rows.push({ scene_id, card_id, generation_id, removed_at: null });
    }
  }),
  serverCardLinks: () => linkState.rows,
}));
let root: Root, host: HTMLDivElement;
let session: ReturnType<typeof useCanvasSession>;
let canEdit = true;
let sessionFrozen: { current: boolean };
let readCards: () => SceneCard[];
let liveCardsRef: { current: SceneCard[] };
let execution: ReturnType<typeof useSceneComfyExecution>;
let recovery: ReturnType<typeof useSceneCardRecovery>;
const renderRuns = vi.fn(async () => {});
const claim = vi.fn(async () => {});
const setGenData = vi.fn();
const changed = vi.fn();
const layoutErrors = vi.fn();
const initial: SceneCard[] = [{ id: "other", kind: "generation", x: 0, y: 0, prompt: "before" },
  { id: "comfy", kind: "comfy", x: 0, y: 1, genId: "old", genIds: ["old"], comfyCfg: { content: "workflow", paramValues: { seed: 1 }, outputs: [] } }];
const initialEdges: SceneEdge[] = [{ id: "comfy-other", from: "comfy", to: "other" }];
const generateCard = vi.fn(), renderCards = vi.fn(async () => {});
let workflowLoading = false;
function Harness({ sceneId, chain = false, start, genData = {}, scene, projectId, workspace, getSceneWorkspace }: { sceneId: string; chain?: boolean; start?: { cards: SceneCard[]; edges: SceneEdge[] }; genData?: Record<string, Generation>; scene?: Partial<Scene>; projectId?: string; workspace?: WorkspaceContext; getSceneWorkspace?: () => WorkspaceContext }) {
  const fixture = useRef(start ?? { cards: chain ? [...initial, { id: "second", kind: "comfy", x: 100, y: 0, comfyCfg: { content: "second" } } as SceneCard] : initial,
    edges: chain ? [{ id: "comfy-second", from: "comfy", to: "second" }, { id: "second-other", from: "second", to: "other" }] : initialEdges });
  const [cards, setCards] = useState(fixture.current.cards);
  const [edges, setEdges] = useState<SceneEdge[]>(fixture.current.edges);
  const [groups, setGroups] = useState<SceneGroup[]>([]);
  const sceneIdRef = useRef(sceneId); sceneIdRef.current = sceneId;
  const cardsRef = useRef(cards); cardsRef.current = cards;
  const edgesRef = useRef(edges); edgesRef.current = edges;
  const groupsRef = useRef(groups); groupsRef.current = groups;
  sessionFrozen = useRef(false);
  session = useCanvasSession({ sceneId, initialSnapshot: { ...fixture.current, groups: [] },
    sceneIdRef, cardsRef, edgesRef, groupsRef, setCards, setEdges, setGroups,
    frozenRef: sessionFrozen, editAllowed: () => canEdit, layerMoveRef: useRef(null), clearSelection: vi.fn(), onChange: changed, onComfyLayoutError: layoutErrors });
  readCards = () => cardsRef.current;
  liveCardsRef = cardsRef;
  const commitDocument = session.commit;
  const currentSession = session;
  execution = useSceneComfyExecution({ sceneIdRef, cardsRef, edgesRef, genDataRef: useRef(genData), refParents: {}, onGenerateCard: generateCard,
    onRenderCards: renderCards, isWorkflowLoading: () => workflowLoading,
    ...(scene ? { canvasDocument: { snapshot: () => scene } as never } : {}), projectId, workspace, getSceneWorkspace,
    flushPending: () => { currentSession.flush(); }, commitDocument, isDocumentCurrent: () => currentSession.snapshot() !== undefined,
    saveComfyToLibrary: async () => ({ saved: 0, failed: 0 }),
    onRenderCardRuns: renderRuns });
  const flush = session.flush;
  recovery = useSceneCardRecovery({ sceneId, cardsRef, genDataRef: useRef({}), setGenData,
    isDocumentCurrent: () => currentSession.snapshot() !== undefined,
    commitDocument, flushPendingRef: useRef(() => { flush(); }), onCanvasRecoveryClaim: claim,
    onCanvasRecoveryCandidates: async () => [], onCanvasCardHistory: async () => ({ links: [], next: null }),
    readLocalScenes: () => [], onLoadGenerations: async () => ({}) });
  return null;
}
const show = (sceneId = "comfy-session-a", chain = false) => act(() => root.render(<Harness sceneId={sceneId} chain={chain} />));
it.each(["single", "render"])("어셋 SET List는 Comfy %s 실행 API 이전에 차단한다", async (mode) => {
  setHubFeatures(["comfy_set_destination_v1"]);
  try {
    const cards: SceneCard[] = [
      { id: "comfy", kind: "comfy", x: 0, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } },
      { id: "set", kind: "set", x: 0, y: 0, setCfg: { folder: { kind: "asset", project: "temporary", path: "" } } },
      { id: "list", kind: "list", x: 0, y: 0 }, { id: "render", kind: "render", x: 0, y: 0, batchCount: 3 },
    ];
    const edges: SceneEdge[] = [{ id: "s-l", from: "set", to: "list" }, { id: "l-c", from: "list", to: "comfy" }, { id: "c-r", from: "comfy", to: "render" }];
    act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards, edges }} />));
    await act(async () => { if (mode === "single") await execution.runComfy("comfy"); else await execution.orchestrateRender("render"); });
    expect(apiRun).not.toHaveBeenCalled();
    expect(readCards().find(card => card.id === "comfy")?.comfyCfg).toMatchObject({ status: "failed", error: expect.stringContaining("어셋 SET") });
  } finally { setHubFeatures([]); }
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); sessionStorage.clear(); localStorage.clear();
  clearSceneHistory("comfy-session-a"); clearSceneHistory("comfy-session-b"); vi.clearAllMocks();
  linkState.rows = []; canEdit = true;
  // H4 h4-run-boundary: SET fixtures already have current inspection metadata.
  cacheComfyMetadata('{"1":{"class_type":"SaveImage","inputs":{}}}', {
    SaveImage: { api_node: false, input_types: {}, input_definitions: [], outputs: [] },
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});

it("legacy_batch_workspace_notice_once", async () => {
  setHubFeatures([]);
  const cards: SceneCard[] = [{ id: "other", kind: "generation", x: 500, y: 0, batchCount: 3 },
    ...["comfy", "second"].map((id): SceneCard => ({ id, kind: "comfy", x: 0, y: 0,
      comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } }))];
  const edges: SceneEdge[] = ["comfy", "second"].map(from => ({ id: from, from, to: "other", role: "ref" }));
  const notice = vi.spyOn(flash, "flashMsg");
  const tracker = runState.createBatchTracker(["comfy", "second"], 3);
  const settled = vi.spyOn(tracker, "settle");
  vi.spyOn(runState, "createBatchTracker").mockReturnValue(tracker as never);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards, edges }}
    workspace={{ scope: "personal", id: null, name: null }}
    getSceneWorkspace={() => ({ scope: "team", id: "other", name: "다른 공간" })} />));
  await act(async () => { await execution.orchestrateGenerate("other"); });
  expect(notice).toHaveBeenCalledOnce(); expect(notice.mock.calls[0][0]).toContain("워크스페이스");
  expect(apiRun).not.toHaveBeenCalled(); expect(renderRuns).not.toHaveBeenCalled();
  expect(settled).toHaveBeenCalledTimes(6);
  for (const id of ["comfy", "second"]) for (let copy = 0; copy < 3; copy++)
    expect(settled).toHaveBeenCalledWith(id, copy, expect.objectContaining({ kind: "failed", error: expect.stringContaining("워크스페이스") }));
});

it('H4 batch 2 with incomplete metadata shares one forced refresh before both runs', async () => {
  setHubFeatures([]);
  const content = '{"1":{"class_type":"SaveImage","inputs":{}}}';
  cacheComfyMetadata(content, { SaveImage: { api_node: false, input_types: {}, outputs: [], incomplete: true } });
  const replies: ((response: Response) => void)[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(resolve => replies.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  apiRun.mockResolvedValue({ outputs: [], prompt_id: 'synthetic' });
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [{ id: 'comfy', kind: 'comfy', x: 0, y: 0,
    batchCount: 2, comfyCfg: { content } }], edges: [] }} />));
  let pending!: Promise<boolean>;
  await act(async () => { pending = execution.runComfy('comfy'); });
  expect(apiRun).not.toHaveBeenCalled();
  const response = () => new Response(JSON.stringify({ candidates: [], node_count: 1,
    node_metadata: { SaveImage: { api_node: false, input_types: {}, input_definitions: [], outputs: [] } },
    slots: { node_count: 1, image_slots: [], video_slots: [], unknown_video_like: [], params: [] },
  }), { headers: { 'Content-Type': 'application/json' } });
  await act(async () => {
    // If a regression sends two requests, release the second first to expose response-order failures.
    for (const reply of [...replies].reverse()) reply(response());
    await pending;
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string).force_refresh).toBe(true);
  expect(apiRun).toHaveBeenCalledTimes(2);
  expect(readCards()[0].comfyCfg?.status).toBe('done');
});

it("set_connections_preserve_role_and_geometry", () => {
  const card: SceneCard = { id: "c", kind: "comfy", x: 300, y: 0, comfyCfg: { inputBindingVersion: 2,
    content: '{"1":{"class_type":"LoadImage","inputs":{"image":"file.png"}}}', inputRoles: { "1|image": "multimodal" } } };
  const set: SceneCard = { id: "s", kind: "set", x: 0, y: 0 };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [card, set], edges: [] }} />));
  act(() => { session.commit({ type: "connectCards", pairs: [["s", "c"]], comfyInput: "$set" }); });
  const linked = session.snapshot()!.edges;
  expect(linked).toHaveLength(1); expect(linked[0]).toMatchObject({ role: "set", from: "s", to: "c" });
  expect(linked[0].comfyInput).toBeUndefined();
  act(() => { session.undo(); }); expect(session.snapshot()!.edges).toEqual([]);
  act(() => { session.redo(); }); expect(session.snapshot()!.edges).toEqual(linked);
  cacheComfyMetadata(card.comfyCfg!.content!, { LoadImage: { input_types: { image: "COMBO" }, outputs: [], api_node: false } });
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "c", expectedContent: card.comfyCfg!.content!, key: "1|image" }); });
  expect(session.snapshot()!.edges).toEqual(linked);
  act(() => { session.undo(); }); expect(session.snapshot()!.edges).toEqual(linked);
});

it.each([1, 2])("set_destination_is_frozen_and_fingerprinted batch %s", async batchCount => {
  setHubFeatures(["comfy_set_destination_v1"]);
  try {
    const c: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, batchCount,
      comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } };
    const s: SceneCard = { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "start" } };
    act(() => root.render(<Harness sceneId="comfy-session-a" projectId="P" start={{ cards: [c, s], edges: [{ id: "set", from: "s", to: "comfy", role: "set" }] }} />));
    const release: Array<(result: Awaited<ReturnType<typeof comfyApi.run>>) => void> = [];
    apiRun.mockImplementation(() => new Promise(resolve => release.push(resolve)));
    let pending!: Promise<boolean>;
    await act(async () => { pending = execution.runComfy("comfy"); });
    expect(apiRun).toHaveBeenCalledTimes(batchCount);
    act(() => root.render(<Harness sceneId="comfy-session-a" projectId="changed" />));
    liveCardsRef.current.find(card => card.id === "s")!.setCfg!.tagsText = "changed";
    await act(async () => { for (const done of release) done({ outputs: [], prompt_id: "fake" }); await pending; });
    for (const args of apiRun.mock.calls) {
      expect(args[3]).toBe("P");
      expect(args[6].destination).toEqual({ project_id: "P", folder_path: null, tags: ["start"], project_from_set: false });
    }
  } finally { setHubFeatures([]); }
});

it("set_destination_is_frozen_and_fingerprinted chain keeps the starting project after a project switch", async () => {
  setHubFeatures(["comfy_set_destination_v1"]);
  try {
    const c: SceneCard = { id: "comfy", kind: "comfy", x: 300, y: 0, comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } };
    const second: SceneCard = { ...c, id: "second", x: 600 };
    const s: SceneCard = { id: "s", kind: "set", x: 0, y: 0, setCfg: { tagsText: "start" } };
    const g: SceneCard = { id: "other", kind: "generation", x: 900, y: 0 };
    const edges: SceneEdge[] = [{ id: "s1", from: "s", to: "comfy", role: "set" }, { id: "s2", from: "s", to: "second", role: "set" },
      { id: "c1", from: "comfy", to: "second" }, { id: "c2", from: "second", to: "other" }];
    act(() => root.render(<Harness sceneId="comfy-session-a" projectId="P" start={{ cards: [c, second, s, g], edges }} />));
    let release!: (result: Awaited<ReturnType<typeof comfyApi.run>>) => void;
    apiRun.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue({ outputs: [], prompt_id: "second" });
    let pending!: Promise<void>;
    await act(async () => { pending = execution.orchestrateGenerate("other"); });
    expect(apiRun).toHaveBeenCalledTimes(1);
    act(() => root.render(<Harness sceneId="comfy-session-a" projectId="changed" />));
    await act(async () => { release({ outputs: [], prompt_id: "first" }); await pending; });
    expect(apiRun).toHaveBeenCalledTimes(2);
    for (const args of apiRun.mock.calls) {
      expect(args[3]).toBe("P");
      expect(args[6].destination).toEqual({ project_id: "P", folder_path: null, tags: ["start"], project_from_set: false });
    }
  } finally { setHubFeatures([]); }
});

it("저장된 Comfy 결과가 있으면 다시 실행하지 않고 바로 생성한다", async () => {
  const old = { id: "old", assets: [{ type: "image", file_path: "/old.png" }] } as unknown as Generation;
  act(() => root.render(<Harness sceneId="comfy-session-a" genData={{ old }} />));
  await act(async () => { await execution.orchestrateGenerate("other"); });
  expect(apiRun).not.toHaveBeenCalled();
  expect(renderRuns).not.toHaveBeenCalled();
  expect(generateCard).toHaveBeenCalledTimes(1);
});

it("Comfy 결과 자료가 오는 중이면 실행도 생성도 하지 않고 알린다", async () => {
  const notice = vi.spyOn(flash, "flashMsg");
  show();
  await act(async () => { await execution.orchestrateGenerate("other"); });
  expect(apiRun).not.toHaveBeenCalled();
  expect(generateCard).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("불러오는 중"));
});

it.each(["other", "me"])("정산 안 된 지난 실행 기록은 이 PC 의 것일 때만 저장된 결과로 생성하는 것을 막는다(기록=%s)", async device => {
  vi.spyOn(comfyApi, "canvasOrigin").mockResolvedValue({ hub_id: "hub", device_id: "me" } as never);
  const old = { id: "old", assets: [{ type: "image", file_path: "/old.png" }] } as unknown as Generation;
  const scene = { comfyRuns: [{ cardId: "comfy", attemptId: "x", runGroupId: "g", localState: "submitted", originHubId: "hub", originDeviceId: device }],
    comfyCardRuns: { comfy: { groupId: "later", settledState: "done" } } } as unknown as Partial<Scene>;
  act(() => root.render(<Harness sceneId="comfy-session-a" genData={{ old }} scene={scene} />));
  await act(async () => { await Promise.all([execution.orchestrateGenerate("other"), execution.orchestrateGenerate("other")]); });
  expect(apiRun).not.toHaveBeenCalled();
  expect(generateCard).not.toHaveBeenCalled(); // 기다리는 동안 다른 카드를 고를 수 있어 하단 입력창으로 보내지 않는다
  expect(renderCards.mock.calls).toEqual(device === "other" ? [[["other"], expect.anything(), null]] : []); // 확인하는 동안 다시 눌러도 한 번
});

it("실행 기록을 확인하는 동안 워크플로를 읽기 시작하면 생성하지 않는다", async () => {
  let answer!: (origin: never) => void;
  vi.spyOn(comfyApi, "canvasOrigin").mockImplementation(() => new Promise(resolve => { answer = resolve as never; }));
  const old = { id: "old", assets: [{ type: "image", file_path: "/old.png" }] } as unknown as Generation;
  const scene = { comfyRuns: [{ cardId: "comfy", attemptId: "x", runGroupId: "g", localState: "submitted", originHubId: "hub", originDeviceId: "other" }],
    comfyCardRuns: { comfy: { groupId: "later", settledState: "done" } } } as unknown as Partial<Scene>;
  act(() => root.render(<Harness sceneId="comfy-session-a" genData={{ old }} scene={scene} />));
  let pending!: Promise<void>;
  await act(async () => { pending = execution.orchestrateGenerate("other"); });
  workflowLoading = true;
  try { await act(async () => { answer({ hub_id: "hub", device_id: "me" } as never); await pending; }); }
  finally { workflowLoading = false; }
  expect(renderCards).not.toHaveBeenCalled();
  expect(generateCard).not.toHaveBeenCalled();
});

it.each([true, false])("연결된 Comfy 가 실행 중이면 생성도 다시 실행도 하지 않는다(저장된 결과=%s)", async hasResult => {
  const old = { id: "old", assets: [{ type: "image", file_path: "/old.png" }] } as unknown as Generation;
  const start = { cards: [initial[0], hasResult ? initial[1] : { ...initial[1], genId: null, genIds: [] }], edges: initialEdges };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={start} genData={{ old }} />));
  let release!: (result: Awaited<ReturnType<typeof comfyApi.run>>) => void;
  apiRun.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  let pending!: Promise<unknown>;
  await act(async () => { pending = Promise.resolve(execution.runComfy("comfy")); });
  await act(async () => { await execution.orchestrateGenerate("other"); });
  expect(apiRun).toHaveBeenCalledTimes(1);
  expect(generateCard).not.toHaveBeenCalled();
  expect(renderRuns).not.toHaveBeenCalled();
  await act(async () => { release({ outputs: [], prompt_id: "run" }); await pending; });
});

it("genId 만 있는 옛 Comfy 도 자동 저장 뒤 지난 결과를 잃지 않는다", () => {
  const start = { cards: [initial[0], { ...initial[1], genIds: undefined }], edges: initialEdges };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={start} />));
  act(() => { session.commit({ type: "saveComfyOutputs", cardId: "comfy", expectedContent: "workflow",
    executedOutputs: [{ kind: "image", url: "/n" }], savedResults: [{ url: "/n", generation_id: "new" }] } as never); });
  expect(readCards()[1]).toMatchObject({ genId: "new", genIds: ["old", "new"] });
});

it.each([false, true])("Comfy 뒤 후속 생성은 시작 세션 commit 수락 때만 진행한다(전환=%s)", async change => {
  const start = { cards: [initial[0], { ...initial[1], genId: null, genIds: [] }], edges: initialEdges }; // 아직 결과 없는 Comfy
  const show = (sceneId = "comfy-session-a") => act(() => root.render(<Harness sceneId={sceneId} start={start} />));
  show();
  let release!: (result: Awaited<ReturnType<typeof comfyApi.run>>) => void;
  const run = apiRun.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  let pending!: Promise<void>;
  expect(execution.comfyPlanRunning()).toBe(false);
  await act(async () => { pending = execution.orchestrateGenerate("other"); });
  expect(run).toHaveBeenCalledTimes(1);
  expect(execution.comfyPlanRunning()).toBe(true); // 이 동안 캔버스를 다른 창으로 넘기지 않는다
  if (change) { show("comfy-session-b"); show(); }
  await act(async () => { release({ outputs: [{ kind: "image", url: "/run.png" }], prompt_id: "run" }); await pending; });
  expect(renderRuns).toHaveBeenCalledTimes(change ? 0 : 1);
  expect(execution.comfyPlanRunning()).toBe(false); // 끝나면 다시 띄울 수 있다
});

it.each(["current", "reopen", "account", "unmount"])("중간 Comfy 응답 뒤 다음 외부 실행 전에 시작 문서 세대를 확인한다(%s)", async change => {
  show("comfy-session-a", true);
  let release!: (result: Awaited<ReturnType<typeof comfyApi.run>>) => void;
  apiRun.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValue({ outputs: [], prompt_id: "second" });
  let pending!: Promise<void>;
  await act(async () => { pending = execution.orchestrateGenerate("other"); });
  expect(apiRun).toHaveBeenCalledTimes(1);
  if (change === "reopen") { show("comfy-session-b", true); show("comfy-session-a", true); }
  else if (change === "account") { setAccountScope("another-account"); show("comfy-session-a", true); }
  else if (change === "unmount") act(() => root.unmount());
  await act(async () => { release({ outputs: [], prompt_id: "first" }); await pending; });
  expect(apiRun).toHaveBeenCalledTimes(change === "current" ? 2 : 1);
  expect(renderRuns).toHaveBeenCalledTimes(change === "current" ? 1 : 0);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("runtime 명령에 섞인 workflow와 paramValues는 문서 편집으로 통과하지 않는다", () => {
  show();
  const patch = { status: "done" as const, content: "injected", paramValues: { seed: 999 } };
  act(() => { session.commit({ type: "updateComfyRuntime", cardId: "comfy", patch }); });
  expect(readCards()[1].comfyCfg).toMatchObject({ content: "workflow", paramValues: { seed: 1 }, status: "done" });
});

it("파라미터 입력과 다른 카드 편집 뒤 저장 응답은 현재 카드에 병합하고 Undo가 결과를 보존한다", () => {
  show();
  act(() => { session.commit({ type: "editComfyParam", cardId: "comfy", key: "seed", value: 2 }); });
  act(() => { session.commit({ type: "editCardPrompt", cardId: "other", prompt: "latest" }); });
  act(() => { session.commit({ type: "saveComfyOutputs", cardId: "comfy", expectedContent: "workflow",
    savedResults: [{ url: "/new.png", generation_id: "new" }], executedOutputs: [{ kind: "image", url: "/new.png" }] }); });
  expect(readCards()[0].prompt).toBe("latest");
  expect(readCards()[1]).toMatchObject({ genId: "new", genIds: ["old", "new"], comfyCfg: { paramValues: { seed: 2 } } });
  act(() => { session.undo(); });
  expect(readCards()[0].prompt).toBe("before");
  expect(readCards()[1].genIds).toEqual(["old", "new"]);
  act(() => { session.redo(); }); expect(readCards()[0].prompt).toBe("latest");
});

it("workflow 교체는 제거 전이와 사용자 Undo를 소유하며 다시 파싱한 옛 메타를 거절한다", () => {
  show();
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "new", content: "next", nodeCount: 2 } }); });
  expect(readCards()[1]).toMatchObject({ genId: null, genIds: [], comfyCfg: { content: "next", paramValues: {}, outputs: [], status: "idle" } });
  expect(markCardGenerationsRemoved).toHaveBeenCalledWith("comfy-session-a", "comfy", ["old"]);
  act(() => { expect(session.commit({ type: "refreshComfyMetadata", cardId: "comfy", expectedContent: "workflow", nodeCount: 99 })).toBe(false); });
  expect(readCards()[1].comfyCfg!.nodeCount).toBe(2);
  act(() => { session.undo(); });
  expect(readCards()[1]).toMatchObject({ genId: "old", genIds: ["old"], comfyCfg: { content: "workflow", paramValues: { seed: 1 } } });
  act(() => { session.redo(); }); expect(readCards()[1].genIds).toEqual([]);
});

it("동일 workflow 설정 저장은 현재 실행 결과를 보존하고 modal의 오래된 상태를 받지 않는다", () => {
  show();
  act(() => { session.commit({ type: "updateComfyRuntime", cardId: "comfy", patch: { status: "running", runId: 2 } }); });
  const cfg = { content: "workflow", name: "renamed", paramValues: { seed: 3 }, status: "idle" as const, outputs: [] };
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg }); });
  expect(readCards()[1]).toMatchObject({ genIds: ["old"], comfyCfg: { name: "renamed", runId: 2, status: "running", paramValues: { seed: 1 } } });
  expect(markCardGenerationsRemoved).not.toHaveBeenCalled();
});

it("같은 workflow의 [P] 명령은 비노출·최신 수동값과 삭제를 보존하고 다른 workflow면 비운다", () => {
  show();
  act(() => {
    session.commit({ type: "editComfyParam", cardId: "comfy", key: "hidden", value: "안쪽 글" });
    session.commit({ type: "editComfyParam", cardId: "comfy", key: "seed", value: 22 });
    session.flush();
  });
  const stale = { content: "workflow", paramExposed: [], params: [], paramValues: { seed: 1, reset: "옛 값" } };
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: stale }); });
  expect(readCards()[1].comfyCfg!.paramValues).toEqual({ seed: 22, hidden: "안쪽 글" });
  act(() => {
    session.commit({ type: "editComfyParam", cardId: "comfy", key: "hidden" }); session.flush();
    session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { ...stale, paramValues: { hidden: "옛 값" } } });
  });
  expect(readCards()[1].comfyCfg!.paramValues).toEqual({ seed: 22 });
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { ...stale, content: "other-workflow" } }); });
  expect(readCards()[1].comfyCfg!.paramValues).toEqual({});
});

it("노출한 칸에 값이 없으면 워크플로 파일 값으로 채우고 수동값은 덮지 않는다", () => {
  show();
  const content = JSON.stringify({ "5": { class_type: "KSampler", inputs: { seed: 7, text: "파일 글", model: ["1", 0] } } });
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content, paramExposed: ["5|seed"], params: [] } }); });
  expect(readCards()[1].comfyCfg!.paramValues).toEqual({ "5|seed": 7 });
  act(() => { session.commit({ type: "editComfyParam", cardId: "comfy", key: "5|seed", value: 9 }); session.flush(); });
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content, paramExposed: ["5|seed", "5|text", "5|model"], params: [] } }); });
  expect(readCards()[1].comfyCfg!.paramValues).toEqual({ "5|seed": 9, "5|text": "파일 글" }); // 연결(model)은 값이 아니다
});

it("배치 실행은 live 표시이고 옛 실행의 완료는 거절하며 저장 마킹을 유지한다", () => {
  show();
  act(() => { session.commit({ type: "showComfyRunning", runs: [{ cardId: "comfy", runId: 3 }] }); });
  expect(changed).not.toHaveBeenCalled();
  act(() => { expect(session.commit({ type: "updateComfyRuntime", cardId: "comfy", expectedRunId: 2, patch: { status: "failed" } })).toBe(false); });
  act(() => { session.commit({ type: "saveComfyOutputs", cardId: "comfy", expectedContent: "workflow",
    savedResults: [{ url: "/new.png", generation_id: "new" }], executedOutputs: [{ kind: "image", url: "/new.png" }] }); });
  act(() => { session.commit({ type: "updateComfyRuntime", cardId: "comfy", expectedRunId: 3,
    patch: { status: "done", outputs: [{ kind: "image", url: "/new.png" }] } }); });
  expect(readCards()[1].comfyCfg!.outputs![0].saved_generation_id).toBe("new");
});

it("복구는 최신 목록을 시각순으로 병합하고 새 연결의 Undo와 대표를 보존한다", () => {
  show();
  act(() => { session.commit({ type: "recoverCardGeneration", cardId: "comfy", generationId: "new",
    createdAtById: { old: "2026-02", new: "2026-01" } }); });
  expect(readCards()[1]).toMatchObject({ genId: "new", genIds: ["new", "old"] });
  act(() => { session.undo(); }); expect(readCards()[1].genIds).toEqual(["old"]);
  act(() => { session.redo(); }); expect(readCards()[1].genIds).toEqual(["new", "old"]);
});

it.each(["reopen", "account", "unmount"])("저장 응답은 시작 commit을 고정해 %s 뒤 새 세션에 반영하지 않는다", async change => {
  show();
  const oldCommit = session.commit;
  let release!: (result: Awaited<ReturnType<typeof comfyApi.saveToLibrary>>) => void;
  vi.spyOn(comfyApi, "saveToLibrary").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const options = { sceneIdRef: { current: "comfy-session-a" }, cardsRef: liveCardsRef,
    edgesRef: { current: [] }, genDataRef: { current: {} }, refParents: {}, commitDocument: oldCommit, isOperationCurrent: () => true };
  const pending = saveSceneComfyToLibrary("comfy", { silent: true, outputs: [{ kind: "image", url: "/late.png" }] }, options);
  if (change === "reopen") { show("comfy-session-b"); show(); }
  else if (change === "account") { setAccountScope("another-account"); show(); }
  else act(() => root.unmount());
  // 최신 옵션을 바꾸어도 진행 중 함수는 시작 때 받은 commit을 유지해야 한다.
  options.commitDocument = vi.fn(() => true);
  await act(async () => { release({ saved: [{ url: "/late.png", generation_id: "late", existed: false }] }); await pending; });
  expect(readCards()[1].genIds).toEqual(["old"]);
  expect(options.commitDocument).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});

it.each(["current", "reopen", "account", "unmount"])("복구 helper 응답은 시작 세션에서만 반영한다(%s)", async change => {
  show();
  await act(async () => { recovery.openCanvasRecovery("comfy"); });
  let release!: () => void;
  claim.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let pending!: Promise<void>;
  await act(async () => { pending = recovery.claimCanvasRecovery({ id: "recovered", created_at: "2026-10-18" } as Generation); });
  expect(claim).toHaveBeenCalledTimes(1);
  if (change === "reopen") { show("comfy-session-b"); show(); }
  else if (change === "account") { setAccountScope("another-account"); show(); }
  else if (change === "unmount") act(() => root.unmount());
  await act(async () => { release(); await pending; });
  expect(readCards()[1].genIds).toEqual(change === "current" ? ["old", "recovered"] : ["old"]);
  expect(setGenData).toHaveBeenCalledTimes(change === "current" ? 1 : 0);
});

const insideContent = '{"1":{"class_type":"A","inputs":{"seed":7}},"2":{"class_type":"B","inputs":{"a":["1",0]}}}';
async function layoutFixture() {
  show();
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "api", content: insideContent, nodeCount: 2 } }); });
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const layout = { v: 1 as const, source: "comfyui" as const, contentKey: comfyContentKey(insideContent),
    nodes: { "1": { x: 100, y: 200, w: 400, h: 300, collapsed: true as const }, "2": { x: 600, y: 200 } },
    groups: [{ title: "g", x: 50, y: 100, w: 1000, h: 500 }] };
  changed.mockClear();
  return layout;
}
const layoutCfg = () => readCards().find((item) => item.id === "comfy")!.comfyCfg!;

it('A3 one mixed movement preserves graph ids and stores inputs with one Undo/Redo', async () => {
  await layoutFixture();
  const before = layoutCfg();
  const inputs = { ref: { x: -180, y: 40 }, text: { x: -180, y: 152 } };
  const positions = { '1': { x: 60, y: 40 }, '2': { x: 460, y: 40 } };
  act(() => expect(session.commit({ type: 'moveComfyInsideNodes', cardId: 'comfy', expectedContent: insideContent, positions, inputs })).toBe(true));
  expect(changed).toHaveBeenCalledOnce();
  expect(layoutCfg().insideLayout).toMatchObject({ nodes: positions, inputs });
  expect(Object.keys(layoutCfg().insideLayout!.nodes).sort()).toEqual(['1', '2']);
  const moved = layoutCfg();
  act(() => session.undo()); expect(layoutCfg()).toEqual(before);
  act(() => session.redo()); expect(layoutCfg()).toEqual(moved);
  const count = changed.mock.calls.length;
  act(() => expect(session.commit({ type: 'moveComfyInsideNodes', cardId: 'comfy', expectedContent: insideContent,
    positions: { '$ref': { x: 10, y: 20 } }, inputs })).toBe(false));
  expect(changed).toHaveBeenCalledTimes(count);
  expect(layoutCfg()).toEqual(moved);
});

it.each([false, true])('A3 deleting both inputs sends one candidate and uses one Undo/Redo, failed confirmation=%s', async failed => {
  const f = cutFixture();
  const cfg = { ...f.card.comfyCfg!, inputRoles: { '7|model.reference_images': 'multimodal' as const, '7|model.prompt': 'prompt' as const },
    insideLayout: { v: 1 as const, source: 'manual' as const, contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -200, y: 0 }, text: { x: -200, y: 112 } } } };
  const target = { ...f.card, id: 'comfy', comfyCfg: cfg }, text: SceneCard = { id: 'text', kind: 'text', x: 0, y: 0, text: 'outer' };
  const edges: SceneEdge[] = [{ id: 'ref', from: f.ref.id, to: 'comfy', role: 'ref' },
    { id: 'text', from: 'text', to: 'comfy', role: 'text', comfyInput: '7|model.prompt' },
    { id: 'keep', from: 'text', to: f.ref.id, role: 'text' }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.ref, text, target], edges }} />));
  const before = session.snapshot()!;
  if (failed) changed.mockReturnValueOnce({ confirmed: Promise.resolve(false) });
  act(() => expect(session.commit({ type: 'deleteComfyInputNodes', cardId: 'comfy', expectedContent: f.content, kinds: ['ref', 'text'] })).toBe(true));
  await act(async () => { await Promise.resolve(); });
  expect(changed).toHaveBeenCalledOnce();
  expect(layoutCfg().inputRoles).toEqual({});
  expect(layoutCfg().insideLayout?.inputs).toEqual({});
  expect(layoutCfg().content).toBe(f.content); // ComfyUI 노드는 지우지 않는다.
  expect(session.snapshot()!.edges).toEqual([edges[2]]);
  const deleted = session.snapshot()!;
  act(() => session.undo()); expect(session.snapshot()).toEqual(before);
  act(() => session.redo()); expect(session.snapshot()).toEqual(deleted);
});

it('A3 invalid input coordinates and a 5MiB candidate cannot apply the graph half of a mixed move', async () => {
  const { applyCanvasComfyCommand } = await import('../src/features/canvas/comfyCommands');
  const cards = [{ id: 'c', kind: 'comfy' as const, x: 0, y: 0, comfyCfg: { content: insideContent } }];
  const applyCards = vi.fn(), onLayoutError = vi.fn();
  const context = { sceneId: 's', cardsRef: { current: cards }, input: { applyCards }, history: { propagateGenIdsToHistory: vi.fn() }, onLayoutError };
  const command = { type: 'moveComfyInsideNodes' as const, cardId: 'c', expectedContent: insideContent,
    positions: { '1': { x: 60, y: 40 }, '2': { x: 460, y: 40 } }, inputs: { ref: { x: NaN, y: 0 } } };
  expect(applyCanvasComfyCommand(command, context)).toBe(false);
  expect(applyCanvasComfyCommand({ ...command, inputs: { ref: { x: 0, y: 0 } } }, {
    ...context, scene: { id: 's', created_at: 0, name: '한'.repeat(1800000), cards, edges: [] },
  })).toBe(false);
  expect(onLayoutError).toHaveBeenCalledWith(expect.stringContaining('5MiB'));
  expect(applyCards).not.toHaveBeenCalled(); expect(context.cardsRef.current).toBe(cards);
});

it('A3 a failed save confirmation receives the complete mixed edit once and keeps one Undo', async () => {
  await layoutFixture();
  const before = layoutCfg();
  changed.mockReturnValueOnce({ confirmed: Promise.resolve(false) });
  const positions = { '1': { x: 60, y: 40 }, '2': { x: 460, y: 40 } }, inputs = { ref: { x: -180, y: 40 }, text: { x: -180, y: 152 } };
  act(() => expect(session.commit({ type: 'moveComfyInsideNodes', cardId: 'comfy', expectedContent: insideContent, positions, inputs })).toBe(true));
  await act(async () => { await Promise.resolve(); });
  expect(changed).toHaveBeenCalledOnce();
  expect(changed.mock.calls[0][0].cards.find((card: SceneCard) => card.id === 'comfy').comfyCfg.insideLayout).toMatchObject({ nodes: positions, inputs });
  act(() => session.undo()); expect(layoutCfg()).toEqual(before);
});

it('A3 an oversized deletion leaves both input positions, roles and all outer wires intact', () => {
  const f = cutFixture();
  const cfg = { ...f.card.comfyCfg!, paramValues: { padding: '한'.repeat(1800000) },
    inputRoles: { '7|model.reference_images': 'multimodal' as const, '7|model.prompt': 'prompt' as const },
    insideLayout: { v: 1 as const, source: 'manual' as const, contentKey: comfyContentKey(f.content), nodes: {}, inputs: { ref: { x: -200, y: 0 }, text: { x: -200, y: 112 } } } };
  const target = { ...f.card, id: 'comfy', comfyCfg: cfg };
  const edges = [{ id: 'ref', from: f.ref.id, to: target.id, role: 'ref' as const }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.ref, target], edges }} />));
  const before = session.snapshot();
  act(() => expect(session.commit({ type: 'deleteComfyInputNodes', cardId: 'comfy', expectedContent: f.content, kinds: ['ref', 'text'] })).toBe(false));
  expect(session.snapshot()).toEqual(before); expect(changed).not.toHaveBeenCalled();
});

it.each([undefined, 1, 2])("same_content_replace_preserves_all_input_edits (v%s)", version => {
  const f = cutFixture();
  const cfg = { ...f.card.comfyCfg!, inputBindingVersion: version,
    name: "before", nodeCount: 1, paramExposed: ["7|model"],
    params: [{ key: "7|model", label: "model", type: "text" as const, choices: ["Seedance 2.0", "other"] }],
    paramValues: { "7|model": "other", "7|model.prompt": "manual" },
    cutLinks: ["7|model.prompt"], insideLayout: { v: 1 as const, source: "manual" as const,
      contentKey: comfyContentKey(f.content), nodes: { "7": { x: 100, y: 200 } }, inputs: { ref: { x: -100, y: 20 } } } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [{ ...f.card, id: "comfy", comfyCfg: cfg }], edges: [] }} />));
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "after", content: f.content, nodeCount: 3 } }); });
  expect(layoutCfg()).toEqual({ ...cfg, name: "after", nodeCount: 3 });
  act(() => { session.undo(); }); expect(layoutCfg()).toEqual(cfg);
  act(() => { session.redo(); }); expect(layoutCfg()).toEqual({ ...cfg, name: "after", nodeCount: 3 });
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "different", content: insideContent, nodeCount: 2 } }); });
  expect(layoutCfg()).toMatchObject({ paramExposed: [], paramValues: {}, params: [], inputRoles: {} });
  expect(layoutCfg().insideLayout).toBeUndefined(); expect(layoutCfg().cutLinks).toBeUndefined();
});

it("2D cut upgrades a legacy card; deleting Ref removes its role, outside edges and position in one Undo", () => {
  show(); const f = cutFixture(), key = "7|model.reference_images.image_1";
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "cut", content: f.content, nodeCount: 3 } }); });
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: [key] })).toBe(true); });
  expect(layoutCfg()).toMatchObject({ inputBindingVersion: 2, cutLinks: [key], content: f.content });
  act(() => { session.undo(); }); expect(layoutCfg().cutLinks).toBeUndefined();
  act(() => { session.redo(); session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: f.content, key: "7|model.reference_images", role: "multimodal" });
    session.commit({ type: "createNode", id: "outside-ref", kind: "generation", position: { x: -200, y: 0 } });
    session.commit({ type: "connectCards", pairs: [["outside-ref", "comfy"]], role: "ref" });
    session.commit({ type: "placeComfyInputNode", cardId: "comfy", expectedContent: f.content, kind: "ref", position: { x: -100, y: 25 } }); });
  const before = session.snapshot()!;
  expect(before.edges.some(edge => edge.from === "outside-ref")).toBe(true);
  act(() => { expect(session.commit({ type: "placeComfyInputNode", cardId: "comfy", expectedContent: f.content, kind: "ref" })).toBe(true); });
  expect(layoutCfg().inputRoles).not.toHaveProperty("7|model.reference_images");
  expect(layoutCfg().insideLayout?.inputs?.ref).toBeUndefined();
  expect(layoutCfg().cutLinks).toEqual([key]);
  expect(session.snapshot()!.edges.some(edge => edge.from === "outside-ref")).toBe(false);
  act(() => { session.undo(); }); expect(session.snapshot()).toEqual(before);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content: f.content, params: [] } }); });
  expect(layoutCfg().cutLinks).toEqual([key]);
  expect(layoutCfg().inputNodes?.findLast(node => node.kind === "ref")).toMatchObject({ x: -100, y: 25 });
  act(() => { session.commit({ type: "resetComfyLayout", cardId: "comfy", expectedContent: f.content }); });
  expect(layoutCfg().inputNodes?.findLast(node => node.kind === "ref")).toMatchObject({ x: -100, y: 25 });
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "replacement", content: f.content, nodeCount: 3 } }); });
  expect(layoutCfg().cutLinks).toEqual([key]); expect(layoutCfg().inputNodes?.findLast(node => node.kind === "ref")).toMatchObject({ x: -100, y: 25 });
  expect(layoutCfg().inputRoles).toEqual({ "1|image": "multimodal", "7|model.reference_images": "multimodal" });
});

it("2D cutting STRING then connecting Text creates Prompt params; manual values survive cut/connect/unset and content saves reset together", () => {
  show(); const f = cutFixture(), key = "7|model.prompt";
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "string", content: f.content, nodeCount: 3 } });
    session.commit({ type: "editComfyParam", cardId: "comfy", key, value: "manual" });
    expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: [key] })).toBe(true);
    expect(session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: f.content, key, role: "prompt",
      param: { key, label: "prompt", type: "text", inputType: "STRING" } })).toBe(true);
    session.commit({ type: "placeComfyInputNode", cardId: "comfy", expectedContent: f.content, kind: "text", position: { x: -150, y: 10 } });
  });
  expect(layoutCfg().params).toContainEqual(expect.objectContaining({ key, inputType: "STRING" }));
  expect(layoutCfg().inputRoles?.[key]).toBe("prompt"); expect(layoutCfg().paramValues?.[key]).toBe("manual");
  expect(prepareSceneComfyInputs("comfy", layoutCfg().paramValues!, readCards(), [], {}, {}).drivenParamValues[key]).toBe("manual");
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: f.content, key }); });
  expect(layoutCfg().paramValues?.[key]).toBe("manual");
  act(() => { session.undo(); }); expect(layoutCfg().inputRoles?.[key]).toBe("prompt");
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content: f.content + " " } }); });
  expect(layoutCfg().cutLinks).toBeUndefined(); expect(layoutCfg().insideLayout).toBeUndefined(); expect(layoutCfg().inputRoles).toEqual({});
  act(() => { session.undo(); });
  expect(layoutCfg().cutLinks).toEqual([key]); expect(layoutCfg().inputNodes?.findLast(node => node.kind === "text")).toMatchObject({ x: -150, y: 10 });
  expect(layoutCfg().inputRoles?.[key]).toBe("prompt");
});

it("2D restoring cuts returns original wires and one Undo restores the cut record", () => {
  show(); const f = cutFixture(), key = "7|model.prompt";
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "restore", content: f.content, nodeCount: 3 } });
    session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: [key] });
  });
  const { content } = layoutCfg();
  act(() => { expect(session.commit({ type: "restoreComfyLinks", cardId: "comfy", expectedContent: f.content })).toBe(true); });
  expect(layoutCfg().cutLinks).toBeUndefined(); expect(layoutCfg().content).toBe(content);
  act(() => { session.undo(); }); expect(layoutCfg().cutLinks).toEqual([key]);
});

it("2D review 4 cutting the final consumer removes unused loader roles in the same Undo", () => {
  const f = cutFixture(), raw = JSON.parse(f.content);
  raw["7"].inputs["model.reference_images.image_3"] = ["1", 0];
  const content = JSON.stringify(raw), group = "7|model.reference_images";
  cacheComfyMetadata(content, f.metadata);
  const target: SceneCard = { ...f.card, id: "comfy", comfyCfg: { ...f.card.comfyCfg, content, inputRoles: { "1|image": "multimodal", [group]: "multimodal" } } };
  const ref = { ...f.ref, refs: [1, 2, 3].map(i => ({ type: "image" as const, file_path: `/media/${i}.png` })) };
  const edges: SceneEdge[] = [{ id: "auto", from: ref.id, to: "comfy" }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, ref], edges }} />));
  const cuts = [1, 2, 3].map(i => `${group}.image_${i}`);
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: content, keys: cuts.slice(0, 2) })).toBe(true); });
  expect(layoutCfg().inputRoles?.["1|image"]).toBe("multimodal");
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: content, keys: cuts.slice(2) })).toBe(true); });
  expect(layoutCfg().inputRoles).toEqual({ [group]: "multimodal" });
  expect(session.snapshot()!.edges).toEqual(edges);
  expect(prepareSceneComfyInputs("comfy", {}, readCards(), edges, {}, {}).media.map(item => item.target))
    .toEqual(cuts.map(key => ({ node_id: "7", field: key.split("|")[1] })));
  act(() => { session.undo(); });
  expect(layoutCfg().cutLinks).toEqual(cuts.slice(0, 2)); expect(layoutCfg().inputRoles?.["1|image"]).toBe("multimodal");
  expect(session.snapshot()!.edges).toEqual(edges); expect(layoutCfg().content).toBe(content);
});

it("2D review N2 automatic loader role removal preserves the outside wire for Ref reassignment and one-step Undo", () => {
  const f = cutFixture(), raw = JSON.parse(f.content);
  raw["7"].inputs["model.reference_images.image_3"] = ["1", 0];
  const content = JSON.stringify(raw), group = "7|model.reference_images";
  cacheComfyMetadata(content, f.metadata);
  const target: SceneCard = { ...f.card, id: "comfy", comfyCfg: { ...f.card.comfyCfg, content, inputRoles: { "1|image": "multimodal" } } };
  const ref = { ...f.ref, refs: [1, 2, 3].map(i => ({ type: "image" as const, file_path: `/media/${i}.png` })) };
  const edges: SceneEdge[] = [{ id: "auto", from: ref.id, to: "comfy" }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, ref], edges }} />));
  const cuts = [1, 2, 3].map(i => `${group}.image_${i}`);
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: content, keys: cuts })).toBe(true); });
  expect(layoutCfg().inputRoles).toEqual({}); expect(session.snapshot()!.edges).toEqual(edges);
  expect(() => prepareSceneComfyInputs("comfy", {}, readCards(), session.snapshot()!.edges, {}, {}))
    .toThrow("안쪽에서 활성 미디어 칸을 Multimodal로 표시하세요");
  act(() => { session.undo(); });
  expect(layoutCfg().cutLinks).toBeUndefined(); expect(layoutCfg().inputRoles).toEqual({ "1|image": "multimodal" });
  expect(session.snapshot()!.edges).toEqual(edges);
  act(() => { session.redo(); });
  act(() => { expect(session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: content, key: group, role: "multimodal" })).toBe(true); });
  expect(session.snapshot()!.edges).toEqual([{ ...edges[0], comfyInput: `$ref|${layoutCfg().inputNodeOf![group]}` }]);
  expect(session.snapshot()!.edges[0].from).toBe(edges[0].from);
  expect(prepareSceneComfyInputs("comfy", {}, readCards(), session.snapshot()!.edges, {}, {}).media.map(item => item.target))
    .toEqual(cuts.map(key => ({ node_id: "7", field: key.split("|")[1] })));
  act(() => { session.undo(); });
  expect(layoutCfg().inputRoles).toEqual({}); expect(layoutCfg().cutLinks).toEqual(cuts);
  expect(session.snapshot()!.edges).toEqual(edges); expect(layoutCfg().content).toBe(content);
});

it("2D review N2 automatic Prompt removal retains outside text, while explicit role removal drops it with one-step Undo", () => {
  const f = cutFixture(), key = "2|text";
  f.metadata.TextSource = { input_types: { text: "STRING" }, api_node: false, outputs: [{ index: 0, name: "STRING", type: "STRING" }],
    input_definitions: [{ field: "text", type: "STRING", required: true, widget: true, forceInput: false }] };
  cacheComfyMetadata(f.content, f.metadata);
  const target: SceneCard = { ...f.card, id: "comfy", comfyCfg: { ...f.card.comfyCfg, inputRoles: { [key]: "prompt" },
    params: [{ key, type: "text", label: "text", inputType: "STRING" }] } };
  const text: SceneCard = { id: "outside-text", kind: "text", x: 0, y: 0, text: "outside" };
  const edges: SceneEdge[] = [{ id: "prompt", from: text.id, to: "comfy", comfyInput: key }];
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target, text], edges }} />));
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: ["7|model.prompt"] })).toBe(true); });
  expect(layoutCfg().inputRoles).toEqual({}); expect(session.snapshot()!.edges).toEqual(edges);
  expect(() => prepareSceneComfyInputs("comfy", {}, readCards(), session.snapshot()!.edges, {}, {}))
    .toThrow("이어진 입력의 목적 칸이 없습니다");
  act(() => { session.undo(); });
  expect(layoutCfg().cutLinks).toBeUndefined(); expect(layoutCfg().inputRoles).toEqual({ [key]: "prompt" });
  expect(session.snapshot()!.edges).toEqual(edges);
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: [], roleKeys: [key] })).toBe(true); });
  expect(session.snapshot()!.edges).toEqual([{ ...edges[0], comfyInput: `$text|${layoutCfg().inputNodes!.find(node => node.kind === "text")!.id}` }]);
  expect(session.snapshot()!.edges[0].from).toBe(edges[0].from);
  expect(layoutCfg().cutLinks).toBeUndefined();
  act(() => { session.undo(); });
  expect(layoutCfg().inputRoles).toEqual({ [key]: "prompt" }); expect(session.snapshot()!.edges).toEqual(edges);
});

it.each(["ref", "text"] as const)("2D review 5 deleting an unassigned v1 %s node preserves lossy bindings and version", kind => {
  const content = '{"1":{"class_type":"LoadImage","inputs":{"image":"one.png"}},"2":{"class_type":"LoadImage","inputs":{"image":"two.png"}}}';
  const target: SceneCard = { id: "comfy", kind: "comfy", x: 100, y: 0, comfyCfg: { content, inputBindingVersion: 1, paramExposed: [], params: [],
    insideLayout: { v: 1, source: "manual", contentKey: comfyContentKey(content), nodes: {}, inputs: { ref: { x: -20, y: 10 }, text: { x: -20, y: 100 } } } } };
  const refs: SceneCard[] = ["x", "y"].map((id, i) => ({ id, kind: "reference", x: 0, y: i * 50, refs: [{ type: "image", file_path: `/media/${id}.png` }] }));
  const edges: SceneEdge[] = [{ id: "fixed", from: "x", to: "comfy", comfyInput: "1|image", comfySourceIndex: 0 }, { id: "auto", from: "y", to: "comfy" }];
  const cards = [target, ...refs];
  expect(() => upgradeComfyInputBindings("comfy", cards, edges, {})).toThrow();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards, edges }} />));
  act(() => { expect(session.commit({ type: "placeComfyInputNode", cardId: "comfy", expectedContent: content, kind })).toBe(true); });
  expect(layoutCfg().insideLayout?.inputs?.[kind]).toBeUndefined();
  expect(layoutCfg().inputBindingVersion).toBe(1); expect(layoutCfg().inputRoles).toBeUndefined();
  expect(session.snapshot()!.edges).toEqual(edges);
  act(() => { session.undo(); }); expect(layoutCfg().insideLayout).toEqual(target.comfyCfg!.insideLayout);
  expect(layoutCfg().inputBindingVersion).toBe(1); expect(session.snapshot()!.edges).toEqual(edges);
});

it.each([{ cutLinks: undefined }, { cutLinks: [] }, { cutLinks: ["7|model.prompt"] }])("2D review 9 cutting only a role wire preserves cutLinks ($cutLinks)", ({ cutLinks }) => {
  const f = cutFixture(), key = "7|model.reference_images";
  const target: SceneCard = { ...f.card, id: "comfy", comfyCfg: { ...f.card.comfyCfg, ...(cutLinks !== undefined ? { cutLinks } : {}) } };
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [target], edges: [] }} />));
  act(() => { expect(session.commit({ type: "cutComfyLinks", cardId: "comfy", expectedContent: f.content, keys: [], roleKeys: [key] })).toBe(true); });
  expect(layoutCfg().cutLinks).toEqual(cutLinks); expect(Object.hasOwn(layoutCfg(), "cutLinks")).toBe(cutLinks !== undefined);
  act(() => { session.undo(); }); expect(layoutCfg().cutLinks).toEqual(cutLinks); expect(layoutCfg().inputRoles?.[key]).toBe("multimodal");
});

it("C1 Prompt↔Option은 수동값 보존·해당 글 선만 정리·Undo 한 번이고 P는 역할·선 유지", () => {
  show();
  const content = '{"7":{"class_type":"Video","inputs":{"model.prompt":"file"}}}';
  act(() => {
    session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { name: "v2", content, nodeCount: 1 } });
    session.commit({ type: "createNode", id: "t", kind: "text", position: { x: -200, y: 0 }, text: "linked" });
    session.commit({ type: "saveComfyConfig", cardId: "comfy", inputEdit: true, cfg: { inputBindingVersion: 2, inputRoles: { "7|model.prompt": "prompt" },
      paramExposed: [], params: [{ key: "7|model.prompt", type: "text", label: "prompt", inputType: "STRING" }] } });
    session.commit({ type: "editComfyParam", cardId: "comfy", key: "7|model.prompt", value: "manual" });
    session.flush();
    session.commit({ type: "connectCards", pairs: [["t", "comfy"]], comfyInput: "7|model.prompt" });
  });
  const before = session.snapshot()!;
  expect(before.edges.some(edge => edge.from === "t")).toBe(true);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { paramExposed: [], params: [] } }); });
  expect(session.snapshot()!.edges).toEqual(before.edges);
  expect(layoutCfg().inputRoles).toEqual({ "7|model.prompt": "prompt" });
  act(() => { session.commit({ type: "setComfyInputRole", cardId: "comfy", expectedContent: content, key: "7|model.prompt", role: "option" }); });
  expect(layoutCfg().paramValues?.["7|model.prompt"]).toBe("manual");
  expect(layoutCfg().paramExposed).toEqual(["7|model.prompt"]);
  expect(session.snapshot()!.edges.some(edge => edge.from === "t")).toBe(false);
  expect(session.snapshot()!.edges.some(edge => edge.to === "other")).toBe(true);
  act(() => { session.undo(); });
  expect(layoutCfg().inputRoles).toEqual({ "7|model.prompt": "prompt" });
  expect(session.snapshot()!.edges).toEqual(before.edges);
  act(() => { session.redo(); });
  expect(session.snapshot()!.edges.some(edge => edge.from === "t")).toBe(false);
});

it("자리 세 명령은 persistUser·Undo/Redo를 공유하고 변경 없음·낡은 내용은 저장하지 않는다", async () => {
  const layout = await layoutFixture();
  const move = { type: "moveComfyInsideNodes" as const, cardId: "comfy", expectedContent: insideContent, positions: { "1": { x: 10, y: 20 }, "2": { x: 400, y: 30 } } };
  act(() => { expect(session.commit(move)).toBe(true); });
  expect(layoutCfg().insideLayout?.source).toBe("manual");
  const manual = layoutCfg().insideLayout;
  act(() => { session.undo(); }); expect(layoutCfg().insideLayout).toBeUndefined();
  act(() => { session.redo(); }); expect(layoutCfg().insideLayout).toEqual(manual);
  const before = changed.mock.calls.length;
  act(() => { expect(session.commit(move)).toBe(false); });
  expect(changed).toHaveBeenCalledTimes(before);
  act(() => { expect(session.commit({ ...move, expectedContent: "old" })).toBe(false); });
  act(() => { expect(session.commit({ type: "importComfyLayout", cardId: "comfy", expectedContent: insideContent, layout })).toBe(true); });
  const sameImported = { ...layout, groups: layout.groups, nodes: Object.fromEntries(Object.entries(layout.nodes).reverse()) };
  const importedCount = changed.mock.calls.length;
  act(() => { expect(session.commit({ type: "importComfyLayout", cardId: "comfy", expectedContent: insideContent, layout: sameImported })).toBe(false); });
  expect(changed).toHaveBeenCalledTimes(importedCount);
  act(() => { session.undo(); }); expect(layoutCfg().insideLayout).toEqual(manual);
  act(() => { session.redo(); }); expect(layoutCfg().insideLayout).toEqual(layout);
  act(() => { session.commit({ ...move, positions: { "1": { x: 150, y: 250 } } }); });
  expect(layoutCfg().insideLayout).toEqual({ ...layout, nodes: { ...layout.nodes, "1": { ...layout.nodes["1"], x: 150, y: 250 } } });
  expect(layout.nodes["1"].x).toBe(100); // 명령 인자·복사 원본 불변
  act(() => { expect(session.commit({ type: "resetComfyLayout", cardId: "comfy", expectedContent: "old" })).toBe(false); });
  const moved = layoutCfg().insideLayout;
  act(() => { expect(session.commit({ type: "resetComfyLayout", cardId: "comfy", expectedContent: insideContent })).toBe(true); });
  expect(layoutCfg().insideLayout).toBeUndefined();
  act(() => { session.undo(); }); expect(layoutCfg().insideLayout).toEqual(moved);
  act(() => { session.redo(); }); expect(layoutCfg().insideLayout).toBeUndefined();
  const count = changed.mock.calls.length;
  act(() => { expect(session.commit({ type: "resetComfyLayout", cardId: "comfy", expectedContent: insideContent })).toBe(false); });
  expect(changed).toHaveBeenCalledTimes(count);
});

it("자리 명령 전 밀린 값은 먼저 확정하고 같은 content 저장·교체는 배치 유지·다른 내용은 비운다", async () => {
  const layout = await layoutFixture();
  act(() => { session.commit({ type: "editComfyParam", cardId: "comfy", key: "1|seed", value: 9 });
    session.commit({ type: "importComfyLayout", cardId: "comfy", expectedContent: insideContent, layout }); });
  act(() => { session.undo(); });
  expect(layoutCfg().insideLayout).toBeUndefined(); expect(layoutCfg().paramValues).toEqual({ "1|seed": 9 });
  act(() => { session.undo(); }); expect(layoutCfg().paramValues).toEqual({});
  act(() => { session.redo(); session.redo(); });
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content: insideContent, name: "renamed" } }); });
  expect(layoutCfg().insideLayout).toEqual(layout);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "comfy", cfg: { content: "other" } }); });
  expect(layoutCfg().insideLayout).toBeUndefined(); expect(layoutCfg().paramValues).toEqual({});
  act(() => { session.undo(); session.commit({ type: "replaceComfyWorkflow", cardId: "comfy", workflow: { content: insideContent, name: "api", nodeCount: 2 } }); });
  expect(layoutCfg().insideLayout).toEqual(layout);
});

it("자리 세 명령은 GPU 보기 모드·동결 문서에서 기본 거절한다", async () => {
  const layout = await layoutFixture();
  const commands = [
    { type: "importComfyLayout" as const, cardId: "comfy", expectedContent: insideContent, layout },
    { type: "resetComfyLayout" as const, cardId: "comfy", expectedContent: insideContent },
    { type: "moveComfyInsideNodes" as const, cardId: "comfy", expectedContent: insideContent, positions: { "1": { x: 0, y: 0 } } },
  ];
  canEdit = false;
  act(() => { for (const command of commands) expect(session.commit(command)).toBe(false); });
  canEdit = true; sessionFrozen.current = true;
  act(() => { for (const command of commands) expect(session.commit(command)).toBe(false); });
  expect(changed).not.toHaveBeenCalled();
});

it("손상·부분 첫 이동·2000노드 초과·5MiB 초과는 반영·Undo 없이 알린다", async () => {
  const { applyCanvasComfyCommand } = await import("../src/features/canvas/comfyCommands");
  const { comfyContentKey } = await import("../src/lib/comfyWorkflow");
  const cards = [{ id: "c", kind: "comfy" as const, x: 0, y: 0, comfyCfg: { content: insideContent } }];
  const applyCards = vi.fn(), onLayoutError = vi.fn();
  const context = { sceneId: "s", scene: { id: "s", name: "한".repeat(1800000), created_at: 0, cards, edges: [] },
    cardsRef: { current: cards }, input: { applyCards }, history: { propagateGenIdsToHistory: vi.fn() }, onLayoutError };
  const layout = { v: 1 as const, source: "manual" as const, contentKey: comfyContentKey(insideContent), nodes: { "1": { x: 1, y: 1 } } };
  expect(applyCanvasComfyCommand({ type: "moveComfyInsideNodes", cardId: "c", expectedContent: insideContent, positions: layout.nodes }, context)).toBe(false);
  expect(applyCanvasComfyCommand({ type: "importComfyLayout", cardId: "c", expectedContent: insideContent, layout: { ...layout, v: 2 } as never }, context)).toBe(false);
  expect(applyCanvasComfyCommand({ type: "importComfyLayout", cardId: "c", expectedContent: insideContent, layout }, context)).toBe(false);
  expect(onLayoutError).toHaveBeenCalledWith(expect.stringContaining("5MiB"));
  const bigContent = JSON.stringify(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [String(i), { class_type: "A" }])));
  const bigContext = { ...context, cardsRef: { current: [{ ...cards[0], comfyCfg: { content: bigContent } }] } };
  expect(applyCanvasComfyCommand({ type: "moveComfyInsideNodes", cardId: "c", expectedContent: bigContent, positions: {} }, bigContext)).toBe(false);
  expect(onLayoutError).toHaveBeenCalledWith(expect.stringContaining("2000개"));
  expect(applyCards).not.toHaveBeenCalled(); expect(context.cardsRef.current).toBe(cards);
});

it("Comfy 카드를 복사해 붙인 뒤 사본 자리만 바꿔도 원본 배치는 그대로다", async () => {
  const layout = await layoutFixture();
  act(() => { session.commit({ type: "importComfyLayout", cardId: "comfy", expectedContent: insideContent, layout }); });
  const original = readCards().find((card) => card.id === "comfy")!;
  let copiedId = "";
  act(() => { copiedId = [...session.pasteNodes({ cards: [original], edges: [], inEdges: [] })!.pastedCardIds][0]; });
  act(() => { expect(session.commit({ type: "moveComfyInsideNodes", cardId: copiedId, expectedContent: insideContent,
    positions: { "1": { x: 999, y: 888 } } })).toBe(true); });
  expect(layoutCfg().insideLayout).toEqual(layout);
  expect(readCards().find((card) => card.id === copiedId)!.comfyCfg!.insideLayout!.nodes["1"].x).toBe(999);
  expect(original.comfyCfg!.insideLayout).toEqual(layout);
});

it("파일 읽기 뒤 권한이 바뀌면 시작 때 받은 배치 명령도 거절한다", async () => {
  const layout = await layoutFixture();
  let finish!: () => void;
  const read = new Promise<void>((resolve) => { finish = resolve; });
  const commit = session.commit;
  const pending = read.then(() => commit({ type: "importComfyLayout", cardId: "comfy", expectedContent: insideContent, layout }));
  canEdit = false; finish();
  await expect(pending).resolves.toBe(false); expect(changed).not.toHaveBeenCalled();
  expect(layoutCfg().insideLayout).toBeUndefined();
});

it("v3 노드 하나 삭제는 해당 역할·소속·밖 선만 한 Undo로 지우고 번호를 당긴다", () => {
  const f = v3Fixture();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges: f.edges }} />));
  const before = session.snapshot(); changed.mockClear();
  act(() => expect(session.commit({ type: "deleteComfyInputNodes", cardId: f.card.id, expectedContent: f.content, kinds: ["ref"], nodeIds: ["r1"] })).toBe(true));
  const cfg = readCards().find(card => card.id === f.card.id)!.comfyCfg!;
  expect(cfg.inputNodes!.map(node => node.id)).toEqual(["r2", "t1", "t2"]);
  expect(cfg.inputRoles).not.toHaveProperty("7|model.reference_images"); expect(cfg.inputNodeOf).not.toHaveProperty("7|model.reference_images");
  expect(session.snapshot()!.edges).toEqual(f.edges.filter(edge => edge.id !== "ref1"));
  expect(comfyInputPorts(cfg)[0]).toMatchObject({ key: "$ref|r2", label: "Ref 1" });
  expect(changed).toHaveBeenCalledOnce(); const after = session.snapshot();
  act(() => session.undo()); expect(session.snapshot()).toEqual(before);
  act(() => session.redo()); expect(session.snapshot()).toEqual(after);
});

it("v3 같은 역할의 소유 노드만 옮겨도 저장하며 Y는 밖 선을 남긴다", () => {
  const f = v3Fixture(), key = "7|model.reference_images";
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges: f.edges }} />));
  const before = session.snapshot(); changed.mockClear();
  act(() => expect(session.commit({ type: "setComfyInputRole", cardId: f.card.id, expectedContent: f.content, key, role: "multimodal", inputNodeId: "r2" })).toBe(true));
  expect(readCards()[0].comfyCfg!.inputNodeOf![key]).toBe("r2"); expect(session.snapshot()!.edges).toEqual(f.edges); expect(changed).toHaveBeenCalledOnce();
  act(() => session.undo()); expect(session.snapshot()).toEqual(before);
  changed.mockClear();
  act(() => expect(session.commit({ type: "cutComfyLinks", cardId: f.card.id, expectedContent: f.content, keys: [], roleKeys: [key] })).toBe(true));
  expect(readCards()[0].comfyCfg!.inputRoles).not.toHaveProperty(key); expect(readCards()[0].comfyCfg!.inputNodeOf).not.toHaveProperty(key);
  expect(session.snapshot()!.edges).toEqual(f.edges); expect(changed).toHaveBeenCalledOnce();
  act(() => session.undo()); expect(session.snapshot()).toEqual(before);
});

it("v3 P·배치 가져오기·자동 배치는 소속과 자리를 보존하고 워크플로 교체는 비운다", () => {
  const f = v3Fixture(), cfg = structuredClone(f.card.comfyCfg!);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges: f.edges }} />));
  const current = () => readCards().find(card => card.id === f.card.id)!.comfyCfg!;
  act(() => expect(session.commit({ type: "saveComfyConfig", cardId: f.card.id, cfg: { params: [], inputBindingVersion: 2, inputRoles: {} } })).toBe(true));
  expect(current()).toMatchObject({ inputBindingVersion: 3, inputRoles: cfg.inputRoles, inputNodes: cfg.inputNodes, inputNodeOf: cfg.inputNodeOf });
  act(() => expect(session.commit({ type: "importComfyLayout", cardId: f.card.id, expectedContent: f.content, layout: { v: 1, contentKey: comfyContentKey(f.content), source: "comfyui", nodes: { "7": { x: 1, y: 2 } } } })).toBe(true));
  act(() => expect(session.commit({ type: "resetComfyLayout", cardId: f.card.id, expectedContent: f.content })).toBe(true));
  expect(current()).toMatchObject({ inputNodes: cfg.inputNodes, inputNodeOf: cfg.inputNodeOf });
  act(() => session.commit({ type: "replaceComfyWorkflow", cardId: f.card.id, workflow: { name: "new", content: "{}", nodeCount: 0 } }));
  expect(current()).toMatchObject({ inputRoles: {}, inputNodes: [], inputNodeOf: {} });
});

it("v3 넘침을 그대로 전환할 수 있지만 실행 거절은 유지한다", () => {
  const f = cutFixture();
  const before = prepareSceneComfyInputs;
  expect(() => before(f.card.id, {}, [f.card, f.ref], f.edges, {}, {})).toThrow();
  const converted = upgradeComfyInputNodes(f.card.id, [f.card, f.ref], f.edges, {});
  const cards = [{ ...f.card, comfyCfg: converted.cfg }, f.ref];
  expect(converted.cfg.inputBindingVersion).toBe(3);
  expect(() => prepareSceneComfyInputs(f.card.id, {}, cards, converted.edges, {}, {})).toThrow(/Ref 1.*2\/1/);
});

it("v2 현재 노드 정보 없는 전환은 저장·Undo를 만들지 않는다", () => {
  const f = cutFixture(); invalidateComfyMetadata();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: [f.card, f.ref], edges: f.edges }} />));
  const before = session.snapshot(); changed.mockClear();
  act(() => expect(session.commit({ type: "placeComfyInputNode", cardId: f.card.id, expectedContent: f.content, kind: "ref", position: { x: -10, y: 20 } })).toBe(false));
  expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
  act(() => session.undo()); expect(session.snapshot()).toEqual(before);
});

it("v2 Text 2를 옮기면 변환·밖 선·혼합 자리를 한 번 저장하고 Undo로 v2 전체를 복원한다", () => {
  const f = v3Fixture(), cfg = { ...f.card.comfyCfg!, inputBindingVersion: 2 };
  delete cfg.inputNodes; delete cfg.inputNodeOf;
  const card = { ...f.card, comfyCfg: cfg }, cards = f.cards.map(item => item === f.card ? card : item);
  const edges = f.edges.map(edge => ({ ...edge, comfyInput: edge.comfyInput === "$ref|r1" || edge.comfyInput === "$ref|r2" ? undefined : edge.comfyInput === "$text|t1" ? "7|model.prompt" : "8|text" }));
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards, edges }} />));
  const before = session.snapshot(), inputsBefore = prepareSceneComfyInputs(card.id, {}, cards, edges, {}, {}); changed.mockClear();
  act(() => expect(session.commit({ type: "moveComfyInsideNodes", cardId: card.id, expectedContent: f.content,
    positions: { "7": { x: 10, y: 20 }, "8": { x: 30, y: 40 } }, inputPositions: { "$text2": { x: -150, y: 360 } } })).toBe(true));
  const moved = readCards().find(item => item.id === card.id)!.comfyCfg!;
  expect(moved.inputBindingVersion).toBe(3);
  expect(moved.inputNodes!.find(node => node.id === moved.inputNodeOf!["8|text"])).toMatchObject({ x: -150, y: 360 });
  expect(moved.insideLayout?.inputs).toBeUndefined(); expect(changed).toHaveBeenCalledOnce();
  const inputsAfter = prepareSceneComfyInputs(card.id, {}, readCards(), session.snapshot()!.edges, {}, {});
  expect(inputsAfter.media).toEqual(inputsBefore.media); expect(inputsAfter.drivenParamValues).toEqual(inputsBefore.drivenParamValues);
  const after = session.snapshot(); act(() => session.undo()); expect(session.snapshot()).toEqual(before);
  act(() => session.redo()); expect(session.snapshot()).toEqual(after);
});

it("rename r2 one save and one-step Undo/Redo, no-op and refusals write zero", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture");
  const f = namedV3Fixture(), before = structuredClone(f.card.comfyCfg);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  const command = { type: "renameComfyInputNode" as const, cardId: f.card.id, expectedContent: f.content, nodeId: "r1", label: "  캐릭터 시트  " };
  act(() => { expect(session.commit(command)).toBe(true); }); expect(changed).toHaveBeenCalledTimes(1);
  expect(readCards()[0].comfyCfg).toEqual({ ...before, inputNodes: before!.inputNodes!.map(node => node.id === "r1" ? { ...node, label: "캐릭터 시트" } : node) });
  expect(session.snapshot()!.edges).toEqual(f.edges); expect(f.card.comfyCfg).toEqual(before);
  act(() => { session.undo(); }); expect(readCards()[0].comfyCfg).toEqual(before);
  act(() => { session.redo(); }); expect(readCards()[0].comfyCfg!.inputNodes![0].label).toBe("캐릭터 시트"); changed.mockClear();
  for (const patch of [{ label: "x".repeat(21) }, { expectedContent: "replaced" }, { nodeId: "absent" }, { cardId: "absent" }, { label: "  캐릭터 시트 " }])
    act(() => { expect(session.commit({ ...command, ...patch })).toBe(false); });
  canEdit = false; act(() => { expect(session.commit({ ...command, label: "locked" })).toBe(false); }); canEdit = true;
  expect(changed).not.toHaveBeenCalled();
  act(() => { expect(session.commit({ ...command, label: " " })).toBe(true); }); expect(readCards()[0].comfyCfg!.inputNodes![0]).not.toHaveProperty("label");
  changed.mockClear(); act(() => { expect(session.commit({ ...command, label: "" })).toBe(false); }); expect(changed).not.toHaveBeenCalled();
  act(() => { expect(session.commit({ ...command, label: "😀".repeat(20) })).toBe(true); }); expect(readCards()[0].comfyCfg!.inputNodes![0].label).toBe("😀".repeat(20));
});

it.each([undefined, 1, 2])("rename r3 v%s no-op before conversion then atomic upgrade and rename", async version => {
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture");
  const { prepareSceneComfyInputs, upgradeComfyInputBindings } = await import("../src/lib/sceneComfyInputs");
  const f = v3ImageRefsFixture(), cfg = f.card.comfyCfg!;
  cfg.inputBindingVersion = version; delete cfg.inputNodes; delete cfg.inputNodeOf; if (version !== 2) delete cfg.inputRoles;
  cfg.paramExposed = ["3|text"];
  cfg.insideLayout = { v: 1, contentKey: comfyContentKey(f.content), source: "manual", nodes: {}, inputs: { ref: { x: -300, y: 0 } } };
  const edges = [{ id: "auto", from: f.ref.id, to: f.card.id }];
  const baseline = upgradeComfyInputBindings(f.card.id, f.cards, edges, {}, true);
  const before = prepareSceneComfyInputs(f.card.id, {}, f.cards.map(card => card === f.card ? { ...card, comfyCfg: baseline.cfg } : card), baseline.edges, {}, {});
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges }} />));
  const command = { type: "renameComfyInputNode" as const, cardId: f.card.id, expectedContent: f.content, nodeId: "$ref", label: "Ref 1" };
  for (const label of ["Ref 1", "", "x".repeat(21)]) act(() => { expect(session.commit({ ...command, label })).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(readCards()[0].comfyCfg!.inputBindingVersion).toBe(version);
  act(() => { expect(session.commit({ ...command, label: "옛 그림" })).toBe(true); }); expect(changed).toHaveBeenCalledTimes(1);
  expect(readCards()[0].comfyCfg!.inputBindingVersion).toBe(3); expect(readCards()[0].comfyCfg!.inputNodes!.find(node => node.kind === "ref")!.label).toBe("옛 그림");
  const after = prepareSceneComfyInputs(f.card.id, {}, readCards(), session.snapshot()!.edges, {}, {});
  expect(after.media).toEqual(before.media); expect(after.drivenParamValues).toEqual(before.drivenParamValues);
  act(() => { session.undo(); }); expect(readCards()[0].comfyCfg).toEqual(cfg); expect(session.snapshot()!.edges).toEqual(edges);
  act(() => { session.redo(); }); expect(readCards()[0].comfyCfg!.inputBindingVersion).toBe(3);
});

it("rename r3 no metadata refuses without writing", async () => {
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture"); const { invalidateComfyMetadata } = await import("../src/lib/comfyWorkflow");
  const f = v3ImageRefsFixture(), cfg = f.card.comfyCfg!; cfg.inputBindingVersion = 2; delete cfg.inputNodes; delete cfg.inputNodeOf; invalidateComfyMetadata();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges: [] }} />));
  act(() => { expect(session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: "$ref", label: "그림" })).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(readCards()[0].comfyCfg).toEqual(cfg);
});

it("rename r7 move/import/reset/P/delete Undo preserve names, different workflow removes them", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture(), nodes = structuredClone(f.card.comfyCfg!.inputNodes);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  const staleP = structuredClone(f.card.comfyCfg!);
  act(() => { session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: "r1", label: "最新" }); });
  const expected = nodes!.map(node => node.id === "r1" ? { ...node, label: "最新" } : node);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: f.card.id, cfg: staleP }); }); expect(readCards()[0].comfyCfg!.inputNodes).toEqual(expected);
  const layout = { v: 1 as const, contentKey: comfyContentKey(f.content), source: "manual" as const, nodes: { "7": { x: 10, y: 20 }, "8": { x: 30, y: 40 }, "9": { x: 50, y: 60 } } };
  act(() => { session.commit({ type: "importComfyLayout", cardId: f.card.id, expectedContent: f.content, layout }); }); expect(readCards()[0].comfyCfg!.inputNodes).toEqual(expected);
  act(() => { session.commit({ type: "resetComfyLayout", cardId: f.card.id, expectedContent: f.content }); }); expect(readCards()[0].comfyCfg!.inputNodes).toEqual(expected);
  const positions = layout.nodes;
  act(() => { session.commit({ type: "moveComfyInsideNodes", cardId: f.card.id, expectedContent: f.content, positions, inputPositions: { r1: { x: -400, y: 40 }, t1: { x: -500, y: 80 } } }); });
  expect(readCards()[0].comfyCfg!.inputNodes).toEqual(expected.map(node => node.id === "r1" ? { ...node, x: -400, y: 40 } : node.id === "t1" ? { ...node, x: -500, y: 80 } : node));
  const beforeDelete = structuredClone(readCards()[0].comfyCfg);
  act(() => { session.commit({ type: "deleteComfyInputNodes", cardId: f.card.id, expectedContent: f.content, kinds: ["ref"], nodeIds: ["r1"] }); });
  expect(readCards()[0].comfyCfg!.inputNodes!.some(node => node.id === "r1")).toBe(false); act(() => { session.undo(); }); expect(readCards()[0].comfyCfg).toEqual(beforeDelete);
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: f.card.id, workflow: { content: "{}", name: "other", nodeCount: 0 } }); }); expect(readCards()[0].comfyCfg!.inputNodes).toEqual([]);
});

it.each(["metadata", "missing-node"])("rename review 7 reports unavailable legacy node information (%s) without writing", async reason => {
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture"); const { invalidateComfyMetadata } = await import("../src/lib/comfyWorkflow");
  const f = v3ImageRefsFixture(), cfg = f.card.comfyCfg!;
  cfg.inputBindingVersion = 2; delete cfg.inputNodes; delete cfg.inputNodeOf;
  if (reason === "metadata") invalidateComfyMetadata();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={{ cards: f.cards, edges: [] }} />));
  act(() => { expect(session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: reason === "metadata" ? "$ref" : "$text2", label: "새 이름" })).toBe(false); });
  expect(layoutErrors).toHaveBeenCalledExactlyOnceWith("현재 노드 정보가 필요합니다"); expect(changed).not.toHaveBeenCalled(); expect(readCards()[0].comfyCfg).toEqual(cfg);
});

it.each(["r1", "t1"])("rename review 11 own default removes label with one save and one Undo (%s)", async nodeId => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture(), expected = structuredClone(f.card.comfyCfg);
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  const command = { type: "renameComfyInputNode" as const, cardId: f.card.id, expectedContent: f.content, nodeId, label: nodeId === "r1" ? "  Ref 1  " : "  Text 1  " };
  act(() => { expect(session.commit(command)).toBe(true); }); expect(changed).toHaveBeenCalledTimes(1);
  expect(readCards()[0].comfyCfg!.inputNodes!.find(node => node.id === nodeId)).not.toHaveProperty("label");
  act(() => { session.undo(); }); expect(readCards()[0].comfyCfg).toEqual(expected);
  act(() => { session.redo(); }); changed.mockClear(); act(() => { expect(session.commit(command)).toBe(false); }); expect(changed).not.toHaveBeenCalled();
});

it("rename review 6 flushes a pending value before rename and gives each edit its own Undo", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture();
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  act(() => { session.commit({ type: "editComfyParam", cardId: f.card.id, key: "9|text", value: "pending" });
    session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: "r1", label: "새 이름" }); });
  act(() => { session.undo(); }); expect(readCards()[0].comfyCfg!.inputNodes![0].label).toBe("같은 이름"); expect(readCards()[0].comfyCfg!.paramValues!["9|text"]).toBe("pending");
  act(() => { session.undo(); }); expect(readCards()[0].comfyCfg!.paramValues).toEqual(f.card.comfyCfg!.paramValues);
});

it.each(["\t이름", "이름\n", "\uFEFF이름", "가\u202E나", "가\u200B나", "가\u2028나", "가\u2029나",
  "\u115F", "\u1160", "\u3164", "\uFFA0", "\u2800"])(
  "label-chars: rejected rename does not flush a pending value or add history (%#)", async label => {
    const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture();
    act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
    act(() => { session.commit({ type: "editComfyParam", cardId: f.card.id, key: "9|text", value: "pending" }); });
    const before = structuredClone(session.snapshot()), calls = changed.mock.calls.length;
    const history = takeSceneHistory("comfy-session-a", session.snapshot()!);
    act(() => { expect(session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: "r1", label })).toBe(false); });
    expect(session.snapshot()).toEqual(before); expect(changed).toHaveBeenCalledTimes(calls);
    expect(takeSceneHistory("comfy-session-a", session.snapshot()!)).toEqual(history);
    expect(layoutErrors).toHaveBeenCalledExactlyOnceWith("이름에 쓸 수 없는 글자가 있습니다");
    act(() => session.flush()); expect(changed).toHaveBeenCalledTimes(calls + 1);
    act(() => session.undo()); expect(readCards()[0].comfyCfg!.paramValues).toEqual(f.card.comfyCfg!.paramValues);
    expect(readCards()[0].comfyCfg!.inputNodes).toEqual(f.card.comfyCfg!.inputNodes);
  });

it("rename review 11 opening malformed default leaves the original label unchanged", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const f = namedV3Fixture(); f.card.comfyCfg!.inputNodes![0].label = 42 as unknown as string;
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  act(() => { expect(session.commit({ type: "renameComfyInputNode", cardId: f.card.id, expectedContent: f.content, nodeId: "r1", label: "Ref 1" })).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(readCards()[0].comfyCfg!.inputNodes![0].label).toBe(42);
});

it.each(['r1', 't1'])("rename N2 same stored default label writes and records nothing (%s)", async nodeId => {
  const { namedV3Fixture } = await import('./comfyDynamicFixture'); const f = namedV3Fixture();
  const label = nodeId === 'r1' ? 'Ref 1' : 'Text 1';
  f.card.comfyCfg!.inputNodes!.find(node => node.id === nodeId)!.label = label;
  act(() => root.render(<Harness sceneId="comfy-session-a" start={f} />));
  const before = structuredClone(session.snapshot()); changed.mockClear();
  act(() => { expect(session.commit({ type: 'renameComfyInputNode', cardId: f.card.id, expectedContent: f.content, nodeId, label })).toBe(false); });
  expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
  expect(takeSceneHistory('comfy-session-a', session.snapshot()!)?.undo ?? []).toHaveLength(0);
  act(() => session.undo()); expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
  act(() => session.redo()); expect(changed).not.toHaveBeenCalled(); expect(session.snapshot()).toEqual(before);
});
