import type { Ctx2D, ImageOf } from "../boardCanvasDraw";
import { thumbOf } from "../media";
import { ownEntry } from "../ownEntry";
import { collectRenderGenCardIds } from "../sceneEdges";
import { cardBatch, shownVariantCount, variantIds } from "../scenes";
import { generationForCard, generationInputKind, inputCountParts } from "../sceneMedia";
import { defineBoardKind } from "./define";

const COLOR = "#4dd6c4";
const FONT = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';

function round(g: Ctx2D, x: number, y: number, w: number, h: number, radius: number) {
  g.beginPath(); g.roundRect(x, y, Math.max(0, w), Math.max(0, h), radius);
}

function thumbnail(g: Ctx2D, src: string | null, imageOf: ImageOf, x: number, y: number) {
  g.save(); round(g, x, y, 24, 24, 4); g.clip();
  g.fillStyle = "#05060a"; g.fill();
  const image = src ? imageOf(src) : null;
  if (image) {
    const iw = (image as HTMLImageElement).naturalWidth || (image as { width?: number }).width || 24;
    const ih = (image as HTMLImageElement).naturalHeight || (image as { height?: number }).height || 24;
    const scale = Math.max(24 / iw, 24 / ih);
    g.drawImage(image, x + (24 - iw * scale) / 2, y + (24 - ih * scale) / 2, iw * scale, ih * scale);
  } else if (!src) {
    g.fillStyle = "#15171d"; g.fillRect(x, y, 24, 24);
    g.strokeStyle = "#0f1116"; g.lineWidth = 4;
    g.beginPath();
    for (let d = -24; d < 48; d += 8 * Math.SQRT2) { g.moveTo(x + d, y + 24); g.lineTo(x + d + 24, y); }
    g.stroke();
  }
  g.restore();
}

export const render = defineBoardKind({
  kind: "render",
  build(card, _box, ctx) {
    const state = ctx.kinds?.render;
    const unchecked = new Set(card.unchecked || []);
    const ids = collectRenderGenCardIds(card.id, ctx.cardsById, ctx.resolvedEdges);
    const rows = ids.map(cid => {
      const gc = ctx.cardsById.get(cid);
      const gid = gc?.genId || (gc ? variantIds(gc)[0] : undefined);
      const gen = generationForCard(gc, gid ? ownEntry(ctx.genData, gid) : undefined);
      return { src: gen ? thumbOf(gen, 128) : null,
        count: gc ? shownVariantCount(gc, ctx.genData, ctx.genMissing) : 0,
        checked: !unchecked.has(cid), off: !!gid && ctx.disabled(gid),
        selected: state?.rowSelection.listId === card.id && state.rowSelection.cids.has(cid),
        reordering: state?.reorderFrom === cid };
    });
    const comfyCount = ctx.resolvedEdges.filter(edge => edge.to === card.id && ctx.cardsById.get(edge.from)?.kind === "comfy" && !ids.includes(edge.from)).length;
    return { rows, inputCounts: inputCountParts(ids.map(id => generationInputKind(ctx.cardsById.get(id), ctx.genData))),
      bar: state?.showRenderBar ? { batch: cardBatch(card), count: ids.filter(id => !unchecked.has(id)).length + comfyCount } : undefined };
  },
  draw(g, { rows }, { x, y, w, h }, imageOf) {
    g.save(); round(g, x, y, w, h, 12); g.fillStyle = "#0c0d11"; g.fill();
    round(g, x + 2, y + 2, w - 4, h - 4, 10); g.clip();
    g.textAlign = "left"; g.textBaseline = "middle";
    if (!rows.length) {
      g.font = `400 11px ${FONT}`; g.fillStyle = "#8b909c"; g.textAlign = "center";
      g.fillText("생성 노드 연결", x + w / 2, y + h / 2);
    } else {
      const rx = x + 10, rw = Math.max(0, w - 20);
      // .scene-listrows의 flex-shrink: 줄은 32px에서 최소 24px까지 함께 줄어든다.
      const rowHeight = Math.max(24, Math.min(32, (h - 20 - (rows.length - 1) * 3) / rows.length));
      g.beginPath(); g.rect(rx, y + 10, rw, Math.max(0, h - 20)); g.clip();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i], ry = y + 10 + i * (rowHeight + 3), mid = ry + rowHeight / 2;
        if (ry >= y + h - 10) break;
        g.save();
        // CSS에서는 off가 reordering 뒤에 있어 둘 다 붙으면 0.5가 이긴다.
        g.globalAlpha = row.off ? 0.5 : row.reordering ? 0.4 : 1;
        if (row.off) g.filter = "grayscale(1)";
        round(g, rx + 0.5, ry + 0.5, rw - 1, rowHeight - 1, 6);
        g.fillStyle = row.selected ? "rgba(77,214,196,0.12)" : "rgba(255,255,255,0.04)"; g.fill();
        g.strokeStyle = row.selected ? COLOR : "rgba(255,255,255,0.13)"; g.lineWidth = row.selected ? 2 : 1; g.stroke();
        const checkX = rx + 11, checkY = mid - 7;
        round(g, checkX + 0.5, checkY + 0.5, 14, 14, 2);
        g.fillStyle = row.checked ? COLOR : "#fff"; g.fill();
        if (row.checked) {
          g.strokeStyle = "#131806"; g.lineWidth = 2; g.beginPath();
          g.moveTo(checkX + 3, checkY + 7); g.lineTo(checkX + 6, checkY + 10); g.lineTo(checkX + 12, checkY + 4); g.stroke();
        } else { g.strokeStyle = "#767676"; g.lineWidth = 1; g.stroke(); }
        const label = row.count > 0 ? `▤ ${row.count}` : "빈 카드";
        g.font = `${row.count > 0 ? 800 : 400} ${row.count > 0 ? 11 : 10.5}px ${FONT}`;
        const badgeWidth = g.measureText(label).width + (row.count > 0 ? 16 : 0);
        const free = Math.max(0, rw - 14 - 22 - 24 - badgeWidth - 12);
        const tx = rx + 7 + 22 + 6 + free / 2;
        thumbnail(g, row.src, imageOf, tx, mid - 12);
        const bx = tx + 24 + 6 + free / 2;
        if (row.count > 0) { round(g, bx, mid - 10, badgeWidth, 20, 8); g.fillStyle = COLOR; g.fill(); }
        g.fillStyle = row.count > 0 ? "#131806" : "#8b909c";
        g.fillText(label, bx + (row.count > 0 ? 8 : 0), mid);
        g.restore();
      }
    }
    g.restore();
  },
  sources: data => data.rows.flatMap(row => row.src ? [row.src] : []),
  appearance: data => data,
  rules: data => ({ transparentBody: false, border: "default", color: COLOR, radius: 12,
    ports: [{ side: "in" }, { side: "out" }], label: "Render", resultCount: 0, hitShape: { kind: "rect" }, inputCounts: data.inputCounts, renderBar: data.bar }),
});
