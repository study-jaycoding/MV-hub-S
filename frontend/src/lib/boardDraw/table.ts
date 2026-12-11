import type { Ctx2D } from "../boardCanvasDraw";
import { normalizeTableCard, tableCellStyle, tableMeasureSig, tableTextStyle, type SceneTable } from "../sceneTable";
import type { BoardBox, BoardMeasurement } from "./types";
import { defineBoardKind } from "./define";

export interface TableTextRun { row: number; col: number; text: string; x: number; y: number; w: number; h: number }
interface TableDrawing { table: SceneTable; locked: boolean; measurement?: BoardMeasurement }
const FILL = "rgba(255,255,255,.035)", LINE = "rgba(255,255,255,.12)";

function drawText(g: Ctx2D, table: SceneTable, run: TableTextRun, box: BoardBox) {
  const style = tableCellStyle(table, run.row, run.col), css = tableTextStyle(style), size = style.fontSize!;
  g.font = `${css.fontStyle} ${css.fontWeight} ${size}px ${css.fontFamily}`;
  g.fillStyle = style.color;
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  const metrics = g.measureText(run.text);
  const ascent = metrics.fontBoundingBoxAscent ?? size * .8, descent = metrics.fontBoundingBoxDescent ?? size * .2;
  const x = box.x + run.x, y = box.y + run.y + (run.h - ascent - descent) / 2 + ascent;
  g.fillText(run.text, x, y);
  if (style.underline) g.fillRect(x, y + size * .08, run.w, Math.max(1, size / 16));
  if (style.strike) g.fillRect(x, y - size * .3, run.w, Math.max(1, size / 16));
}

// 측정 전 첫 그림만 쓴다. 측정 뒤에는 실제 DOM 줄바꿈·정렬 좌표로 다시 굽는다.
function initialText(g: Ctx2D, table: SceneTable, heights: readonly number[]): TableTextRun[] {
  const runs: TableTextRun[] = [];
  let y = 0;
  table.rows.forEach((_, row) => {
    let x = 0;
    table.cols.forEach((width, col) => {
      const style = tableCellStyle(table, row, col), css = tableTextStyle(style), height = style.fontSize! * 1.4;
      g.font = `${css.fontStyle} ${css.fontWeight} ${style.fontSize}px ${css.fontFamily}`;
      let top = y + 6;
      for (const paragraph of table.cells[row][col].split(/\r\n|\r|\n/)) {
        let line = "";
        const flush = () => {
          const w = g.measureText(line).width;
          const left = style.align === "right" ? width - 8 - w : style.align === "center" ? (width - w) / 2 : 8;
          if (line && top < y + heights[row]) runs.push({ row, col, text: line, x: x + left, y: top, w, h: height });
          line = ""; top += height;
        };
        for (const char of paragraph) {
          if (line && g.measureText(line + char).width > width - 16) flush();
          line += char;
        }
        flush();
      }
      x += width;
    });
    y += heights[row];
  });
  return runs;
}

export const table = defineBoardKind<TableDrawing>({
  kind: "table",
  build(card, _box, context) {
    const safe = normalizeTableCard(card), measured = context.measurement?.(card);
    return { table: safe.table, locked: safe.locked === true,
      measurement: measured && { w: measured.w, h: measured.h, extra: measured.extra } };
  },
  sources: () => [],
  appearance: data => data,
  measurement: card => tableMeasureSig(card),
  rules: () => ({ bleed: { over: true, top: 0, right: 0, bottom: 0, left: 0, appearance: null,
    draw(g, box, selected) {
      if (!selected) return;
      g.save(); g.strokeStyle = "#c4e84a"; g.lineWidth = 1.5;
      g.beginPath(); g.roundRect(box.x + .75, box.y + .75, box.w - 1.5, box.h - 1.5, 5.25); g.stroke(); g.restore();
    } }, transparentBody: true, border: "none", ports: [], label: null, resultCount: 0, hitShape: { kind: "rect" } }),
  draw(g, data, box) {
    const { table, measurement } = data, opts = table.opts!;
    const heights = table.rows.map((height, row) => Math.max(height, measurement?.extra?.rowHeights?.[row] || 0));
    g.save();
    g.beginPath(); g.rect(box.x, box.y, box.w, box.h); g.clip();
    g.save();
    g.beginPath(); g.roundRect(box.x, box.y, box.w, box.h, 6); g.clip();
    g.fillStyle = FILL;
    if (opts.outerFill) g.fillRect(box.x, box.y, box.w, box.h);
    if (opts.innerFill) g.fillRect(box.x, box.y, box.w, box.h);
    g.fillStyle = LINE;
    if (opts.inside) {
      let x = box.x, y = box.y;
      for (const width of table.cols.slice(0, -1)) { x += width; g.fillRect(x - 1, box.y, 1, box.h); }
      for (const height of heights.slice(0, -1)) { y += height; g.fillRect(box.x, y - 1, box.w, 1); }
    }
    g.restore();
    const runs = measurement?.extra?.textRuns as TableTextRun[] | undefined;
    for (const run of runs ?? initialText(g, table, heights)) drawText(g, table, run, box);
    if (opts.outline) {
      g.beginPath(); g.roundRect(box.x + .5, box.y + .5, Math.max(0, box.w - 1), Math.max(0, box.h - 1), 5.5);
      g.lineWidth = 1; g.strokeStyle = LINE; g.stroke();
    }
    if (data.locked) {
      // common/ViewIcons의 LockIcon(16px)과 같은 모양.
      g.save(); g.translate(box.x + box.w - 20, box.y + 4); g.scale(16 / 24, 16 / 24);
      g.lineWidth = 2; g.strokeStyle = "#f3f4f6"; g.lineCap = "round"; g.lineJoin = "round";
      g.beginPath(); g.roundRect(5, 10, 14, 11, 2); g.stroke();
      g.beginPath(); g.moveTo(8, 10); g.lineTo(8, 7); g.arc(12, 7, 4, Math.PI, 0); g.lineTo(16, 10); g.moveTo(12, 14); g.lineTo(12, 17); g.stroke();
      g.restore();
    }
    g.restore();
  },
});
