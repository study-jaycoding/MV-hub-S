// Comfy 생성물을 Text·New 에 이었을 때의 번호·글·전송 순서(docs/status/Comfy결과_Text연결_2026-12-30.md)
import { describe, expect, it } from "vitest";
import { buildBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { gatherCanvasReferences } from "../src/features/canvas/references";
import { collectGenRefs, collectGenText, comfyResultCards, effectiveTextOf, linkedTextOf, resolveEdgeRole, type ComfyOutputsById } from "../src/lib/sceneEdges";
import { buildSceneGenerationJobInput, captureSceneGenerationInputSnapshot, generationRefSlots, isSceneGenerationInputSnapshotCurrent, savedComfyState } from "../src/lib/sceneGenerationInputs";
import { missingGenerationIds, type SceneCard, type SceneEdge, type SceneRef } from "../src/lib/scenes";
import { textNodeRefs } from "../src/lib/textNodeRefs";
import type { Generation } from "../src/types";

const IMAGE = JSON.stringify({ "1": { class_type: "SaveImage", inputs: {} } });
const TEXT = JSON.stringify({ "1": { class_type: "SaveText", inputs: {} } });
const card = (id: string, kind: SceneCard["kind"], over: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y: 0, ...over });
const map = (cards: SceneCard[]) => new Map(cards.map((item) => [item.id, item] as const));
const edge = (from: string, to: string): SceneEdge => ({ id: `${from}-${to}`, from, to });
const gen = (id: string, type = "image") => ({ id, status: "done", tags: [],
  assets: [{ id: `a-${id}`, generation_id: id, type, file_path: `/${id}`, thumbnail_path: null }] }) as unknown as Generation;
const data = (...items: Generation[]) => Object.fromEntries(items.map((item) => [item.id, item])) as Record<string, Generation>;
const saved = (id: string, kind: "image" | "video" = "image") => ({ kind, url: `/view/${id}`, saved_generation_id: id });
const comfy = (id: string, ids: string[], over: Partial<SceneCard> = {}, outputs: unknown[] = ids.map((item) => saved(item))) =>
  card(id, "comfy", { genId: ids[ids.length - 1], genIds: ids, comfyCfg: { content: IMAGE, outputs } as never, ...over });
const ref = (id: string): SceneRef => ({ file_path: `/${id}`, type: "image", source_gen_id: id, from_card: true });
const image = (url: string) => ({ kind: "image" as const, url });

describe("Comfy 결과 고르기", () => {
  it("대표가 최신 실행의 것이면 그 실행 전부, 옛 결과를 골랐으면 그 하나", () => {
    const latest = [saved("a"), saved("b"), saved("v", "video")];
    expect(comfyResultCards(comfy("C", ["old", "a", "b", "v"], {}, latest)).map((item) => item.genId)).toEqual(["a", "b", "v"]);
    expect(comfyResultCards(comfy("C", ["old", "a", "b", "v"], { genId: "old" }, latest)).map((item) => item.genId)).toEqual(["old"]);
  });
  it("카드에서 뺀 결과는 넣지 않는다", () => {
    expect(comfyResultCards(comfy("C", ["b"], {}, [saved("a"), saved("b")])).map((item) => item.genId)).toEqual(["b"]);
  });
  it("결과가 없거나 저장이 덜 됐거나 글만 만드는 워크플로면 빈 목록", () => {
    expect(comfyResultCards(comfy("C", [], { genId: null }, []))).toEqual([]);
    expect(comfyResultCards(comfy("C", ["a"], {}, [saved("a"), image("/unsaved")]))).toEqual([]);
    expect(comfyResultCards(card("C", "comfy", { genId: "a", genIds: ["a"], comfyCfg: { content: TEXT } }))).toEqual([]);
  });
});

describe("Comfy → Text", () => {
  const cards = [comfy("C", ["a", "b", "v"], { y: 0 }, [saved("a"), saved("b"), saved("v", "video")]),
    card("P", "generation", { y: 50, genId: "p", genIds: ["p"] }), card("T", "text", { y: 100, text: "" }), card("G", "generation", { y: 200 })];
  const edges = [edge("C", "T"), edge("P", "T"), edge("C", "G"), edge("P", "G")];
  const genData = data(gen("a"), gen("b"), gen("v", "video"), gen("p"));

  it("번호가 New 로 보내는 순서와 같고 GPU 판도 같은 번호를 쓴다", () => {
    const labels = textNodeRefs("T", map(cards), edges, genData).map((item) => [item.label, item.genId]);
    expect(labels).toEqual([["@image1", "a"], ["@image2", "b"], ["@video1", "v"], ["@image3", "p"]]);
    expect(gatherCanvasReferences("G", cards, edges, genData).map((item) => item.source_gen_id)).toEqual(["a", "b", "v", "p"]);
    const board = buildBoardItem(cards[2], { id: "T", x: 0, y: 0, w: 200, h: 100 }, {
      cardsById: map(cards), resolvedEdges: edges, genData, genMissing: () => false } as unknown as BoardBuildContext) as { text: string; thumbs: object };
    expect(Object.keys(board.thumbs)).toEqual(["@image1", "@image2", "@video1", "@image3"]);
    expect(board.text).toBe("");
  });
  it("입력 프롬프트를 Text·New 의 글로 넘기지 않고, 실제 글 출력은 넘긴다", () => {
    const fed = [...cards, card("U", "text", { text: "입력 프롬프트" }), card("L", "list")];
    const links = [...edges, edge("U", "C"), edge("C", "L")];
    expect(effectiveTextOf("C", map(fed), links)).toBe("입력 프롬프트"); // List 로는 전처럼 넘어간다
    expect(linkedTextOf("C", map(fed), links)).toBe("");
    expect(effectiveTextOf("T", map(fed), links)).toBe("");
    expect(collectGenText("G", map(fed), links).text).toBe("");
    const both = comfy("C", ["a"], {}, [saved("a"), { kind: "text", text: "만든 글" }]);
    expect(linkedTextOf("C", map([both]), [])).toBe("만든 글");
  });
  it("같은 생성물이 겹치거나 파일이 없는 결과가 있어도 New 와 같은 번호", () => {
    const list = [comfy("C", ["a"]), comfy("E", ["x"], { y: 10 }), card("P", "generation", { y: 20, genId: "a", genIds: ["a"] }),
      card("Q", "generation", { y: 30, genId: "b", genIds: ["b"] }), card("T", "text", { y: 100 }), card("G", "generation", { y: 200 })];
    const links = ["C", "E", "P", "Q"].flatMap((id) => [edge(id, "T"), edge(id, "G")]);
    const items = data(gen("a"), gen("b"), { ...gen("x"), assets: [] } as Generation);
    expect(textNodeRefs("T", map(list), links, items).map((item) => item.genId)).toEqual(["a", "b"]);
    expect(gatherCanvasReferences("G", list, links, items).map((item) => item.source_gen_id)).toEqual(["a", "b"]);
    const board = buildBoardItem(list[4], { id: "T", x: 0, y: 0, w: 200, h: 100 }, {
      cardsById: map(list), resolvedEdges: links, genData: items, genMissing: () => false } as unknown as BoardBuildContext) as { thumbs: object };
    expect(Object.keys(board.thumbs)).toEqual(["@image1", "@image2"]);
  });
  it("연결선은 결과가 있으면 레퍼런스, 없으면 글", () => {
    expect(resolveEdgeRole(edges[0], map(cards), {}, edges)).toBe("ref");
    expect(resolveEdgeRole(edges[0], map([comfy("C", [], { genId: null }, []), cards[2]]), {}, edges)).toBe("text");
  });
  it("저장된 결과는 카드 참조가 담당해 두 번 보내지 않는다", () => {
    expect(collectGenRefs("G", map(cards), edges)).toEqual([]);
    expect(collectGenRefs("G", map([comfy("C", [], { genId: null }, [image("/unsaved")]), cards[3]]), [edge("C", "G")])).toHaveLength(1);
  });
});

describe("다시 실행한 결과를 누른 순간의 자리에 넣는다", () => {
  const send = (text: string, refs: SceneRef[], source: SceneCard, overlay: ComfyOutputsById, extra: SceneCard[] = [], after?: SceneCard[]) => {
    const cards = [card("M", "model", { modelCfg: { model: "m" } }), source, ...extra, card("G", "generation", { prompt: text, refs })];
    const edges = [edge("M", "G"), edge("C", "G"), ...extra.map((item) => edge(item.id, "G"))];
    const slots = generationRefSlots("G", map(cards), edges, Object.keys(overlay));
    return buildSceneGenerationJobInput("G", map(after ?? cards), edges, overlay, null, slots)!;
  };
  const paths = (job: ReturnType<typeof send>) => job.refs.map((item) => item.file_path);
  const other = card("P", "generation", { y: 100, genId: "p", genIds: ["p"] });

  it("첫 실행이면 기존 @image1 이 그대로이고 새 결과는 뒤에 붙는다", () => {
    const job = send("@image1", [ref("p")], comfy("C", [], { genId: null }, []), { C: [image("/new")] }, [other]);
    expect(paths(job)).toEqual(["/p", "/new"]);
    expect(job.refError).toBeUndefined();
  });
  it("결과가 늘면 옛 자리를 채우고 남은 것은 뒤에 붙는다", () => {
    const job = send("@image1 @image2", [ref("a"), ref("p")], comfy("C", ["a"]), { C: [image("/n1"), image("/n2")] }, [other]);
    expect(paths(job)).toEqual(["/n1", "/p", "/n2"]);
    expect(job.refError).toBeUndefined();
  });
  it("결과가 줄어 글의 번호가 다른 그림을 가리키면 막고, 안 쓴 번호면 보낸다", () => {
    const run = (text: string) => send(text, [ref("a"), ref("b"), ref("p")], comfy("C", ["a", "b"]), { C: [image("/n1")] }, [other]);
    expect(paths(run("@image1"))).toEqual(["/n1", "/p"]);
    expect(run("@image1").refError).toBeUndefined();
    expect(run("@image3").refError).toContain("번호");
    expect(run("@image2").refError).toContain("번호");
  });
  it("실행 중 자동 저장이 참조를 바꿔도 누른 순간의 자리를 쓴다", () => {
    const after = [card("M", "model", { modelCfg: { model: "m" } }), comfy("C", ["a", "new"], {}, [saved("new")]), other,
      card("G", "generation", { prompt: "@image1", refs: [ref("new"), ref("p")] })];
    expect(paths(send("@image1", [ref("p")], comfy("C", [], { genId: null }, []), { C: [image("/new-run")] }, [other], after))).toEqual(["/p", "/new-run"]);
  });
  it("다른 카드도 같은 생성물을 주면 그 참조는 남는다", () => {
    const same = card("P", "generation", { y: 100, genId: "a", genIds: ["a"] });
    expect(paths(send("", [ref("a")], comfy("C", ["a"]), { C: [image("/n1")] }, [same]))).toEqual(["/a", "/n1"]);
  });
  it("실행 중 그 다른 카드의 연결이 끊기면 알아채고, Comfy 자동 저장은 변경으로 보지 않는다", () => {
    const same = card("P", "generation", { y: 100, genId: "a", genIds: ["a"] });
    const at = (source: SceneCard, refs: SceneRef[]) => map([source, same, card("G", "generation", { refs })]);
    const both = [edge("C", "G"), edge("P", "G")];
    const snapshot = captureSceneGenerationInputSnapshot(["G"], ["C"], at(comfy("C", ["a"]), [ref("a")]), both);
    const after = comfy("C", ["a", "n"], {}, [saved("n")]);
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, at(after, [ref("a"), ref("n")]), both)).toBe(true);
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, at(after, [ref("n")]), [both[0]])).toBe(false);
  });
  it("레퍼런스 카드가 같은 생성물을 줘도 Comfy 자리만 바뀌고 자동 저장이 실행을 취소하지 않는다", () => {
    const mine = { ...ref("a"), name: "내 그림" };
    const same = card("P", "reference", { y: 100, refs: [mine] });
    expect(paths(send("", [ref("a"), mine], comfy("C", ["a"]), { C: [image("/n1")] }, [same]))).toEqual(["/n1", "/a"]);
    const at = (source: SceneCard, refs: SceneRef[]) => map([source, same, card("G", "generation", { refs })]);
    const links = [edge("C", "G"), edge("P", "G")];
    const snapshot = captureSceneGenerationInputSnapshot(["G"], ["C"], at(comfy("C", ["a"]), [ref("a"), mine]), links);
    const after = comfy("C", ["a", "n"], {}, [saved("n")]);
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, at(after, [mine]), links)).toBe(true);
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, at(after, [ref("n"), mine]), links)).toBe(true);
    // 손으로 넣은 같은 파일까지 있으면 그것이 레퍼런스 카드의 몫을 대신한다
    const hand = { ...mine, from_card: undefined };
    const manual = captureSceneGenerationInputSnapshot(["G"], ["C"], at(comfy("C", ["a"]), [hand, ref("a")]), links);
    expect(isSceneGenerationInputSnapshotCurrent(manual, at(after, [hand]), links)).toBe(true);
    expect(isSceneGenerationInputSnapshotCurrent(manual, at(after, [hand, ref("n")]), links)).toBe(true);
  });
  it("Render 를 거치는 Comfy 를 실행 중에 바꾸면 알아챈다", () => {
    const cards = map([comfy("C", ["a"]), comfy("D", ["d"]), card("R", "render"), card("G", "generation", { refs: [ref("a")] })]);
    const snapshot = captureSceneGenerationInputSnapshot(["G"], ["C", "D"], cards, [edge("C", "R"), edge("R", "G")]);
    expect(isSceneGenerationInputSnapshotCurrent(snapshot, cards, [edge("D", "R"), edge("R", "G")])).toBe(false);
  });
  it("Render 를 거친 Comfy 의 새 결과도 옛 자리에 들어간다", () => {
    const cards = map([card("M", "model", { modelCfg: { model: "m" } }), comfy("C", ["a"]), card("R", "render"),
      card("G", "generation", { prompt: "landscape", refs: [ref("a")] })]);
    const job = buildSceneGenerationJobInput("G", cards, [edge("M", "G"), edge("C", "R"), edge("R", "G")], { C: [image("/n1")] })!;
    expect(paths(job)).toEqual(["/n1"]);
  });
});

describe("저장된 결과를 다시 쓸 수 있는가", () => {
  const state = (cards: SceneCard[], edges: SceneEdge[], genData: Record<string, Generation>, ids = ["C"]) =>
    savedComfyState("G", ids, map([...cards, card("G", "generation")]), edges, genData);
  it("모두 있으면 ready, 자료가 오는 중이면 loading, 없음·휴지통·결과 없음이면 rerun", () => {
    const one = [comfy("C", ["a"])], edges = [edge("C", "G")];
    expect(state(one, edges, data(gen("a")))).toBe("ready");
    expect(state(one, edges, {})).toBe("loading");
    expect(state(one, edges, { [missingGenerationIds]: new Set(["a"]) } as never)).toBe("rerun");
    expect(state(one, edges, data({ ...gen("a"), deleted: true } as Generation))).toBe("rerun");
    expect(state([...one, comfy("D", [], { genId: null }, [])], [...edges, edge("D", "G")], data(gen("a")), ["C", "D"])).toBe("rerun");
  });
  it("List 로 이으면 실제로 넘어가는 대표만 본다", () => {
    const cards = [comfy("C", ["a", "b"]), card("L", "list")];
    expect(state(cards, [edge("C", "L"), edge("L", "G")], data(gen("b")))).toBe("ready");
  });
});
