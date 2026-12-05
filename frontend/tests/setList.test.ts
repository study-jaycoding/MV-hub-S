import { describe, expect, it } from "vitest";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { canConnect, collectListInputs, collectViewGenCardIds, collectRenderGenCardIds, collectGenRefs,
  collectGenText, resolvePortEdges, resolveEdgeRole, selectComfyInput, comfyConnectionReason } from "../src/lib/sceneEdges";
import { planAutoConnections } from "../src/lib/sceneAutoConnect";
import { collectSceneGenerationAssignment, captureSceneGenerationInputSnapshot, isSceneGenerationInputSnapshotCurrent } from "../src/lib/sceneGenerationInputs";
import { prepareSceneComfyInputs, comfySetDestination } from "../src/lib/sceneComfyInputs";
import { sceneSetListRows } from "../src/lib/sceneSet";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";

const card = (id: string, kind: SceneCard["kind"], patch: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...patch });
const edge = (from: string, to: string, order?: number): SceneEdge => ({ id: `${from}>${to}`, from, to, order });
function fixture() {
  const a = card("a", "set", { setCfg: { folder: { kind: "asset", project: "A", projectId: "a-id", path: "shots/a" }, tagsText: "one, shared" } });
  const b = card("b", "set", { setCfg: { folder: { kind: "asset", project: "manual", path: "" }, tagsText: "SHARED, two" } });
  const library = card("library", "set", { setCfg: { folder: { projectId: "p", path: "render/a" } } });
  const inner = card("inner", "list"), list = card("list", "list"), gen = card("g", "generation", { prompt: "prompt" });
  const cards = [a, b, library, inner, list, gen];
  const edges = [edge("b", "inner", 0), edge("a", "inner", 1), edge("inner", "list", 0), edge("library", "list", 1), edge("a", "list", 2), edge("list", "g"), edge("a", "g")];
  return { cards, edges, a, b, library, inner, list, gen, map: new Map(cards.map(c => [c.id, c])) };
}

describe("SET List 완료 조건", () => {
  it.each([false, true])("SET 없는 혼합·순환 List는 생성과 Comfy 배정을 막지 않는다 (순환=%s)", cycle => {
    const list = card("list", "list"), inner = card("inner", "list");
    const media = card("media", "generation"), text = card("text", "text", { text: "prompt" });
    const gen = card("g", "generation"), comfy = card("c", "comfy", { comfyCfg: { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' } });
    const cards = [list, inner, media, text, gen, comfy], map = new Map(cards.map(c => [c.id, c]));
    const edges = [edge("media", "inner"), edge("text", "inner"), edge("inner", "list"), edge("list", "g"), edge("list", "c")];
    if (cycle) edges.push(edge("list", "inner"));
    expect(["mixed", "invalid"]).toContain(collectListInputs("list", map, edges).kind);
    expect(collectSceneGenerationAssignment("g", map, edges)).toBeUndefined();
    expect(() => prepareSceneComfyInputs("c", {}, cards, edges, {}, {})).not.toThrow();
    const set = card("set", "set"); cards.push(set); map.set(set.id, set); edges.push(edge("set", "inner"));
    expect(collectSceneGenerationAssignment("g", map, edges)?.error).toBeTruthy();
    expect(() => prepareSceneComfyInputs("c", {}, cards, edges, {}, {})).toThrow("SET");
  });
  it("어셋·라이브러리 SET 중첩은 순서 보존·중복 제거하고 listOrder로 펼친 줄을 바꾼다", () => {
    const f = fixture();
    expect(collectListInputs("list", f.map, f.edges)).toMatchObject({ kind: "set", setCardIds: ["b", "a", "library"], generationCardIds: [], referenceCardIds: [], text: "" });
    const edit = applyCanvasEdit({ cards: f.cards, edges: f.edges, groups: [] }, { type: "orderListItems", listId: "list", orderedIds: ["library", "a", "b"] }, {})!;
    const map = new Map(edit.snapshot.cards.map(c => [c.id, c]));
    expect(map.get("list")?.listOrder).toEqual(["library", "a", "b"]);
    expect(edit.snapshot.edges).toEqual(f.edges);
    expect(collectListInputs("list", map, edit.snapshot.edges).setCardIds).toEqual(["library", "a", "b"]);
  });

  it("직접 연결과 List 경로 중복은 목적지 한 곳이고 태그도 합친다", () => {
    const f = fixture();
    const result = collectSceneGenerationAssignment("g", f.map, f.edges)!;
    expect(result).toEqual({ projectId: "p", folderPath: "render/a", tags: ["SHARED", "two", "one"],
      assetDestinations: [{ project: "manual", dir: "" }, { project: "A", project_id: "a-id", dir: "shots/a" }] });
    expect(sceneSetListRows([f.a, f.b, f.library, f.a])).toMatchObject({ label: "폴더 3곳 · 어셋 2 · 라이브러리 1", error: undefined });
  });

  it("다른 라이브러리 폴더 둘은 렌더 중 예외 없이 충돌 경로를 반환하고 같은 폴더는 허용한다", () => {
    const f = fixture();
    const second = card("second", "set", { setCfg: { folder: { projectId: "p", path: "render/b" } } });
    f.map.set(second.id, second); f.edges.push(edge("second", "g"));
    expect(() => collectSceneGenerationAssignment("g", f.map, f.edges)).not.toThrow();
    const result = collectSceneGenerationAssignment("g", f.map, f.edges)!;
    expect(result.error).toContain("p/render/a"); expect(result.error).toContain("p/render/b");
    expect(result.projectId).toBeUndefined(); expect(result.folderPath).toBeUndefined();
    second.setCfg!.folder!.path = "render\\a/";
    expect(collectSceneGenerationAssignment("g", f.map, f.edges)?.error).toBeUndefined();
  });

  it.each(["text", "generation", "reference", "model"] as const)("SET과 %s가 섞이면 소비하지 않고 제출 오류로 반환한다", kind => {
    const f = fixture(), other = card("other", kind); f.map.set(other.id, other); f.edges.push(edge("other", "list"));
    const result = collectListInputs("list", f.map, f.edges);
    expect(["mixed", "invalid"]).toContain(result.kind);
    expect(result.setCardIds).toEqual([]);
    expect(collectSceneGenerationAssignment("g", f.map, f.edges)?.error).toBeTruthy();
  });

  it("순환은 유한하게 차단하고 SET List는 View·Text·미디어·Render로 소비하지 않는다", () => {
    const f = fixture();
    for (const kind of ["view", "text", "render"] as const) expect(canConnect(f.list, card(kind, kind), f.map, f.edges)).toBe(false);
    for (const to of ["view", "text", "render"]) f.edges.push(edge("list", to));
    expect(collectViewGenCardIds("view", f.map, f.edges)).toEqual([]);
    expect(collectRenderGenCardIds("render", f.map, f.edges)).toEqual([]);
    expect(collectGenRefs("g", f.map, f.edges)).toEqual([]);
    expect(collectGenText("g", f.map, f.edges).text).toBe("");
    f.edges.push(edge("list", "inner"));
    expect(["mixed", "invalid"]).toContain(collectListInputs("list", f.map, f.edges).kind);
    expect(collectSceneGenerationAssignment("g", f.map, f.edges)?.error).toBeTruthy();
  });

  it("옛 role과 무선 INPUT을 거쳐도 set 레인이며 Comfy SET 포트만 받는다", () => {
    const f = fixture(), output = card("out", "output"), input = card("in", "input", { channel: "out" });
    const comfy = card("comfy", "comfy", { comfyCfg: { inputBindingVersion: 2, inputRoles: {}, content: "{}" } });
    for (const c of [output, input, comfy]) f.map.set(c.id, c);
    f.edges.push(edge("list", "out"), { ...edge("in", "g"), role: "text" });
    expect(resolveEdgeRole({ ...edge("list", "g"), role: "ref" }, f.map, {}, f.edges)).toBe("set");
    expect(resolveEdgeRole(f.edges.at(-1)!, f.map, {}, f.edges)).toBe("set");
    expect(canConnect(input, card("v", "view"), f.map, f.edges)).toBe(false);
    expect(selectComfyInput(input, comfy, f.map, f.edges)).toBe("$set");
    expect(selectComfyInput(f.list, comfy, f.map, f.edges, "$prompt")).toBeUndefined();
    expect(comfyConnectionReason(f.list, comfy, f.map, f.edges, "$set")).toBeUndefined();
    f.edges.push({ ...edge("in", "comfy"), comfyInput: "$set" });
    expect(resolvePortEdges(f.map, f.edges).find(e => e.to === "comfy")?.from).toBe("list");
  });

  it("자동 연결은 화면 위치와 무관하게 SET List에서 생성 카드로 향한다", () => {
    const f = fixture(); f.list.x = 500; f.gen.x = 0;
    const edges = f.edges.filter(e => e.to !== "g");
    expect(planAutoConnections([f.list, f.gen], f.map, edges)).toEqual([["list", "g"]]);
  });

  it("지문은 표시 이름을 빼고 목적지 정체성·경로·순서·태그·충돌 변경을 잡는다", () => {
    const f = fixture();
    const snapshot = captureSceneGenerationInputSnapshot(["g"], [], f.map, f.edges);
    if (f.a.setCfg!.folder?.kind === "asset") { f.a.setCfg!.folder.project = "renamed"; f.a.setCfg!.folder.projectName = "표시만"; }
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, f.map, f.edges)).toBe(true);
    const original = structuredClone(f.a.setCfg);
    for (const change of [() => { f.a.setCfg!.folder!.path = "other"; }, () => { f.a.setCfg!.tagsText = "different"; },
      () => { f.a.setCfg!.folder!.projectId = "different"; }, () => { f.list.listOrder = ["a", "b", "library"]; }]) {
      change(); expect(isSceneGenerationInputSnapshotCurrent(snapshot, f.map, f.edges)).toBe(false);
      f.a.setCfg = structuredClone(original); f.list.listOrder = undefined;
    }
    f.a.setCfg!.folder = { projectId: "other", path: "conflict" };
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, f.map, f.edges)).toBe(false);
  });

  it("공통 Comfy 준비는 직접·중첩 어셋 SET을 막고 라이브러리 List는 받아들인다", () => {
    const f = fixture(); f.gen.kind = "comfy"; f.gen.comfyCfg = { content: '{"1":{"class_type":"SaveImage","inputs":{}}}' };
    expect(() => prepareSceneComfyInputs("g", {}, f.cards, f.edges, {}, {})).toThrow("어셋 SET");
    expect(() => prepareSceneComfyInputs("g", {}, f.cards, [edge("a", "g")], {}, {})).toThrow("어셋 SET");
    const edges = [edge("library", "list"), edge("list", "g")];
    expect(comfySetDestination("g", f.cards, edges)).toEqual({ project_id: "p", folder_path: "render/a", tags: [] });
    expect(prepareSceneComfyInputs("g", {}, f.cards, edges, {}, {}).destination?.folder_path).toBe("render/a");
  });
});
