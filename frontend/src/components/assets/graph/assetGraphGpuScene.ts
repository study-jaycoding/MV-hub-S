import { api } from "../../../api";
import type { AssetMeta } from "../../../types";
import type { AtlasRequest, GpuScene, GpuColor, GpuLine } from "../../../features/canvas/api";
import { NONE_ANCHOR_ID, type GraphCard, type GraphModel } from "./assetGraphModel";
import type { GraphLayout } from "./assetGraphLayout";

export interface GraphGpuCard {
  card: GraphCard; box: { x: number; y: number; w: number; h: number };
  meta?: AssetMeta; selected: boolean; dim: boolean; tone?: string; fresh: boolean; disabled: boolean;
}
export interface GraphGpuInput {
  project: string; model: GraphModel; layout: GraphLayout; cards: GraphGpuCard[];
  thumbPx: number; contain: boolean; nameOn: boolean; stcOn: boolean; unit: string;
  isTag: boolean; lit: Set<string> | null; centerOn: boolean; linkWidth: number;
  accent: string; fileDrop?: string;
}
const clear: GpuColor = [0, 0, 0, 0];
const fontFamily = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';
const rgba = (hex: string, a = 1): GpuColor => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, a];
};

function boxPoints(box: GraphLayout["boxes"][number]) {
  const points: number[] = [], r = 16;
  for (const [cx, cy, start] of [[box.x1 - r, box.y0 + r, -Math.PI / 2], [box.x1 - r, box.y1 - r, 0],
    [box.x0 + r, box.y1 - r, Math.PI / 2], [box.x0 + r, box.y0 + r, Math.PI]]) {
    for (let i = 0; i <= 8; i++) { const a = start + i * Math.PI / 16; points.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r); }
  }
  points.push(points[0], points[1]);
  return new Float32Array(points);
}

export function graphGpuConnections(input: GraphGpuInput, at: GraphLayout) {
  const { model, lit, centerOn, isTag, linkWidth } = input;
  const anchors = new Map(model.anchors.map(a => [a.id, a]));
  const lines: GpuLine[] = [];
  for (const a of model.anchors) {
    const p = at.anchors.get(a.id);
    if (!p) continue;
    const on = !lit || lit.has(a.id), none = a.id === NONE_ANCHOR_ID;
    lines.push({ id: `center:${a.id}`, points: new Float32Array([0, 0, p.x, p.y]),
      color: rgba(none ? "#8a8f9a" : isTag ? a.color : "#c8f04a", lit ? on ? .85 : .03 : none ? .22 : .4),
      width: (centerOn ? 2.4 : 1.4) * linkWidth, dash: none ? 5 : 0 });
  }
  for (const link of model.links) {
    const from = at.cards.get(link.card), to = at.anchors.get(link.anchor), a = anchors.get(link.anchor);
    if (!from || !to || !a) continue;
    const on = !lit || lit.has(link.card) && lit.has(link.anchor), second = isTag && !link.primary, none = a.id === NONE_ANCHOR_ID;
    const color = lit ? on ? isTag ? a.color : "#c8f04a" : "#ffffff" : isTag || none ? a.color : "#ffffff";
    lines.push({ id: JSON.stringify([link.card, link.anchor]), points: new Float32Array([from.x, from.y, to.x, to.y]),
      color: rgba(color, lit ? on ? .85 : .03 : isTag ? second ? .7 : .55 : none ? .18 : .2),
      width: (lit && on ? 1.8 : 1.1) * linkWidth, dash: second || none ? 5 : 0 });
  }
  for (const box of at.boxes) if (box.anchor === NONE_ANCHOR_ID) {
    // SVG rx=16 rounded rectangle, preserving the 6/6 world-space dash pattern.
    const on = !lit || lit.has(box.anchor);
    lines.push({ id: `box:${box.anchor}`, points: boxPoints(box), color: rgba("#8a8f9a", .3 * (lit ? on ? 1.8 : .25 : 1)), width: 1, dash: 6 });
  }
  return lines;
}

/** Rebuild only edges incident to moved nodes. Stable objects retain renderer mesh slots. */
export function graphGpuConnectionUpdater(input: GraphGpuInput) {
  let previous = input.layout, lines = graphGpuConnections(input, previous);
  const indices = new Map(lines.map((line, i) => [line.id, i]));
  const cards = new Map<string, number[]>(), anchors = new Map<string, number[]>();
  const ends = new Map<number, { card?: string; anchor: string }>();
  const add = (map: Map<string, number[]>, id: string, index: number) => {
    const list = map.get(id); if (list) list.push(index); else map.set(id, [index]);
  };
  for (const anchor of input.model.anchors) {
    const i = indices.get(`center:${anchor.id}`);
    if (i !== undefined) { add(anchors, anchor.id, i); ends.set(i, { anchor: anchor.id }); }
  }
  for (const link of input.model.links) {
    const i = indices.get(JSON.stringify([link.card, link.anchor]));
    if (i === undefined) continue;
    add(cards, link.card, i); add(anchors, link.anchor, i); ends.set(i, link);
  }
  return (at: GraphLayout, pointChanges?: Map<string, Float32Array>) => {
    pointChanges?.clear();
    const changed = new Set<number>();
    for (const [nodes, before, after] of [[cards, previous.cards, at.cards], [anchors, previous.anchors, at.anchors]] as const) {
      for (const [id, edges] of nodes) {
        const a = before.get(id), b = after.get(id);
        if (a?.x !== b?.x || a?.y !== b?.y) for (const index of edges) changed.add(index);
      }
    }
    let next = lines;
    const replace = (index: number, points: Float32Array) => {
      if (pointChanges) {
        lines[index].points = points; pointChanges.set(lines[index].id!, points);
      } else {
        if (next === lines) next = lines.slice();
        next[index] = { ...lines[index], points };
      }
    };
    for (const index of changed) {
      const end = ends.get(index)!, from = end.card ? at.cards.get(end.card) : { x: 0, y: 0 }, to = at.anchors.get(end.anchor);
      if (from && to) {
        const points = pointChanges ? lines[index].points : new Float32Array(4);
        points[0] = from.x; points[1] = from.y; points[2] = to.x; points[3] = to.y;
        replace(index, points);
      }
    }
    for (const box of at.boxes) if (box.anchor === NONE_ANCHOR_ID) {
      const old = previous.boxes.find(b => b.anchor === box.anchor), index = indices.get(`box:${box.anchor}`);
      if (index !== undefined && (!old || old.x0 !== box.x0 || old.x1 !== box.x1 || old.y0 !== box.y0 || old.y1 !== box.y1)) replace(index, boxPoints(box));
    }
    previous = at; lines = next;
    return lines;
  };
}

export function buildGraphGpuScene(input: GraphGpuInput): { scene: GpuScene; requests: AtlasRequest[] } {
  const { cards, model, layout, lit, accent } = input;
  const anchors = new Map(model.anchors.map(a => [a.id, a]));
  const scene: GpuScene = { cards: [], rects: [], quads: [], dots: [], lines: graphGpuConnections(input, layout), gridColor: clear };
  for (const box of layout.boxes) {
    const none = box.anchor === NONE_ANCHOR_ID, on = !lit || lit.has(box.anchor);
    const color = on ? anchors.get(box.anchor)?.color ?? "#8a8f9a" : "#8a8f9a";
    scene.rects.push({ group: box.anchor, x: box.x0, y: box.y0, w: box.x1 - box.x0, h: box.y1 - box.y0, radius: 16,
      fill: rgba(color, (none ? .04 : .08) * (lit ? on ? 1.8 : .25 : 1)),
      border: rgba(color, Math.min(.9, .38 * (lit ? on ? 1.8 : .25 : 1))), borderWidth: none ? 0 : 1 });
  }
  const requests = cards.map((item, index): AtlasRequest => {
    const { card, box, meta, selected, dim, tone, fresh, disabled } = item;
    const highlighted = selected || fresh || input.fileDrop === card.id;
    const border = highlighted ? accent : tone ?? "#262830";
    const ring = selected ? 3 : fresh || input.fileDrop === card.id ? 2 : tone ? 1.5 : 0;
    scene.cards.push({ id: card.id, ...box, radius: 12, border: rgba(border), borderWidth: 1, hidden: false, z: index, dim });
    scene.rects.push({ ...box, y: box.y + (selected ? 0 : 6), radius: 12, fill: selected ? rgba(accent, .45) : [0, 0, 0, .45],
      border: clear, borderWidth: 0, soft: 18, owner: card.id, under: true, dim });
    if (ring) scene.rects.push({ x: box.x - ring, y: box.y - ring, w: box.w + ring * 2, h: box.h + ring * 2,
      radius: 12 + ring, fill: clear, border: rgba(border, highlighted ? 1 : .53), borderWidth: ring, owner: card.id, under: true, dim });
    const cover = card.kind === "folder" ? card.group.files[0] : card.file;
    const src = cover && cover.type !== "audio" ? api.assetThumbUrl(input.project, cover.path, input.thumbPx, cover.version) : null;
    const key = JSON.stringify([src, card.kind, card.name, card.kind === "folder" ? [card.group.category, card.group.files.length] : null,
      box.w, box.h, input.contain, input.nameOn, input.stcOn, input.unit, accent, disabled, fresh,
      meta?.is_source, meta?.tags.length, meta?.has_unread, meta?.comment_count, meta?.color]);
    return { id: card.id, key, w: box.w, h: box.h, sources: src ? [src] : [], draw(g, imageOf) {
      const w = box.w, h = box.h - (meta?.color ? 14 : 0);
      g.fillStyle = "#15161b"; g.fillRect(0, 0, w, box.h);
      g.fillStyle = "#000"; g.fillRect(1, 1, w - 2, h - 2);
      const image = src ? imageOf(src) : null;
      if (image) {
        const img = image as ImageBitmap;
        const k = (input.contain ? Math.min : Math.max)((w - 2) / img.width, (h - 2) / img.height);
        g.save(); g.beginPath(); g.rect(1, 1, w - 2, h - 2); g.clip();
        if (disabled) g.filter = "grayscale(1) brightness(0.55)";
        g.drawImage(image, (w - img.width * k) / 2, (h - img.height * k) / 2, img.width * k, img.height * k); g.restore();
      } else {
        g.strokeStyle = "#a3a6b0"; g.lineWidth = 2; g.beginPath();
        g.moveTo(w / 2 - 18, h / 2 - 10); g.lineTo(w / 2 - 4, h / 2 - 10); g.lineTo(w / 2, h / 2 - 5);
        g.lineTo(w / 2 + 18, h / 2 - 5); g.lineTo(w / 2 + 18, h / 2 + 13); g.lineTo(w / 2 - 18, h / 2 + 13); g.closePath(); g.stroke();
      }
      if (disabled) {
        g.save(); g.beginPath(); g.rect(0, 0, w, h); g.clip();
        for (let x = -h; x < w + h; x += 14 * Math.SQRT2) {
          g.strokeStyle = "rgba(0,0,0,.55)"; g.lineWidth = 4; g.beginPath(); g.moveTo(x, 0); g.lineTo(x - h, h); g.stroke();
          g.strokeStyle = "rgba(255,255,255,.1)"; g.lineWidth = 1; g.beginPath(); g.moveTo(x + 3, 0); g.lineTo(x + 3 - h, h); g.stroke();
        }
        g.restore();
      }
      const text = (value: string, x: number, y: number, max: number, font: string) => {
        g.font = `${font} ${fontFamily}`;
        let label = value;
        while (label && g.measureText(label).width > max) label = label.slice(0, -1);
        if (label !== value) { while (label && g.measureText(label + "…").width > max) label = label.slice(0, -1); label += "…"; }
        g.fillText(label, x, y);
        return g.measureText(label).width;
      };
      if (input.nameOn) {
        const gradient = g.createLinearGradient(0, h - 42, 0, h); gradient.addColorStop(0, "transparent"); gradient.addColorStop(1, "rgba(0,0,0,.85)");
        g.fillStyle = gradient; g.fillRect(0, h - 42, w, 42); g.fillStyle = "#fff";
        if (card.kind === "folder") {
          g.save(); g.shadowColor = "rgba(0,0,0,.7)"; g.shadowOffsetY = 2; g.shadowBlur = 5; g.letterSpacing = "-1px";
          text(card.group.category, 10, 25, w - 30, "900 22px"); g.restore();
          const name = card.name.toLowerCase() === card.group.category.toLowerCase() ? "" : card.name;
          const width = name ? text(name, 10, h - 10, (w - 20) * .72, "700 14px") : 0;
          g.fillStyle = "#c9cbd2"; const left = 10 + (name ? width + 6 : 0);
          text(`${card.group.files.length}${input.unit}`, left, h - 10, w - 10 - left, "400 10.5px");
        } else text(card.name, 10, h - 10, w - 20, "600 12px");
      }
      if (meta) {
        const colors = [meta.is_source ? accent : null, meta.tags.length ? accent : null,
          meta.has_unread ? "#f5a623" : !input.stcOn && meta.comment_count ? "rgba(255,255,255,.78)" : null];
        colors.forEach((color, i) => {
          if (!color) return;
          g.fillStyle = color;
          if (!input.stcOn) {
            g.save();
            if (i === 2 && meta.has_unread) { g.shadowColor = "rgba(245,166,35,.65)"; g.shadowBlur = 7; }
            g.beginPath(); g.arc(15 + i * 15, 15, 6, 0, Math.PI * 2); g.fill(); g.strokeStyle = "rgba(12,13,17,.82)"; g.lineWidth = 2; g.stroke(); g.restore();
          } else {
            g.save();
            if (i === 2) { g.shadowColor = "rgba(245,166,35,.55)"; g.shadowBlur = 9; }
            g.beginPath(); g.roundRect(8 + i * 32, 8, 26, 26, 8); g.fill();
            g.shadowBlur = 0; g.strokeStyle = i === 2 ? "#ffc04d" : accent; g.lineWidth = 1; g.stroke();
            g.fillStyle = i === 2 ? "#2a1500" : "#131806"; g.font = `900 ${i === 0 ? 13 : 12}px ${fontFamily}`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("STC"[i], 21 + i * 32, 21); g.restore();
          }
        });
        if (meta.color) { g.fillStyle = meta.color; g.fillRect(1, h - 1, w - 2, 14); g.fillStyle = "rgba(0,0,0,.35)"; g.fillRect(1, h - 1, w - 2, 1); }
      }
      if (fresh) {
        g.fillStyle = accent; g.beginPath(); g.roundRect(w - 48, 7, 41, 18, 9); g.fill();
        g.fillStyle = "#131806"; g.font = `900 11px ${fontFamily}`; g.letterSpacing = ".5px"; g.fillText("NEW", w - 41, 20);
      }
    } };
  });
  return { scene, requests };
}
