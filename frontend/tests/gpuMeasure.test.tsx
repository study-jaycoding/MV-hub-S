// @vitest-environment jsdom
// GPU 보기 모드의 숨은 측정 칸(features/canvas/gpu/GpuMeasure) — 프레임마다 최대 4장을 화면 밖에 붙여 크기를 재고, 결과를 모아(묶음 8개마다·다 재면)
//  씬 id 와 함께 넘긴다(docs/status/캔버스_GPU판설계_2026-11-11.md 계약 size). jsdom 은 배치를 안 하므로 크기는 data-* 로 흉내 낸다.
//  프레임은 손으로 돌린다(requestAnimationFrame 을 대기열로 바꿈).
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GpuMeasure, GPU_MEASURE_BATCH, type GpuMeasureItem, type GpuMeasureResult } from "../src/features/canvas/gpu/GpuMeasure";
import { tableMeasure } from "../src/features/canvas/gpu/tableMeasure";
import type { GpuMeasureContext } from "../src/features/canvas/gpu/gpuMeasureRegistry";

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let nextFrame = 1;
const runFrame = () => act(() => {
  const due = [...frames.values()];
  frames.clear();
  for (const cb of due) cb(performance.now());
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(nextFrame, cb); return nextFrame++; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // 측정 칸 안 카드 = 속(data-h·data-w)의 크기
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return Number((this as HTMLElement).querySelector("[data-h]")?.getAttribute("data-h") ?? 0); } });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return Number((this as HTMLElement).querySelector("[data-w]")?.getAttribute("data-w") ?? 0); } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
});

it.each([false, true])("30×20 표는 한 행의 DOM을 재사용하고 Range 읽기를 나누며 같은 지문을 다시 재지 않는다(unified=%s)", unified => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.matches(".scene-table-row") ? 40 : 0;
    return { x: 0, y: 0, left: 0, top: 0, width: 2000, height, right: 2000, bottom: height, toJSON() {} };
  });
  const read = vi.fn(() => { clock += .5; return [{ left: 8, top: 6, width: 30, height: 18 }]; });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: read });
  const card = { id: "large", kind: "table" as const, x: 0, y: 0,
    table: { cols: Array(20).fill(100), rows: Array(30).fill(36), cells: Array.from({ length: 30 }, () => Array(20).fill("word")) } };
  const request = { ...tableMeasure.create(card, {} as GpuMeasureContext), id: "large", sig: "same" };
  const onMeasured = vi.fn();
  try {
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified={unified} sceneId="s" items={[request]} onMeasured={onMeasured} />));
    const cell = host.querySelector(".scene-table-cell");
    let largestRead = 0, ticks = 0;
    while (!onMeasured.mock.calls.length && ticks++ < 200) {
      expect(host.querySelectorAll(".scene-table-cell")).toHaveLength(20);
      expect(host.querySelector(".scene-table-cell")).toBe(cell);
      const before = read.mock.calls.length;
      runFrame(); largestRead = Math.max(largestRead, read.mock.calls.length - before);
      if (ticks === 4) act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified={unified} sceneId="s" items={[{ ...request }]} onMeasured={onMeasured} />));
    }
    expect(ticks).toBeGreaterThan(30);
    expect(largestRead).toBeLessThanOrEqual(8); // 한 Range 0.5ms 모의 비용, 4ms마다 양보
    expect(read).toHaveBeenCalledTimes(600);
    expect(onMeasured).toHaveBeenCalledTimes(1);
    const result = onMeasured.mock.calls[0][1][0];
    expect(result).toMatchObject({ w: 2000, h: 1200, extra: { rowHeights: Array(30).fill(40) } });
    expect(result.extra.textRuns).toHaveLength(600);
    expect(result.extra.textRuns.at(-1)).toMatchObject({ row: 29, col: 19, y: 1166 });
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified={unified} sceneId="s" items={[{ ...request }]} onMeasured={onMeasured} />));
    runFrame(); expect(read).toHaveBeenCalledTimes(600);
  } finally { delete (Range.prototype as unknown as Record<string, unknown>).getClientRects; }
});

const item = (id: string, h: number, w = 260): GpuMeasureItem => ({ id, sig: "s-" + id, className: "scene-card-ref", width: 260, node: <div data-h={h} data-w={w} /> });
const shown = () => [...host.querySelectorAll(".scene-gpu-measure > .scene-card [data-h]")].map((el) => el.getAttribute("data-h"));

it("U11 unified measures many cards within a 4ms frame budget with the same results as four-card batches", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const items = Array.from({ length: 400 }, (_, i) => ({ ...item("b" + i, i % 13, 100 + i), readExtra: () => { clock += .5; return { rowHeights: [i] }; } }));
  const legacy = vi.fn();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="old" items={items} onMeasured={legacy} />));
  for (let i = 0; i < 100; i++) runFrame();
  const expected = legacy.mock.calls.flatMap(call => call[1]);
  expect(expected).toHaveLength(400);
  act(() => root.unmount()); root = createRoot(host);
  const onMeasured = vi.fn();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="new" items={items} onMeasured={onMeasured} />));
  let ticks = 0;
  while (!onMeasured.mock.calls.some(call => call[2] === true) && ticks++ < 100) {
    const start = clock; runFrame(); expect(clock - start).toBeLessThanOrEqual(4);
    expect(host.querySelectorAll(".scene-gpu-measure > .scene-card").length).toBeLessThanOrEqual(1);
  }
  expect(ticks).toBeLessThan(60);
  expect(onMeasured.mock.calls.flatMap(call => call[1])).toEqual(expected);
  expect(onMeasured.mock.calls.filter(call => call[2] === true)).toHaveLength(1);
});

it("U11b shares a frame budget across 120 tables / 540 rows and normal cards with legacy-equivalent measurements", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    clock += .05;
    const height = this.matches(".scene-table-row") ? 43 : 0;
    return { x: 0, y: 0, left: 0, top: 0, width: 800, height, right: 800, bottom: height, toJSON() {} };
  });
  const read = vi.fn(() => { clock += .05; return [{ left: 8, top: 6, width: 30, height: 18 }]; });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: read });
  const tables = Array.from({ length: 120 }, (_, i) => {
    const rows = 3 + i % 4, cols = [3, 4, 6, 8][i % 4];
    const card = { id: "t" + i, kind: "table" as const, x: 0, y: 0,
      table: { cols: Array(cols).fill(100), rows: Array.from({ length: rows }, (_, r) => 36 + r * 4),
        cells: Array.from({ length: rows }, () => Array(cols).fill("word")) } };
    return { ...tableMeasure.create(card, {} as GpuMeasureContext), id: card.id, sig: "same" };
  });
  const items = [...tables, ...Array.from({ length: 1880 }, (_, i) => ({ ...item("n" + i, i % 13), readExtra: () => { clock += .05; return {}; } }))];
  const measure = (unified: boolean) => {
    const output = vi.fn();
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified={unified} sceneId="s" items={items} onMeasured={output} />));
    let ticks = 0;
    while (output.mock.calls.flatMap(call => call[1]).length < 2000 && ticks++ < 2000) {
      const before = clock; runFrame();
      if (unified) expect(clock - before).toBeLessThanOrEqual(4.2); // one atomic row layout/read may cross the deadline
      expect(host.querySelectorAll(".scene-table-row").length).toBeLessThanOrEqual(1);
    }
    const results = output.mock.calls.flatMap(call => call[1]);
    expect(results).toHaveLength(2000);
    act(() => root.unmount()); root = createRoot(host);
    return { ticks, results };
  };
  try {
    const legacy = measure(false), unified = measure(true);
    expect(unified.results).toEqual(legacy.results);
    expect(legacy.ticks).toBeGreaterThan(1000);
    expect(unified.ticks).toBeLessThan(100);
  } finally { delete (Range.prototype as unknown as Record<string, unknown>).getClientRects; }
});

it("U11b wrapped text keeps the legacy runs and cancels a partially measured table on scene change", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.matches(".scene-table-row") ? 70 : 0;
    return { x: 4, y: 3, left: 4, top: 3, width: 100, height, right: 104, bottom: 3 + height, toJSON() {} };
  });
  const read = vi.fn(function (this: Range) {
    clock += .25;
    const rect = { left: 8 + this.startOffset, top: 9, width: 10, height: 18 };
    return this.endOffset - this.startOffset > 1 ? [rect, { ...rect, top: 27 }] : [rect];
  });
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: read });
  const card = { id: "wrapped", kind: "table" as const, x: 0, y: 0,
    table: { cols: [100], rows: [36, 90], cells: [["longword".repeat(8)], ["가나다\n\nword"]] } };
  const request = { ...tableMeasure.create(card, {} as GpuMeasureContext), id: card.id, sig: "same" };
  const measure = (unified: boolean) => {
    const output = vi.fn();
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified={unified} sceneId="s" items={[request]} onMeasured={output} />));
    for (let i = 0; !output.mock.calls.length && i < 100; i++) runFrame();
    expect(output).toHaveBeenCalledTimes(1);
    const result = output.mock.calls[0][1];
    act(() => root.unmount()); root = createRoot(host);
    return result;
  };
  try {
    const legacy = measure(false);
    expect(measure(true)).toEqual(legacy);
    expect(legacy[0].extra.rowHeights).toEqual([70, 90]);
    const output = vi.fn();
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="old" items={[request]} onMeasured={output} />));
    runFrame(); expect(output).not.toHaveBeenCalled();
    const reads = read.mock.calls.length;
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="new" items={[item("new", 12)]} onMeasured={output} />));
    runFrame(); runFrame();
    expect(read).toHaveBeenCalledTimes(reads);
    expect(output).toHaveBeenCalledExactlyOnceWith("new", [{ id: "new", sig: "s-new", w: 260, h: 12 }], true);
  } finally { delete (Range.prototype as unknown as Record<string, unknown>).getClientRects; }
});

it("U11 unified yields after an expensive atomic measurement and cancels queued work on unmount", () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  const read = vi.fn(() => { clock += 6; return {}; });
  const items = Array.from({ length: 100 }, (_, i) => ({ ...item("b" + i, i), readExtra: read }));
  const onMeasured = vi.fn();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="s" items={items} onMeasured={onMeasured} />));
  read.mockClear(); runFrame(); expect(read).toHaveBeenCalledTimes(1);
  act(() => root.unmount()); root = createRoot(host);
  const count = read.mock.calls.length; runFrame(); expect(read).toHaveBeenCalledTimes(count);
  expect(onMeasured).not.toHaveBeenCalled();
});

it("U11 unified caps work even with a coarse clock and discards the previous scene's pending results", () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  const read = vi.fn(() => ({})), onMeasured = vi.fn();
  const items = Array.from({ length: 2000 }, (_, i) => ({ ...item("b" + i, i), readExtra: read }));
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="old" items={items} onMeasured={onMeasured} />));
  read.mockClear(); runFrame(); expect(read.mock.calls.length).toBeLessThanOrEqual(64);
  onMeasured.mockClear();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} unified sceneId="new" items={[item("new", 0)]} onMeasured={onMeasured} />));
  runFrame();
  expect(onMeasured).toHaveBeenCalledExactlyOnceWith("new", [{ id: "new", sig: "s-new", w: 260, h: 0 }], true);
});

it("선택처럼 목록 객체만 바뀌거나 32장 결과를 반영해도 같은 지문은 다시 읽지 않는다", () => {
  const reads = Array.from({ length: 40 }, () => vi.fn(() => ({})));
  let pending = reads.map((read, i) => ({ ...item("c" + i, 100), readExtra: read }));
  const onMeasured = vi.fn((_scene, results: GpuMeasureResult[]) => {
    pending = pending.filter(it => !results.some(r => r.id === it.id));
  });
  for (let i = 0; i < 20 && pending.length; i++) {
    act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="s" items={pending.map(it => ({ ...it }))} onMeasured={onMeasured} />));
    runFrame();
  }
  expect(pending).toHaveLength(0);
  reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));
  expect(onMeasured.mock.calls.flatMap(call => call[1])).toHaveLength(40);
});

it("종류별 부가 측정값도 같은 씬·지문과 함께 넘긴다", () => {
  const onMeasured = vi.fn();
  const request = { ...item("table", 90), readExtra: (el: HTMLDivElement) => ({ rowHeights: [30, el.offsetHeight - 30] }) };
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="s" items={[request]} onMeasured={onMeasured} />));
  runFrame();
  expect(onMeasured).toHaveBeenCalledWith("s", [{ id: "table", sig: "s-table", w: 260, h: 90, extra: { rowHeights: [30, 60] } }]);
});

it("프레임마다 최대 4장만 붙여 재고, 다 재면 씬 id·지문과 함께 한 번에 넘긴다 — 같은 프레임에 다음 묶음으로 이어 가지 않는다", () => {
  const onMeasured = vi.fn();
  const items = Array.from({ length: 10 }, (_, i) => item("c" + (i + 1), 101 + i));
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={items} onMeasured={onMeasured} />));
  expect(GPU_MEASURE_BATCH).toBe(4);
  expect(shown()).toEqual(["101", "102", "103", "104"]);
  expect(onMeasured).not.toHaveBeenCalled(); // layout 단계에서 바로 넘기지 않는다
  runFrame();
  expect(shown()).toEqual(["105", "106", "107", "108"]);
  runFrame();
  expect(shown()).toEqual(["109", "110"]);
  expect(onMeasured).not.toHaveBeenCalled();
  runFrame();
  expect(onMeasured).toHaveBeenCalledTimes(1);
  expect(onMeasured.mock.calls[0][0]).toBe("A");
  expect(onMeasured.mock.calls[0][1]).toEqual(items.map((it, i) => ({ id: it.id, sig: it.sig, w: 260, h: 101 + i })));
});

it("오래 걸리면 묶음 8개(32장)마다 모아 넘긴다 — 묶음마다 부모를 다시 그리지 않는다", () => {
  const onMeasured = vi.fn();
  const items = Array.from({ length: 40 }, (_, i) => item("c" + i, 50));
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={items} onMeasured={onMeasured} />));
  for (let i = 0; i < 8; i++) runFrame();
  expect(onMeasured).toHaveBeenCalledTimes(1);
  expect(onMeasured.mock.calls[0][1]).toHaveLength(32);
  runFrame();
  runFrame();
  expect(onMeasured).toHaveBeenCalledTimes(2);
  expect(onMeasured.mock.calls[1][1]).toHaveLength(8);
});

it("잴 것이 없으면 칸을 그리지도 부르지도 않는다 — 높이 0(못 잼)도 넘겨 같은 카드가 자리를 계속 차지하지 않게 한다", () => {
  const onMeasured = vi.fn();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={[]} onMeasured={onMeasured} />));
  expect(host.querySelector(".scene-gpu-measure")).toBeNull();
  runFrame();
  expect(onMeasured).not.toHaveBeenCalled();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={[item("z", 0)]} onMeasured={onMeasured} />));
  runFrame();
  expect(onMeasured).toHaveBeenCalledWith("A", [{ id: "z", sig: "s-z", w: 260, h: 0 }]);
});

it("씬이 바뀌면 걸어 둔 넘기기를 취소하고 새 씬의 결과만 넘긴다", () => {
  const onMeasured = vi.fn();
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={[item("a", 10)]} onMeasured={onMeasured} />));
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="B" items={[item("b", 20)]} onMeasured={onMeasured} />));
  runFrame();
  expect(onMeasured).toHaveBeenCalledTimes(1);
  expect(onMeasured).toHaveBeenCalledWith("B", [{ id: "b", sig: "s-b", w: 260, h: 20 }]);
});

it("고정 폭(레퍼런스)은 칸에 폭을 준다 — 제목처럼 폭이 없으면 내용에 맞춘다", () => {
  act(() => root.render(<GpuMeasure flushMeasurement={flushSync} sceneId="A" items={[item("r", 50), { ...item("h", 40), width: undefined, className: "scene-card-head" }]} onMeasured={() => {}} />));
  const [ref, head] = [...host.querySelectorAll<HTMLElement>(".scene-gpu-measure > .scene-card")];
  expect(ref.style.width).toBe("260px");
  expect(head.style.width).toBe("");
  expect(head.className).toContain("scene-card-head");
});
