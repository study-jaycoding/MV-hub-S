// View 재생 창 길이 규칙(Jay 2026-12-10 시안 v5) — lib/viewTiming. 서버 합치기(_merge_timing)와 같은 규칙이다.
import { describe, expect, it } from "vitest";
import { applyCanvasEdit } from "../src/features/canvas/edits";
import {
  cleanTiming, clipLengths, fitLengths, locate, parseTime, playPlan, rulerTicks, timecode, videoLocal,
} from "../src/lib/viewTiming";

describe("View 재생 창 길이", () => {
  it("저장한 길이가 있으면 그것, 없으면 원래 길이", () => {
    expect(clipLengths(["a", "b", "c"], [3, 4, 0], { durs: { b: 6 } })).toEqual([3, 6, 0]);
    expect(clipLengths(["constructor"], [2], { durs: {} })).toEqual([2]); // 열쇠 이름이 객체 속성과 겹쳐도 원래 길이
  });

  it("Time 이 짧으면 넘친 뒤를 자르고, 길면 끝에 빈 칸 조각", () => {
    const cut = playPlan([2, 2, 2], 3);
    expect(cut).toMatchObject({ play: [2, 1, 0], sum: 6, end: 3, gap: 0, over: 3, span: 6 });
    const gap = playPlan([2, 2], 5.5);
    expect(gap).toMatchObject({ play: [2, 2, 1.5], gap: 1.5, over: 0, span: 5.5 });
    expect(playPlan([2, 2])).toMatchObject({ play: [2, 2], end: 4, gap: 0, over: 0 }); // Time 없음 = 클립 합
  });

  it("가상 시각 → 조각·오프셋, 잘린 클립(길이 0)은 건너뛴다", () => {
    expect(locate([2, 1, 0, 1.5], 2.5)).toEqual({ index: 1, offset: 0.5 });
    expect(locate([2, 0, 1], 2.2)).toEqual({ index: 2, offset: expect.closeTo(0.2, 6) });
    expect(locate([2, 1], 99)).toEqual({ index: 1, offset: 1 }); // 끝
    let t = 0;
    for (let i = 0; i < 30; i++) t += 1 / 30; // 한 프레임씩 30번 — 0.9999999999999999
    expect(locate([1, 1], t)).toEqual({ index: 1, offset: 0 });
  });

  it("늘린 영상: 반복이면 되풀이 위치, 아니면 마지막 장면 멈춤", () => {
    expect(videoLocal(1.5, 4, false)).toEqual({ time: 1.5, base: 0, hold: false });
    expect(videoLocal(5, 4, false)).toEqual({ time: 4, base: 0, hold: true });
    expect(videoLocal(9, 4, true)).toEqual({ time: 1, base: 8, hold: false });
    expect(videoLocal(5, 0, true)).toEqual({ time: 5, base: 0, hold: false }); // 원래 길이를 아직 모르면 그대로
  });

  it("[맞추기] — 같은 비율로 늘이거나 줄여 합이 Time", () => {
    const fitted = fitLengths([3, 2, 3], 16);
    expect(fitted.reduce((a, b) => a + b, 0)).toBeCloseTo(16, 6);
    expect(fitted[0] / fitted[1]).toBeCloseTo(1.5, 6);
  });

  it("사람이 친 시간 읽기", () => {
    expect(parseTime("15")).toBe(15);
    expect(parseTime(" 4.5s ")).toBe(4.5);
    expect(parseTime("1:30")).toBe(90);
    expect(parseTime("0:01:30")).toBe(90);
    expect(parseTime("00:00:15:15")).toBe(15.5);
    expect(parseTime("abc")).toBeNull();
    expect(parseTime("1:2:3:4:5")).toBeNull();
    expect(parseTime(timecode(17))).toBe(17);
  });

  it("저장 모양 — 범위 밖·빈 칸은 빼고, 남는 게 없으면 칸을 지운다", () => {
    expect(cleanTiming({ total: 0, loop: false, durs: { a: -1, b: Infinity } })).toBeUndefined();
    expect(cleanTiming({ total: 17, loop: true, durs: { a: 2, b: "x" }, extra: 1 })).toEqual({ total: 17, loop: true, durs: { a: 2 } });
    expect(cleanTiming([1])).toBeUndefined();
  });

  it("카드 편집 명령 — View 카드에 남기고, 비우면 칸을 지운다", () => {
    const view = { id: "V", kind: "view" as const, x: 0, y: 0 };
    const set = applyCanvasEdit({ cards: [view], edges: [], groups: [] }, { type: "setViewTiming", cardId: "V", timing: { total: 10, durs: { g1: 4 } } }, {});
    expect(set?.snapshot.cards[0].viewTiming).toEqual({ total: 10, durs: { g1: 4 } });
    const cleared = applyCanvasEdit(set!.snapshot, { type: "setViewTiming", cardId: "V", timing: undefined }, {});
    expect("viewTiming" in cleared!.snapshot.cards[0]).toBe(false);
    expect(applyCanvasEdit({ cards: [], edges: [], groups: [] }, { type: "setViewTiming", cardId: "X", timing: { total: 1 } }, {})).toBeNull();
  });
});

it("최소 길이에 걸린 클립만 고정하고 나머지는 같은 비율로 맞춘다", () => {
  expect(fitLengths([0.1, 9.9], 1)).toEqual([0.1, 0.9]);
  expect(fitLengths([0.1, 0.2, 3, 6], 1.1)).toEqual([0.1, 0.1, expect.closeTo(0.3), expect.closeTo(0.6)]);
  expect(fitLengths([1, 2, 3], 0.3)).toEqual([0.1, 0.1, 0.1]);
  expect(fitLengths([2, 2], 0.1)).toEqual([]);
});
it("500클립 원래 시작과 잘린 재생 시작을 구분한다", () => {
  const plan = playPlan(Array(500).fill(2), 3);
  expect(plan.starts[499]).toBe(998);
  expect(plan.playStarts[499]).toBe(3);
  expect(playPlan([2, 2], 6).playStarts).toEqual([0, 2, 4]);
});
it("긴 영상도 눈금 상한을 지키고 유한 양수만 표시한다", () => {
  expect(rulerTicks(60000).length).toBeLessThanOrEqual(33);
  for (const span of [Infinity, NaN, 0, -1]) expect(rulerTicks(span)).toEqual([]);
  expect(rulerTicks(Number.MAX_VALUE).length).toBeLessThanOrEqual(33);
  expect(rulerTicks(1).map(t => t.t)).toEqual([0, 0.25, 0.5, 0.75, 1]);
});
