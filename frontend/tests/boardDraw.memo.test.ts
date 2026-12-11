// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_KINDS, boardHasReadBody, boardItemSources, buildBoardItem, drawBoardItem, type BoardBuildContext } from "../src/lib/boardCanvasDraw";
import { boardMeasureSignature } from "../src/lib/boardDraw/registry";
import { createGpuMeasureItem, gpuMeasureSignature, type GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";
import { buildGpuScene, type GpuSceneInput } from "../src/features/canvas/gpu/gpuScene";
import { MEMO_COLORS } from "../src/lib/sceneMemo";
import { inkOn } from "../src/components/scene/sceneColors";
import type { SceneCard } from "../src/lib/scenes";
import { recorder } from "./boardDrawFixture";

const card: SceneCard = { id: "m", kind: "memo", x: 40, y: 60, w: 176, h: 176, text: "한 줄\n다음 줄", author: "작성자", bg: "#86efac" };
const box = { id: card.id, x: 0, y: 0, w: 176, h: 176 };
const context = {} as BoardBuildContext;

it("메모 그림자와 선택 외곽선은 상자 밖에 굽고 선택 때 몸통은 다시 굽지 않는다", () => {
  const model = buildGpuScene(input()), plain = buildGpuScene({ ...input(), selected: new Set() });
  expect(model.cards[0]).toMatchObject({ x: card.x, y: card.y, w: 176, h: 176 });
  expect(model.requests[0].key).toBe(plain.requests[0].key);
  const shadow = model.requests.find(r => r.id === "bleed:m")!, unselected = plain.requests.find(r => r.id === "bleed:m")!;
  expect(shadow.key).not.toBe(unselected.key);
  const paint = recorder(); shadow.draw(paint.g as CanvasRenderingContext2D, () => null);
  expect(paint.calls).toContainEqual(["shadowBlur", 12]);
  expect(paint.calls).toContainEqual(["shadowOffsetY", 4]);
  expect(paint.calls).toContainEqual(["roundRect", 17, 17, 178, 178, 5]);
  const rest = recorder(); unselected.draw(rest.g as CanvasRenderingContext2D, () => null);
  expect(rest.calls.some(c => c[0] === "stroke")).toBe(false);
});
const input = (c = card, ctx = context): GpuSceneInput => ({
  cards: [{ card: c, w: 176, h: 176 }], build: ctx,
  boardDraw: { kinds: BOARD_KINDS, build: buildBoardItem, sources: boardItemSources, draw: drawBoardItem },
  selected: new Set([c.id]), glow: new Set(), offServer: new Set(), listKind: () => null,
  lines: [], dots: [], groups: [], variantCount: () => 0, folderChip: () => undefined, refTypeLabel: () => "", linkedPorts: () => "",
});
function paint(c = card, ctx = context) {
  const calls: Array<[string, ...unknown[]]> = [];
  const state: Record<string, unknown> = {};
  const g = new Proxy(state, {
    get: (target, name: string) => name === "measureText" ? (text: string) => ({ width: Array.from(text).length * 10 })
      : target[name] ?? ((...args: unknown[]) => calls.push([name, ...args])),
    set: (target, name: string, value) => { target[name] = value; calls.push([name, value]); return true; },
  });
  drawBoardItem(g as never, buildBoardItem(c, box, ctx)!, () => null);
  return calls;
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("메모는 배경·글·작성자·잠금을 그리고 포트·이름표·기본 테두리는 만들지 않는다", () => {
  const calls = paint({ ...card, locked: true, color: "#123456", bold: true });
  expect(calls).toContainEqual(["roundRect", 0, 0, 176, 176, 4]);
  expect(calls).toContainEqual(["fillStyle", "#86efac"]);
  expect(calls).toContainEqual(["fillStyle", "#123456"]);
  expect(calls).toContainEqual(["font", expect.stringContaining("700 16px")]);
  expect(calls.filter(([name]) => name === "fillText").map(call => call[1])).toEqual(["한 줄", "다음 줄", "작성자"]);
  expect(calls).toContainEqual(["roundRect", 5, 10, 14, 11, 2]);
  expect(calls).toContainEqual(["globalAlpha", 0.6]);
  expect(paint().some(([name]) => name === "stroke")).toBe(false);
  expect(paint({ ...card, hideAuthor: true }).filter(([name]) => name === "fillText")).toHaveLength(2);
  expect(paint({ ...card, author: undefined })).toContainEqual(["fillText", "사용자", 11, 166]);
  // normalizeMemoCard가 허용하는 모든 바탕에서 DOM inkOn과 같은 기본 글씨색.
  for (const color of MEMO_COLORS) expect(inkOn(color)).toBe("#131416");
  const model = buildGpuScene(input());
  expect(model.undrawable).toEqual([]);
  expect(model.cards[0]).toMatchObject({ radius: 4, borderWidth: 0, hitShape: { kind: "rect" } });
  expect(model.rects).toEqual([]);
  expect(model.quads).toEqual([{ id: "bleed:m", x: 22, y: 42, w: 212, h: 216, owner: "m", under: true }]);
  expect(model.requests).toHaveLength(2); expect(boardHasReadBody("memo")).toBe(false);
});

it("긴 작성자는 말줄임하고 본문은 측정한 줄·기준선 그대로 그린다", () => {
  const measurement = { w: 176, h: 210, extra: { memo: { runs: [{ text: "한 줄", x: 55, y: 28 }, { text: "다음 줄", x: 30, y: 50 }], authorY: 164 } } };
  const calls = paint({ ...card, author: "아주 긴 작성자 이름입니다 그리고 더 깁니다" }, { ...context, measurement: () => measurement });
  expect(calls).toContainEqual(["fillText", "한 줄", 55, 28]);
  expect(calls).toContainEqual(["fillText", "다음 줄", 30, 50]);
  expect(calls).toContainEqual(["fillText", expect.stringMatching(/…$/), 11, 164]);
  expect(calls).toContainEqual(["rect", 11, 156, 141, 12]);
});

it("모습 열쇠는 표시값·측정값에 바뀌고 위치·id·그룹 잠금에는 안 바뀐다", () => {
  const key = (c = card, ctx = context) => buildGpuScene(input(c, ctx)).requests[0].key;
  expect(key({ ...card, id: "copy", x: 900, y: 200 })).toBe(key());
  for (const patch of [{ text: "수정" }, { bg: "#fde68a" }, { color: "#123456" }, { fontSize: 20 }, { fontFamily: "serif" },
    { bold: true }, { align: "right" }, { author: "다른 작성자" }, { hideAuthor: true }, { locked: true }] as Partial<SceneCard>[]) {
    expect(key({ ...card, ...patch })).not.toBe(key());
  }
  const measured = { w: 176, h: 220, extra: { memo: { runs: [{ text: "한 줄", x: 11, y: 26 }] } } };
  expect(key(card, { ...context, measurement: () => measured })).not.toBe(key());
  expect(key(card, { ...context, measurement: () => ({ ...measured, id: "other", sig: "other" }) })).toBe(key(card, { ...context, measurement: () => measured }));
  const grouped = buildGpuScene({ ...input(), groups: [{ id: "g", x: 0, y: 0, w: 400, h: 400, name: "잠긴 그룹", count: 1, color: null, collapsed: false, locked: true, selected: false }] });
  expect(grouped.requests.find(request => request.id === card.id)?.key).toBe(key());
});

it("측정 부품은 실제 메모의 글 층·최소 높이를 쓰며 편집 입력이나 저장 콜백이 없다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ctx: GpuMeasureContext = { build: context, widthOf: () => 176, legacySig: () => "", kindSig: c => boardMeasureSignature(c, context), legacyNode: () => null };
  const request = createGpuMeasureItem(card, ctx)!;
  expect(request).toMatchObject({ className: "scene-card-memo", width: 176, style: { minHeight: 176 } });
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    act(() => root.render(createElement("div", { className: request.className, style: request.style }, request.node)));
    expect(host.querySelector(".scene-memonode-text")?.textContent).toBe(card.text + "\u200b");
    expect(host.querySelector(".scene-memonode-author")?.textContent).toBe("작성자");
    expect(host.querySelector("textarea, .scene-resize")).toBeNull();
    expect(gpuMeasureSignature({ ...card, x: 900, locked: true }, ctx)).toBe(request.sig);
    for (const patch of [{ text: "긴 글" }, { w: 200 }, { h: 300 }, { author: "새 이름" }, { hideAuthor: true }, { align: "justify" }, { fontSize: 20 }]) {
      expect(gpuMeasureSignature({ ...card, ...patch } as SceneCard, ctx)).not.toBe(request.sig);
    }
  } finally { act(() => root.unmount()); host.remove(); }
});

it.each(["left", "center", "right", "justify"])("%s 정렬의 DOM 줄·탭·기준선을 읽어 위치만 옮긴 측정에서도 같은 결과를 낸다", align => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ctx: GpuMeasureContext = { build: context, widthOf: () => 176, legacySig: () => "", kindSig: c => boardMeasureSignature(c, context), legacyNode: () => null };
  const request = createGpuMeasureItem({ ...card, text: "AB C\nD\t한글", align: align as SceneCard["align"] }, ctx)!;
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  let originX = -100000;
  const rect = (x: number, y: number, width = 10) => ({ left: originX + x, top: y, right: originX + x + width, bottom: y + 20, x: originX + x, y, width, height: 20, toJSON() {} });
  try {
    act(() => root.render(createElement("div", { className: request.className }, request.node)));
    const el = host.firstElementChild as HTMLDivElement;
    const body = el.querySelector<HTMLElement>(".scene-memonode-text")!;
    body.style.textAlign = align;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === el) return rect(0, 0, 176);
      return rect(0, this.parentElement?.classList.contains("scene-memonode-author") ? 166 : 49, 0);
    });
    const positions = [[11, 10], [21, 10], [31, 10], [80, 10], [90, 10], [11, 32], [21, 32], [90, 32], [110, 32], [120, 32]];
    const original = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: function (this: Range) {
      const [x, y] = positions[this.startOffset]; return rect(x, y);
    } });
    try {
      const measured = request.readExtra!(el);
      const runs = align === "justify"
        ? [{ text: "AB", x: 11, y: 27 }, { text: "C", x: 80, y: 27 }, { text: "D", x: 11, y: 49 }, { text: "한", x: 90, y: 49 }, { text: "글", x: 110, y: 49 }]
        : [{ text: "AB C", x: 11, y: 27 }, { text: "D", x: 11, y: 49 }, { text: "한글", x: 90, y: 49 }];
      expect(measured).toEqual({ memo: { runs, authorY: 166 } });
      originX = 200;
      expect(request.readExtra!(el)).toEqual(measured);
      expect(body.textContent).toBe("AB C\nD\t한글\u200b");
      expect(body.childNodes).toHaveLength(1); // 기준선 표시는 측정 뒤 남기지 않는다.
      const calls = paint(card, { ...context, measurement: () => ({ w: 176, h: 176, extra: measured }) });
      for (const run of runs) expect(calls).toContainEqual(["fillText", run.text, run.x, run.y]);
    } finally {
      if (original) Object.defineProperty(Range.prototype, "getBoundingClientRect", original);
      else delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
    }
  } finally { act(() => root.unmount()); host.remove(); }
});

it("작성자 말줄임은 조합 이모지 중간을 자르지 않는다", () => {
  const calls = paint({ ...card, author: "가족 👨‍👩‍👧‍👦 가족 👨‍👩‍👧‍👦 가족" });
  expect(calls.filter(([name]) => name === "fillText").at(-1)?.[1]).toBe("가족 👨‍👩‍👧‍👦 가족…");
});
