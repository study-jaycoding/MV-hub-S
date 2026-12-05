// @vitest-environment jsdom
// 캔버스 Render — 리스트처럼 두 번 눌러 펼쳐야 순서를 바꾼다(Jay 2026-12-03 시안 A).
//  · 접힌 노드: 끌기 손잡이 없음 · 줄과 Render 막대는 카드에.
//  · 펼침: 떠 있는 칸(.scene-listfloat)에 줄·손잡이(startReorder 세로) · Render 막대도 칸 안 · 카드에 펼침 표식.
//  · 접기: 바깥 누름·Esc(같은 Esc 는 '처리됨') · 칸 안·막대 누름은 그대로.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RenderCard } from "../src/components/scene/cards/RenderCard";
import { isKeyHandled } from "../src/lib/keyHandled";
import type { SceneCard, SceneEdge } from "../src/lib/scenes";
import type { Generation } from "../src/types";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const noop = () => {};
const cards: SceneCard[] = [
  { id: "render", kind: "render", x: 0, y: 0 },
  { id: "g1", kind: "generation", x: 0, y: 0, genId: "gen1" },
  { id: "g2", kind: "generation", x: 0, y: 10, genId: "gen2" },
];
const edges: SceneEdge[] = ["g1", "g2"].map((from) => ({ id: `e-${from}`, from, to: "render" }));
const genData = {
  gen1: { id: "gen1", assets: [{ type: "image", file_path: "/media/1.png" }] },
  gen2: { id: "gen2", assets: [{ type: "image", file_path: "/media/2.png" }] },
} as unknown as Record<string, Generation>;

function draw(o: { expanded: boolean; startReorder?: () => void; onCollapse?: () => void }) {
  act(() => root.render(
    <div className="scene-card scene-card-render">
      <RenderCard card={cards[0]} sel cardsById={new Map(cards.map((c) => [c.id, c]))} resolvedEdges={edges} genData={genData}
        disabledIds={new Set()} missingIds={new Set()} rowSel={{ listId: "", cids: new Set() }} reorderFrom={null} showRenderBar
        toggleRowSel={noop} toggleRenderCheck={noop} startReorder={o.startReorder ?? noop} getNodePreview={() => noop} setCardMenu={noop}
        setCardBatch={noop} orchestrateRender={async () => {}} onOutPortDown={noop} onResizeDown={noop}
        expanded={o.expanded} onCollapse={o.onCollapse} />
    </div>,
  ));
}
const card = () => host.querySelector<HTMLElement>(".scene-card")!;
const float = () => host.querySelector<HTMLElement>(".scene-listfloat");
const press = (el: EventTarget) => act(() => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })); });
const esc = () => {
  const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { window.dispatchEvent(ev); });
  return ev;
};

it("접힌 노드 — 줄·막대는 카드에, 끌기 손잡이 없음", () => {
  draw({ expanded: false });
  expect(float()).toBeNull();
  expect(card().querySelectorAll(":scope > .scene-card-inner [data-reid]")).toHaveLength(2);
  expect(card().querySelector(".scene-listrow-grip")).toBeNull();
  expect(card().querySelector(":scope > .scene-cardgen-bar")).not.toBeNull();
  expect(card().hasAttribute("data-list-expanded")).toBe(false);
});

it("펼침 — 떠 있는 칸에 줄·손잡이·Render 막대, 카드에 펼침 표식 · 접으면 원래대로", () => {
  const startReorder = vi.fn();
  draw({ expanded: true, startReorder });
  expect(float()!.querySelectorAll("[data-reid]")).toHaveLength(2);
  expect(card().querySelectorAll(":scope > .scene-card-inner [data-reid]")).toHaveLength(0); // 줄은 한 곳에만(끌기가 줄 자리를 잰다)
  expect(float()!.querySelectorAll(".scene-listrow-grip")).toHaveLength(2);
  expect(float()!.querySelector(".scene-cardgen-bar")).not.toBeNull();
  expect(card().querySelector(":scope > .scene-cardgen-bar")).toBeNull();
  expect(card().hasAttribute("data-list-expanded")).toBe(true);
  expect(card().hasAttribute("data-pop-open")).toBe(true);
  press(float()!.querySelectorAll(".scene-listrow-grip")[1]);
  expect(startReorder).toHaveBeenCalledTimes(1);
  expect(startReorder.mock.calls[0].slice(1)).toEqual(["render", "g2", "v"]);
  draw({ expanded: false });
  expect(float()).toBeNull();
  expect(card().hasAttribute("data-list-expanded")).toBe(false);
  expect(card().hasAttribute("data-pop-open")).toBe(false);
});

it("접기 — 바깥 누름·Esc 로 접히고(Esc 는 처리됨 표시), 칸 안·막대 누름은 그대로", () => {
  const onCollapse = vi.fn();
  draw({ expanded: true, onCollapse });
  press(float()!.querySelector(".scene-listrow")!);
  press(float()!.querySelector(".scene-cardgen-go")!);
  expect(onCollapse).not.toHaveBeenCalled();
  press(document.body);
  expect(onCollapse).toHaveBeenCalledTimes(1);
  const ev = esc();
  expect(onCollapse).toHaveBeenCalledTimes(2);
  expect(isKeyHandled(ev)).toBe(true);
});
