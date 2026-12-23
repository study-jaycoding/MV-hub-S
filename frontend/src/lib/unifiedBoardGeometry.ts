import { hubHasFeature, KT_RESULT_FEATURE } from "./hubFeatures";
import type { SceneCard, SceneEdgeRole } from "./scenes";
import { comfyBound, comfyInputPorts, comfyPortDelta, comfyTextKeys } from "./sceneEdges";

export type UnifiedHit = { id: string; part: "card" | "out" | "resize" }
  | { id: string; part: "in"; role?: SceneEdgeRole; comfyInput?: string }
  | { id: string; part: "table-resize"; handle: string }
  | { id: string; part: "edge" };
export interface UnifiedPort { x: number; y: number; part: "in" | "out"; role?: SceneEdgeRole; comfyInput?: string }
export interface UnifiedTarget {
  id: string; x: number; y: number; w: number; h: number; z: number; scale: number;
  ports: readonly UnifiedPort[]; tableSelected: boolean; resizable: boolean; locked: boolean;
}

/** DOM/GPU가 공유하는 카드 크기·입력 칸 간격을 사용한다. */
export function unifiedPorts(card: SceneCard, box: { x: number; y: number; w: number; h: number }, scale: number,
  gap: number, laneDelta: (lane: "model" | "ref" | "text" | "set", card: SceneCard) => number,
  metadata?: Parameters<typeof comfyInputPorts>[1]): UnifiedPort[] {
  const ports: UnifiedPort[] = [], cy = box.y + box.h / 2;
  const input = (dy = 0, role?: SceneEdgeRole, comfyInput?: string) => ports.push({ part: "in", x: box.x - gap * scale, y: cy + dy * scale, role, comfyInput });
  if ((card.kind === "kt" && hubHasFeature(KT_RESULT_FEATURE) && (card.genId || card.genIds?.length)) || ["reference", "text", "set", "model", "list", "input", "render", "comfy", "generation"].includes(card.kind))
    ports.push({ part: "out", x: box.x + box.w + gap * scale, y: cy });
  if (["text", "list", "view", "render", "output"].includes(card.kind)) input();
  if (card.kind === "generation") for (const lane of ["model", "ref", "text", "set"] as const) input(laneDelta(lane, card), lane);
  if (card.kind === "kt") for (const lane of ["model", "ref", "text"] as const) input(laneDelta(lane, card), lane);
  if (card.kind === "comfy") {
    if (comfyBound(card.comfyCfg)) for (const port of comfyInputPorts(card.comfyCfg, metadata)) input(comfyPortDelta(card, port.key, metadata), port.lane, port.key);
    else {
      const textInput = comfyTextKeys(card.comfyCfg).size > 0, gap = Math.min(26, Math.max(8, (card.h ?? 130) - 16));
      input(textInput ? -gap / 2 : 0);
      if (textInput) input(gap / 2);
      input(comfyPortDelta(card, "$set", metadata), "set", "$set");
    }
  }
  return ports;
}

/** topId는 투명 그리기 선의 실제 경로와 이름표까지 판정한 공통 hit index 결과다. */
export function unifiedTargetAt(targets: readonly UnifiedTarget[], x: number, y: number, topId?: string): UnifiedHit | null {
  const top = targets.find(box => box.id === topId);
  for (const box of [...targets].sort((a, b) => b.z - a.z)) {
    if (top && box.z < top.z) break; // 앞 카드에 가린 뒤 카드의 바깥 손잡이를 잡지 않는다.
    if (box.locked) { if (box.id === topId) return null; continue; }
    const near = (cx: number, cy: number, radius: number) => Math.abs(x - cx) <= radius * box.scale && Math.abs(y - cy) <= radius * box.scale;
    if (box.tableSelected) for (const handle of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
      const cx = box.x + box.w * (handle.includes("w") ? 0 : handle.includes("e") ? 1 : .5);
      const cy = box.y + box.h * (handle.includes("n") ? 0 : handle.includes("s") ? 1 : .5);
      if (near(cx, cy, 4)) return { id: box.id, part: "table-resize", handle };
    }
    for (const port of box.ports) if (near(port.x, port.y, 10)) return port.part === "out"
      ? { id: box.id, part: "out" } : { id: box.id, part: "in", role: port.role, comfyInput: port.comfyInput };
    if (box.id === topId) {
      const resize = box.resizable && x >= box.x + box.w - 18 * box.scale && x <= box.x + box.w && y >= box.y + box.h - 18 * box.scale && y <= box.y + box.h;
      return { id: box.id, part: resize ? "resize" : "card" };
    }
  }
  return null;
}

/** GPU가 그리는 꺾은선의 모든 겹친 선을 찾는다. 반지름은 DOM hit-path의 절반이다. */
const lineBounds = new WeakMap<readonly number[], { l: number; t: number; r: number; b: number }>();
export function unifiedEdgesAt(lines: readonly { id: string; points: readonly number[] }[], x: number, y: number, radius = 8): string[] {
  return lines.filter(line => {
    let box = lineBounds.get(line.points);
    if (!box) {
      box = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
      for (let i = 0; i < line.points.length; i += 2) {
        box.l = Math.min(box.l, line.points[i]); box.r = Math.max(box.r, line.points[i]);
        box.t = Math.min(box.t, line.points[i + 1]); box.b = Math.max(box.b, line.points[i + 1]);
      }
      lineBounds.set(line.points, box);
    }
    if (x < box.l - radius || x > box.r + radius || y < box.t - radius || y > box.b + radius) return false;
    for (let i = 2; i < line.points.length; i += 2) {
      const ax = line.points[i - 2], ay = line.points[i - 1], dx = line.points[i] - ax, dy = line.points[i + 1] - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(x - ax - t * dx, y - ay - t * dy) <= radius) return true;
    }
    return false;
  }).map(line => line.id);
}
