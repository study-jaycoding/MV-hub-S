// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copySceneSelection } from "../src/lib/sceneInteractions";
import { readStoredScene } from "../src/lib/scenes";
import { sceneSetListRows } from "../src/lib/sceneSet";
import { KtCard } from "../src/components/scene/cards/KtCard";
import { setAccountScope } from "../src/lib/accountScope";
import { setHubFeatures } from "../src/lib/hubFeatures";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { planAutoConnections } from "../src/lib/sceneAutoConnect";
import { canConnect, resolveEdgeRole } from "../src/lib/sceneEdges";
import { KT_FILLED_MS, ktFingerprint, runKtFill, runKtSubmit, ktShotSteps, ktShotUrl, resolveKtInputs, type KtCatalog } from "../src/lib/sceneKt";
import { exportSceneText, parseSceneImport, sceneExportVersion, type Scene, type SceneCard, type SceneCardKind, type SceneEdge } from "../src/lib/scenes";
import { unifiedPorts } from "../src/lib/unifiedBoardGeometry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (id: string, kind: SceneCardKind, extra: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...extra });
const SHOT = "http://10.44.12.1:8080/projects/3/sequences/3/shots/3";
const kt = (ktCfg: SceneCard["ktCfg"] = { targetId: SHOT }) => at("kt", "kt", { x: 400, w: 200, h: 154, ktCfg });
const model = (params: Record<string, string | number | boolean> = { aspect_ratio: "16:9", duration: 5, resolution: "720p" }, id = "seedance_2_5") =>
  at("m", "model", { modelCfg: { model: id, modelName: "Seedance 2.5", params } });
const image = { file_path: "https://x.test/a.png", type: "image" };
const link = (from: string, to = "kt"): SceneEdge => ({ id: from + ">" + to, from, to });
// Model 을 따로 적지 않은 사례에는 값을 정하지 않은 Seedance 2.5 를 잇는다
const withModel = (others: SceneCard[]) => others.some(item => item.kind === "model") ? others : [...others, model({})];
const resolve = (card: SceneCard, others: SceneCard[], edges?: SceneEdge[], catalog?: KtCatalog) => {
  const all = withModel(others);
  return resolveKtInputs(card, new Map([card, ...all].map(item => [item.id, item])), edges ? [...edges, link("m")] : all.map(item => link(item.id)), catalog);
};

describe("KT 노드 입력", () => {
  const ktShot = { url: SHOT + "1", names: ["MV", "seq", "cut"] as [string, string, string] };
  const set = at("s", "set", { setCfg: { ktShot } });
  it("SET 샷은 파일·공책·복제에 남고 지우면 이전 버전으로 돌아간다", () => {
    const empty = { cards: [at("s", "set")], edges: [], groups: [] };
    const edited = applyCanvasEdit(empty, { type: "setSetKtShot", cardId: "s", ktShot }, {})!.snapshot;
    const scene = { id: "s", name: "s", created_at: 1, ...edited } as unknown as Scene;
    const file = exportSceneText(scene);
    expect(JSON.parse(file).version).toBe(4);
    expect(parseSceneImport(file).cards[0].setCfg?.ktShot).toEqual(ktShot);
    expect(readStoredScene(JSON.parse(JSON.stringify(scene))).cards[0].setCfg?.ktShot).toEqual(ktShot);
    const copy = pasteSceneClipboard([], [], copySceneSelection([set], [], ["s"]), () => "copy");
    expect(copy.cards[0].setCfg?.ktShot).toEqual(ktShot);
    expect(sceneSetListRows([set]).rows[0].name).toBe("cut");
    const clear = applyCanvasEdit(edited, { type: "setSetKtShot", cardId: "s" }, {})!.snapshot;
    expect(sceneExportVersion(clear)).toBe(1);
    expect(edited.cards[0].setCfg?.ktShot).toEqual(ktShot);
    expect(empty.cards[0].setCfg).toBeUndefined();
    const bad = JSON.parse(file);
    bad.scene.cards[0].setCfg.ktShot.url = "oops";
    expect(resolve(kt(), parseSceneImport(JSON.stringify(bad)).cards).issues).toContain("SET 샷 주소 확인 필요");
  });

  it("중첩 List에서 같은 주소는 한 번만 쓰고 충돌·목록 실패·없는 샷은 막는다", async () => {
    const catalog = { shots: [ktShot], models: [{ id: "dreamina-seedance-2-5-260628", blocked: false, ratios: [], resolutions: [] }] };
    const cards = [at("t", "text", { text: "sun" }), set, at("a", "list"), at("b", "list"), at("empty", "set")];
    const edges = [link("t"), link("s", "a"), link("a", "b"), link("b"), link("empty")];
    const read = (url: string) => resolve(kt(), [...cards, at("s2", "set", { setCfg: { ktShot: { ...ktShot, url } } })], [...edges, link("s2")], catalog);
    expect(resolve(kt(), cards, edges, catalog).target?.id).toBe(ktShot.url);
    expect(read(ktShot.url).target?.id).toBe(ktShot.url);
    expect(read(ktShot.url).issues).toEqual([]);
    expect(resolve(kt(), [{ ...set, setCfg: { ktShot: { ...ktShot, names: ["", "", ""] } } }, cards[0]], undefined, catalog).issues).toEqual([]);
    expect(resolve(kt(), cards, [...edges, link("b", "a")], catalog).issues).toContain("List에는 참고 파일이나 SET만");
    expect(resolve(kt(), cards, edges, null).issues).toContain("KT 목록을 못 읽음");
    expect(read(SHOT).issues).toContain("SET 샷이 서로 다름");
    expect(read("bad").issues).toContain("SET 샷 주소 확인 필요");
    expect(resolve(kt(), cards, edges).issues).toContain("KT 목록을 읽는 중");
    expect(resolve(kt(), cards, edges, { ...catalog, shots: [] }).issues).toContain("KT에 없는 샷");
    expect(resolve(kt(), cards, []).target?.id).toBe(SHOT);
    const send = vi.fn();
    for (const inputs of [read(SHOT), read("bad"), resolve(kt(), cards, edges), resolve(kt(), cards, edges, { ...catalog, shots: [] })]) {
      expect(inputs.issues).toHaveLength(1);
      await runKtFill("test", "k", inputs, send);
      await runKtSubmit("test", "k", inputs, send);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("연결한 값을 읽고 Text 는 위에서 아래, 같은 높이면 왼쪽부터 합친다", () => {
    const got = resolve(kt(), [model({ aspect_ratio: "auto", duration: "8", resolution: "1080p", generate_audio: false, genre: "x" }), at("r", "reference", { refs: [image] }),
      at("t2", "text", { y: 50, text: "둘째\n줄" }), at("t1", "text", { y: 10, text: "첫째" })]);
    expect(got).toMatchObject({ issues: [], prompt: "첫째\n둘째\n줄", ratio: "adaptive", duration: 8, resolution: "1080p", ignored: ["genre"],
      model: { id: "dreamina-seedance-2-5-260628" }, given: { ratio: "adaptive", duration: "8", resolution: "1080p", audio: "off" },
      extras: { stage: "normal", audio: "off", last_frame: "off", watermark: "off", seed: "" } });
    expect(got.image).toEqual(image);
  });

  it.each<[string, SceneCard, SceneCard[]]>([
    ["대상 샷 필요", kt({}), [at("t", "text", { text: "a" })]],
    ["대상 샷 필요", kt({ targetId: "mock-ok" }), [at("t", "text", { text: "a" })]], // 앞 판의 모의 샷
    ["Seed는 -1~4294967295 정수", kt({ targetId: SHOT, extras: { seed: "4294967296" } }), []],
    ["Seed는 -1~4294967295 정수", kt({ targetId: SHOT, extras: { seed: "1.5" } }), []],
    ["KT에 없는 워터마크", kt({ targetId: SHOT, extras: { watermark: ["on"] as never } }), []],
    ["KT에 없는 오디오 생성", kt(), [model({ generate_audio: "maybe" })]],
    ["프롬프트나 이미지 필요", kt(), []],
    ["연결한 Text가 비었음", kt(), [at("t", "text", { text: " " }), at("r", "reference", { refs: [image] })]],
    ["Model은 하나만", kt(), [model(), { ...model(), id: "m2" }]],
    ["Model 설정 필요", kt(), [at("m", "model")]],
    ["KT에 없는 모델", kt(), [model({}, "kling3_0")]],
    ["KT에 없는 모델", kt(), [model({}, "constructor")]],
    ["KT에 없는 비율", kt(), [model({ aspect_ratio: "2:1" })]],
    ["길이는 4~30초", kt(), [model({ duration: "길게" })]],
    ["길이는 4~30초", kt({ targetId: SHOT, duration: 3 }), []],
    ["KT에 없는 해상도", kt(), [model({ resolution: "8k" })]],
    ["영상 수정 모드는 못 씀", kt(), [model({ mode: "video_edit" })]],
    ["길이는 4~30초", kt(), [model({ duration: "0x10" })]],
    ["Draft 완성은 못 씀", kt(), [model({ draft: false, draft_job_id: "old-job" })]],
    ["Reference가 비었음", kt(), [at("r", "reference", { refs: [{ file_path: "", type: "image" }] })]],
    ["이미지와 영상만 가능", kt(), [at("r", "reference", { refs: [{ ...image, type: "other" }] })]],
    ["이미지 역할 고르기", kt({ targetId: SHOT, imageRole: "last_frame" as never }), [at("r", "reference", { refs: [image] })]],
    ["이미지와 영상만 가능", kt(), [at("r", "reference", { refs: [{ ...image, type: "" }] })]],
    ["길이는 4~30초", kt({ targetId: SHOT, duration: null as never }), []],
    ["길이는 4~30초", kt({ targetId: SHOT, duration: [5] as never }), []],
    ["KT에 없는 비율", kt({ targetId: SHOT, ratio: ["16:9"] as never }), []],
    ["Seedance는 이미지 한 장만", kt(), [at("r", "reference", { refs: [image, image] })]],
    ["Reference가 비었음", kt(), [at("r", "reference", { refs: [image] }), at("r2", "reference")]],
    ["Reference가 비었음", kt(), [at("r", "reference")]],
    ["여러 파일이나 영상은 MV Hub 업데이트 필요", kt(), [at("r", "reference", { refs: [{ file_path: "https://x.test/a.mp4", type: "video" }] })]],
    ["첫 프레임은 비율 자동만", kt({ targetId: SHOT, imageRole: "first_frame", ratio: "16:9" }), [at("r", "reference", { refs: [image] })]],
    ["@image1에 맞는 이미지 없음", kt(), [at("t", "text", { text: "@image1 처럼" })]],
    ["Reference가 비었음", kt(), [at("g", "generation"), at("t", "text", { text: "a" })]],
  ])("%s", (issue, card, others) => expect(resolve(card, others).issues).toContain(issue));

  it("Model 을 잇지 않으면 어느 모델로도 보지 않고, 골라 둔 값은 그대로 둔다", () => {
    const card = kt({ targetId: SHOT, ratio: "2:1", extras: { stage: "draft" } }), text = at("t", "text", { text: "a" });
    const got = resolveKtInputs(card, new Map([[card.id, card], [text.id, text]]), [link("t")]);
    expect(got).toMatchObject({ model: { id: "", label: "" }, issues: ["Model 필요"], extras: {} });
    expect(resolve(card, [text]).issues).toEqual(["KT에 없는 비율"]); // 이으면 남아 있던 값이 다시 쓰인다
  });

  it("Seedance 2.5 는 최종 해상도가 480p 면 저절로 draft 이고, 카드에서 고른 normal 은 남는다", () => {
    const text = at("t", "text", { text: "a" });
    const stage = (linked: string, cfg: SceneCard["ktCfg"] = {}, id?: string) => {
      const got = resolve(kt({ targetId: SHOT, ...cfg }), [text, model({ resolution: linked, draft: linked === "480p" }, id)]);
      expect(got.issues).toEqual([]);
      return got.extras.stage;
    };
    expect([stage("480p"), stage("720p"), stage("720p", { resolution: "480p" }), stage("480p", { resolution: "1080p" })]).toEqual(["draft", "normal", "draft", "normal"]);
    expect([stage("480p", { extras: { stage: "normal" } }), stage("720p", { extras: { stage: "draft" } }), stage("480p", {}, "seedance_2_0")]).toEqual(["normal", "normal", undefined]);
  });

  it("카드에서 고른 값이 Model 보다 앞서고, 이 모델에서 못 쓰는 값이면 Model 값으로 시작한다", () => {
    const linked = model({ aspect_ratio: "16:9", duration: 5, resolution: "720p", generate_audio: true });
    const own = resolve(kt({ targetId: SHOT, ratio: "1:1", duration: 9, resolution: "480p", extras: { audio: "off", stage: "draft", seed: "-1" } }), [linked, at("t", "text", { text: "a" })]);
    expect(own).toMatchObject({ issues: [], ratio: "1:1", duration: 9, resolution: "480p", extras: { audio: "off", stage: "draft", seed: "-1" }, given: { ratio: "16:9", audio: "on" } });
    expect(resolve(kt({ targetId: SHOT, ratio: "2:1", duration: 99, resolution: "8k", extras: { audio: "?" } }), [linked, at("t", "text", { text: "a" })]))
      .toMatchObject({ issues: [], ratio: "16:9", duration: 5, resolution: "720p", extras: { audio: "on" } });
  });

  it("추가 값이 모두 기본값이면 지문이 앞 판과 같고, 고르면 달라진다", () => {
    const text = [at("t", "text", { text: "a" })], of = (extras?: Record<string, string>) => ktFingerprint(resolve(kt({ targetId: SHOT, extras }), text));
    expect(of()).toBe(JSON.stringify([SHOT, "dreamina-seedance-2-5-260628", null, "a", "adaptive", "720p", 5]));
    expect(of({ stage: "normal", audio: "on", seed: "" })).toBe(of());
    expect(of({ seed: "7", audio: "off" })).toBe(of({ audio: "off", seed: "7" }));
    expect(new Set([of(), of({ audio: "off" }), of({ seed: "0" }), of({ audio: "off", seed: "0" })]).size).toBe(4);
  });

  it("목록에 없는 샷은 막는다", () => {
    const text = [at("t", "text", { text: "a" })];
    expect(resolve(kt(), text, undefined, { shots: [{ url: SHOT + "4", names: ["A", "B", "C"] }], models: [{ id: "dreamina-seedance-2-5-260628", blocked: false, ratios: [], resolutions: [] }] }).issues).toEqual(["KT에 없는 샷"]);
  });

  it("다른 노드가 이어진 Text 는 값을 추측하지 않고 막는다", () => {
    const others = [at("t", "text", { text: "a" }), at("c", "comfy")];
    expect(resolve(kt(), others, [link("t"), link("c", "t")]).issues).toEqual(["다른 노드가 이어진 Text는 못 씀"]);
  });
});

it("KT 샷 주소만 진짜 대상으로 받는다", () => {
  expect(ktShotUrl(` ${SHOT}/?tab=1 `)).toBe(SHOT);
  for (const bad of ["", null, 3, SHOT.replace("10.44.12.1", "10.44.12.1.evil.test"), SHOT.replace(":8080", ""), SHOT + "/edit", "https" + SHOT.slice(4), SHOT.replace("//", "//a@")])
    expect(ktShotUrl(bad)).toBeNull();
  expect(resolve(kt({ targetId: SHOT }), [at("t", "text", { text: "a" })])).toMatchObject({ issues: [], target: { id: SHOT, label: "프로젝트 3 · 시퀀스 3 · 샷 3" } });
});

describe("KT 노드 연결·저장", () => {
  it("구판에서는 Model·Reference·Text 만 들어오고 나가는 선은 없다", () => {
    const kinds: SceneCardKind[] = ["reference", "generation", "text", "set", "model", "list", "view", "output", "input", "head", "render", "comfy", "memo", "table", "stroke", "page", "kt"];
    const empty = new Map<string, SceneCard>();
    expect(kinds.filter(kind => canConnect(at("a", kind), kt(), empty, []))).toEqual(["reference", "text", "model"]);
    expect(kinds.filter(kind => canConnect(kt(), at("b", kind), empty, []))).toEqual([]);
    expect(["m", "r", "t"].map((id, i) => {
      const from = at(id, (["model", "reference", "text"] as const)[i]);
      return resolveEdgeRole(link(id), new Map([[id, from], ["kt", kt()]]), {}, []);
    })).toEqual(["model", "ref", "text"]);
  });

  it("'c' 자동 연결이 세 종류를 KT 로 잇는다", () => {
    const cards = [model(), at("r", "reference", { refs: [image] }), at("t", "text", { text: "a" }), kt()];
    expect(planAutoConnections(cards, new Map(cards.map(card => [card.id, card])), []).sort()).toEqual([["m", "kt"], ["r", "kt"], ["t", "kt"]]);
  });

  // 다른 카드가 함께면 그 카드들의 연결은 KT 를 안 고른 것과 같고, 앞 노드가 이어진 Text 는 KT 에 잇지 않는다
  it.each<[string, SceneCardKind[], SceneEdge[]]>([
    ["New", ["reference", "text", "generation"], []],
    ["Comfy·Render", ["reference", "text", "comfy", "render"], []],
    ["빈 List", ["text", "list"], []],
    ["이미 이어진 Text 와 View", ["text", "view"], [link("x", "text")]],
  ])("자동 연결에 KT 를 더해도 그대로다: %s", (_, kinds, edges) => {
    const rest = kinds.map(kind => at(kind, kind, kind === "reference" ? { refs: [image] } : {}));
    const byId = new Map([...rest, at("x", "reference", { refs: [image] }), kt()].map(card => [card.id, card]));
    const plan = planAutoConnections([...rest, kt()], byId, edges);
    const without = planAutoConnections(rest, byId, edges);
    expect(without.length).toBeGreaterThan(0);
    expect(plan.filter(([, to]) => to !== "kt")).toEqual(without);
    expect(plan).not.toContainEqual(["text", "kt"]);
  });

  it("참고 List와 생성 결과는 참고 자리로 가고 SET 혼합은 막힌다", () => {
    const list = at("l", "list"), r = at("r", "reference", { refs: [image] });
    const set = at("s", "set"), gen = at("g", "generation", { genId: "one" });
    const map = new Map([kt(), list, r, set, gen].map(card => [card.id, card]));
    const edges = [link("l"), link("r", "l")];
    expect(canConnect(gen, kt(), map, [])).toBe(true);
    expect(canConnect(list, kt(), map, edges)).toBe(true);
    expect(resolveEdgeRole(edges[0], map, {}, edges)).toBe("ref");
    expect(resolve(kt(), [list, r], edges)).toMatchObject({ issues: [], media: [image] });
    const mixed = [...edges, link("s", "l")];
    expect(canConnect(list, kt(), map, mixed)).toBe(false);
    expect(resolve(kt(), [list, r, set], mixed).issues).toContain("List에는 참고 파일이나 SET만");
  });

  it("SET과 SET List는 같은 노란 입력이고 복사 순서와 무관하다", () => {
    const set = at("s", "set", { setCfg: { tagsText: "blue, Blue", folder: { projectId: "p", path: "cut" } } });
    const list = at("l", "list"), text = at("t", "text", { text: "sun" });
    const cards = [kt(), set, list], edges = [link("l"), link("s", "l")];
    const byId = new Map(cards.map(item => [item.id, item]));
    let id = 0;
    const paste = () => pasteSceneClipboard([], [], { cards, edges, inEdges: [] }, () => String(++id));
    setHubFeatures(["kt_result_v1"]);
    expect(paste().reason).toContain("허브");
    expect(resolve(kt(), [set, text]).setIssue).toContain("업데이트");
    setHubFeatures(["kt_result_v1", "kt_set_v1"]);
    try {
      expect(paste().edges).toHaveLength(2);
      expect(canConnect(set, kt(), byId, [])).toBe(true);
      expect(canConnect(list, kt(), byId, [])).toBe(false);
      expect(resolveEdgeRole(edges[0], byId, {}, edges)).toBe("set");
      expect(planAutoConnections([list, kt()], byId, [edges[1]])).toEqual([["l", "kt"]]);
      expect(planAutoConnections([set, kt()], byId, [])).toEqual([["s", "kt"]]);
      const input = resolve(kt(), [set, list, text], [...edges, link("t")]);
      expect(input.assignment).toEqual({ projectId: "p", folderPath: "cut", tags: ["blue"] });
      expect(input.setIssue).toBeUndefined();
      const named = (id: string, projectName: string) => at(id, "set", { setCfg: { folder: { projectId: "p", projectName, path: "cut" } } });
      expect(resolve(kt(), [named("old", "옛 이름"), named("now", "새 이름")], [link("now")]).projectName).toBe("새 이름");
      expect(ktFingerprint(input)).toBe(ktFingerprint(resolve(kt(), [text])));
      expect(resolve(kt(), [set, list, text], [...edges, link("t", "l")]).setIssue).toContain("섞였거나");
      expect(resolve(kt(), [set, at("s2", "set", { setCfg: { folder: { projectId: "q", path: "cut" } } })]).setIssue).toContain("한 곳만");
      expect(resolve(kt(), [at("s", "set")]).assignment).toBeUndefined();
    } finally { setHubFeatures([]); }
  });

  it("누름 판정은 네 칸이고 SET이 맨 아래다", () => {
    const ports = unifiedPorts(kt(), { x: 400, y: 0, w: 200, h: 154 }, 1, 24, lane => ({ model: -39, ref: -13, text: 13, set: 39 })[lane]);
    expect(ports.map(port => [port.part, port.role, port.y])).toEqual([["in", "model", 38], ["in", "ref", 64], ["in", "text", 90], ["in", "set", 116]]);
  });

  it("설정은 편집 명령으로만 바뀌고, 저장·불러오기에 남으며, 같은 값은 되돌리기 칸을 만들지 않는다", () => {
    const made = applyCanvasEdit({ cards: [], edges: [], groups: [] }, { type: "createNode", id: "kt", kind: "kt", position: { x: 1, y: 2 } }, {})!.snapshot;
    expect(made.cards[0]).toMatchObject({ kind: "kt", w: 180, h: 150, ktCfg: {} });
    const edited = applyCanvasEdit(made, { type: "editKtConfig", cardId: "kt", patch: { ratio: "1:1" } }, {})!.snapshot;
    expect(edited.cards[0].ktCfg).toEqual({ ratio: "1:1" });
    expect(applyCanvasEdit(edited, { type: "editKtConfig", cardId: "kt", patch: { ratio: "1:1" } }, {})).toBeNull();
    const scene = { id: "s", name: "s", created_at: 0, ...edited } as unknown as Scene;
    expect(sceneExportVersion(scene)).toBe(2);
    expect(parseSceneImport(exportSceneText(scene)).cards[0].ktCfg).toEqual({ ratio: "1:1" });
    const broken = JSON.parse(exportSceneText(scene));
    broken.scene.cards[0].ktCfg = { ratio: 3, duration: "x", imageRole: "last_frame", targetId: SHOT };
    // 잘못된 값은 기본값으로 바뀌어 보내지지 않고 막힌다
    expect(resolve(parseSceneImport(JSON.stringify(broken)).cards[0], [at("t", "text", { text: "a" })]).issues).toEqual(["KT에 없는 비율", "길이는 4~30초"]);
    // 손으로 고친 파일의 KT 출력 선은 버리고, 잘못 적힌 칸은 소스 종류로 바로잡는다
    broken.scene.cards.push(at("t", "text", { text: "a" }), at("g", "generation"));
    broken.scene.edges = [link("kt", "g"), { ...link("t"), role: "model" }];
    const loaded = parseSceneImport(JSON.stringify(broken));
    expect(loaded.edges.map(edge => edge.id)).toEqual(["t>kt"]);
    expect(resolveEdgeRole(loaded.edges[0], new Map(loaded.cards.map(card => [card.id, card])), {}, [])).toBe("text");
  });
});

describe("KT 카드 화면", () => {
  let host: HTMLDivElement, root: Root;
  const fetchSpy = vi.fn();
  beforeEach(() => { vi.stubGlobal("fetch", fetchSpy); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); setHubFeatures([]); fetchSpy.mockReset(); vi.unstubAllGlobals(); });
  const text = at("t", "text", { text: "노을" });
  const drawBare = (sceneId: string, card: SceneCard, others: SceneCard[], open = true, onConfig: (id: string, patch: object) => void = () => {}) => act(() => root.render(
    <KtCard card={card} sceneId={sceneId} cardsById={new Map([card, ...others].map(item => [item.id, item]))} edges={others.map(item => link(item.id))}
      laneDelta={() => 0} open={open} onConfig={onConfig} />));
  const draw = (sceneId: string, card = kt(), open = true, others = [text]) => drawBare(sceneId, card, withModel(others), open);
  const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find(item => item.textContent === name)!;
  const press = (item: HTMLElement) => act(() => item.click());
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const field = (name: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${name}"]`);
  const names = () => [...host.querySelectorAll(".scene-kt-row .k")].map(item => item.textContent);
  const enter = (name: string, value: string) => act(() => {
    const item = field(name)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(item), "value")!.set!.call(item, value);
    item.dispatchEvent(new Event(item.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });

  it("닫힌 KT 카드는 SET 샷이 있을 때만 처음 목록을 한 번 읽고 준비된다", async () => {
    vi.useFakeTimers();
    try {
      act(() => setAccountScope("test-kt"));
      setHubFeatures(["kt_options_v1", "kt_result_v1", "kt_set_v1"]);
      const ktShot = { url: SHOT, names: ["P", "S", "C"] as [string, string, string] };
      fetchSpy.mockImplementation(async () => Response.json({ shots: [ktShot], models: [{ id: "dreamina-seedance-2-5-260628", blocked: false, ratios: [], resolutions: [] }] }));
      draw("closed", kt(), false);
      expect(fetchSpy).not.toHaveBeenCalled();
      const cards = [kt({}), text, model({}), at("s", "set", { setCfg: { ktShot } })];
      act(() => root.render(<KtCard sceneId="closed" card={cards[0]} open={false} workspace={{ scope: "personal", id: null, name: null }}
        cardsById={new Map(cards.map(item => [item.id, item]))} edges={cards.slice(1).map(item => link(item.id))}
        laneDelta={() => 0} onConfig={() => {}} />));
      expect(host.textContent).toContain("KT 목록을 읽는 중");
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(host.querySelector(".scene-kt-foot")?.textContent).toContain("P · S · C");
      await act(async () => vi.advanceTimersByTimeAsync(61000));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.render(null));
      setAccountScope(null);
      vi.useRealTimers();
    }
  });

  it("빠진 것이 있으면 두 단추를 막는다", () => {
    draw("a", kt(), true, []);
    expect(host.textContent).toContain("프롬프트나 이미지 필요");
    expect(host.querySelector(".scene-genempty-logo")).toBeNull();
    draw("a", kt({}));
    expect(host.textContent).toContain("대상 샷 필요");
    drawBare("a", kt({}), []); // 갓 만든 카드 = 글 없이 마크만
    expect(host.querySelector(".scene-genempty-logo")).not.toBeNull();
    expect(host.querySelector(".scene-kt-face")!.textContent).toBe("");
    expect([button("KT 입력").disabled, button("KT 생성").disabled]).toEqual([true, true]);
  });

  it("Model 을 잇기 전에는 모델도 옵션도 없고, 이으면 그 모델의 칸만 보인다", () => {
    drawBare("m", kt(), [text]);
    expect(names()).toEqual(["대상 샷", "샷 목록", "모델", "이미지", "프롬프트", "저장 위치"]);
    expect(host.textContent).toContain("Model을 이으면 들어옴");
    expect(host.textContent).not.toContain("Seedance");
    drawBare("m", kt({ targetId: SHOT, imageRole: "last_frame" as never }), [text, at("r", "reference", { refs: [image] })]); // 역할도 모델이 정해져야 고른다
    expect(field("이미지 역할")).toBeNull();
    expect(host.textContent).not.toContain("이미지 역할 고르기");
    const options = (id: string) => { draw("m", kt(), true, [text, model({}, id)]); return names().slice(6); };
    expect(options("seedance_2_5")).toEqual(["비율", "길이", "해상도", "생성 단계", "오디오 생성", "마지막 프레임", "워터마크", "Seed"]);
    expect(options("seedance_2_0")).toEqual(["비율", "길이", "해상도", "비트레이트", "Service Tier", "오디오 생성", "마지막 프레임", "워터마크", "Seed"]);
    expect(options("kling4_0")).toEqual(["비율", "길이", "해상도", "다이내믹 레인지", "워터마크"]);
    expect(options("kling_4_5_preview")).toEqual(["비율", "길이", "해상도", "프롬프트 모드", "워터마크"]);
    expect(options("happy_wan")).toEqual(["비율", "길이", "해상도"]);
    expect(options("nano_banana_3")).toEqual(["비율", "해상도", "출력 형식", "배경", "생각 수준", "검색 참고"]);
    expect(options("seedream_5_5")).toEqual(["비율", "해상도", "출력 형식", "배경", "워터마크"]);
    expect(options("other_model")).toEqual([]);
  });

  it("Model 의 값은 점이 붙은 시작값이고 카드에서 바꾼다. 같은 값을 다시 고르면 카드 값이 지워진다", () => {
    let card = kt();
    const show = () => drawBare("p", card, [text, model({ aspect_ratio: "16:9", generate_audio: true })], true, (_, patch) => { card = { ...card, ktCfg: { ...card.ktCfg, ...patch } }; });
    const dotted = (name: string) => !!field(name)!.closest(".scene-kt-row")!.querySelector(".scene-kt-dot.model");
    show();
    expect([field("비율")!.value, dotted("비율"), dotted("해상도"), dotted("오디오 생성")]).toEqual(["16:9", true, false, true]);
    enter("비율", "1:1"); show(); enter("오디오 생성", "off"); show(); enter("Seed", "7"); show();
    expect(card.ktCfg).toEqual({ targetId: SHOT, ratio: "1:1", extras: { audio: "off", seed: "7" } });
    expect([field("비율")!.value, dotted("비율"), dotted("오디오 생성")]).toEqual(["1:1", false, false]);
    enter("비율", "16:9"); show(); enter("오디오 생성", "on"); show(); enter("Seed", ""); show();
    expect(card.ktCfg).toEqual({ targetId: SHOT, ratio: undefined, extras: {} });
    expect(dotted("비율")).toBe(true);
  });

  it("480p 에서 저절로 켜진 draft 를 카드에서 끄면 끈 채로 남고, 다른 해상도에서는 고를 수 없다", () => {
    let card = kt();
    const show = (resolution: string) => drawBare("d", card, [text, model({ resolution })], true, (_, patch) => { card = { ...card, ktCfg: { ...card.ktCfg, ...patch } }; });
    const stages = () => [...(field("생성 단계") as HTMLSelectElement).options].map(item => item.value);
    show("480p");
    expect([field("생성 단계")!.value, stages()]).toEqual(["draft", ["normal", "draft"]]);
    enter("생성 단계", "normal"); show("480p");
    expect([field("생성 단계")!.value, card.ktCfg!.extras]).toEqual(["normal", { stage: "normal" }]);
    enter("생성 단계", "draft"); show("480p");
    expect(field("생성 단계")!.value).toBe("draft");
    show("720p");
    expect([field("생성 단계")!.value, stages()]).toEqual(["normal", ["normal"]]);
  });

  it("KT 로 넘기지 않는 값과 기본값이 아닌 옵션은 확인 창에 적는다", () => {
    setHubFeatures(["kt_options_v1", "kt_submit_v1"]);
    fetchSpy.mockImplementation(async () => new Response("{}", { status: 502 }));
    draw("g", kt({ targetId: SHOT, resolution: "4k", extras: { range: "hdr", watermark: "on" } }), true, [text, model({ genre: "x" }, "kling4_0")]);
    press(button("KT 생성"));
    expect(dialog()!.textContent).toContain("안 넘김");
    expect(dialog()!.textContent).toContain("4k · 다이내믹 레인지 hdr · 추가 요금 · 워터마크 켬");
  });

  it("보이는 그림은 따로 저장된 작은 그림이 아니라 보낼 파일이다", () => {
    draw("f", kt(), true, [at("r", "reference", { refs: [{ ...image, file_path: "/media/a.png", thumb: "/media/b.png" }] })]);
    const sources = [...document.querySelectorAll("img")].map(item => item.src);
    expect(sources).toHaveLength(2);
    expect(sources.every(src => src.includes("a.png") && !src.includes("b.png"))).toBe(true);
  });

  it("KT 입력만 보내고, 허브가 켜지 않았으면 생성 요청은 막는다", async () => {
    setHubFeatures(["kt_options_v1"]);
    const real = kt({ targetId: SHOT, duration: 6, resolution: "480p", extras: { stage: "draft", watermark: "off" } });
    const picture = at("r", "reference", { refs: [{ ...image, file_path: "/media/a.png" }] });
    const flush = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
    fetchSpy.mockImplementation(async () => new Response("{}", { status: 502 })); // 목록은 못 읽어도 Seedance 2.5 는 넣는다
    draw("i", real, true, [text, picture]);
    expect(button("KT 생성").disabled).toBe(true);
    const notice = host.querySelector("[role=status]")!;
    expect(notice.textContent).toBe("입력하는 동안 KT 창을 건드리지 마세요");
    let answer!: (res: Response) => void;
    fetchSpy.mockImplementation((url: string) => url === "/api/app-windows/kt-fill" ? new Promise(done => { answer = done; }) : Promise.resolve(new Response("png")));
    press(button("KT 입력")); await flush();
    expect(host.querySelector(".scene-genloading-logo")?.getAttribute("alt")).toContain("KT에 입력하는 중");
    expect(button("KT 입력").disabled).toBe(true);
    expect(host.querySelector("[role=status]")).toBe(notice); // 같은 칸의 글만 바뀌어야 화면 읽기 프로그램이 읽는다
    expect(notice.textContent).toContain("KT에 입력하는 중");
    const sent = fetchSpy.mock.calls.filter(([url]) => url === "/api/app-windows/kt-fill");
    expect(sent).toHaveLength(1);
    expect(sent[0][1].headers["X-MVHub-Expect-Account"]).toBeTruthy();
    expect(JSON.parse(sent[0][1].body.get("spec"))).toEqual({ url: SHOT, model: "dreamina-seedance-2-5-260628", ratio: "adaptive", duration: 6, resolution: "480p", prompt: "노을", image_role: "reference_image", extras: { stage: "draft" } });
    expect(sent[0][1].body.get("image")).toBeInstanceOf(Blob);
    answer(new Response(JSON.stringify({ detail: "KT에 들어간 값이 카드와 다름" }), { status: 502, headers: { "Content-Type": "application/json" } })); await flush();
    expect(host.textContent).toContain("KT에 들어간 값이 카드와 다름");
    press(button("KT 입력")); await flush(); // 입력 실패는 다시 누를 수 있다
    answer(new Response("{}")); await flush();
    expect(host.textContent).toContain("생성은 KT 화면에서 누름");
    vi.useFakeTimers(); // '입력 끝'은 몇 초 뒤 사라지고 원래 카드로 돌아간다. 그 전에 다시 누르면 앞의 시계가 새 상태를 지우지 않는다
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(0));
    answer(new Response("{}")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("KT에 입력 끝");
    act(() => { vi.advanceTimersByTime(KT_FILLED_MS - 1); });
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(1));
    expect(host.querySelector(".scene-genloading-logo")?.getAttribute("alt")).toContain("KT에 입력하는 중");
    draw("j", kt({ targetId: SHOT, duration: 7 })); // 창은 하나라 다른 카드도 한 번에 하나만 보낸다
    const before = fetchSpy.mock.calls.length;
    press(button("KT 입력")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("다른 KT 입력이 진행 중");
    expect(fetchSpy.mock.calls.length).toBe(before);
    draw("i", real, true, [text, picture]);
    answer(new Response("{}")); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain("KT에 입력 끝");
    act(() => { vi.advanceTimersByTime(KT_FILLED_MS); });
    expect(host.textContent).not.toContain("KT에 입력 끝");
    expect(host.querySelector(".scene-kt-foot")).not.toBeNull();
    vi.useRealTimers();
    fetchSpy.mockReset();
    setHubFeatures([]); // 옛 허브에는 보내지 않는다
    press(button("KT 입력")); await flush();
    expect(host.textContent).toContain("업데이트해야 함");
  });

  it("같은 이름이 있으면 번호까지 붙인 이름도 겹치지 않는다", () => {
    const shots = ([[1, "MV"], [2, "MV"], [3, "MV (1)"]] as const).map(([id, name]) => ({ url: `http://10.44.12.1:8080/projects/${id}/sequences/1/shots/1`, names: [name, "sq", "c"] }));
    expect(ktShotSteps({ shots, models: [] }, "")[0].options.map(([, name]) => name)).toEqual(["MV (1)", "MV (2)", "MV (1) (3)"]);
  });

  it("프로젝트·시퀀스·샷을 차례로 고른다. 이름이 같아도 섞이지 않고, 저장하는 것은 샷 하나다", async () => {
    const url = (project: number, sequence: number, shot: number) => `http://10.44.12.1:8080/projects/${project}/sequences/${sequence}/shots/${shot}`;
    const shots = [[1, 1, 1, "MV"], [1, 1, 2, "MV"], [1, 2, 3, "MV"], [11, 3, 4, "MV"]].map(([p, q, s, name]) => ({ url: url(p as number, q as number, s as number), names: [name, `sq_${q}`, `c_${s}`] }));
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ shots, models: [{ id: "dreamina-seedance-2-5-260628", blocked: false, ratios: [], resolutions: [] }] })));
    let card = kt({});
    const show = () => drawBare("k", card, [text, model({})], true, (_, patch) => { card = { ...card, ktCfg: { ...card.ktCfg, ...patch } }; });
    const options = (name: string) => [...(field(name) as HTMLSelectElement).options].filter(item => !item.disabled).map(item => item.textContent);
    setHubFeatures([]);
    show();
    expect(host.textContent).toContain("MV Hub를 다시 켜야 KT 목록이 나옴");
    expect(fetchSpy).not.toHaveBeenCalled(); // 옛 허브에는 묻지 않는다
    await act(async () => { setHubFeatures(["kt_options_v1"]); await new Promise(done => setTimeout(done, 0)); }); // 허브를 다시 켜면 바로 읽는다
    expect([options("프로젝트"), options("시퀀스"), options("샷")]).toEqual([["MV (1)", "MV (11)"], [], []]);
    enter("프로젝트", "http://10.44.12.1:8080/projects/1"); show();
    expect([options("시퀀스"), options("샷"), card.ktCfg!.targetId]).toEqual([["sq_1", "sq_2"], [], ""]);
    enter("시퀀스", "http://10.44.12.1:8080/projects/1/sequences/1"); show();
    expect(options("샷")).toEqual(["c_1", "c_2"]);
    enter("샷", url(1, 1, 2)); show();
    expect(card.ktCfg).toEqual({ targetId: url(1, 1, 2) });
    expect([field("프로젝트")!.value, field("시퀀스")!.value, field("샷")!.value].map(value => value.split("/").pop())).toEqual(["1", "1", "2"]);
    expect(host.querySelector(".scene-kt-foot")!.textContent).toContain("MV (1) · sq_1 · c_2"); // 이름이 같은 프로젝트는 번호로 구분한다
    enter("프로젝트", "http://10.44.12.1:8080/projects/11"); show(); // 위를 바꾸면 샷은 다시 고른다
    expect([card.ktCfg!.targetId, options("시퀀스"), field("샷")!.value]).toEqual(["", ["sq_3"], ""]);
    const go = () => host.querySelector<HTMLButtonElement>(".scene-cardgen-go")!;
    enter("시퀀스", "http://10.44.12.1:8080/projects/11/sequences/3"); show(); enter("샷", url(11, 3, 4)); show();
    act(() => setHubFeatures(["kt_options_v1", "kt_submit_v1"]));
    expect(go().disabled).toBe(false);
    act(() => setHubFeatures(["kt_options_v1"])); // 생성만 꺼져도 바로 잠근다
    expect(go().disabled).toBe(true);
    act(() => setHubFeatures([])); // 옛 허브로 바뀌면 앞서 읽은 목록을 쓰지 않는다
    expect(host.textContent).toContain("MV Hub를 다시 켜야 KT 목록이 나옴");
    expect(field("프로젝트")).toBeNull();
  });

  it("고르지 않았거나 편집할 수 없으면 단추가 없다", () => {
    draw("e", kt(), false);
    expect(host.querySelector("button")).toBeNull();
  });
});
