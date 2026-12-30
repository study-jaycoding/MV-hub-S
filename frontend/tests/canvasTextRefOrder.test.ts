// New 에 들어가는 순서 = Text 의 @image 번호(docs/status/New_번호순서_Text맞춤_2026-12-30.md)
import { expect, it } from "vitest";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { reconcileCanvasReferences, withCanvasReferences } from "../src/features/canvas/references";
import type { SceneCard, SceneEdge, SceneRef } from "../src/lib/scenes";
import { textNodeRefs } from "../src/lib/textNodeRefs";
import type { Generation } from "../src/types";

const card = (id: string, kind: SceneCard["kind"], y: number, over: Partial<SceneCard> = {}): SceneCard => ({ id, kind, x: 0, y, ...over });
const made = (id: string, y: number, kind: SceneCard["kind"] = "generation") => card(id, kind, y, { genId: id, genIds: [id] });
const edge = (from: string, to: string): SceneEdge => ({ id: `${from}-${to}`, from, to });
const gen = (id: string, type = "image") => ({ id, status: "done", tags: [],
  assets: [{ id: `a-${id}`, generation_id: id, type, file_path: `/${id}`, thumbnail_path: null }] }) as unknown as Generation;
const data = { a: gen("a"), b: gen("b"), c: gen("c"), v: gen("v", "video") } as Record<string, Generation>;
const ref = (id: string, over: Partial<SceneRef> = {}): SceneRef => ({ file_path: `/${id}`, type: "image", source_gen_id: id, from_card: true, ...over });
const text = (y = 100, id = "T") => card(id, "text", y, { text: "@image1" });
const target = (refs: SceneRef[] = []) => card("G", "generation", 200, { refs });
const sent = (cards: SceneCard[], edges: SceneEdge[]) =>
  withCanvasReferences(cards, edges, data).find(item => item.id === "G")!.refs!.map(item => item.source_gen_id ?? item.file_path);
const links = (...ids: string[]) => ids.flatMap(id => [edge(id, "T"), edge(id, "G")]);

it("아래쪽 것을 먼저 잇고 위쪽 것을 나중에 이어도 Text 번호 순서로 들어간다", () => {
  const cards = [made("a", 0), made("b", 50, "kt"), made("v", 60), text(), target([ref("b")])];
  const edges = [...links("b", "a", "v"), edge("T", "G")];
  const numbers = textNodeRefs("T", new Map(cards.map(item => [item.id, item])), edges, data).map(item => item.genId);
  expect(numbers).toEqual(["a", "b", "v"]);
  expect(sent(cards, edges)).toEqual(numbers);
});

it("카드를 옮기면 따라 바뀌고, 다시 맞춰도 그대로다", () => {
  const edges = [...links("a", "b"), edge("T", "G")];
  const moved = withCanvasReferences([made("a", 80), made("b", 0), text(), target([ref("a"), ref("b")])], edges, data);
  expect(moved[3].refs!.map(item => item.source_gen_id)).toEqual(["b", "a"]);
  expect(withCanvasReferences(moved, edges, data)[3]).toBe(moved[3]);
});

it("트레이에서 바꾼 순서도 Text 번호 순서로 돌아오고, 손으로 넣은 것은 뒤에 남는다", () => {
  const cards = [made("a", 0), made("b", 50), text(), target()];
  const manual: SceneRef = { file_path: "/manual", type: "image" };
  const refs = reconcileCanvasReferences([manual, ref("b"), ref("a")], "G", cards, [...links("a", "b"), edge("T", "G")], data);
  expect(refs.map(item => item.file_path)).toEqual(["/a", "/b", "/manual"]);
});

it("Text 에 일부만 이으면 그것이 앞이다", () => {
  expect(sent([made("a", 0), made("b", 50), text(), target()], [edge("a", "G"), ...links("b"), edge("T", "G")])).toEqual(["b", "a"]);
});

it("레퍼런스 카드와 List 도 번호 순서를 따른다", () => {
  const cards = [card("R", "reference", 0, { refs: [{ file_path: "/r1", type: "image" }, { file_path: "/r2", type: "image" }] }),
    made("a", 10), made("b", 20), card("L", "list", 50), text(), target([ref("a"), ref("b")])];
  const edges = [{ ...edge("b", "L"), order: 0 }, { ...edge("a", "L"), order: 1 }, ...links("L", "R"), edge("T", "G")];
  expect(sent(cards, edges)).toEqual(["/r1", "/r2", "b", "a"]);
});

it("글 List 와 Text 를 거친 Text 의 번호도 따른다", () => {
  const cards = [made("a", 0), made("b", 50), text(), card("U", "text", 120, { text: "" }), card("L", "list", 150), target([ref("b"), ref("a")])];
  expect(sent(cards, [...links("a", "b"), edge("T", "U"), edge("U", "G")])).toEqual(["a", "b"]);
  expect(sent(cards, [...links("a", "b"), edge("T", "L"), edge("L", "G")])).toEqual(["a", "b"]);
  expect(sent(cards, [...links("a", "b"), edge("T", "U"), edge("U", "T"), edge("U", "G")])).toEqual(["a", "b"]); // 순환
});

it("New 의 글이 되지 않는 Text 는 순서를 바꾸지 않는다", () => {
  const empty = { ...text(), text: " " };
  expect(sent([made("a", 0), made("b", 50), empty, target([ref("b"), ref("a")])], [...links("a", "b"), edge("T", "G")])).toEqual(["b", "a"]);
  const through = [made("a", 0), made("b", 50), text(), card("U", "text", 120, { text: "내 글" }), target([ref("b"), ref("a")])];
  expect(sent(through, [...links("a", "b"), edge("T", "U"), edge("U", "G")])).toEqual(["b", "a"]);
});

it("번호를 다 맞출 수 없으면 전 순서를 지킨다", () => {
  // 자료가 아직 안 온 z · 같은 생성물 두 장 · New 에 안 이은 그림
  const late = [made("c", 0), made("z", 10), made("b", 20), text(), target()];
  const lateEdges = [edge("c", "G"), ...links("z", "b"), edge("T", "G")];
  expect(sent(late, lateEdges)).toEqual(["c", "b"]);
  const twin = [made("a", 0), { ...made("a", 10), id: "a2" }, made("c", 20), made("b", 30), text(), target()];
  expect(sent(twin, [...links("a", "a2", "b"), edge("c", "G"), edge("T", "G")])).toEqual(["a", "c", "b"]);
  expect(sent([made("a", 0), made("b", 50), made("c", 60), text(), target([ref("c"), ref("b")])],
    [edge("a", "T"), ...links("b", "c"), edge("T", "G")])).toEqual(["c", "b"]);
});

it("Text 둘이 같은 그림을 나눠 써도 맞춘다", () => {
  const cards = [made("a", 0), made("b", 50), text(), text(120, "U"), target([ref("b"), ref("a")])];
  expect(sent(cards, [...links("a", "b"), edge("a", "U"), edge("T", "G"), edge("U", "G")])).toEqual(["a", "b"]);
  // 글 List 로 묶어도 같다
  expect(sent([...cards, card("L", "list", 150)], [...links("a", "b"), edge("a", "U"), edge("b", "U"), edge("T", "L"), edge("U", "L"), edge("L", "G")])).toEqual(["a", "b"]);
});

it("빈 Text 에 글을 치면 같은 편집에서 맞춘다", () => {
  const cards = [made("a", 0), made("b", 50), { ...text(), text: "" }, target([ref("b"), ref("a")])];
  const snapshot = { cards, edges: [...links("a", "b"), edge("T", "G")], groups: [] };
  const edit = applyCanvasEdit(snapshot, { type: "editNodeText", cardId: "T", text: "@image1" }, data)!;
  expect(edit.policy).toBe("deferred"); // 친 글과 한 되돌리기 단계
  expect(edit.snapshot.cards[3].refs!.map(item => item.source_gen_id)).toEqual(["a", "b"]);
});

it("빈 Text 도 Comfy 의 글이 들어오면 그 번호를 따른다", () => {
  const comfy = (outputs: unknown[]) => card("C", "comfy", 60, { comfyCfg: { outputs } as never });
  const board = (outputs: unknown[]) => [made("a", 0), made("b", 50), comfy(outputs), { ...text(), text: "" }, target([ref("b"), ref("a")])];
  const edges = [...links("a", "b"), edge("C", "T"), edge("T", "G")];
  expect(sent(board([]), edges)).toEqual(["b", "a"]);
  expect(sent(board([{ kind: "text", text: "@image1" }]), edges)).toEqual(["a", "b"]);
});

it("같은 생성물의 다른 파일도 파일까지 견준다", () => {
  const files = { ...gen("m"), assets: ["/m1", "/m2"].map(file_path => ({ id: file_path, generation_id: "m", type: "image", file_path, thumbnail_path: null })) } as unknown as Generation;
  const pick = (id: string, y: number, file_path: string) => card(id, "generation", y, { genId: "m", genIds: ["m"], selected_output: { generation_id: "m", file_path } as never });
  const cards = [made("b", 0), pick("one", 10, "/m1"), pick("two", 20, "/m2"), text(),
    target([ref("m", { file_path: "/m2" }), ref("m", { file_path: "/m1" }), ref("b")])];
  const refs = withCanvasReferences(cards, [...links("b", "one", "two"), edge("T", "G")], { ...data, m: files }).find(item => item.id === "G")!.refs!;
  expect(refs.map(item => item.file_path)).toEqual(["/b", "/m1", "/m2"]);
});

it("Text 가 없거나 Text 에 레퍼런스가 없으면 이은 순서를 지킨다", () => {
  const cards = [made("a", 0), made("b", 50), text(), target([ref("b")])];
  expect(sent(cards, [edge("b", "G"), edge("a", "G")])).toEqual(["b", "a"]);
  expect(sent(cards, [edge("b", "G"), edge("a", "G"), edge("T", "G")])).toEqual(["b", "a"]);
});
