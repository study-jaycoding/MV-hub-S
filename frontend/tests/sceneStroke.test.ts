import { describe, expect, it } from "vitest";
import { applyCanvasEdit, type CanvasSnapshot } from "../src/features/canvas/edits";
import { exportSceneKeepText, exportSceneText, parseSceneImport, readStoredScene, type Scene, type SceneCard } from "../src/lib/scenes";
import { addStrokePoint, normalizeStrokeCard, restyleStroke, STROKE_MAX_POINTS, strokeFromPoints, strokeGeometry, strokeHit } from "../src/lib/sceneStroke";

const card = (points = [0, 0, 100, 0], width: 2 | 6 = 2) => strokeFromPoints("line", points, width, "#FFFFFF")!;
const worldPoints = (value: SceneCard) => value.stroke!.points.map((n, i) => n + (i % 2 ? value.y : value.x));

describe("캔버스 선 정리", () => {
  it("점은 소수 한 자리·가까운 점 제거·마지막 점 보존, 가로선에도 높이가 있다", () => {
    const value = card([10.04, 20.04, 10.11, 20.11, 30.02, 20.04, 30.14, 20.04]);
    expect(worldPoints(value)).toEqual([10, 20, 30, 20, 30.1, 20]);
    expect(value).toMatchObject({ x: 9, y: 19, w: 22.1, h: 2, color: "#ffffff" });
    expect(normalizeStrokeCard(value)).toBe(value);
    expect(normalizeStrokeCard({ ...value })).toEqual(value);
  });

  it("세로선·음수 위치는 굵기 반을 포함해 둘레 상자를 만든다", () => {
    const value = card([-30, -40, -30, -10], 6);
    expect(value).toMatchObject({ x: -33, y: -43, w: 6, h: 36 });
    expect(worldPoints(value)).toEqual([-30, -40, -30, -10]);
  });

  it.each([[], [0, 0], [0, 0, 0], [0, 0, Infinity, 1], [0, 0, NaN, 2], [0, 0, 0, 0], [Number.MAX_VALUE, 1, Number.MAX_VALUE, 2]])("손상 점은 씬 관문이 거절할 수 있게 오류를 낸다: %j", points => {
    const raw = { id: "bad", kind: "stroke", x: 0, y: 0, stroke: { points, width: 2 } } as SceneCard;
    expect(() => normalizeStrokeCard(raw)).toThrow();
    expect(strokeFromPoints("bad", points, 2, "#ffffff")).toBeNull();
    expect(strokeHit(raw, { x: 0, y: 0 }, { x: 0, y: 0 }, 5)).toBe(false);
  });

  it("2,000점 한도와 마지막 점을 지키고 한도 뒤 손상 점도 거절한다", () => {
    const points = Array.from({ length: 2100 }, (_, n) => [n, n % 7]).flat();
    const value = card(points);
    expect(value.stroke.points).toHaveLength(STROKE_MAX_POINTS * 2);
    expect(worldPoints(value).slice(-2)).toEqual([2099, 6]);
    expect(normalizeStrokeCard({ ...value })).toEqual(value);
    expect(strokeFromPoints("bad", [...points, NaN, 0], 2, "#ffffff")).toBeNull();
    expect(points).toHaveLength(4200);
  });

  it("수집은 2,000점에서 멈추며 끝점을 강제로 넣어도 한도를 풀지 않는다", () => {
    const points: number[] = [];
    for (let n = 0; n < 2200; n++) addStrokePoint(points, n, 0);
    addStrokePoint(points, 5000, 0, true);
    expect(points).toHaveLength(4000);
    expect(points.slice(-2)).toEqual([1999, 0]);
    const short: number[] = [];
    addStrokePoint(short, 0, 0); addStrokePoint(short, 0.2, 0); addStrokePoint(short, 0.2, 0, true);
    expect(short).toEqual([0, 0, 0.2, 0]);
  });

  it("수집 배열을 다시 써도 이미 확정한 선과 기하 캐시는 바뀌지 않는다", () => {
    const points = [1, 1, 10, 10], value = card(points), geometry = strokeGeometry(value);
    points.push(20, 20); points[0] = 50;
    expect(value.stroke.points).toEqual([1, 1, 10, 10]);
    expect(strokeGeometry(value)).toBe(geometry);
  });

  it("색·굵기는 안전한 기본값으로 고치며 입력 자료는 바꾸지 않는다", () => {
    const points = Object.freeze([0, 0, 10, 10]);
    const stroke = Object.freeze({ points, width: 11 });
    const raw = Object.freeze({ id: "bad", kind: "stroke", x: 20, y: 30, color: "url(x)", stroke }) as unknown as SceneCard;
    const value = normalizeStrokeCard(raw);
    expect(value.stroke.width).toBe(2);
    expect(value.color).toBe("#ffffff");
    expect(raw.stroke).toBe(stroke);
    expect(raw.stroke!.points).toEqual([0, 0, 10, 10]);
  });
});

describe("캔버스 선 모양과 지우개", () => {
  it("중점 곡선은 양끝을 보존하고 지우개도 같은 곡선을 잡는다", () => {
    const value = card([0, 0, 100, 100, 200, 0]);
    const geometry = strokeGeometry(value);
    expect(geometry.path).toContain("Q 101 101 151 51");
    expect(geometry.segments.slice(0, 2)).toEqual([1, 1]);
    expect(geometry.segments.slice(-2)).toEqual([201, 1]);
    expect(strokeHit(value, { x: 100, y: 75 }, { x: 100, y: 75 }, 0)).toBe(true);
    expect(strokeHit(value, { x: 100, y: 100 }, { x: 100, y: 100 }, 0)).toBe(false);
  });

  it("빠른 이동의 교차 선분·평행·끝점·길이 0을 판정한다", () => {
    const value = card();
    expect(strokeHit(value, { x: 50, y: -100 }, { x: 50, y: 100 }, 0)).toBe(true);
    expect(strokeHit(value, { x: 10, y: 5 }, { x: 90, y: 5 }, 5)).toBe(true);
    expect(strokeHit(value, { x: 10, y: 7 }, { x: 90, y: 7 }, 5)).toBe(false);
    expect(strokeHit(value, { x: 103, y: 0 }, { x: 103, y: 0 }, 2)).toBe(true);
    expect(strokeHit(value, { x: 50, y: 0 }, { x: 50, y: 0 }, 0)).toBe(true);
    expect(strokeHit(value, { x: 200, y: 200 }, { x: 300, y: 300 }, 5)).toBe(false);
  });

  it("선 굵기 반을 더하며 이동한 카드에서도 같은 위치를 잡는다", () => {
    const value = card([0, 0, 100, 0], 6);
    expect(strokeHit(value, { x: 50, y: 7.5 }, { x: 50, y: 7.5 }, 5)).toBe(true);
    const moved = { ...value, x: value.x + 300, y: value.y + 200 };
    expect(strokeHit(moved, { x: 350, y: 200 }, { x: 350, y: 200 }, 0)).toBe(true);
    expect(strokeHit(moved, { x: 50, y: 0 }, { x: 50, y: 0 }, 0)).toBe(false);
    expect(strokeGeometry(moved)).toBe(strokeGeometry(value));
  });

  it("아직 정리 안 된 불변 점 배열도 이동·색 변경에 같은 모양을 재사용한다", () => {
    const raw: SceneCard = { id: "raw", kind: "stroke", x: 0.123, y: 0.456, stroke: { points: [0, 0, 100, 100, 200, 0], width: 2 } };
    const geometry = strokeGeometry(raw);
    expect(strokeGeometry({ ...raw, x: 100 })).toBe(geometry);
    expect(strokeGeometry({ ...raw, color: "#22c55e" })).toBe(geometry);
    const safe = normalizeStrokeCard(raw);
    expect(safe.x).toBe(raw.x - 1);
    expect(normalizeStrokeCard({ ...safe })).toEqual(safe);
  });

  it.each([100, 300])("선 %i개는 같은 자료의 모양과 선분을 다시 만들지 않는다", count => {
    const values = Array.from({ length: count }, (_, n) => card([n * 100, 0, n * 100 + 20, 80, n * 100 + 50, 10]));
    const geometries = values.map(strokeGeometry);
    for (let pass = 0; pass < 3; pass++) values.forEach((value, n) => {
      expect(strokeGeometry(value)).toBe(geometries[n]);
      expect(strokeGeometry({ ...value, color: "#22c55e" })).toBe(geometries[n]);
      expect(strokeHit(value, { x: -1000, y: -1000 }, { x: -900, y: -900 }, 5)).toBe(false);
    });
  });
});

describe("캔버스 선 꾸미기", () => {
  it("굵기를 바꿔도 선의 실제 위치를 보존한다", () => {
    const value = card([10, 20, 40, 50]);
    const changed = restyleStroke(value, { width: 6 })!;
    expect(worldPoints(changed)).toEqual(worldPoints(value));
    expect(changed).toMatchObject({ x: value.x - 2, y: value.y - 2, w: value.w + 4, h: value.h + 4 });
    expect(restyleStroke(changed, { width: 2 })).toEqual(value);
    expect(value.stroke.width).toBe(2);
  });

  it("잠긴 선은 잠금 해제만 허용하고 잘못된 스타일은 거절한다", () => {
    const value = card(), locked = { ...value, locked: true };
    expect(restyleStroke(locked, { color: "#22c55e" })).toBeNull();
    expect(restyleStroke(locked, { locked: false, width: 6 })).toBeNull();
    expect(restyleStroke(locked, { locked: false })?.locked).toBe(false);
    expect(restyleStroke(value, { color: "red" })).toBeNull();
    expect(restyleStroke(value, { width: 4 } as never)).toBeNull();
    expect(restyleStroke(value, { width: 2 })).toBeNull();
    expect(restyleStroke(value, { color: "#22C55E" })?.color).toBe("#22c55e");
  });
});

describe("캔버스 선 저장 관문", () => {
  const scene = (cards: SceneCard[]): Scene => ({ id: "stroke-scene", name: "캔버스", created_at: 1, cards, edges: [] });

  it("선의 점·폭·색·잠금은 v2 파일에 남고 파일과 저장 관문이 같은 모양을 돌려준다", () => {
    const source = scene([{ ...card([10.02, 20.04, 30, 40, 50, 10], 6), locked: true }]);
    const text = exportSceneText(source), file = JSON.parse(text);
    expect(file.version).toBe(2);
    expect(file.scene.cards[0]).toMatchObject({ stroke: source.cards[0].stroke, color: "#ffffff", locked: true });
    expect(parseSceneImport(text).cards).toEqual(readStoredScene(source).cards);
    expect(parseSceneImport(exportSceneText(readStoredScene(source))).cards).toEqual(source.cards);
  });

  it.each([[0, 0], [0, 0, 3], [0, 0, Infinity, 2], [0, 0, NaN, 2]])("손상 선은 카드만 버리지 않고 씬 전체 가져오기를 거절한다: %j", points => {
    const source = scene([card(), { id: "bad", kind: "stroke", x: 0, y: 0, stroke: { points, width: 2 } }]);
    const file = JSON.parse(exportSceneText(scene([card()])));
    file.scene.cards = source.cards;
    expect(() => readStoredScene(source)).toThrow(/캔버스 선/);
    expect(() => parseSceneImport(JSON.stringify(file))).toThrow(/캔버스 선/);
    expect(source.cards).toHaveLength(2);
  });

  it("고칠 수 있는 색·폭은 기본값, 새 종류 없는 파일의 v1 판정은 그대로", () => {
    const raw = { ...card(), color: "red", stroke: { points: [1, 1, 10, 20], width: 10 } } as unknown as SceneCard;
    const fixed = readStoredScene(scene([raw])).cards[0];
    expect(fixed.color).toBe("#ffffff");
    expect(fixed.stroke?.width).toBe(2);
    expect(JSON.parse(exportSceneText(scene([{ id: "t", kind: "text", x: 0, y: 0, text: "글" }]))).version).toBe(1);
    expect(raw.stroke?.width).toBe(10);
  });
});

it("선 명령은 점 없는 일반 생성과 잠긴 그룹의 색·이동·삭제·해제를 거절한다", () => {
  const line = card(), snapshot: CanvasSnapshot = { cards: [line], edges: [], groups: [{ id: "locked", name: "그룹", cardIds: [line.id], locked: true }] };
  expect(applyCanvasEdit(snapshot, { type: "createNode", id: "empty", kind: "stroke", position: { x: 0, y: 0 } }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "styleStroke", cardId: line.id, style: { color: "#22c55e" } }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "styleStroke", cardId: line.id, style: { locked: false } }, {})).toBeNull();
  expect(applyCanvasEdit(snapshot, { type: "arrangeCards", positions: { [line.id]: { x: 100, y: 200 } } }, {})?.snapshot.cards[0]).toEqual(line);
  expect(applyCanvasEdit(snapshot, { type: "removeCards", cardIds: [line.id] }, {})).toBeNull();
  expect(line).toEqual(card());
});

it("망가진 선의 파일·보관 내보내기는 순서를 알리고 원본을 보존한다", () => {
  const bad: SceneCard = { id: "bad", kind: "stroke", x: 0, y: 0, stroke: { points: [100, 100, 200], width: 2 } };
  const source: Scene = { id: "broken", name: "캔버스", created_at: 1, cards: [card(), bad], edges: [] };
  const original = JSON.stringify(source);
  const message = "캔버스의 2번째 항목에 있는 선이 손상되어 내보내지 못했습니다. 원본은 그대로 보존됩니다";
  expect(() => exportSceneText(source)).toThrow(message);
  expect(() => exportSceneKeepText(source, "보관 이름")).toThrow(message);
  expect(JSON.stringify(source)).toBe(original);
});
