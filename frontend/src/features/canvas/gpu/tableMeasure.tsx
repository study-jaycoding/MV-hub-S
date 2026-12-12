/// <reference lib="es2022.intl" />
import { useLayoutEffect, useRef, useState } from "react";
import { normalizeTableCard, type SceneTable } from "../../../lib/sceneTable";
import type { TableTextRun } from "../../../lib/boardDraw/table";
import type { BoardMeasurement } from "../../../lib/boardDraw/types";
import { SceneTableRead, SceneTableRow } from "../../../shared/ui/SceneTableRead";
import type { GpuMeasureModule } from "./gpuMeasureRegistry";

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 단어·글자 사이에서 양보할 수 있어 긴 칸도 Range 읽기를 여러 프레임으로 나눈다. */
function* readRow(row: HTMLElement, table: SceneTable, r: number, origin: DOMRect, top: number, runs: TableTextRun[]) {
  const range = document.createRange();
  const cells = row.querySelectorAll<HTMLElement>(".scene-table-cell-text");
  for (let c = 0; c < cells.length; c++) {
    const node = cells[c].firstChild;
    if (!node || !range.getClientRects) continue;
    const read = (start: number, end: number) => {
      range.setStart(node, start); range.setEnd(node, end);
      return Array.from(range.getClientRects());
    };
    const append = (text: string, rect: DOMRect) => {
      if (rect.width > 0) runs.push({ row: r, col: c, text, x: rect.left - origin.left, y: top + rect.top - origin.top, w: rect.width, h: rect.height });
    };
    for (const { segment, index } of words.segment(table.cells[r][c])) {
      if (/^[\r\n\u200b]+$/.test(segment)) continue;
      const rects = read(index, index + segment.length);
      if (rects.length === 1) append(segment, rects[0]);
      else for (const part of graphemes.segment(segment)) {
        const [rect] = read(index + part.index, index + part.index + part.segment.length);
        if (rect) append(part.segment, rect);
        yield;
      }
      yield;
    }
  }
}

function TableMeasurement({ table: input, onResult, schedule }: { table: SceneTable; onResult: (result: BoardMeasurement) => void; schedule?: (job: () => void) => () => void }) {
  // 바깥 key는 씬·id·측정 지문이다. 같은 값으로 부모가 다시 그려져도 진행 중인 행을 되감지 않는다.
  const [table] = useState(input);
  const element = useRef<HTMLDivElement>(null), done = useRef(onResult);
  done.current = onResult;
  const [row, setRow] = useState(0);
  const result = useRef({ heights: [] as number[], runs: [] as TableTextRun[], height: 0 });
  useLayoutEffect(() => {
    const el = element.current!, rowEl = el.querySelector<HTMLElement>(".scene-table-row")!;
    const origin = el.getBoundingClientRect(), height = Math.max(table.rows[row], rowEl.getBoundingClientRect().height);
    const a = result.current, startLength = a.runs.length;
    const iterator = readRow(rowEl, table, row, origin, a.height, a.runs);
    let raf = 0, completed = false, cancel: (() => void) | undefined;
    const step = () => {
      const start = performance.now();
      while (!iterator.next().done) {
        if (schedule) { cancel = schedule(step); return; }
        if (performance.now() - start >= 4) { raf = requestAnimationFrame(step); return; }
      }
      completed = true;
      a.heights.push(height); a.height += height;
      if (row + 1 < table.rows.length) {
        if (schedule) setRow(row + 1);
        else raf = requestAnimationFrame(() => setRow(row + 1));
      }
      else done.current({ w: table.cols.reduce((sum, width) => sum + width, 0), h: a.height,
        extra: { rowHeights: a.heights, textRuns: a.runs } });
    };
    // 하나의 판은 카드와 같은 4ms 예산에서 행/글자 사이에 양보한다. 옛 판은 배치/읽기 프레임을 나눈다.
    if (schedule) cancel = schedule(step);
    else raf = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(raf); cancel?.(); if (!completed) a.runs.length = startLength; };
  }, [row, table, schedule]);
  return <SceneTableRead ref={element} table={table}><SceneTableRow table={table} row={row} /></SceneTableRead>;
}

export const tableMeasure: GpuMeasureModule = {
  kind: "table",
  create(card) {
    const { table, w } = normalizeTableCard(card);
    return { className: "scene-card-table", width: w, node: null,
      renderMeasurement: (onResult, schedule) => <TableMeasurement table={table} onResult={onResult} schedule={schedule} />,

    };
  },
};
