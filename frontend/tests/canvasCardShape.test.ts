// 캔버스 보기 창 Layout · Card size 의 카드 틀(Jay 12-10). 기록: docs/status/캔버스_카드모양_2026-12-10.md
import { describe, expect, it } from "vitest";
import { canvasCardFrame, followsCanvasCardShape } from "../src/lib/sceneDerive";
import type { SceneCard } from "../src/lib/scenes";

const card = (over: Partial<SceneCard>): SceneCard => ({ id: "c", kind: "generation", x: 0, y: 0, ...over });

describe("canvasCardFrame — 어셋 그래프 cardFrame 과 같은 규칙", () => {
  it("square = 폭×폭 · wide = 폭×9/16", () => {
    expect(canvasCardFrame("square", 180, 16 / 9)).toEqual({ w: 180, h: 180 });
    expect(canvasCardFrame("wide", 180, 9 / 16)).toEqual({ w: 180, h: 101 });
  });
  it("masonry — 넓은 그림은 낮게(4:1 에서 멈춤), 세로 그림은 폭×폭 안에서 좁게(104px 아래로는 안 좁힘)", () => {
    expect(canvasCardFrame("masonry", 180, 16 / 9)).toEqual({ w: 180, h: 101 });
    expect(canvasCardFrame("masonry", 180, 1)).toEqual({ w: 180, h: 180 });
    expect(canvasCardFrame("masonry", 180, 10)).toEqual({ w: 180, h: 45 });
    expect(canvasCardFrame("masonry", 180, 3 / 4)).toEqual({ w: 135, h: 180 });
    expect(canvasCardFrame("masonry", 180, 9 / 16)).toEqual({ w: 104, h: 180 });
    expect(canvasCardFrame("masonry", 100, 9 / 16)).toEqual({ w: 100, h: 100 }); // 104 보다 좁은 카드는 더 좁히지 않는다
  });
});

describe("followsCanvasCardShape — 손 안 댄 결과 카드·한 장짜리 레퍼런스만", () => {
  it("생성 카드는 결과(또는 생성 중)가 붙고 처음 크기 그대로일 때만", () => {
    expect(followsCanvasCardShape(card({ w: 180, h: 150 }))).toBe(false); // 빈 카드(아직 생성 전)
    expect(followsCanvasCardShape(card({ genId: "g", w: 180, h: 150 }))).toBe(true);
    expect(followsCanvasCardShape(card({ genId: "g" }))).toBe(true);
    expect(followsCanvasCardShape(card({ genId: "g", w: 152, h: 130 }))).toBe(true);
    expect(followsCanvasCardShape(card({ genId: "g", w: 240, h: 150 }))).toBe(false); // 손댄 크기
  });
  it("레퍼런스는 한 장 이하만 · 다른 종류는 따르지 않는다", () => {
    const ref = { file_path: "asset:p|a.png", type: "image" };
    expect(followsCanvasCardShape(card({ kind: "reference", refs: [ref] }))).toBe(true);
    expect(followsCanvasCardShape(card({ kind: "reference", refs: [ref, ref] }))).toBe(false);
    expect(followsCanvasCardShape(card({ kind: "comfy", genId: "g", w: 180, h: 150 }))).toBe(false);
  });
});
