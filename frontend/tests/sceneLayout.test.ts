import { describe, it, expect } from "vitest";
import { alignNodes, alignWayOf, arrangeNodes } from "../src/lib/sceneLayout";
import type { LayoutNode, LayoutLink } from "../src/lib/sceneLayout";

const N = (id: string, x: number, y: number): LayoutNode => ({ id, x, y, w: 150, h: 100 });

describe("alignNodes — A 누른 채 끌기 줄 맞추기(후디니식, Jay 11-26)", () => {
  // 크기가 다른 카드 셋: 기준 b 가 가운데, a 는 왼쪽 위, c 는 오른쪽 아래
  const nodes: LayoutNode[] = [{ id: "a", x: 0, y: 50, w: 100, h: 60 }, { id: "b", x: 300, y: 200, w: 150, h: 100 }, { id: "c", x: 700, y: 400, w: 80, h: 120 }];
  it("오른쪽 = 기준 그대로, 나머지는 지금 x 순서로 기준 오른쪽에 틈 40 두고 붙고 윗변을 맞춘다", () => {
    expect(alignNodes(nodes, "b", "x+")).toEqual({ b: { x: 300, y: 200 }, a: { x: 490, y: 200 }, c: { x: 630, y: 200 } });
  });
  it("왼쪽 = 기준 왼쪽으로 가까운(오른쪽에 있던) 것부터 — 화면 순서가 그대로 남는다", () => {
    expect(alignNodes(nodes, "b", "x-")).toEqual({ b: { x: 300, y: 200 }, c: { x: 180, y: 200 }, a: { x: 40, y: 200 } });
  });
  it("아래·위 = 세로 한 줄, 왼변을 맞춘다", () => {
    expect(alignNodes(nodes, "b", "y+", 10)).toEqual({ b: { x: 300, y: 200 }, a: { x: 300, y: 310 }, c: { x: 300, y: 380 } });
    expect(alignNodes(nodes, "b", "y-", 10)).toEqual({ b: { x: 300, y: 200 }, c: { x: 300, y: 70 }, a: { x: 300, y: 0 } });
  });
  it("고른 카드끼리 연결이 있으면 연결 순서대로 열 — 입력 둘은 같은 열에 쌓고 받는 카드는 그 가운데 옆에, 기준은 그 자리(Jay 11-26 이미지 2)", () => {
    // a·b → c (이미지 둘 → 리스트)
    const flow: LayoutNode[] = [{ id: "a", x: 0, y: 0, w: 100, h: 60 }, { id: "b", x: 0, y: 200, w: 100, h: 80 }, { id: "c", x: 400, y: 100, w: 120, h: 100 }];
    const links: LayoutLink[] = [{ from: "a", to: "c" }, { from: "b", to: "c" }];
    // 받는 카드(c)를 누르고 왼쪽으로 끌면 입력이 왼쪽 열에 — 나머지 카드는 늘 끄는 방향 쪽
    const left = alignNodes(flow, "c", "x-", 40, links);
    expect(left).toEqual({ a: { x: 240, y: 66 }, b: { x: 240, y: 154 }, c: { x: 400, y: 100 } });
    // 입력 열(66..234)의 가운데 = 리스트의 가운데(150) · 열 사이 60
    expect([(66 + 154 + 80) / 2, 100 + 100 / 2, 400 - (240 + 100)]).toEqual([150, 150, 60]);
    // 받는 카드에서 오른쪽으로 끌면 입력이 오른쪽에(전에는 반대편 — 위로 끌면 아래로 갔다, Jay 11-26)
    expect(alignNodes(flow, "c", "x+", 40, links)).toEqual({ a: { x: 580, y: 66 }, b: { x: 580, y: 154 }, c: { x: 400, y: 100 } });
    // 받는 카드에서 위로 끌면 입력 줄이 위에, 입력에서 아래로 끌면 받는 카드가 아래 가운데
    const up = alignNodes(flow, "c", "y-", 40, links);
    expect([up.a.y + 60, up.b.y + 80].every((bottom) => bottom <= up.c.y - 60)).toBe(true);
    expect(up.c).toEqual({ x: 400, y: 100 });
    expect(alignNodes(flow, "a", "y+", 40, links)).toEqual({ a: { x: 0, y: 0 }, b: { x: 128, y: 0 }, c: { x: 54, y: 140 } });
    // 선택 밖으로 가는 연결만 있으면 연결이 없는 것과 같다(한 줄)
    expect(alignNodes(flow, "a", "x+", 40, [{ from: "a", to: "zz" }])).toEqual(alignNodes(flow, "a", "x+"));
  });
  it("기준이 없으면 빈 결과 · 방향은 많이 움직인 축과 부호, 12px 안은 아직 없음", () => {
    expect(alignNodes(nodes, "zz", "x+")).toEqual({});
    expect([alignWayOf(5, 5), alignWayOf(30, 10), alignWayOf(-30, 10), alignWayOf(3, 40), alignWayOf(3, -40)]).toEqual([null, "x+", "x-", "y+", "y-"]);
  });
});

describe("arrangeNodes", () => {
  it("연결 체인 A→B→C 는 왼→오른쪽 세 열로 배치(x 증가)", () => {
    const nodes = [N("a", 300, 10), N("b", 0, 200), N("c", 90, 400)];
    const links: LayoutLink[] = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ];
    const pos = arrangeNodes(nodes, links);
    expect(pos.a.x).toBeLessThan(pos.b.x);
    expect(pos.b.x).toBeLessThan(pos.c.x);
  });

  it("같은 열 노드는 현재 y 순서를 보존", () => {
    // 두 소스(a,c)는 같은 열(깊이 0). y 는 c<a 이므로 정렬 후에도 c 가 a 보다 위.
    const nodes = [N("a", 0, 300), N("c", 0, 50)];
    const pos = arrangeNodes(nodes, []);
    expect(pos.c.y).toBeLessThan(pos.a.y);
  });

  it("세로로 겹치는(가로 나란) 카드는 같은 행에 윗변 맞춰 정렬(같은 y, x 증가)", () => {
    // y=0,30,80(h=100)은 세로로 겹침 → 한 행. 예전엔 세로로 collapse 됐지만 이제 행에 맞춰 가로 배치.
    const nodes = [N("a", 10, 0), N("b", 500, 30), N("c", 900, 80)];
    const pos = arrangeNodes(nodes, []);
    expect(pos.a.y).toBe(pos.b.y);
    expect(pos.b.y).toBe(pos.c.y);
    expect(pos.a.x).toBeLessThan(pos.b.x);
    expect(pos.b.x).toBeLessThan(pos.c.x);
  });

  it("2D 격자: 같은 행(겹침) 카드는 같은 y, 아랫 행은 그 아래로", () => {
    const nodes: LayoutNode[] = [
      { id: "tl", x: 0, y: 0, w: 150, h: 120 },
      { id: "tr", x: 300, y: 10, w: 150, h: 120 }, // 위 행과 세로 겹침 → 같은 행
      { id: "bl", x: 0, y: 300, w: 150, h: 120 }, // 겹치지 않음 → 아래 행
    ];
    const pos = arrangeNodes(nodes, []);
    expect(pos.tl.y).toBe(pos.tr.y);
    expect(pos.tl.x).toBeLessThan(pos.tr.x);
    expect(pos.bl.y).toBeGreaterThan(pos.tl.y);
    expect(pos.bl.x).toBe(pos.tl.x);
  });

  it("열끼리 세로 가운데를 맞춘다 — 받는 카드가 입력 두 장의 가운데 옆에(Jay 11-26 이미지 2, 전에는 윗변이 같아 맨 위에 붙었다)", () => {
    const pos = arrangeNodes([N("a", 0, 0), N("b", 0, 300), N("c", 400, 0)], [{ from: "a", to: "c" }, { from: "b", to: "c" }]);
    expect([pos.a.y, pos.b.y]).toEqual([0, 132]); // 입력 열 = 0..232
    expect(pos.c.y).toBe(66); // (232 - 100) / 2 = 66 — 격자(22) 배수
    expect(pos.c.y + 50).toBe((pos.a.y + pos.b.y + 100) / 2); // 가운데가 같다
    const again = arrangeNodes([N("a", 0, 0), N("b", 0, 132), N("c", pos.c.x, 66)], [{ from: "a", to: "c" }, { from: "b", to: "c" }]);
    expect(again).toEqual(pos); // 멱등
  });

  it("좌표는 격자(22)에 스냅", () => {
    const pos = arrangeNodes([N("a", 7, 13), N("b", 200, 500)], [{ from: "a", to: "b" }]);
    for (const id of ["a", "b"]) {
      expect(pos[id].x % 22).toBe(0);
      expect(pos[id].y % 22).toBe(0);
    }
  });

  it("사이클이 있어도 무한루프 없이 반환", () => {
    const nodes = [N("a", 0, 0), N("b", 100, 0)];
    const links: LayoutLink[] = [
      { from: "a", to: "b" },
      { from: "b", to: "a" },
    ];
    const pos = arrangeNodes(nodes, links);
    expect(Object.keys(pos).sort()).toEqual(["a", "b"]);
  });

  it("멱등: 정렬 결과를 다시 정렬해도 좌표 불변(핸들러의 '이미 정렬됨' 판정 근거)", () => {
    const nodes = [N("a", 300, 10), N("b", 0, 200), N("c", 90, 400)];
    const links: LayoutLink[] = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
    ];
    const first = arrangeNodes(nodes, links);
    const moved = nodes.map((n) => ({ ...n, x: first[n.id].x, y: first[n.id].y }));
    const second = arrangeNodes(moved, links);
    expect(second).toEqual(first);
  });

  it("같은 열·같은 높이 카드는 세로 간격이 균일(높이가 격자 배수가 아니어도)", () => {
    // h=180 은 22 의 배수가 아니라, 예전엔 누적좌표 스냅이 위/아래로 엇갈려 간격이 198,220 처럼 달라졌다.
    const H = 180;
    // y 간격을 넉넉히(겹치지 않게) 둬 3개가 각각 다른 행(세로 스택)이 되게 한다.
    const nodes: LayoutNode[] = [
      { id: "a", x: 0, y: 0, w: 150, h: H },
      { id: "b", x: 0, y: 300, w: 150, h: H },
      { id: "c", x: 0, y: 600, w: 150, h: H },
    ];
    const pos = arrangeNodes(nodes, []);
    const gap1 = pos.b.y - pos.a.y;
    const gap2 = pos.c.y - pos.b.y;
    expect(gap1).toBe(gap2); // 같은 높이 → top-to-top 간격 동일
    for (const id of ["a", "b", "c"]) expect(pos[id].y % 22).toBe(0); // 여전히 격자 정렬
  });

  it("앵커는 선택 좌상단 근처(격자 스냅)", () => {
    const nodes = [N("a", 220, 130), N("b", 400, 300)];
    const pos = arrangeNodes(nodes, [{ from: "a", to: "b" }]);
    expect(pos.a.x).toBe(220); // 220 은 22 의 배수 → 그대로
    expect(pos.a.y).toBe(132); // min y=130 → 22 스냅 = 132
  });

  it("손상 좌표·크기와 잘못된 정렬 옵션도 유한한 기본 격자 좌표로 복구", () => {
    const nodes: LayoutNode[] = [
      { id: "a", x: Number.NaN, y: Number.POSITIVE_INFINITY, w: 0, h: Number.NaN },
      { id: "b", x: Number.NEGATIVE_INFINITY, y: 100, w: Number.POSITIVE_INFINITY, h: -5 },
    ];
    const pos = arrangeNodes(nodes, [], { grid: 0, colGap: Number.NaN, rowGap: -1 });
    for (const id of ["a", "b"]) {
      expect(Number.isFinite(pos[id].x)).toBe(true);
      expect(Number.isFinite(pos[id].y)).toBe(true);
      expect(pos[id].x % 22).toBe(0);
      expect(pos[id].y % 22).toBe(0);
    }
  });
});
