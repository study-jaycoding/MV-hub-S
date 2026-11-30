// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveSceneComfyToLibrary, type SaveComfyOptions } from "../src/lib/sceneComfyLibrary";
import { comfyApi } from "../src/lib/comfyApi";
import * as edges from "../src/lib/sceneEdges";
import type { SceneCard } from "../src/lib/scenes";
import { applyCanvasComfyCommand, type CanvasComfyCommand } from "../src/features/canvas/comfyCommands";
import { captureOperationContext, configureOperationContext, isOperationContextCurrent } from "../src/app/operationContext";
import { getAccountNamespace, setAccountScope } from "../src/lib/accountScope";
import { setApiPause, setAuthToken } from "../src/lib/http";
import { saveCompletedComfyResults } from "../src/lib/useSceneComfyExecution";

const config = { name: "executed workflow", content: "{}", params: [{ key: "1|text", label: "Prompt", type: "text" }], paramValues: { "1|text": "executed prompt" } };

it("gap plan: manual library save snapshots the plan, saves the result but does not attach it after a plan edit", async () => {
  const state = context(), cfg = state.cardsRef.current[0].comfyCfg!;
  cfg.inputGroupPlan = { "1|images": { fields: ["images.image_1"], required: [], end: 1, definitionKey: "0".repeat(64) } };
  const before = structuredClone(cfg.inputGroupPlan);
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockImplementation(async () => {
    cfg.inputGroupPlan!["1|images"].fields.push("images.image_2");
    return { saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] };
  });
  expect(await saveSceneComfyToLibrary("c", { silent: true }, state)).toEqual({ saved: 1, failed: 0 });
  expect(save).toHaveBeenCalledOnce(); expect(state.commitDocument).not.toHaveBeenCalled();
  expect(cfg.inputGroupPlan).not.toEqual(before);
});

it("B review 3 v2 수동 저장 params는 수동값 그대로이고 prompt만 연결 글을 읽는다", async () => {
  const { v3ImageRefsFixture } = await import("./comfyDynamicFixture");
  const f = v3ImageRefsFixture(), state = context(), cfg = f.card.comfyCfg!;
  cfg.inputBindingVersion = 2; delete cfg.inputNodes; delete cfg.inputNodeOf;
  cfg.inputRoles = { "3|text": "prompt" }; cfg.paramValues = { "3|text": "manual" };
  cfg.outputs = [{ kind: "image", url: "/executed.png" }];
  state.cardsRef.current = [f.card, { id: "words", kind: "text", x: 0, y: 0, text: "linked" }];
  state.edgesRef.current = [{ id: "text", from: "words", to: f.card.id, comfyInput: "3|text" }];
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  await saveSceneComfyToLibrary(f.card.id, undefined, state);
  expect(save.mock.calls[0][0]).toMatchObject({ prompt: "linked", params: { "3|text": "manual" } });
  expect(cfg.paramValues).toEqual({ "3|text": "manual" });
});

it("2D manual saving derives metadata from the cut copy and does not mark a changed card", async () => {
  const { cutFixture } = await import("./comfyDynamicFixture");
  const { comfyRunContent } = await import("../src/lib/comfyWorkflow");
  const f = cutFixture(), state = context();
  f.card.comfyCfg!.cutLinks = ["7|model.prompt"];
  f.card.comfyCfg!.inputRoles!["7|model.prompt"] = "prompt";
  f.card.comfyCfg!.paramValues = { "7|model.prompt": "manual" };
  f.card.comfyCfg!.outputs = [{ kind: "image", url: "/executed.png" }];
  state.cardsRef.current = [f.card];
  const metadata = vi.spyOn(edges, "comfyGenMeta");
  vi.spyOn(comfyApi, "saveToLibrary").mockImplementation(async () => {
    f.card.comfyCfg!.cutLinks = ["7|model.prompt", "7|model.reference_images.image_1"];
    return { saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] };
  });
  await saveSceneComfyToLibrary(f.card.id, undefined, state);
  expect(metadata.mock.calls[0][0]).toBe(comfyRunContent({ content: f.content, cutLinks: ["7|model.prompt"] }));
  expect(state.commitDocument).not.toHaveBeenCalled(); expect(f.card.comfyCfg!.content).toBe(f.content);
});
const options = (): SaveComfyOptions => ({ silent: true, elapsedSeconds: 4, configSnapshot: config,
  outputs: [{ kind: "image", url: "/executed.png" }],
  inputSnapshot: { media: [{ url: "/input.png", type: "image", name: "executed input", source_gen_id: "source" }],
    textParamKeys: ["1|text"], drivenParamValues: config.paramValues, executedParamValues: config.paramValues, inputFingerprint: "executed" },
});
function context() {
  const operation = captureOperationContext({ scope: "personal", id: null, name: null });
  const cardsRef = { current: [{ id: "c", kind: "comfy", x: 0, y: 0, comfyCfg: { ...config, outputs: [{ kind: "image", url: "/executed.png" }] } }] as SceneCard[] };
  return { sceneIdRef: { current: "scene-before" }, cardsRef, edgesRef: { current: [] }, genDataRef: { current: {} }, refParents: {},
    isOperationCurrent: () => isOperationContextCurrent(operation),
    commitDocument: vi.fn((command: CanvasComfyCommand) => applyCanvasComfyCommand(command, {
      sceneId: "scene-before", cardsRef, input: { applyCards: (cards) => { cardsRef.current = cards; } },
      history: { propagateGenIdsToHistory: vi.fn() },
    })) };
}
beforeEach(() => {
  setApiPause(null); setAuthToken("synthetic-a"); setAccountScope("synthetic-a");
  expect(getAccountNamespace()).toBe("acct:synthetic-a");
  configureOperationContext({ key: "synthetic-a", serverOrigin: "http://synthetic-a.invalid", authority: "local", ready: true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); setAuthToken(null); setAccountScope(""); });

it("test_set_destination_survives_all_save_paths", async () => {
  const state = context(), opts = options();
  opts.inputSnapshot!.destination = { project_id: "start", folder_path: "shots/start", tags: ["start"] };
  state.cardsRef.current.push({ id: "set", kind: "set", x: 0, y: 0, setCfg: { tagsText: "changed", folder: { projectId: "changed", path: "changed" } } });
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  await saveSceneComfyToLibrary("c", opts, state);
  expect(save.mock.calls[0][0]).toMatchObject({ project_id: "start", folder_path: "shots/start", tags: ["start"] });
  opts.inputSnapshot!.destination = { project_id: null, folder_path: null, tags: [] };
  await saveSceneComfyToLibrary("c", opts, state);
  expect(save.mock.calls[1][0]).toMatchObject({ project_id: null, folder_path: null, tags: [] });
  opts.inputSnapshot!.destination = { project_id: "P", folder_path: null, tags: ["start"], project_from_set: false };
  await saveSceneComfyToLibrary("c", opts, state);
  expect(save.mock.calls[2][0]).toMatchObject({ project_id: "P", folder_path: null, tags: ["start"] });
});

it("C1 Option이 아닌 model.prompt의 수동 저장과 실행 스냅샷 프롬프트가 같다", async () => {
  const { prepareSceneComfyInputs } = await import("../src/lib/sceneComfyInputs");
  const state = context();
  state.cardsRef.current = [{ id: "c", kind: "comfy", x: 200, y: 0, comfyCfg: { content: JSON.stringify({ "7": { class_type: "Seedance", inputs: { "model.prompt": "file", model: "video" } } }),
    name: "wf", inputBindingVersion: 2, inputRoles: { "7|model.prompt": "prompt" }, paramExposed: ["7|model"],
    paramValues: { "7|model.prompt": "manual", "7|model": "video" },
    params: [{ key: "7|model.prompt", type: "text", label: "prompt", inputType: "STRING" }, { key: "7|model", type: "text", label: "model", choices: ["video"] }],
    outputs: [{ kind: "image", url: "/executed.png" }] } }];
  const input = prepareSceneComfyInputs("c", state.cardsRef.current[0].comfyCfg!.paramValues!, state.cardsRef.current, [], {}, {});
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  await saveSceneComfyToLibrary("c", undefined, state);
  expect(save.mock.calls[0][0].prompt).toBe("manual");
  await saveSceneComfyToLibrary("c", { outputs: [{ kind: "image", url: "/executed.png" }], inputSnapshot: { ...input, executedParamValues: input.drivenParamValues } }, state);
  expect(save.mock.calls[1][0].prompt).toBe("manual");
  expect(input.textParamKeys).toEqual(["7|model.prompt"]);
});

it("저장 시작 때 실행한 스냅샷 메타를 보내고 파생 반영·Undo 이력 갱신을 순서대로 한다", async () => {
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] });
  const state = context();
  state.cardsRef.current[0].comfyCfg!.name = "current name";
  const result = await saveSceneComfyToLibrary("c", options(), state);
  expect(save.mock.calls[0][0]).toMatchObject({ name: "executed workflow", prompt: "executed prompt", elapsed_seconds: 4,
    inputs: [{ url: "/input.png", source_gen_id: "source" }], outputs: [{ url: "/executed.png", kind: "image" }] });
  expect(result).toEqual({ saved: 1, failed: 0 });
  expect(state.commitDocument).toHaveBeenCalledWith({ type: "saveComfyOutputs", cardId: "c", expectedContent: "{}",
    savedResults: [{ url: "/executed.png", generation_id: "saved", existed: false }], executedOutputs: [{ kind: "image", url: "/executed.png" }] });
  expect(state.cardsRef.current[0]).toMatchObject({ genId: "saved", genIds: ["saved"], comfyCfg: { outputs: [{ saved_generation_id: "saved" }] } });
});
it.each(["scene", "workflow", "input"])("저장 응답 중 %s 변경은 원격 저장 성공을 유지하고 현재 카드 반영은 생략한다", async (change) => {
  let release!: (value: Awaited<ReturnType<typeof comfyApi.saveToLibrary>>) => void;
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockImplementation(() => new Promise((done) => { release = done; }));
  const state = context(); let inputCurrent = true;
  const pending = saveSceneComfyToLibrary("c", { ...options(), isInputCurrent: () => inputCurrent }, state);
  if (change === "scene") state.sceneIdRef.current = "scene-after";
  else if (change === "workflow") state.cardsRef.current = state.cardsRef.current.map((card) => ({ ...card, comfyCfg: { ...card.comfyCfg, content: "changed" } }));
  else inputCurrent = false;
  release({ saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] });
  expect(await pending).toEqual({ saved: 1, failed: 0 }); expect(save).toHaveBeenCalledTimes(1);
  expect(state.commitDocument).not.toHaveBeenCalled();
});
it("수동 메타 수집이 실패해도 출력 저장은 계속하고 워크플로 이름으로 대체한다", async () => {
  vi.spyOn(edges, "comfyTextKeys").mockImplementation(() => { throw new Error("metadata collection failed"); });
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] });
  expect(await saveSceneComfyToLibrary("c", { silent: true }, context())).toEqual({ saved: 1, failed: 0 });
  expect(save.mock.calls[0][0]).toMatchObject({ prompt: "executed workflow", inputs: [], outputs: [{ url: "/executed.png", kind: "image" }] });
});
it("원격 저장 실패는 출력 개수를 실패로 돌려주고 카드나 이력을 바꾸지 않는다", async () => {
  vi.spyOn(comfyApi, "saveToLibrary").mockRejectedValue(new Error("save failed"));
  const state = context();
  expect(await saveSceneComfyToLibrary("c", options(), state)).toEqual({ saved: 0, failed: 1 });
  expect(state.commitDocument).not.toHaveBeenCalled();
});

const changeOperation = (change: string) => {
  if (change === "account") setAccountScope("synthetic-b");
  else if (change === "server") configureOperationContext({ key: "synthetic-b", serverOrigin: "http://synthetic-b.invalid", authority: "local", ready: true });
  else setAuthToken("synthetic-b");
};
it.each(["account", "server", "credential"])("작업 문맥이 %s로 바뀐 뒤 늦게 시작한 자동 저장은 새 API를 보내지 않는다", async change => {
  const state = context();
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  changeOperation(change);
  expect(await saveSceneComfyToLibrary("c", options(), state)).toEqual({ saved: 0, failed: 1 });
  expect(save).not.toHaveBeenCalled(); expect(state.commitDocument).not.toHaveBeenCalled();
});
it.each(["account", "server", "credential", "document"])("작업 문맥 %s 전환 뒤 다음 저장의 범위를 고정하고 같은 계정 문서 변경은 결과를 보관한다", async change => {
  const state = context(); let inputCurrent = true;
  let release!: (result: Awaited<ReturnType<typeof comfyApi.saveToLibrary>>) => void;
  const saved = { saved: [{ url: "/executed.png", generation_id: "saved", existed: false }] };
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue(saved);
  const completed = Array.from({ length: 2 }, () => ({ cardId: "c", outputCount: 1,
    options: { ...options(), isInputCurrent: () => inputCurrent } }));
  const pending = saveCompletedComfyResults(completed, (cardId, opts) => saveSceneComfyToLibrary(cardId, opts, state));
  expect(save).toHaveBeenCalledTimes(1);
  if (change === "document") { state.sceneIdRef.current = "scene-after"; inputCurrent = false; }
  else changeOperation(change);
  release(saved);
  expect(await pending).toEqual(change === "document" ? { saved: 2, failed: 0 } : { saved: 1, failed: 1 });
  expect(save).toHaveBeenCalledTimes(change === "document" ? 2 : 1);
  expect(state.commitDocument).not.toHaveBeenCalled();
});

it.each([false, true])("v3 글 저장은 실제 칸별 실행값을 쓴다 (자동=%s)", async automatic => {
  const { v3Fixture } = await import("./comfyDynamicFixture");
  const { prepareSceneComfyInputs } = await import("../src/lib/sceneComfyInputs");
  const f = v3Fixture(), state = context();
  f.card.comfyCfg!.outputs = [{ kind: "image", url: "/executed.png" }];
  state.cardsRef.current = f.cards;
  const linkedState = { ...state, edgesRef: { current: f.edges } };
  const prepared = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {});
  const save = vi.spyOn(comfyApi, "saveToLibrary").mockResolvedValue({ saved: [] });
  await saveSceneComfyToLibrary(f.card.id, automatic ? { outputs: f.card.comfyCfg!.outputs, inputSnapshot: { ...prepared, executedParamValues: prepared.drivenParamValues } } : undefined, linkedState);
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][0].prompt).toBe("first linked\nsecond linked");
  expect(save.mock.calls[0][0].params).toMatchObject({ "7|model.prompt": "first linked", "8|text": "second linked" });
  expect(Object.keys(save.mock.calls[0][0].params ?? {}).some(key => key.startsWith("$text|"))).toBe(false);
});


it("rename r8 library save keeps current renamed labels and leaves execution snapshot unchanged", async () => {
  const { namedV3Fixture } = await import("./comfyDynamicFixture"); const { prepareSceneComfyInputs } = await import("../src/lib/sceneComfyInputs");
  const f = namedV3Fixture(), state = context(), cfg = f.card.comfyCfg!; cfg.outputs = [{ kind: 'image', url: '/executed.png' }]; state.cardsRef.current = f.cards;
  const snapshot = { ...structuredClone(cfg), content: cfg.content!, paramValues: { ...cfg.paramValues } }, prepared = prepareSceneComfyInputs(f.card.id, {}, f.cards, f.edges, {}, {});
  vi.spyOn(comfyApi, 'saveToLibrary').mockImplementation(async () => {
    state.cardsRef.current = state.cardsRef.current.map(card => card.id === f.card.id ? { ...card, comfyCfg: { ...card.comfyCfg, inputNodes: card.comfyCfg!.inputNodes!.map(node => ({ ...node, label: '今の名前' })) } } : card);
    return { saved: [{ url: '/executed.png', generation_id: 'saved', existed: false }] };
  });
  const result = await saveSceneComfyToLibrary(f.card.id, { configSnapshot: snapshot, inputSnapshot: { ...prepared, executedParamValues: prepared.drivenParamValues } }, { ...state, edgesRef: { current: f.edges } });
  expect(result).toEqual({ saved: 1, failed: 0 }); expect(state.cardsRef.current[0].comfyCfg!.inputNodes![0].label).toBe('今の名前');
  expect(snapshot.inputNodes![0].label).toBe('같은 이름'); expect(state.cardsRef.current[0].genIds).toContain('saved');
});
