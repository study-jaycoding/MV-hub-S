/// <reference lib="es2022.intl" />
import { normalizeTableCard } from "../../../lib/sceneTable";
import type { TableTextRun } from "../../../lib/boardDraw/table";
import { SceneTableRead } from "../../../shared/ui/SceneTableRead";
import type { GpuMeasureModule } from "./gpuMeasureRegistry";

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const tableMeasure: GpuMeasureModule = {
  kind: "table",
  create(card) {
    const { table, w } = normalizeTableCard(card);
    return { className: "scene-card-table", width: w, node: <SceneTableRead table={table} />,
      readExtra(element) {
        const rows = Array.from(element.querySelectorAll<HTMLElement>(".scene-table-row"));
        const origin = element.getBoundingClientRect(), runs: TableTextRun[] = [];
        const range = document.createRange();
        rows.forEach((row, r) => {
          row.querySelectorAll<HTMLElement>(".scene-table-cell-text").forEach((cell, c) => {
            const node = cell.firstChild;
            if (!node || !range.getClientRects) return;
            const text = table.cells[r][c];
            const read = (start: number, end: number) => {
              range.setStart(node, start); range.setEnd(node, end);
              return Array.from(range.getClientRects());
            };
            const append = (text: string, rect: DOMRect) => {
              if (rect.width > 0) runs.push({ row: r, col: c, text, x: rect.left - origin.left, y: rect.top - origin.top, w: rect.width, h: rect.height });
            };
            for (const { segment, index } of words.segment(text)) {
              if (/^[\r\n\u200b]+$/.test(segment)) continue;
              const rects = read(index, index + segment.length);
              if (rects.length === 1) append(segment, rects[0]);
              else {
                // 좁은 칸에서 단어 중간이 꺾여도 브라우저의 실제 줄·양쪽 정렬을 따른다.
                for (const part of graphemes.segment(segment)) {
                  const [rect] = read(index + part.index, index + part.index + part.segment.length);
                  if (rect) append(part.segment, rect);
                }
              }
            }
          });
        });
        return { rowHeights: rows.map(row => row.getBoundingClientRect().height), textRuns: runs };
      },
    };
  },
};
