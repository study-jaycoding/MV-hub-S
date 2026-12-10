// @vitest-environment jsdom
// 캔버스 리스트 줄 앞 ▶ 묶음 / ▼ 개별(Jay 2026-12-10, docs/status/캔버스_리스트_개별결과_2026-12-10.md)
//  · ▶ 묶음 = 지금처럼 생성 카드의 대표 결과 하나만 넘긴다 · ▼ 개별 = 결과마다(휴지통 결과는 뺀다)
//  · 다음 노드(레퍼런스·@·Comfy 입력·View 재생)가 같은 목록(listGenItems)을 받는다 · 중첩 리스트는 아래 리스트에서 고른 것을 따른다
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListCard } from "../src/components/scene/cards/ListCard";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import { buildBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { comfySceneFingerprints, gatherComfyMedia } from "../src/lib/sceneComfyInputs";
import { collectListInputs, collectViewGenItems, listGenItems } from "../src/lib/sceneEdges";
import { copySceneSelection, pasteSceneClipboard } from "../src/lib/sceneInteractions";
import { parseSceneImport, SCENE_EXPORT_FORMAT, type Scene, type SceneCard, type SceneEdge } from "../src/lib/scenes";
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
  it("묶음은 대표 하나, 개별은 결과마다(휴지통 결과는 뺀다)", () => {
    const edges = [edge("GA", "L", 0), edge("GB", "L", 1)];
    const plain = byId([GA, GB, list("L")]);
    expect(genIdsOf(listGenItems(collectListInputs("L", plain, edges), plain, genData))).toEqual(["GA:a1", "GB:b1"]);
    const split = byId([GA, GB, list("L", { listSplit: ["GA"] })]);
    expect(genIdsOf(listGenItems(collectListInputs("L", split, edges), split, genData))).toEqual(["GA:a1", "GA:a2", "GB:b1"]);
  });

  it("중첩 리스트(L1 → L2)는 L1 에서 고른 펼침을 따른다 · L2 의 listSplit 에 L1 의 카드를 넣어도 무시", () => {
    const edges = [edge("GA", "L1"), edge("L1", "L2")];
    const cards = byId([GA, list("L1", { listSplit: ["GA"] }), list("L2")]);
    expect(collectListInputs("L2", cards, edges).splitGenIds).toEqual(["GA"]);
    const outer = byId([GA, list("L1"), list("L2", { listSplit: ["GA"] })]);
    expect(collectListInputs("L2", outer, edges).splitGenIds).toBeUndefined();
  });

  it("고른 것이 없으면 ListInputs 모양이 전과 같다(splitGenIds 없음)", () => {
    const cards = byId([GA, list("L")]);
    expect(collectListInputs("L", cards, [edge("GA", "L")])).not.toHaveProperty("splitGenIds");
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
  const draw = (L: SceneCard, toggle = vi.fn(), read = false) => {
    const common = { card: L, cardsById: byId([GA, GB, L]), resolvedEdges: [edge("GA", "L", 0), edge("GB", "L", 1)], genData, disabledIds: new Set<string>(),
      missingIds: new Set<string>(), cardWidth: 240, workspaceId: "ws", getNodePreview: () => noop };
    act(() => root.render(read ? <ListCard mode="read" {...common} /> : (
      <ListCard {...common} rowSel={{ listId: "", cids: new Set() }} reorderFrom={null} toggleRowSel={noop} startReorder={noop} setCardMenu={noop}
        addListAsReference={noop} toggleListSplit={toggle} onOutPortDown={noop} onResizeDown={noop} />
    )));
    return toggle;
  };
  const arrows = () => [...host.querySelectorAll<HTMLElement>(".scene-listrow-split")];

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

  it("읽기 형태(GPU 덧판)는 화살표를 보여 주지만 누를 수 없다", () => {
    const toggle = draw(list("L", { listSplit: ["GA"] }), vi.fn(), true);
    expect(host.querySelectorAll(".scene-listrow-sub").length).toBe(2);
    act(() => arrows()[0].click());
    expect(toggle).not.toHaveBeenCalled();
  });
});
