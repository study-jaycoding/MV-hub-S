// @vitest-environment jsdom
// 캔버스 리스트 줄 앞 ▶ 묶음 / ▼ 개별(Jay 2026-12-10, docs/status/캔버스_리스트_개별결과_2026-12-10.md)
//  · ▶ 묶음 = 지금처럼 생성 카드의 대표 결과 하나만 넘긴다 · ▼ 개별 = 결과마다(휴지통 결과는 뺀다)
//  · 다음 노드(레퍼런스·@·Comfy 입력·View 재생)가 같은 목록(listGenItems)을 받는다 · 중첩 리스트는 아래 리스트에서 고른 것을 따른다
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TextCard } from "../src/components/scene/cards/TextCard";
import { ListCard } from "../src/components/scene/cards/ListCard";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { gatherCanvasReferences } from "../src/features/canvas/references";
import { buildBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { listReferenceTargets } from "../src/lib/sceneMedia";
import { thumbOf } from "../src/lib/media";
import { comfySceneFingerprints, gatherComfyMedia } from "../src/lib/sceneComfyInputs";
import { collectListInputs, collectViewGenItems, listGenItems, listResultIds } from "../src/lib/sceneEdges";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { missingGenerationIds, parseSceneImport, SCENE_EXPORT_FORMAT, type Scene, type SceneCard, type SceneEdge } from "../src/lib/scenes";
import type { Generation } from "../src/types";

const asset = (id: string) => ({ id: `a-${id}`, generation_id: id, type: "image", file_path: `/media/${id}.png`, thumbnail_path: null });
const genData = {
  a1: { id: "a1", status: "done", assets: [asset("a1")] },
  a2: { id: "a2", status: "done", assets: [asset("a2")] },
  a3: { id: "a3", status: "done", deleted: true, assets: [asset("a3")] }, // 휴지통
  b1: { id: "b1", status: "done", assets: [asset("b1")] },
} as unknown as Record<string, Generation>;
// GA = 결과 셋(그중 하나 휴지통) · GB = 결과 하나
const GA = { id: "GA", kind: "generation", x: 0, y: 0, genId: "a1", genIds: ["a1", "a2", "a3"] } as SceneCard;
const GB = { id: "GB", kind: "generation", x: 0, y: 50, genId: "b1", genIds: ["b1"] } as SceneCard;
const list = (id: string, patch: Partial<SceneCard> = {}) => ({ id, kind: "list", x: 300, y: 0, ...patch }) as SceneCard;
const byId = (cards: SceneCard[]) => new Map(cards.map((c) => [c.id, c] as const));
const edge = (from: string, to: string, order?: number): SceneEdge => ({ id: `${from}>${to}`, from, to, ...(order != null ? { order } : {}) });
const genIdsOf = (items: SceneCard[]) => items.map((c) => `${c.id}:${c.genId}`);

describe("listGenItems — 리스트가 넘기는 항목", () => {
  it("Comfy 입력은 저장한 두 장을 출력 순서로 받고 View와 생성 참조는 대표만 받는다", () => {
    const source = { ...GA, kind: "comfy", genId: "a2", genIds: ["a1", "a2"],
      comfyCfg: { content: "{}", name: "source", outputs: [
        { kind: "image", saved_generation_id: "a1", url: "/media/1.png" },
        { kind: "image", saved_generation_id: "a2", url: "/media/2.png" },
      ] } } as SceneCard;
    const cards = [source, list("L"), GB, { id: "C", kind: "comfy", x: 600, y: 0 } as SceneCard];
    const links = [edge("GA", "L"), edge("L", "C"), edge("L", "V"), edge("L", "GB")];
    const urls = (data: Record<string, Generation>) => gatherComfyMedia("C", cards, links, data).map(m => m.url);
    expect.soft(urls(genData)).toEqual(["/media/1.png", "/media/2.png"]);
    expect.soft(urls({})).toEqual(["/media/1.png", "/media/2.png"]); // 조회 전은 삭제가 아니다.
    const ref = { id: "R", kind: "reference", x: 0, y: 100, refs: [{ type: "image", file_path: "/media/ref.png" }] } as SceneCard;
    expect(gatherComfyMedia("C", [...cards, ref], [...links, edge("R", "L")], genData).map(m => m.url))
      .toEqual(["/media/1.png", "/media/2.png", "/media/ref.png"]);
    expect(genIdsOf(collectViewGenItems("V", byId(cards), links, genData))).toEqual(["GA:a2"]);
    expect(gatherCanvasReferences("GB", cards, links, genData).map(r => r.source_gen_id)).toEqual(["a2"]);
    const deleted = { ...genData, a2: { ...genData.a2, deleted: true } };
    expect(urls(deleted)).toEqual(["/media/1.png"]);
    const missing = { a2: genData.a2, [missingGenerationIds]: new Set(["a1"]) };
    expect(urls(missing)).toEqual(["/media/2.png"]);
    const empty = { ...deleted, [missingGenerationIds]: new Set(["a1"]) };
    expect(urls(empty)).toEqual([]);
    const live = { GA: [{ kind: "image" as const, url: "/media/live.png" }] };
    expect(gatherComfyMedia("C", cards, links, empty, live).map(m => m.url)).toEqual(["/media/live.png"]);
    expect(gatherComfyMedia("C", cards, links, genData, {})).toEqual([]);
  });

  it("저장한 Comfy 대표를 지우면 View와 참조도 남은 결과를 쓰고 실행 출력은 유지한다", () => {
    const source = { ...GA, kind: "comfy", genId: "a2", genIds: ["a1", "a2"],
      comfyCfg: { content: "{}", name: "source", outputs: [
        { kind: "image", saved_generation_id: "a2", url: "/media/a2.png" },
      ] } } as SceneCard;
    const cards = [source, list("L"), GB, { ...GB, id: "C", kind: "comfy" } as SceneCard];
    const links = [edge("GA", "L"), edge("L", "V"), edge("L", "GB"), edge("L", "C")];
    const data = { ...genData, a2: { ...genData.a2, deleted: true } };
    const view = (gone?: (id: string) => boolean) => genIdsOf(collectViewGenItems("V", byId(cards), links, data, gone));
    expect.soft(view()).toEqual(["GA:a1"]);
    expect.soft(gatherCanvasReferences("GB", cards, links, data).map(r => r.source_gen_id)).toEqual(["a1"]);
    expect.soft(gatherComfyMedia("C", cards, links, data).map(m => m.source_gen_id)).toEqual(["a1"]);
    expect.soft(view(() => true)).toEqual([]);
    expect(genIdsOf(collectViewGenItems("V", byId(cards), links, genData))).toEqual(["GA:a2"]);
    const empty = { ...data, a1: { ...genData.a1, deleted: true } };
    const live = { GA: [{ kind: "image" as const, url: "/media/live.png" }] };
    expect(gatherComfyMedia("C", cards, links, empty, live).map(m => m.url)).toEqual(["/media/live.png"]);
  });

  it("묶음은 대표 하나, 개별은 결과마다(휴지통 결과는 뺀다)", () => {
    const edges = [edge("GA", "L", 0), edge("GB", "L", 1)];
    const plain = byId([GA, GB, list("L")]);
    expect(genIdsOf(listGenItems(collectListInputs("L", plain, edges), plain, genData))).toEqual(["GA:a1", "GB:b1"]);
    const split = byId([GA, GB, list("L", { listSplit: ["GA"] })]);
    expect(genIdsOf(listGenItems(collectListInputs("L", split, edges), split, genData))).toEqual(["GA:a1", "GA:a2", "GB:b1"]);
  });

  it("중첩 리스트(L1 → L2)는 L1 에서 고른 펼침을 따른다 · L2 의 listSplit 에 L1 의 카드를 넣어도 무시", () => {
    const edges = [edge("GA", "L1"), edge("L1", "L2")];
    const cards = byId([GA, list("L1", { listSplit: ["GA"], listResultOrder: ["a2"], listHidden: ["a3"] }), list("L2")]);
    expect(collectListInputs("L2", cards, edges).splitResults).toEqual({ GA: ["a2", "a1"] }); // L1 의 순서·눈까지 따른다
    const outer = byId([GA, list("L1"), list("L2", { listSplit: ["GA"] })]);
    expect(collectListInputs("L2", outer, edges).splitResults).toBeUndefined();
  });

  it("고른 것이 없으면 ListInputs 모양이 전과 같다(splitResults 없음)", () => {
    const cards = byId([GA, list("L")]);
    expect(collectListInputs("L", cards, [edge("GA", "L")])).not.toHaveProperty("splitResults");
  });
});

describe("결과 줄 순서·눈(2차)", () => {
  const edges = [edge("GA", "L", 0), edge("GB", "L", 1)];
  const items = (patch: Partial<SceneCard>) => {
    const cards = byId([GA, GB, list("L", { listSplit: ["GA"], ...patch })]);
    return genIdsOf(listGenItems(collectListInputs("L", cards, edges), cards, genData));
  };

  it("손 순서대로 넘기고, 순서에 없는 새 결과는 원래 순서로 뒤에", () => {
    expect(items({ listResultOrder: ["a2"] })).toEqual(["GA:a2", "GA:a1", "GB:b1"]);
    expect(listResultIds(list("L", { listResultOrder: ["zz", "a3", "a1"] }), GA)).toEqual(["a3", "a1", "a2"]); // 없는 결과 id 는 무시
  });

  it("눈 끈 결과는 안 넘기고, 모두 끄면 그 카드는 아무것도 안 넘긴다", () => {
    expect(items({ listHidden: ["a1"] })).toEqual(["GA:a2", "GB:b1"]);
    expect(items({ listHidden: ["a1", "a2"] })).toEqual(["GB:b1"]);
  });

  it("▶ 묶음으로 접으면 순서·눈은 남아 있어도 대표 하나만 넘긴다(다시 펴면 그대로)", () => {
    expect(items({ listSplit: [], listResultOrder: ["a2"], listHidden: ["a1"] })).toEqual(["GA:a1", "GB:b1"]);
  });

  it("orderListResults — 이 카드 결과의 차례만 바꾸고 다른 카드 차례는 둔다 · 받는 생성 카드 레퍼런스도 그 차례로", () => {
    const recv = { id: "R", kind: "generation", x: 600, y: 0, refs: [], genId: null } as unknown as SceneCard;
    const cards = [GA, GB, list("L", { listSplit: ["GA"], listResultOrder: ["b1", "a1"] }), recv];
    const links = [...edges, edge("L", "R")];
    const edit = applyCanvasEdit({ cards, edges: links, groups: [] }, { type: "orderListResults", listId: "L", genCardId: "GA", orderedIds: ["a2", "a1", "nope"] }, genData)!;
    expect(edit.snapshot.cards.find((c) => c.id === "L")?.listResultOrder).toEqual(["b1", "a2", "a1"]);
    expect(edit.snapshot.cards.find((c) => c.id === "R")?.refs?.map((r) => r.source_gen_id)).toEqual(["a2", "a1", "b1"]);
    expect(applyCanvasEdit({ cards, edges: links, groups: [] }, { type: "orderListResults", listId: "L", genCardId: "GA", orderedIds: ["nope"] }, genData)).toBeNull();
  });

  it("toggleListResult — 누르면 끄고 다시 누르면 켠다 · 받는 생성 카드 레퍼런스에서 빠진다", () => {
    const recv = { id: "R", kind: "generation", x: 600, y: 0, refs: [], genId: null } as unknown as SceneCard;
    const links = [...edges, edge("L", "R")];
    const off = applyCanvasEdit({ cards: [GA, GB, list("L", { listSplit: ["GA"] }), recv], edges: links, groups: [] }, { type: "toggleListResult", listId: "L", generationId: "a2" }, genData)!;
    expect(off.snapshot.cards.find((c) => c.id === "L")?.listHidden).toEqual(["a2"]);
    expect(off.snapshot.cards.find((c) => c.id === "R")?.refs?.map((r) => r.source_gen_id)).toEqual(["a1", "b1"]);
    const on = applyCanvasEdit(off.snapshot, { type: "toggleListResult", listId: "L", generationId: "a2" }, genData)!;
    expect(on.snapshot.cards.find((c) => c.id === "L")?.listHidden).toEqual([]);
  });

  it("Comfy 입력 지문 — 눈·손 순서가 바뀌면 바뀐다", () => {
    const comfy = { id: "C", kind: "comfy", x: 600, y: 0, comfyCfg: { content: "{}" } } as unknown as SceneCard;
    const scene = (patch: Partial<SceneCard>) => ({ cards: [GA, GB, list("L", { listSplit: ["GA"], ...patch }), comfy], edges: [...edges, edge("L", "C")] }) as unknown as Scene;
    const base = comfySceneFingerprints(scene({}), "C")!.inputFp;
    expect(comfySceneFingerprints(scene({ listHidden: ["a1"] }), "C")!.inputFp).not.toBe(base);
    expect(comfySceneFingerprints(scene({ listResultOrder: ["a2"] }), "C")!.inputFp).not.toBe(base);
    expect(gatherComfyMedia("C", scene({ listHidden: ["a1"] }).cards, scene({}).edges, genData).map((m) => m.source_gen_id)).toEqual(["a2", "b1"]);
  });
});

describe("다음 노드가 받는 것", () => {
  const cards = [GA, GB, list("L", { listSplit: ["GA"] }), { id: "V", kind: "view", x: 600, y: 0 } as SceneCard];
  const edges = [edge("GA", "L", 0), edge("GB", "L", 1), edge("L", "V")];

  it("View 재생 — 결과마다 · 같은 결과를 직접도 이었으면 한 번", () => {
    expect(genIdsOf(collectViewGenItems("V", byId(cards), edges, genData))).toEqual(["GA:a1", "GA:a2", "GB:b1"]);
    const direct = [...edges, { id: "GA>V", from: "GA", to: "V" }];
    const both = collectViewGenItems("V", byId(cards.map((c) => (c.id === "GA" ? { ...c, y: -10 } : c))), direct, genData);
    expect(genIdsOf(both)).toEqual(["GA:a1", "GA:a2", "GB:b1"]);
  });

  it("Comfy 입력 — 결과마다 미디어 · 펼침이 바뀌면 입력 지문이 바뀌고, 비었을 땐 옛 지문 그대로", () => {
    const comfy = { id: "C", kind: "comfy", x: 600, y: 0, comfyCfg: { content: "{}" } } as unknown as SceneCard;
    const scene = (split?: string[]) => ({ cards: [GA, GB, list("L", split ? { listSplit: split } : {}), comfy], edges: [edge("GA", "L", 0), edge("GB", "L", 1), edge("L", "C")] }) as unknown as Scene;
    expect(gatherComfyMedia("C", scene(["GA"]).cards, scene().edges, genData).map((m) => m.source_gen_id)).toEqual(["a1", "a2", "b1"]);
    expect(gatherComfyMedia("C", scene().cards, scene().edges, genData).map((m) => m.source_gen_id)).toEqual(["a1", "b1"]);
    expect(comfySceneFingerprints(scene(["GA"]), "C")!.inputFp).not.toBe(comfySceneFingerprints(scene(), "C")!.inputFp);
    expect(comfySceneFingerprints(scene([]), "C")!.inputFp).toBe(comfySceneFingerprints(scene(), "C")!.inputFp);
  });

  it("GPU 판 — 줄 앞 화살표(묶음·개별·흐림)와 개별 결과 줄(번호)", () => {
    const L = list("L", { listSplit: ["GA"] });
    const ctx = {
      workspaceId: "ws", fill: true, cardsById: byId([GA, GB, L]), resolvedEdges: [edge("GA", "L", 0), edge("GB", "L", 1)], genData,
      filters: {} as never, folderSel: null, modelBlocked: () => false, waiting: () => false, genMissing: () => false, genKnown: () => true,
      disabled: () => false, hideFailed: false, lastViewedCardId: null, logo: "", refStatus: () => undefined, refHeldTitle: () => undefined,
    } as unknown as BoardBuildContext;
    const item = buildBoardItem(L, { id: "L", x: 0, y: 0, w: 260, h: 200 }, ctx);
    expect(item && item.kind === "list" ? item.rows.map((r) => r.split ?? `sub${r.sub}`) : null).toEqual(["open", "sub1", "sub2", "none"]);
    // 2차 — 손 순서·눈 끈 결과(번호 0 = '–', 흐림)
    const L2 = list("L", { listSplit: ["GA"], listResultOrder: ["a2"], listHidden: ["a2"] });
    const item2 = buildBoardItem(L2, { id: "L", x: 0, y: 0, w: 260, h: 200 }, { ...ctx, cardsById: byId([GA, GB, L2]) });
    expect(item2 && item2.kind === "list" ? item2.rows.filter((r) => r.sub != null).map((r) => [r.src, r.sub, !!r.hidden]) : null)
      .toEqual([[thumbOf(genData.a2, 128), 0, true], [thumbOf(genData.a1, 128), 1, false]]);
  });
});

describe("toggleListSplit 명령", () => {
  const recv = { id: "R", kind: "generation", x: 600, y: 0, refs: [], genId: null } as unknown as SceneCard;
  const cards = [GA, GB, list("L"), recv];
  const edges = [edge("GA", "L", 0), edge("GB", "L", 1), edge("L", "R")];
  const run = (cs: SceneCard[], clickedId: string, targetIds = [clickedId]) =>
    applyCanvasEdit({ cards: cs, edges, groups: [] }, { type: "toggleListSplit", listId: "L", clickedId, targetIds }, genData);

  it("누르면 개별, 다시 누르면 묶음 · 받는 생성 카드의 레퍼런스도 결과마다로 다시 맞춘다", () => {
    const opened = run(cards, "GA")!;
    expect(opened.snapshot.cards.find((c) => c.id === "L")?.listSplit).toEqual(["GA"]);
    expect(opened.snapshot.cards.find((c) => c.id === "R")?.refs?.map((r) => r.source_gen_id)).toEqual(["a1", "a2", "b1"]);
    const closed = run(opened.snapshot.cards, "GA")!;
    expect(closed.snapshot.cards.find((c) => c.id === "L")?.listSplit).toEqual([]);
    expect(closed.snapshot.cards.find((c) => c.id === "R")?.refs?.map((r) => r.source_gen_id)).toEqual(["a1", "b1"]);
    expect(cards.find((c) => c.id === "L")?.listSplit).toBeUndefined(); // 옛 문서는 그대로(되돌리기의 바탕)
  });

  it("여러 줄을 고른 채 누르면 누른 줄의 반대 상태로 모두 맞추고, 없는 카드는 뺀다", () => {
    const edit = run(cards, "GB", ["GA", "GB", "gone"])!;
    expect(edit.snapshot.cards.find((c) => c.id === "L")?.listSplit).toEqual(["GA", "GB"]);
  });

  it("없는 리스트면 아무것도 바꾸지 않는다", () => {
    expect(applyCanvasEdit({ cards, edges, groups: [] }, { type: "toggleListSplit", listId: "nope", clickedId: "GA", targetIds: ["GA"] }, genData)).toBeNull();
  });
});

describe("저장·붙여넣기", () => {
  it("붙여넣으면 같이 복사한 생성 카드는 새 번호로, 복사에 없던 것은 그대로", () => {
    const cards = [GA, list("L", { listSplit: ["GA", "outside"] })];
    const clip = copySceneSelection(cards, [], ["GA", "L"]);
    let n = 0;
    const pasted = pasteSceneClipboard(cards, [], clip, () => ["new-GA", "new-L"][n++] ?? `id${n}`);
    expect(pasted.cards.find((c) => c.id === "new-L")?.listSplit).toEqual(["new-GA", "outside"]);
  });

  it("파일에서 불러와도 listSplit 이 남고, 이상한 값은 빠진다", () => {
    const scene = { cards: [{ id: "L", kind: "list", x: 0, y: 0, listSplit: ["GA", 3, "toString"] }], edges: [] };
    expect(parseSceneImport(JSON.stringify({ format: SCENE_EXPORT_FORMAT, version: 1, scene })).cards[0].listSplit).toEqual(["GA"]);
  });
});

describe("ListCard 줄 앞 화살표", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const noop = () => {};
  const draw = (L: SceneCard, toggle = vi.fn(), read = false, o: { expanded?: boolean; startReorder?: () => void; toggleResult?: () => void } = {}) => {
    const common = { card: L, cardsById: byId([GA, GB, L]), resolvedEdges: [edge("GA", "L", 0), edge("GB", "L", 1)], genData, disabledIds: new Set<string>(),
      missingIds: new Set<string>(), cardWidth: 240, workspaceId: "ws", getNodePreview: () => noop };
    act(() => root.render(read ? <ListCard mode="read" {...common} /> : (
      <div className="scene-card scene-card-list">
        <ListCard {...common} rowSel={{ listId: "", cids: new Set() }} reorderFrom={null} toggleRowSel={noop} startReorder={o.startReorder ?? noop} setCardMenu={noop}
          addListAsReference={noop} toggleListSplit={toggle} toggleListResult={o.toggleResult ?? noop} onOutPortDown={noop} onResizeDown={noop}
          expanded={o.expanded} onCollapse={noop} />
      </div>
    )));
    return toggle;
  };
  const arrows = () => [...host.querySelectorAll<HTMLElement>(".scene-listrow-split")];

  it("대표 삭제 뒤 한 장이면 화살표가 꺼지고 리스트 표지와 텍스트 @가 같은 남은 결과를 쓴다", () => {
    const L = list("L", { listSplit: ["GA"], listHidden: ["a2"] });
    const text = { id: "T", kind: "text", text: "@image1 @image2", x: 0, y: 0 } as SceneCard;
    const graph = { cardsById: byId([GA, L, text]), resolvedEdges: [edge("GA","L"), edge("L","T")], genData, missingIds: new Set(["a1"]) };
    act(() => root.render(<>
      <ListCard mode="read" card={L} {...graph} disabledIds={new Set()} cardWidth={240} workspaceId="ws" getNodePreview={() => noop} />
      <TextCard mode="read" card={text} {...graph} />
    </>));
    expect(arrows()[0].getAttribute("role")).toBeNull();
    expect(host.querySelector(".scene-listrow-thumb")?.getAttribute("src")).toBe(thumbOf(genData.a2, 128));
    expect(host.querySelectorAll(".scene-inlinetok")).toHaveLength(1);
    expect(host.querySelector(".scene-inlinetok img")?.getAttribute("src")).toBe(thumbOf(genData.a2, 128));
  });

  it("결과가 둘 이상인 줄만 누를 수 있고, 누르면 그 리스트·카드로 부른다", () => {
    const toggle = draw(list("L"));
    expect(arrows().map((a) => a.getAttribute("aria-label"))).toEqual(["묶음", "묶음"]);
    expect(arrows()[1].classList.contains("scene-listrow-split-none")).toBe(true); // GB = 결과 하나
    act(() => arrows()[0].click());
    act(() => arrows()[1].click());
    expect(toggle.mock.calls).toEqual([["L", "GA"]]);
  });

  it("개별이면 ▼ 와 결과 줄(번호 1·2 — 휴지통 결과 빼고)이 들여쓰여 붙고, 결과 줄은 순서 끌기 대상이 아니다", () => {
    draw(list("L", { listSplit: ["GA"] }));
    expect(arrows()[0].getAttribute("aria-label")).toBe("개별");
    const subs = [...host.querySelectorAll<HTMLElement>(".scene-listrow-sub")];
    expect(subs.map((s) => s.querySelector(".scene-listrow-subn")?.textContent)).toEqual(["1", "2"]);
    expect(subs.every((s) => !s.hasAttribute("data-reid"))).toBe(true);
    expect(host.querySelectorAll("[data-reid]").length).toBe(2);
  });

  it("읽기 형태(GPU 덧판)는 화살표·눈을 보여 주지만 누를 수 없다", () => {
    const toggleResult = vi.fn();
    const toggle = draw(list("L", { listSplit: ["GA"] }), vi.fn(), true, { toggleResult });
    expect(host.querySelectorAll(".scene-listrow-sub").length).toBe(2);
    act(() => arrows()[0].click());
    act(() => host.querySelector<HTMLElement>(".scene-listrow-eye")!.click());
    expect(toggle).not.toHaveBeenCalled();
    expect(toggleResult).not.toHaveBeenCalled();
  });

  it("2차 — 손 순서대로 줄을 놓고, 눈 끈 결과는 흐리게·'–'·빗금 눈 · 눈을 누르면 그 리스트·결과로 부른다", () => {
    const toggleResult = vi.fn();
    draw(list("L", { listSplit: ["GA"], listResultOrder: ["a2"], listHidden: ["a2"] }), vi.fn(), false, { toggleResult });
    const subs = [...host.querySelectorAll<HTMLElement>(".scene-listrow-sub")];
    expect(subs.map((s) => s.dataset.resid)).toEqual(["a2", "a1"]);
    expect(subs.map((s) => s.querySelector(".scene-listrow-subn")?.textContent)).toEqual(["–", "1"]);
    expect(subs.map((s) => s.classList.contains("scene-listrow-hidden"))).toEqual([true, false]);
    expect(subs.map((s) => s.querySelector(".scene-listrow-eye")?.getAttribute("aria-label"))).toEqual(["안 넘김", "넘김"]);
    act(() => subs[1].querySelector<HTMLElement>(".scene-listrow-eye")!.click());
    expect(toggleResult.mock.calls).toEqual([["L", "a1"]]);
  });

  it("2차 — 결과 줄 ⠿ 는 두 번 눌러 펼쳤을 때만, 잡으면 그 카드의 결과 묶음으로 끌기를 시작한다", () => {
    draw(list("L", { listSplit: ["GA"] }));
    expect(host.querySelectorAll(".scene-listrow-sub .scene-listrow-grip").length).toBe(0);
    const startReorder = vi.fn();
    draw(list("L", { listSplit: ["GA"] }), vi.fn(), false, { expanded: true, startReorder });
    const grips = [...host.querySelectorAll<HTMLElement>(".scene-listfloat .scene-listrow-sub .scene-listrow-grip")];
    expect(grips.length).toBe(2);
    expect(grips[0].closest("[data-reorder-results]")).not.toBeNull();
    act(() => { grips[1].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })); });
    expect(startReorder.mock.calls.map((c) => c.slice(1))).toEqual([["L", "a2", "v", "GA"]]);
  });
});

it("리스트 @는 고른 파일을 그 결과에만 붙이고 중복과 순서를 유지한다", () => {
  const chosen = { ...GA, selected_output: { generation_id: "a1", file_path: "second.png" } };
  expect(listReferenceTargets([chosen, { ...chosen, genId: "a2" }, GA, chosen])).toEqual([
    { generation_id: "a1", file_path: "second.png" }, { generation_id: "a2" }, { generation_id: "a1" },
    { generation_id: "a1", file_path: "second.png" },
  ]);
});

it("삭제 확정만 빼고 남은 한 장은 숨김과 대표를 무시한다 · 복원하면 손 순서와 눈 복귀", () => {
  const L = list("L", { listSplit: ["GA"], listHidden: ["a2"], listResultOrder: ["a3", "a2", "a1"] });
  const cards = byId([GA, L]);
  const li = collectListInputs("L", cards, [edge("GA", "L")]);
  const ids = (gone: string[]) => genIdsOf(listGenItems(li, cards, genData, id => gone.includes(id)));
  expect(ids(["a1"])).toEqual(["GA:a2"]);
  expect(ids(["a1", "a2"])).toEqual([]);
  expect(ids([])).toEqual(["GA:a1"]);
  expect(genIdsOf(listGenItems(li, cards, {}))).toEqual(["GA:a3", "GA:a1"]);
  expect(L.listHidden).toEqual(["a2"]);
  expect(genIdsOf(listGenItems(li, cards, { ...genData, a1: { deleted: true } }))).toEqual(["GA:a2"]);
});

it("결과 재정렬은 중첩 리스트가 채운 자리만 바꾼다 · 수동과 직접 연결, 이전 문서 보존", () => {
  const linked = (id: string) => ({ file_path: asset(id).file_path, type: "image", source_gen_id: id, from_card: true });
  const manual = { file_path: "m.png", type: "image" };
  const recv = { id: "R", kind: "generation", x: 600, y: 0, refs: [linked("a1"), manual, linked("b1"), linked("a2")] } as SceneCard;
  const cards = [GA, GB, list("L", { listSplit: ["GA"] }), list("O"), recv];
  const edges = [edge("GA", "L"), edge("L", "O"), edge("O", "R"), edge("GB", "R")];
  const edit = applyCanvasEdit({ cards, edges, groups: [] }, { type: "orderListResults", listId: "L", genCardId: "GA", orderedIds: ["a2", "a1"] }, genData)!;
  expect(edit.snapshot.cards.find(c => c.id === "R")!.refs!.map(r => r.source_gen_id)).toEqual(["a2", undefined, "b1", "a1"]);
  expect(recv.refs![0].source_gen_id).toBe("a1");
});
