// @vitest-environment jsdom
// 그리기 선택 도구(Jay 12-10 시안) — 끌어 고르기·눌러 고르기·옮기기·크기·되돌리기. 이미지·영상 수정과 코멘트 그림이 같은 훅을 쓴다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawDock, DrawSelectBox, DrawTextInput } from "../src/components/edit/drawing/DrawDock";
import { useDrawingInput, type DrawingInput } from "../src/components/edit/drawing/useDrawingInput";
import type { DrawItem, ShapeItem, TextItem } from "../src/components/edit/drawing/strokes";

let root: Root;
let container: HTMLDivElement;
let latest: DrawingInput;
// 캔버스 200×100 이 화면에서도 200×100 — 작업 px = 화면 px
function Harness() {
  const draw = useDrawingInput({ src: { w: 200, h: 100 }, active: true });
  latest = draw;
  return (
    <div className="partial-edit-stagebox">
      <canvas ref={(el) => { draw.annotRef.current = el; }} onPointerDown={draw.onPointerDown} onPointerMove={draw.onPointerMove}
        onPointerUp={draw.endStroke} onPointerCancel={draw.cancelStroke} onDoubleClick={draw.onDoubleClick} />
      <DrawSelectBox draw={draw} />
      <DrawDock draw={draw} />
    </div>
  );
}
const canvas = () => container.querySelector("canvas")!;
const fire = (type: string, x: number, y: number, init: MouseEventInit = {}) => act(() => {
  canvas().dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ...init }), { pointerId: 1 }));
});
function drag([x1, y1]: [number, number], [x2, y2]: [number, number], init: MouseEventInit = {}) {
  fire("pointerdown", x1, y1, init);
  fire("pointermove", x2, y2, init);
  fire("pointerup", x2, y2, init);
}
const click = (x: number, y: number, init: MouseEventInit = {}) => { fire("pointerdown", x, y, init); fire("pointerup", x, y, init); };
const rect = (x1: number, y1: number, x2: number, y2: number): ShapeItem =>
  ({ kind: "shape", shape: "rect", color: "#ef4444", size: 5, from: { x: x1, y: y1 }, to: { x: x2, y: y2 } });
const shape = (i: number) => latest.items[i] as ShapeItem;
const tag = () => container.querySelector(".pe-sel-tag")?.textContent;
const word = (text: string, x: number, y: number, color = "#3b82f6"): TextItem => ({ kind: "text", text, color, size: 20, at: { x, y } });
const eraser: DrawItem = { kind: "pen", erase: true, color: "#ffffff", size: 5, points: [{ x: 100, y: 50 }] };

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue(
    { left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
  Element.prototype.setPointerCapture = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("선택 단추가 캡슐 맨 앞에 있고, 끌어 고르면 상자·손잡이 8개·'N개 고름'이 뜬다", () => {
  expect(container.querySelector(".pe-dock button")!.getAttribute("aria-label")).toBe("선택");
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  act(() => (container.querySelector('.pe-dock button[aria-label="선택"]') as HTMLButtonElement).click());
  expect(latest.tool).toBe("select");
  drag([2, 2], [70, 70]); // 빈 곳에서 시작 → 첫 사각형에만 걸친다
  expect(latest.selected).toEqual([0]);
  expect(tag()).toBe("1개 고름");
  expect(container.querySelectorAll(".pe-sel-handle")).toHaveLength(8);
  click(190, 90); // 빈 곳을 누르면 풀린다
  expect(latest.selected).toEqual([]);
  expect(container.querySelector(".pe-selbox")).toBeNull();
});

it("눌러 고르고 Shift 로 더한다 — 지우개 획은 골라지지 않는다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60),
    { kind: "pen", erase: true, color: "#fff", size: 10, points: [{ x: 0, y: 85 }, { x: 199, y: 85 }] }]));
  act(() => latest.setTool("select"));
  click(140, 40);
  expect(latest.selected).toEqual([1]);
  click(40, 40, { shiftKey: true });
  expect(latest.selected).toEqual([1, 0]);
  expect(tag()).toBe("2개 고름");
  click(100, 85); // 지우개 획 위 = 빈 곳
  expect(latest.selected).toEqual([]);
  drag([1, 1], [199, 99]); // 전체를 끌어도 지우개 획은 빠진다
  expect(latest.selected).toEqual([0, 1]);
});

it("고른 것만 옮기고, 되돌리기·다시로 오간다 — 새로 그린 획 되돌리기도 그대로", () => {
  act(() => latest.setTool("shape"));
  drag([20, 20], [60, 60]); // 사각형 하나 그리기
  expect(latest.items).toHaveLength(1);
  act(() => latest.setItems([...latest.items, rect(120, 20, 160, 60)]));
  act(() => latest.setTool("select"));
  click(40, 40);
  drag([40, 40], [50, 45]);
  expect(shape(0).from).toEqual({ x: 30, y: 25 });
  expect(shape(0).to).toEqual({ x: 70, y: 65 });
  expect(shape(1).from).toEqual({ x: 120, y: 20 }); // 안 고른 것은 그대로
  act(() => latest.undoStroke());
  expect(shape(0).from).toEqual({ x: 20, y: 20 });
  expect(latest.items).toHaveLength(2);
  act(() => latest.redoStroke());
  expect(shape(0).from).toEqual({ x: 30, y: 25 });
  // 끌다 취소되면 바뀌지 않는다
  click(50, 45);
  fire("pointerdown", 50, 45);
  fire("pointermove", 90, 90);
  fire("pointercancel", 90, 90);
  expect(shape(0).from).toEqual({ x: 30, y: 25 });
});

it("그냥 끌면 가로·세로 따로, Shift 를 누르면 비율 그대로 — 모서리·변 모두(굵기는 그대로, Jay 12-10 A안)", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60)]));
  act(() => latest.setTool("select"));
  click(40, 40); // 상자 = 17.5~62.5(굵기 반만큼 바깥)
  drag([62.5, 62.5], [107.5, 62.5]); // 오른쪽 아래 모서리를 옆으로 — 가로만 2배
  expect(shape(0).from).toEqual({ x: 22.5, y: 20 });
  expect(shape(0).to).toEqual({ x: 102.5, y: 60 });
  expect(shape(0).size).toBe(5);
  act(() => latest.undoStroke());
  click(40, 40);
  drag([62.5, 62.5], [107.5, 62.5], { shiftKey: true }); // Shift + 모서리 — 세로도 2배
  expect(shape(0).from).toEqual({ x: 22.5, y: 22.5 });
  expect(shape(0).to).toEqual({ x: 102.5, y: 102.5 });
  act(() => latest.undoStroke());
  click(40, 40);
  drag([62.5, 40], [107.5, 40]); // 오른쪽 변 — 가로만
  expect(shape(0).from).toEqual({ x: 22.5, y: 20 });
  expect(shape(0).to).toEqual({ x: 102.5, y: 60 });
  act(() => latest.undoStroke());
  click(40, 40);
  drag([62.5, 40], [107.5, 40], { shiftKey: true }); // Shift + 변 — 세로도 2배(가운데 기준)
  expect(shape(0).from).toEqual({ x: 22.5, y: 0 });
  expect(shape(0).to).toEqual({ x: 102.5, y: 80 });
});

it("Alt 를 누르고 끌면 가운데가 붙박이 — 모서리는 사방·변은 양쪽, Shift 와 함께면 비율도 그대로 · Alt 키 하나만은 막는다(Jay 12-10)", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60)]));
  act(() => latest.setTool("select"));
  click(40, 40); // 상자 = 17.5~62.5, 가운데 40
  drag([62.5, 62.5], [107.5, 62.5], { altKey: true }); // 가운데에서 끈 자리까지 가로 3배·세로 1배
  expect(shape(0).from).toEqual({ x: -20, y: 20 });
  expect(shape(0).to).toEqual({ x: 100, y: 60 });
  act(() => latest.undoStroke());
  click(40, 40);
  drag([62.5, 62.5], [107.5, 62.5], { altKey: true, shiftKey: true }); // + Shift = 세로도 3배
  expect(shape(0).from).toEqual({ x: -20, y: -20 });
  expect(shape(0).to).toEqual({ x: 100, y: 100 });
  act(() => latest.undoStroke());
  click(40, 40);
  drag([62.5, 40], [85, 40], { altKey: true }); // 오른쪽 변 — 왼쪽 변도 같이 벌어진다
  expect(shape(0).from).toEqual({ x: 0, y: 20 });
  expect(shape(0).to).toEqual({ x: 80, y: 60 });
  const key = (type: string, k: string, init: KeyboardEventInit = {}) => {
    const ev = new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  expect(key("keyup", "Alt")).toBe(true);
  expect(key("keydown", "ArrowLeft", { altKey: true })).toBe(false); // Alt+다른 키는 그대로
  act(() => latest.setTool("pen"));
  expect(key("keyup", "Alt")).toBe(false); // 다른 도구에서는 막지 않는다
});

it("글자는 세로 배율만큼 커진다", () => {
  const text: TextItem = { kind: "text", text: "AB", color: "#ef4444", size: 10, at: { x: 20, y: 20 } };
  act(() => latest.setItems([text])); // 재기 없는 시험 환경 — 폭 = 글자 수 × 크기 = 20
  act(() => latest.setTool("select"));
  click(25, 25);
  drag([40, 30], [60, 40]);
  const out = latest.items[0] as TextItem;
  expect(out.at).toEqual({ x: 20, y: 20 });
  expect(out.size).toBe(20);
});

it("밖에서 장을 바꾸면(영상 프레임 이동) 고른 것과 되돌리기 기록을 비운다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  act(() => latest.setTool("select"));
  click(40, 40);
  drag([40, 40], [50, 50]);
  const other: DrawItem[] = [rect(10, 10, 30, 30)];
  act(() => latest.setItems(other));
  expect(latest.selected).toEqual([]);
  act(() => latest.undoStroke()); // 이 장의 마지막 획을 뺀다 — 앞 장의 옮기기 전 목록으로 돌아가지 않는다
  expect(latest.items).toEqual([]);
});

it("고른 것만 지우고(deleteSelected), 되돌리기 한 번에 돌아온다 — 다 지워도 되돌리기 단추는 켜져 있다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  act(() => latest.setTool("select"));
  let done = true;
  act(() => { done = latest.deleteSelected(); });
  expect(done).toBe(false); // 고른 것이 없으면 아무 일도 없다
  expect(latest.items).toHaveLength(2);
  click(40, 40);
  act(() => { done = latest.deleteSelected(); });
  expect(done).toBe(true);
  expect(latest.items).toEqual([rect(120, 20, 160, 60)]);
  expect(latest.selected).toEqual([]);
  drag([1, 1], [199, 99]);
  act(() => { latest.deleteSelected(); });
  expect(latest.items).toEqual([]);
  expect((container.querySelector('button[aria-label="되돌리기"]') as HTMLButtonElement).disabled).toBe(false);
  act(() => latest.undoStroke());
  expect(latest.items).toEqual([rect(120, 20, 160, 60)]);
  act(() => latest.undoStroke());
  expect(latest.items).toHaveLength(2);
  act(() => latest.redoStroke());
  expect(latest.items).toHaveLength(1);
});

it("Ctrl+C·V 복사 — 같은 장은 20px 씩 비켜 놓고, 장을 바꾸면 같은 자리 · 붙인 것이 골라지고 되돌리기 한 번에 빠진다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  act(() => latest.setTool("select"));
  let ok = true;
  act(() => { ok = latest.copySelected(); });
  expect(ok).toBe(false); // 고른 것이 없으면 이 창이 키를 받지 않는다
  act(() => { ok = latest.pasteClip(); });
  expect(ok).toBe(false); // 복사해 둔 것도 없다
  click(40, 40);
  act(() => { latest.copySelected(); });
  act(() => { latest.pasteClip(); });
  expect(latest.items).toHaveLength(3);
  expect(shape(2).from).toEqual({ x: 40, y: 40 });
  expect(shape(2).to).toEqual({ x: 80, y: 80 });
  expect(latest.selected).toEqual([2]); // 붙인 것이 골라진다
  act(() => { latest.pasteClip(); });
  expect(shape(3).from).toEqual({ x: 60, y: 60 }); // 한 번 더 = 더 비켜 놓는다
  act(() => latest.undoStroke());
  expect(latest.items).toHaveLength(3);
  // 다른 장(영상 다른 프레임)으로 가서 붙이면 같은 자리, 다른 도구여도 선택 도구로 바꿔 붙인다
  act(() => latest.setItems([]));
  act(() => latest.setTool("pen"));
  act(() => { latest.pasteClip(); });
  expect(latest.tool).toBe("select");
  expect(latest.items).toEqual([rect(20, 20, 60, 60)]);
  expect(latest.selected).toEqual([0]);
  expect(tag()).toBe("1개 고름");
});

it("Ctrl+X 잘라내기 — 지우고, 같은 장에 붙이면 원래 자리 · 되돌리기 한 번에 돌아온다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  act(() => latest.setTool("select"));
  let ok = true;
  act(() => { ok = latest.cutSelected(); });
  expect(ok).toBe(false); // 고른 것이 없으면 이 창이 키를 받지 않는다
  click(40, 40);
  act(() => { ok = latest.cutSelected(); });
  expect(ok).toBe(true);
  expect(latest.items).toEqual([rect(120, 20, 160, 60)]);
  act(() => latest.undoStroke());
  expect(latest.items).toHaveLength(2); // 잘라낸 것이 돌아온다
  act(() => latest.redoStroke());
  act(() => { latest.pasteClip(); });
  expect(latest.items).toEqual([rect(120, 20, 160, 60), rect(20, 20, 60, 60)]); // 비키지 않고 원래 자리
  act(() => { latest.pasteClip(); });
  expect(shape(2).from).toEqual({ x: 40, y: 40 }); // 그다음부터는 비켜 놓는다
});

it("다른 도구를 고르면 선택이 풀리고 상자가 사라진다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60)]));
  act(() => latest.setTool("select"));
  click(40, 40);
  expect(latest.selected).toEqual([0]);
  act(() => latest.setTool("pen"));
  expect(latest.selected).toEqual([]);
  expect(container.querySelector(".pe-selbox")).toBeNull();
});

// ── 8차 ①~⑨ 모음(Jay 12-10 "전부 ①~⑨") ──
it("① 회전 — 위 동그라미를 끌면 가운데 둘레로 돈다: 90° 는 사각형 그대로, 비스듬히는 같은 모양의 펜 선, Shift = 15° 씩 · 도는 동안 상자가 돌고 각도가 뜬다", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 50, 80, 70)]));
  click(50, 60); // 상자 (17.5,47.5)-(82.5,72.5) → 가운데 (50,60), 회전 손잡이는 위 22px = (50,25.5)
  expect(container.querySelector(".pe-sel-rot:not(.below)")).not.toBeNull();
  fire("pointerdown", 50, 25.5);
  fire("pointermove", 84.5, 60); // 위 → 오른쪽 = 90°
  expect(tag()).toBe("90°");
  expect((container.querySelector(".pe-selbox") as HTMLElement).style.transform).toContain("rotate(90");
  fire("pointerup", 84.5, 60);
  expect(shape(0).shape).toBe("rect");
  expect([shape(0).from.x, shape(0).from.y, shape(0).to.x, shape(0).to.y].map(Math.round)).toEqual([60, 30, 40, 90]);
  expect(tag()).toBe("1개 고름");
  expect((container.querySelector(".pe-selbox") as HTMLElement).style.transform).toBe("");
  // 이제 상자 (37.5,27.5)-(62.5,92.5), 손잡이 (50,5.5). 50° 쯤 끌어도 Shift 면 45° → 펜 선(닫힌 다섯 점)
  const a = (-90 + 50) * (Math.PI / 180);
  drag([50, 5.5], [50 + 30 * Math.cos(a), 60 + 30 * Math.sin(a)], { shiftKey: true });
  const pen = latest.items[0] as Extract<DrawItem, { kind: "pen" }>;
  expect(pen).toMatchObject({ kind: "pen", erase: false, color: "#ef4444", size: 5 });
  expect(pen.points).toHaveLength(5);
  expect(pen.points[0].x).toBeCloseTo(pen.points[4].x);
  // 사각형 모서리 (40,30) 이 45° 돈 자리 — 가운데 (50,60) 에서 (-10,-30) 을 시계 방향 45°
  expect(pen.points[0].x).toBeCloseTo(50 + (-10 + 30) * Math.SQRT1_2);
  expect(pen.points[0].y).toBeCloseTo(60 + (-10 - 30) * Math.SQRT1_2);
  act(() => latest.undoStroke()); // 되돌리기 한 번에 90° 사각형으로
  expect(shape(0).shape).toBe("rect");
});

it("① 회전 손잡이 — 위가 캔버스 밖이면 아래, 글자만 골라도 생긴다(글자도 기운다, 12-10)", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 5, 60, 25), word("가나", 120, 40)]));
  click(40, 15);
  expect(container.querySelector(".pe-sel-rot.below")).not.toBeNull();
  click(130, 50);
  expect(latest.selected).toEqual([1]);
  expect(container.querySelector(".pe-sel-rot")).not.toBeNull();
});

it("글자 기울이기 — 글자만 90° 돌리면 rot 90·축이 가운데 둘레로 돌고, 상자는 기운 글자를 감싼다 · 되돌리면 똑바로", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([word("가나", 120, 40)])); // 상자 (120,40) 40×20 → 가운데 (140,50), 손잡이 (140,18)
  click(130, 50);
  drag([140, 18], [172, 50]); // 위 → 오른쪽 = 90°
  const t = latest.items[0] as TextItem;
  expect(t.rot).toBeCloseTo(90);
  expect(t.at.x).toBeCloseTo(150);
  expect(t.at.y).toBeCloseTo(30);
  const box = container.querySelector(".pe-selbox") as HTMLElement; // 기운 상자 (130,30) 20×40 = 화면 % (65%,30%) 10%×40%
  expect(parseFloat(box.style.left)).toBeCloseTo(65);
  expect(parseFloat(box.style.top)).toBeCloseTo(30);
  expect(parseFloat(box.style.width)).toBeCloseTo(10);
  expect(parseFloat(box.style.height)).toBeCloseTo(40);
  act(() => latest.undoStroke());
  expect(latest.items[0]).toEqual(word("가나", 120, 40));
});

it("사각형과 글자를 같이 돌리면 글자도 같은 각도로 기운다 · 기운 글자를 고쳐 써도 각도가 남고 입력칸도 기운다", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 50, 80, 70), word("가", 40, 52)]));
  act(() => latest.setSelected([0, 1])); // 상자 (17.5,47.5)-(82.5,72.5) → 가운데 (50,60), 손잡이 (50,25.5)
  drag([50, 25.5], [84.5, 60]);
  expect(shape(0).shape).toBe("rect");
  const t = latest.items[1] as TextItem;
  expect(t.rot).toBeCloseTo(90);
  fire("dblclick", t.at.x - 10, t.at.y + 10); // 기운 글자 상자 안
  expect(latest.textDraft).toMatchObject({ index: 1, text: "가" });
  expect(latest.textDraft!.rot).toBeCloseTo(90);
  const inputBox = document.createElement("div");
  document.body.appendChild(inputBox);
  const inputRoot = createRoot(inputBox);
  act(() => inputRoot.render(<DrawTextInput draw={latest} />));
  const input = inputBox.querySelector("input")!;
  expect(input.style.transform).toBe("rotate(90deg)");
  expect(input.style.transformOrigin).toBe("0 0");
  act(() => inputRoot.unmount());
  inputBox.remove();
  act(() => latest.setTextDraft({ ...latest.textDraft!, text: "가방" }));
  act(() => latest.commitText());
  expect(latest.items[1]).toMatchObject({ kind: "text", text: "가방" });
  expect((latest.items[1] as TextItem).rot).toBeCloseTo(90);
});

it("② 고른 것의 색·굵기 바꾸기 — 고른 그림에만, 글자는 굵기의 1.5배 · 이어서 바꾸면 되돌리기 한 단계 · 고른 게 없으면 그림은 그대로", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60), word("가", 80, 70, "#ef4444")]));
  act(() => latest.setSelected([0, 2]));
  act(() => latest.setColor("#3b82f6"));
  expect([shape(0).color, shape(1).color, (latest.items[2] as TextItem).color]).toEqual(["#3b82f6", "#ef4444", "#3b82f6"]);
  act(() => latest.setBrushSize(20));
  act(() => latest.setBrushSize((s) => s + 10)); // [ ] 키처럼 함수로 — 지금 굵기에서 잰다
  expect([shape(0).size, shape(1).size, (latest.items[2] as TextItem).size]).toEqual([30, 5, 45]);
  act(() => latest.undoStroke()); // 굵기 두 번 = 한 단계
  expect([shape(0).size, shape(0).color]).toEqual([5, "#3b82f6"]);
  act(() => latest.undoStroke());
  expect(shape(0).color).toBe("#ef4444");
  act(() => latest.setColor("#111111")); // 되돌리면 선택이 풀린다 — 색만 바뀌고 그림은 그대로
  expect(shape(0).color).toBe("#ef4444");
  expect(latest.color).toBe("#111111");
});

it("④ 모두 고르기 — 선택 도구로 바꾸고 지우개 획만 빼고 전부 · 그린 것이 없으면 false(키를 흘린다)", () => {
  let r = true;
  act(() => { r = latest.selectAll(); });
  expect(r).toBe(false);
  expect(latest.tool).toBe("pen");
  act(() => latest.setItems([rect(20, 20, 60, 60), eraser, rect(120, 20, 160, 60)]));
  act(() => { r = latest.selectAll(); });
  expect(r).toBe(true);
  expect(latest.tool).toBe("select");
  expect(latest.selected).toEqual([0, 2]);
  expect(tag()).toBe("2개 고름");
});

it("⑤ 글자를 두 번 누르면 그 자리에서 고쳐 쓴다 — 원래 색·크기, 비우면 지운다 · 되돌리기 한 단계 · 글자가 아니면 아무 일 없다", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), word("수염", 100, 40)]));
  act(() => latest.setTool("select"));
  fire("dblclick", 110, 50);
  expect(latest.textDraft).toMatchObject({ index: 1, text: "수염", color: "#3b82f6", size: 20, left: 100, top: 40 });
  act(() => latest.setTextDraft({ ...latest.textDraft!, text: "수염 갈색" }));
  act(() => latest.commitText());
  expect(latest.items).toHaveLength(2);
  expect(latest.items[1]).toEqual(word("수염 갈색", 100, 40));
  act(() => latest.undoStroke());
  expect((latest.items[1] as TextItem).text).toBe("수염");
  fire("dblclick", 110, 50);
  act(() => latest.setTextDraft({ ...latest.textDraft!, text: "  " }));
  act(() => latest.commitText());
  expect(latest.items).toEqual([rect(20, 20, 60, 60)]);
  fire("dblclick", 40, 40);
  expect(latest.textDraft).toBeNull();
});

it("⑥ 화살표로 고른 것 옮기기 — 1px·Shift 10px, 이어서 누르면 되돌리기 한 단계 · 고른 게 없거나 화살표가 아니면 false", () => {
  act(() => latest.setItems([rect(20, 20, 60, 60), rect(120, 20, 160, 60)]));
  let r = true;
  act(() => { r = latest.nudgeSelected("ArrowRight"); });
  expect(r).toBe(false);
  act(() => latest.setTool("select"));
  act(() => latest.setSelected([0]));
  act(() => { latest.nudgeSelected("ArrowRight"); });
  act(() => { latest.nudgeSelected("ArrowDown", true); });
  expect(shape(0).from).toEqual({ x: 21, y: 30 });
  expect(shape(1).from).toEqual({ x: 120, y: 20 });
  act(() => { r = latest.nudgeSelected("a"); });
  expect(r).toBe(false);
  act(() => latest.undoStroke());
  expect(shape(0).from).toEqual({ x: 20, y: 20 });
});

it("⑦ Alt 를 누르고 옮기면 복제(원래 것은 그대로, 복사본이 골라짐) · ⑧ Shift 를 누르고 옮기면 한 축으로만", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 20, 60, 60)]));
  click(40, 40);
  drag([40, 40], [70, 50], { altKey: true });
  expect(latest.items).toEqual([rect(20, 20, 60, 60), rect(50, 30, 90, 70)]);
  expect(latest.selected).toEqual([1]);
  act(() => latest.undoStroke());
  expect(latest.items).toHaveLength(1);
  click(40, 40);
  drag([40, 40], [70, 45], { shiftKey: true });
  expect(shape(0).from).toEqual({ x: 50, y: 20 }); // 많이 움직인 가로로만
});

it("⑨ 고르지 않은 그림에 마우스를 올리면 옅은 테두리 — 빈 곳·고른 그림엔 없다", () => {
  act(() => latest.setTool("select"));
  act(() => latest.setItems([rect(20, 20, 60, 60)]));
  fire("pointermove", 40, 40);
  expect(container.querySelector(".pe-hoverbox")).not.toBeNull();
  fire("pointermove", 150, 80);
  expect(container.querySelector(".pe-hoverbox")).toBeNull();
  fire("pointermove", 40, 40);
  click(40, 40);
  fire("pointermove", 41, 40);
  expect(container.querySelector(".pe-hoverbox")).toBeNull();
});
