import { useCallback, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import type { SceneCard } from "./scenes";
import { normalizeTableCard, type TableAction } from "./sceneTable";
import type { BeginSceneDrag } from "./useSceneDragSession";

export type TableDrag = { type: "col" | "row" | "move-col" | "move-row"; index: number } | { type: "whole"; edge: string };
export function useSceneTableResize(options: {
  beginDrag: BeginSceneDrag; settle: () => void; hold: () => void; release: () => void;
  current: (id: string) => SceneCard | undefined; zoom: () => number;
  toCanvas?: (x: number, y: number) => { x: number; y: number };
  commit: (id: string, action: TableAction) => boolean; finishText: () => void;
  target: unknown; registerFinish: (finish: (() => void) | null) => void;
}) {
  const latest = useRef(options); latest.current = options;
  const cleanup = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cleanup.current?.(), [options.target]);
  return useCallback((event: ReactMouseEvent, cardId: string, drag: TableDrag) => {
    event.preventDefault(); event.stopPropagation();
    latest.current.settle(); latest.current.finishText();
    const original = latest.current.current(cardId), element = (event.currentTarget as HTMLElement).closest<HTMLElement>(".scene-card-table");
    if (!original || original.locked === true || !element) return;
    const safe = normalizeTableCard(original), table = safe.table, target = latest.current.target;
    const start = { x: event.clientX, y: event.clientY }, style = element.getAttribute("style");
    const startPoint = latest.current.toCanvas?.(start.x, start.y);
    let moved = false;
    const body = element.querySelector<HTMLElement>(".scene-tablenode")!;
    const columns = body.style.getPropertyValue("--table-cols");
    const rows = Array.from(body.querySelectorAll<HTMLElement>(".scene-table-row"));
    const tools = Array.from(body.querySelectorAll<HTMLElement>(".scene-table-column-tools"));
    const toolStyles = tools.map(el => el.getAttribute("style"));
    const minima = rows.map(row => row.style.minHeight), actual = rows.map(row => row.offsetHeight);
    const visualRows = table.rows.map((height, i) => Math.max(height, actual[i] || 0));
    let action: TableAction | null = null, closed = false;
    const valid = () => {
      const card = latest.current.current(cardId);
      return latest.current.target === target && !!card && card.locked !== true && card.x === original.x && card.y === original.y && card.table === original.table;
    };
    const restore = () => {
      if (style === null) element.removeAttribute("style"); else element.setAttribute("style", style);
      body.style.setProperty("--table-cols", columns);
      rows.forEach((row, i) => { row.style.minHeight = minima[i]; row.style.transform = ""; });
      body.querySelectorAll<HTMLElement>("[data-table-col]").forEach(el => { el.style.transform = ""; });
      tools.forEach((el, i) => { if (toolStyles[i] === null) el.removeAttribute("style"); else el.setAttribute("style", toolStyles[i]!); });
      delete element.dataset.tablePreview;
    };
    const clearPreview = () => {
      action = null;
      restore();
      element.dataset.tablePreview = "";
    };
    const end = (save: boolean) => {
      if (closed) return;
      closed = true; cleanup.current = null; latest.current.registerFinish(null);
      const accepted = save && action && valid();
      restore();
      if (accepted) latest.current.commit(cardId, action!);
      // DOM 미리보기를 되돌린 뒤 실제 높이를 한 번만 다시 잰다.
      element.dispatchEvent(new Event("scene-table-measure"));
      latest.current.release();
    };
    const move = (e: MouseEvent) => {
      if (!valid()) return;
      moved = true;
      const point = latest.current.toCanvas?.(e.clientX, e.clientY);
      const dx = point && startPoint ? point.x - startPoint.x : (e.clientX - start.x) / latest.current.zoom();
      const dy = point && startPoint ? point.y - startPoint.y : (e.clientY - start.y) / latest.current.zoom();
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
      if (drag.type === "col" ? !dx : drag.type === "row" ? !dy : !dx && !dy) return clearPreview();
      if (drag.type === "move-col" || drag.type === "move-row") {
        const col = drag.type === "move-col", sizes = col ? table.cols : actual.map((h, i) => h || table.rows[i]);
        const distance = col ? dx : dy;
        const center = sizes.slice(0, drag.index).reduce((a, b) => a + b, 0) + sizes[drag.index] / 2 + distance;
        let sum = 0, to = sizes.length - 1;
        for (let i = 0; i < sizes.length; i++) { sum += sizes[i]; if (center < sum) { to = i; break; } }
        if (to === drag.index) return clearPreview();
        action = { type: "axis", axis: col ? "col" : "row", operation: "move", index: drag.index, to };
        if (col) body.querySelectorAll<HTMLElement>(`[data-table-col="${drag.index}"]`).forEach(el => { el.style.transform = `translateX(${dx}px)`; });
        else if (rows[drag.index]) rows[drag.index].style.transform = `translateY(${dy}px)`;
        return;
      }
      const cols = table.cols.slice(), heights = table.rows.slice();
      let x = original.x, y = original.y;
      if (drag.type === "col") cols[drag.index] = Math.max(40, cols[drag.index] + dx);
      else if (drag.type === "row") heights[drag.index] = Math.max(28, Math.max(heights[drag.index], actual[drag.index] || 0) + dy);
      else if (drag.type === "whole") {
        const edge = drag.edge, w = safe.w!, h = visualRows.reduce((a, b) => a + b, 0);
        const scale = (size: number, delta: number, values: number[], min: number) => Math.max(...values.map(v => min / v), Math.max(min, Math.round((size + delta) / 22) * 22) / size);
        if (dx && (edge.includes("e") || edge.includes("w"))) {
          const factor = scale(w, edge.includes("w") ? -dx : dx, cols, 40);
          cols.forEach((v, i) => { cols[i] = Math.max(40, v * factor); });
          if (edge.includes("w")) x += w - cols.reduce((a, b) => a + b, 0);
        }
        if (dy && (edge.includes("s") || edge.includes("n"))) {
          // 자동 넘침만으로 저장하지 않고, 사용자가 세로 크기를 끌 때 실제 줄 비율을 시작값으로 쓴다.
          const factor = scale(h, edge.includes("n") ? -dy : dy, visualRows, 28);
          visualRows.forEach((v, i) => { heights[i] = Math.max(28, v * factor); });
          if (edge.includes("n")) y += h - heights.reduce((a, b) => a + b, 0);
        }
      }
      if (cols.every((v, i) => v === table.cols[i]) && heights.every((v, i) => v === table.rows[i])) return clearPreview();
      action = { type: "resize", cols, rows: heights, x, y, expected: original.table };
      element.style.width = `${cols.reduce((a, b) => a + b, 0)}px`;
      element.style.left = `${x}px`; element.style.top = `${y}px`;
      body.style.setProperty("--table-cols", cols.map(v => `${v}px`).join(" "));
      let left = 0;
      tools.forEach((el, i) => { el.style.left = `${left}px`; el.style.width = `${cols[i]}px`; left += cols[i]; });
      rows.forEach((row, i) => { row.style.minHeight = `${heights[i]}px`; });
    };
    latest.current.beginDrag(move, (up) => { if (moved) move(up); end(true); }, () => end(true), () => { if (!valid()) end(false); }, () => end(false));
    element.dataset.tablePreview = "";
    latest.current.registerFinish(() => latest.current.settle());
    cleanup.current = () => end(false);
    latest.current.hold();
  }, []);
}
