import type { SceneCard } from "./scenes";

export interface SceneStroke { points: number[]; width: 2 | 6 }
export const STROKE_MAX_POINTS = 2000;
export const STROKE_COLORS = ["#ffffff", "#22c55e", "#facc15", "#ef4444", "#2dd4bf", "#5ac8fa", "#f472b6", "#000000"] as const;
type StrokeCard = SceneCard & { stroke: SceneStroke; w: number; h: number; color: string };
type Point = { x: number; y: number };
const hex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const coordinate = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER / 10;
const round = (value: number) => Math.round(value * 10) / 10;
const normalized = new WeakMap<SceneCard, StrokeCard>();

export function addStrokePoint(points: number[], x: number, y: number, forceEnd = false): void {
  if (!coordinate(x) || !coordinate(y) || points.length >= STROKE_MAX_POINTS * 2) return;
  x = round(x); y = round(y);
  const last = points.length - 2;
  if (last >= 0) {
    const distance = Math.hypot(x - points[last], y - points[last + 1]);
    if (distance === 0 || (!forceEnd && distance < 0.5 - 1e-8)) return;
  }
  points.push(x, y);
}

function cleanPoints(value: unknown): number[] {
  if (!Array.isArray(value) || value.length % 2 || value.length < 4 || !value.every(coordinate)) throw new Error("캔버스 선의 점이 올바르지 않습니다");
  const points: number[] = [];
  // 가져온 긴 선도 마지막 점은 남겨 끝이 잘린 모양으로 저장하지 않는다.
  for (let i = 0; i < value.length - 2 && points.length < (STROKE_MAX_POINTS - 1) * 2; i += 2) addStrokePoint(points, value[i], value[i + 1]);
  addStrokePoint(points, value[value.length - 2], value[value.length - 1], true);
  if (points.length < 4) throw new Error("캔버스 선에 서로 다른 점이 필요합니다");
  return points;
}

export function normalizeStrokeCard(card: SceneCard): StrokeCard {
  const cached = normalized.get(card);
  if (cached) return cached;
  if (!coordinate(card.x) || !coordinate(card.y) || !card.stroke || typeof card.stroke !== "object") throw new Error("캔버스 선의 위치가 올바르지 않습니다");
  const points = cleanPoints(card.stroke.points), width: 2 | 6 = card.stroke.width === 6 ? 6 : 2;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i]); minY = Math.min(minY, points[i + 1]);
    maxX = Math.max(maxX, points[i]); maxY = Math.max(maxY, points[i + 1]);
  }
  const dx = round(minX - width / 2), dy = round(minY - width / 2);
  const x = card.x + dx, y = card.y + dy, w = round(maxX - minX + width), h = round(maxY - minY + width);
  if (![x, y, w, h, x + w, y + h].every(coordinate)) throw new Error("캔버스 선의 크기가 올바르지 않습니다");
  const relative = points.map((n, i) => round(n - (i % 2 ? dy : dx)));
  const stroke = card.stroke.width === width && card.stroke.points.length === relative.length && relative.every((n, i) => n === card.stroke!.points[i]) ? card.stroke : { points: relative, width };
  const result: StrokeCard = { ...card, x, y, w, h, stroke, color: hex(card.color) ? card.color.toLowerCase() : STROKE_COLORS[0], locked: card.locked === true };
  normalized.set(card, result); normalized.set(result, result);
  return result;
}

export function strokeFromPoints(id: string, points: number[], width: 2 | 6, color: string): StrokeCard | null {
  try { return normalizeStrokeCard({ id, kind: "stroke", x: 0, y: 0, color, stroke: { points: points.slice(), width } }); }
  catch { return null; }
}

export interface StrokeGeometry { path: string; segments: number[] }
const geometries = new WeakMap<SceneStroke, StrokeGeometry>();
function pointDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, size = dx * dx + dy * dy;
  const t = size === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / size));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** DOM 선과 GPU 선이 같은 펼친 경로·둥근 끝으로 점을 판정한다. */
export function strokePointHit(segments: readonly number[], x: number, y: number, width: number): boolean {
  for (let i = 0; i < segments.length; i += 4)
    if (pointDistance(x, y, segments[i], segments[i + 1], segments[i + 2], segments[i + 3]) <= width / 2) return true;
  return false;
}

export function strokeGeometry(card: SceneCard): StrokeGeometry {
  const original = card.stroke && geometries.get(card.stroke);
  if (original) return original;
  const safe = normalizeStrokeCard(card), stroke = safe.stroke;
  const cached = geometries.get(stroke);
  if (cached) return cached;
  const p = stroke.points, segments: number[] = [];
  let path = `M ${p[0]} ${p[1]}`;
  const line = (ax: number, ay: number, bx: number, by: number) => { segments.push(ax, ay, bx, by); };
  const curve = (ax: number, ay: number, cx: number, cy: number, bx: number, by: number, depth = 0): void => {
    if (depth === 8 || pointDistance(cx, cy, ax, ay, bx, by) <= 0.25) { line(ax, ay, bx, by); return; }
    const acx = (ax + cx) / 2, acy = (ay + cy) / 2, cbx = (cx + bx) / 2, cby = (cy + by) / 2;
    const mx = (acx + cbx) / 2, my = (acy + cby) / 2;
    curve(ax, ay, acx, acy, mx, my, depth + 1); curve(mx, my, cbx, cby, bx, by, depth + 1);
  };
  if (p.length === 4) { path += ` L ${p[2]} ${p[3]}`; line(p[0], p[1], p[2], p[3]); }
  else {
    let ax = (p[0] + p[2]) / 2, ay = (p[1] + p[3]) / 2;
    path += ` L ${ax} ${ay}`; line(p[0], p[1], ax, ay);
    for (let i = 2; i < p.length - 2; i += 2) {
      const bx = (p[i] + p[i + 2]) / 2, by = (p[i + 1] + p[i + 3]) / 2;
      path += ` Q ${p[i]} ${p[i + 1]} ${bx} ${by}`;
      curve(ax, ay, p[i], p[i + 1], bx, by); ax = bx; ay = by;
    }
    const bx = p[p.length - 2], by = p[p.length - 1];
    path += ` L ${bx} ${by}`; line(ax, ay, bx, by);
  }
  const result = { path, segments }; geometries.set(stroke, result); geometries.set(card.stroke!, result);
  return result;
}

function segmentDistance(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const cross = (x: number, y: number, u: number, v: number) => x * v - y * u;
  const denominator = cross(bx - ax, by - ay, dx - cx, dy - cy);
  if (denominator !== 0) {
    const t = cross(cx - ax, cy - ay, dx - cx, dy - cy) / denominator;
    const u = cross(cx - ax, cy - ay, bx - ax, by - ay) / denominator;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(pointDistance(ax, ay, cx, cy, dx, dy), pointDistance(bx, by, cx, cy, dx, dy), pointDistance(cx, cy, ax, ay, bx, by), pointDistance(dx, dy, ax, ay, bx, by));
}

export function strokeHit(card: SceneCard, from: Point, to: Point, radius: number): boolean {
  if (![from.x, from.y, to.x, to.y, radius].every(coordinate) || radius < 0) return false;
  let safe: StrokeCard;
  try { safe = normalizeStrokeCard(card); } catch { return false; }
  if (Math.max(from.x, to.x) + radius < safe.x || Math.min(from.x, to.x) - radius > safe.x + safe.w || Math.max(from.y, to.y) + radius < safe.y || Math.min(from.y, to.y) - radius > safe.y + safe.h) return false;
  const segments = strokeGeometry(card).segments, distance = radius + safe.stroke.width / 2;
  const ax = from.x - safe.x, ay = from.y - safe.y, bx = to.x - safe.x, by = to.y - safe.y;
  for (let i = 0; i < segments.length; i += 4) if (segmentDistance(ax, ay, bx, by, segments[i], segments[i + 1], segments[i + 2], segments[i + 3]) <= distance) return true;
  return false;
}

export function restyleStroke(card: SceneCard, style: { color?: string; width?: 2 | 6; locked?: boolean }): SceneCard | null {
  const keys = Object.keys(style);
  if (card.kind !== "stroke" || keys.some(key => !["color", "width", "locked"].includes(key)) || (card.locked === true && !(keys.length === 1 && style.locked === false))) return null;
  if ((style.color !== undefined && !hex(style.color)) || (style.width !== undefined && style.width !== 2 && style.width !== 6) || (style.locked !== undefined && typeof style.locked !== "boolean")) return null;
  let safe: StrokeCard;
  try { safe = normalizeStrokeCard(card); } catch { return null; }
  const color = style.color?.toLowerCase() ?? safe.color, width = style.width ?? safe.stroke.width, locked = style.locked ?? safe.locked;
  if (color === safe.color && width === safe.stroke.width && locked === safe.locked) return null;
  return normalizeStrokeCard({ ...safe, color, locked, stroke: width === safe.stroke.width ? safe.stroke : { ...safe.stroke, width } });
}
