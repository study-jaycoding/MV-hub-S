// @vitest-environment jsdom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { useCanvasSession } from "../src/features/canvas/useCanvasSession";
import { buildEdgeGeometry, comfyInputPorts, comfyMediaSlots, comfyPortDelta, comfyVisibleExposed, resolvePortEdges } from "../src/lib/sceneEdges";
import { comfyMediaAssignment, comfySceneFingerprints, driveTextParams, prepareSceneComfyInputs, upgradeComfyInputBindings } from "../src/lib/sceneComfyInputs";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { cleanSceneComfyBindings, exportSceneText, parseSceneImport, readStoredScene, saveScenes, listPersistedScenes, mergeScenesFromBackup, type Scene, type SceneCard, type SceneEdge } from "../src/lib/scenes";
import { restoreCanvasDocuments } from "../src/features/canvas/api";
import { getAccountNamespace } from "../src/lib/accountScope";
import { initSceneStore, reloadSceneStoreForTest, settleSceneStoreForTest } from "../src/lib/sceneStore";
import { clearSceneHistory } from "../src/lib/sceneUndoStore";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { executeSceneComfy, SceneComfyRunSupersededError } from "../src/lib/sceneComfyExecutor";
import { comfyApi } from "../src/lib/comfyApi";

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
const ref: SceneCard = { id: "r", kind: "reference", x: 0, y: 20, refs: [{ type: "image", file_path: "/media/one.png" }] };
const edge = (key: string, from = "t", index?: number): SceneEdge => ({ id: `e-${key}-${from}`, from, to: "c", comfyInput: key,
  ...(index !== undefined ? { comfySourceIndex: index } : {}) });
const scene = (cards = [target(), text, ref], edges: SceneEdge[] = []): Scene => ({ id: "bindings", name: "bindings", cards, edges, created_at: 1 });
const prepared = (cards: SceneCard[], edges: SceneEdge[]) => prepareSceneComfyInputs("c", cards.find(card => card.id === "c")?.comfyCfg?.paramValues || {}, cards, edges, {}, {});
const runOptions = (cards: SceneCard[], edges: SceneEdge[]) => ({ cardId: "c", cards, edges, genData: {}, refParents: {}, varySeed: false });

let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); setHubFeatures(["comfy_input_binding_v1"]); });
afterEach(async () => {
  if (root) act(() => root!.unmount()); root = undefined;
  setHubFeatures([]); vi.unstubAllGlobals(); vi.restoreAllMocks(); await settleSceneStoreForTest();
});

it("K1 새 카드는 뺀 칸이 없어도 레퍼런스(자동)가 맨 위에 있다", () => {
  const created = applyCanvasEdit({ cards: [], edges: [], groups: [] }, { type: "createNode", id: "c", kind: "comfy", position: { x: 0, y: 0 } }, {})!;
  expect(created.snapshot.cards[0].comfyCfg?.inputBindingVersion).toBe(1);
  expect(comfyInputPorts(created.snapshot.cards[0].comfyCfg)).toMatchObject([{ key: "", type: "auto", label: "레퍼런스(자동)" }]);
  expect(comfyInputPorts(target().comfyCfg).map(port => [port.key, port.lane])).toEqual([
    ["", "ref"], ["2|image", "ref"], ["1|image", "ref"], ["3|video", "ref"], ["4|file", "ref"], ["6|text", "text"], ["7|text", "text"],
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
  expect(run.mock.calls[0]).toHaveLength(3);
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

it("새 필드 자료형은 파일과 IDB·허브 수신 경계에서 검사한다", () => {
  const bad = scene([target()], [{ ...edge("1|image"), comfyInput: 1, comfySourceIndex: -1 } as unknown as SceneEdge]);
  bad.cards[0].comfyCfg!.inputBindingVersion = "1" as unknown as 1;
  for (const value of [cleanSceneComfyBindings(bad), readStoredScene(bad), parseSceneImport(exportSceneText(bad))]) {
    expect(value.cards[0].comfyCfg).not.toHaveProperty("inputBindingVersion");
    expect(value.edges[0]).not.toHaveProperty("comfyInput");
    expect(value.edges[0]).not.toHaveProperty("comfySourceIndex");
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
  expect(run.mock.calls[0]).toEqual([content, target().comfyCfg!.paramValues, [], undefined, undefined, 1]);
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
  expect(run.mock.calls[0]).toHaveLength(3);
  expect(run.mock.calls[0][1]).toMatchObject({ "6|text": "linked", "7|text": "linked" });
  expect(run.mock.calls[0][2]![0]).not.toHaveProperty("target");
  expect(run.mock.calls[0][2]![0]).not.toHaveProperty("comfySourceIndex");
  expect(JSON.stringify([cards, edges])).toBe(before);
  const shape = JSON.parse(prepared(cards, edges).inputFingerprint);
  expect(Object.keys(shape)).toEqual(["edges", "cards", "drivenParamValues", "textParamKeys"]);
});

it("리뷰 1~3: 글 입력점 명시 전환·미디어 점 끄기·API 교체는 자동 선을 지키며 Undo 한 번과 재열기에 같다", async () => {
  const c = target(true); c.comfyCfg!.paramExposed = ["6|text"];
  const r = { ...ref, refs: [...ref.refs!, { type: "image", file_path: "/media/two.png" }] };
  let current: CanvasSnapshot = { cards: [c, r], edges: [{ id: "old", from: "r", to: "c" }], groups: [] };
  let session!: ReturnType<typeof useCanvasSession>;
  const save = vi.fn(); const error = vi.fn();
  const before = JSON.stringify(current);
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
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c",
    cfg: { paramExposed: ["6|text", "7|text", "8|seed"], params: c.comfyCfg!.params } }); });
  expect(error).not.toHaveBeenCalled();
  expect(current.cards[0].comfyCfg?.inputBindingVersion).toBe(1); // seed가 아니라 새 글 입력점 #7로 전환
  expect(current.cards[0].comfyCfg?.paramExposed).toEqual(["6|text", "7|text", "8|seed"]); // 파생 미디어 점은 저장 안 함
  expect(current.edges.map(item => [item.comfyInput, item.comfySourceIndex])).toEqual([[undefined, undefined]]); // K7 자동 선 하나
  expect(current.cards[0].comfyCfg?.params?.some(param => param.key.endsWith("|image"))).toBe(false);
  expect(current.cards[0].comfyCfg?.paramValues).not.toHaveProperty("2|image");
  const converted = JSON.stringify(current);
  act(() => { session.undo(); });
  expect(JSON.stringify(current)).toBe(before);
  act(() => { session.redo(); });
  expect(JSON.stringify(current)).toBe(converted);
  const reopened = readStoredScene({ ...scene(), ...JSON.parse(converted) });
  expect(reopened.edges).toEqual(current.edges);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c", cfg: { content, paramExposed: ["6|text", "7|text"], params: c.comfyCfg!.params } }); });
  expect(current.cards[0].comfyCfg?.paramExposed).not.toContain("2|image");
  expect(current.edges).toEqual(reopened.edges);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c", inputEdit: true,
    cfg: { paramExposed: ["1|image", "6|text", "7|text"], params: c.comfyCfg!.params } }); });
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c",
    cfg: { paramExposed: ["6|text", "7|text"], params: c.comfyCfg!.params } }); });
  expect(current.cards[0].comfyCfg?.paramExposed).toContain("1|image"); // 오래 열린 P는 실제로 켠 미디어 점을 보존
  act(() => { session.commit({ type: "connectCards", pairs: [["r", "c"]], comfyInput: "1|image", comfySourceIndex: 0 }); });
  expect(current.edges).toHaveLength(2);
  const beforeOff = JSON.stringify(current);
  act(() => { session.commit({ type: "saveComfyConfig", cardId: "c", inputEdit: true, cfg: { paramExposed: ["6|text", "7|text"], params: c.comfyCfg!.params } }); });
  expect(current.edges).toEqual(reopened.edges); // 고정 점을 꺼도 K7 자동 선은 남는다.
  act(() => { session.undo(); });
  expect(JSON.stringify(current)).toBe(beforeOff);
  act(() => { session.commit({ type: "replaceComfyWorkflow", cardId: "c", workflow: { content, name: "replacement", nodeCount: 8 } }); });
  expect(current.edges).toEqual(reopened.edges); // 리뷰 3: API 교체는 목적 칸 선만 지운다.
  expect(current.cards[0].comfyCfg?.paramExposed).toEqual([]);
  act(() => { session.undo(); });
  expect(current.edges).toEqual(JSON.parse(beforeOff).edges);
  expect(current.cards[0].comfyCfg).toMatchObject(JSON.parse(beforeOff).cards[0].comfyCfg);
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
