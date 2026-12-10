import type { CSSProperties } from "react";
import type { SceneCard } from "./scenes";
import { HEAD_FONTS } from "./sceneHead";

export type TableStyle = Pick<SceneCard, "color" | "fontFamily" | "fontSize" | "align" | "bold" | "italic" | "underline" | "strike">;
export interface SceneTable {
  cols: number[]; rows: number[]; cells: string[][];
  style?: TableStyle; cellStyle?: Record<string, TableStyle>;
  opts?: { inside: boolean; outline: boolean; innerFill: boolean; outerFill: boolean };
}
export type TableCell = { row: number; col: number };
export type TableSelection = { cardId: string; row?: number; col?: number; anchor?: TableCell; cells?: TableCell[]; axis?: "row" | "col"; index?: number; editing?: boolean };
export const tableSelectionCells = (selection: TableSelection | null): TableCell[] => selection?.cells ??
  (selection && !selection.axis && selection.row !== undefined && selection.col !== undefined ? [{ row: selection.row, col: selection.col }] : []);
function tableCellRange(anchor: TableCell, end: TableCell): TableCell[] {
  const cells: TableCell[] = [];
  for (let row = Math.min(anchor.row, end.row); row <= Math.max(anchor.row, end.row); row++)
    for (let col = Math.min(anchor.col, end.col); col <= Math.max(anchor.col, end.col); col++) cells.push({ row, col });
  return cells;
}
export function selectTableCell(previous: TableSelection | null, cardId: string, cell: TableCell, modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}): TableSelection {
  const prior = previous?.cardId === cardId && !previous.axis ? previous : null;
  const anchor = prior?.anchor ?? (prior?.row !== undefined && prior.col !== undefined ? { row: prior.row, col: prior.col } : cell);
  if (modifiers.shiftKey) return { cardId, ...cell, anchor, cells: tableCellRange(anchor, cell) };
  if (modifiers.ctrlKey || modifiers.metaKey) {
    const cells = tableSelectionCells(prior), contains = cells.some(c => c.row === cell.row && c.col === cell.col);
    return { cardId, ...cell, anchor: cell, cells: contains ? cells.filter(c => c.row !== cell.row || c.col !== cell.col) : [...cells, cell] };
  }
  return { cardId, ...cell, anchor: cell, cells: [cell] };
}
export function moveTableCell(selection: TableSelection, table: SceneTable, key: string, extend: boolean): TableSelection {
  const row = Math.max(0, Math.min(table.rows.length - 1, selection.row! + (key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0)));
  const col = Math.max(0, Math.min(table.cols.length - 1, selection.col! + (key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0)));
  return selectTableCell(selection, selection.cardId, { row, col }, { shiftKey: extend });
}
export type TableAction =
  | { type: "text"; row: number; col: number; text: string }
  | { type: "clear"; cells: TableCell[] }
  | { type: "style"; style: TableStyle; row?: number; col?: number; axis?: "row" | "col"; index?: number; cells?: TableCell[] }
  | { type: "option"; key: keyof NonNullable<SceneTable["opts"]>; value: boolean }
  | { type: "axis"; axis: "row" | "col"; operation: "insert" | "delete" | "move"; index: number; to?: number }
  | { type: "resize"; cols: number[]; rows: number[]; x?: number; y?: number; expected: SceneTable | undefined }
  | { type: "lock"; locked: boolean };
export const TABLE_DEFAULT_STYLE: Required<TableStyle> = { color: "#e9ecf1", fontFamily: "sans", fontSize: 16, align: "left", bold: false, italic: false, underline: false, strike: false };
export const TABLE_OPTIONS = { inside: true, outline: true, innerFill: true, outerFill: false };
export const TABLE_CELL = { w: 100, h: 36 }; // 새 표 한 칸의 기본 열 너비·줄 높이
export const TABLE_DRAG_MAX = { rows: 30, cols: 12 }; // 표 도구로 끌어 정할 수 있는 칸 수(Jay 12-10 시안 v5, MV board 와 같음)
// 표 도구 끌기 — 누른 곳(anchor)이 한 모서리, 지금 자리(point)까지 칸 단위로 올린다. 왼쪽·위로 끌면 표가 누른 곳의 왼쪽·위에 놓인다.
export function tableDragSize(anchor: { x: number; y: number }, point: { x: number; y: number }) {
  const cols = Math.min(TABLE_DRAG_MAX.cols, Math.max(1, Math.ceil(Math.abs(point.x - anchor.x) / TABLE_CELL.w)));
  const rows = Math.min(TABLE_DRAG_MAX.rows, Math.max(1, Math.ceil(Math.abs(point.y - anchor.y) / TABLE_CELL.h)));
  return { rows, cols, x: Math.round(point.x < anchor.x ? anchor.x - cols * TABLE_CELL.w : anchor.x), y: Math.round(point.y < anchor.y ? anchor.y - rows * TABLE_CELL.h : anchor.y) };
}
// 끌어 정한 칸 수로 새 표(기본 칸 크기) — 캔버스 createTable 명령과 어셋 그래프 노트 층이 같이 쓴다. 이상한 칸 수는 normalizeTable 이 거른다.
export function sizedTable(rows: number, cols: number): SceneTable {
  const line = (count: number, max: number, size: number) => Array.from({ length: Math.min(count, max) }, () => size);
  return normalizeTable({ rows: line(rows, TABLE_DRAG_MAX.rows, TABLE_CELL.h), cols: line(cols, TABLE_DRAG_MAX.cols, TABLE_CELL.w) });
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function cleanTableText(value: unknown): string {
  if (typeof value !== "string") return "";
  let text = "", count = 0;
  for (const point of value) { if (count++ === 2000) break; text += point; }
  return text;
}
export function cleanTableStyle(value: unknown): TableStyle {
  const out: TableStyle = {};
  if (!object(value)) return out;
  if (typeof value.color === "string" && /^#[0-9a-f]{6}$/i.test(value.color)) out.color = value.color.toLowerCase();
  if (typeof value.fontFamily === "string" && Object.prototype.hasOwnProperty.call(HEAD_FONTS, value.fontFamily)) out.fontFamily = value.fontFamily as TableStyle["fontFamily"];
  if (typeof value.fontSize === "number" && Number.isFinite(value.fontSize)) out.fontSize = Math.max(12, Math.min(200, Math.round(value.fontSize)));
  if (["left", "center", "right", "justify"].includes(String(value.align))) out.align = value.align as TableStyle["align"];
  for (const key of ["bold", "italic", "underline", "strike"] as const) if (typeof value[key] === "boolean") out[key] = value[key];
  return out;
}
const sizes = (value: unknown, max: number, min: number, fallback: number) => {
  const list = Array.isArray(value) && value.length ? value.slice(0, max) : [fallback, fallback, fallback];
  // 합산한 크기도 안전해야 손상 공책이 무한한 DOM 크기를 만들지 않는다.
  return Array.from(list, n => typeof n === "number" && Number.isFinite(n) ? Math.max(min, Math.min(Number.MAX_SAFE_INTEGER / 100, n)) : fallback);
};
export function tableMinimumSize(value: unknown) {
  const table = object(value) ? value : {};
  return { w: sizes(table.cols, 20, 40, TABLE_CELL.w).reduce((a, b) => a + b, 0), h: sizes(table.rows, 100, 28, TABLE_CELL.h).reduce((a, b) => a + b, 0) };
}
const normalizedTables = new WeakSet<SceneTable>();
const measureSignatures = new WeakMap<SceneTable, string>();
export function normalizeTable(value: unknown): SceneTable {
  const raw = object(value) ? value : {};
  const cols = sizes(raw.cols, 20, 40, TABLE_CELL.w), rows = sizes(raw.rows, 100, 28, TABLE_CELL.h);
  const cells = rows.map((_, r) => cols.map((_, c) => cleanTableText(Array.isArray(raw.cells) && Array.isArray(raw.cells[r]) ? raw.cells[r][c] : "")));
  const cellStyle: Record<string, TableStyle> = {};
  if (object(raw.cellStyle)) for (const key of Object.keys(raw.cellStyle)) {
    if (!/^(0|[1-9]\d*):(0|[1-9]\d*)$/.test(key)) continue;
    const [r, c] = key.split(":").map(Number);
    if (r >= rows.length || c >= cols.length) continue;
    const style = cleanTableStyle(raw.cellStyle[key]);
    if (Object.keys(style).length) cellStyle[key] = style;
  }
  const opts = { ...TABLE_OPTIONS };
  if (object(raw.opts)) for (const key of Object.keys(opts) as Array<keyof typeof opts>) if (typeof raw.opts[key] === "boolean") opts[key] = raw.opts[key];
  const table = { cols, rows, cells, style: cleanTableStyle(raw.style), cellStyle, opts };
  normalizedTables.add(table);
  return table;
}
export function normalizeTableCard(card: SceneCard): SceneCard & { table: SceneTable } {
  const table = normalizeTable(card.table);
  return { ...card, locked: card.locked === true, table, w: table.cols.reduce((a, b) => a + b, 0), h: table.rows.reduce((a, b) => a + b, 0) };
}
export function tableMeasureSig(card: SceneCard): string {
  const table = card.table, cached = table && measureSignatures.get(table);
  if (cached !== undefined) return cached;
  const signature = JSON.stringify(table && normalizedTables.has(table) ? table : normalizeTable(table));
  if (table) measureSignatures.set(table, signature);
  return signature;
}
export const tableCellStyle = (table: SceneTable, row?: number, col?: number): TableStyle => ({ ...TABLE_DEFAULT_STYLE, ...table.style, ...(row !== undefined && col !== undefined ? table.cellStyle?.[`${row}:${col}`] : {}) });
export function tableTextStyle(style: TableStyle): CSSProperties {
  return { color: style.color, fontFamily: HEAD_FONTS[style.fontFamily ?? "sans"], fontSize: style.fontSize,
    textAlign: style.align, fontWeight: style.bold ? 700 : 500, fontStyle: style.italic ? "italic" : "normal",
    textDecorationLine: [style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ") || "none" };
}
export function editTable(card: SceneCard, action: TableAction): SceneCard | null {
  if (card.kind !== "table" || (card.locked === true && !(action.type === "lock" && !action.locked))) return null;
  if (action.type === "text" && card.table && normalizedTables.has(card.table)) {
    const table = card.table, { row, col } = action;
    if (!Number.isInteger(row) || !Number.isInteger(col) || !table.cells[row] || col < 0 || col >= table.cols.length) return null;
    const text = cleanTableText(action.text);
    if (table.cells[row][col] === text) return null;
    const cells = table.cells.slice(); cells[row] = cells[row].slice(); cells[row][col] = text;
    const next = { ...table, cells }; normalizedTables.add(next);
    return { ...card, locked: card.locked === true, table: next,
      w: table.cols.reduce((a, b) => a + b, 0), h: table.rows.reduce((a, b) => a + b, 0) };
  }
  const table = normalizeTable(card.table);
  const before = JSON.stringify(table);
  let x = card.x, y = card.y;
  const validCells = (cells: TableCell[]) => cells.length > 0 && cells.length <= 2000 && cells.every(cell =>
    Number.isInteger(cell.row) && Number.isInteger(cell.col) && cell.row >= 0 && cell.row < table.rows.length && cell.col >= 0 && cell.col < table.cols.length);
  switch (action.type) {
    case "lock": return card.locked === action.locked ? null : { ...card, locked: action.locked };
    case "text":
      if (!Number.isInteger(action.row) || !Number.isInteger(action.col) || !table.cells[action.row] || action.col < 0 || action.col >= table.cols.length) return null;
      table.cells[action.row][action.col] = cleanTableText(action.text); break;
    case "clear":
      if (!validCells(action.cells)) return null;
      for (const { row, col } of action.cells) table.cells[row][col] = "";
      break;
    case "style": {
      const style = cleanTableStyle(action.style);
      if (action.cells !== undefined) {
        if (!validCells(action.cells)) return null;
        for (const { row, col } of action.cells) {
          const key = `${row}:${col}`;
          table.cellStyle![key] = { ...table.cellStyle![key], ...style };
        }
      } else if (action.axis !== undefined) {
        if (!Number.isInteger(action.index) || action.index! < 0 || action.index! >= (action.axis === "row" ? table.rows.length : table.cols.length)) return null;
        // 줄·열의 모든 칸을 한 명령으로 바꿔 Undo도 한 걸음으로 남긴다.
        const count = action.axis === "row" ? table.cols.length : table.rows.length;
        for (let i = 0; i < count; i++) {
          const key = action.axis === "row" ? `${action.index}:${i}` : `${i}:${action.index}`;
          table.cellStyle![key] = { ...table.cellStyle![key], ...style };
        }
      } else if (action.row !== undefined || action.col !== undefined) {
        if (!Number.isInteger(action.row) || !Number.isInteger(action.col) || !table.cells[action.row!] || action.col! < 0 || action.col! >= table.cols.length) return null;
        const key = `${action.row}:${action.col}`;
        table.cellStyle![key] = { ...table.cellStyle![key], ...style };
      } else {
        table.style = { ...table.style, ...style };
        for (const entry of Object.values(table.cellStyle!)) for (const key of Object.keys(style)) delete entry[key as keyof TableStyle];
      }
      break;
    }
    case "option": if (!Object.prototype.hasOwnProperty.call(TABLE_OPTIONS, action.key) || typeof action.value !== "boolean") return null; table.opts![action.key] = action.value; break;
    case "resize":
      if (JSON.stringify(card.table) !== JSON.stringify(action.expected) || !action.cols.every(n => Number.isFinite(n) && n > 0) || !action.rows.every(n => Number.isFinite(n) && n > 0) || action.cols.length !== table.cols.length || action.rows.length !== table.rows.length) return null;
      if ((action.x !== undefined && !Number.isFinite(action.x)) || (action.y !== undefined && !Number.isFinite(action.y))) return null;
      table.cols = action.cols.slice(); table.rows = action.rows.slice(); x = action.x ?? x; y = action.y ?? y; break;
    case "axis": {
      const rowAxis = action.axis === "row", values = rowAxis ? table.rows : table.cols, max = rowAxis ? 100 : 20;
      const index = action.index;
      if (!Number.isInteger(index) || index < 0 || index > values.length || (action.operation !== "insert" && index === values.length)) return null;
      const order: Array<number | null> = values.map((_, i) => i);
      if (action.operation === "insert") { if (values.length >= max) return null; order.splice(index, 0, null); }
      else if (action.operation === "delete") { if (values.length === 1) return null; order.splice(index, 1); }
      else { if (!Number.isInteger(action.to) || action.to! < 0 || action.to! >= values.length) return null; order.splice(action.to!, 0, order.splice(index, 1)[0]); }
      const next = order.map(i => i === null ? (rowAxis ? 36 : 100) : values[i]);
      table.cells = rowAxis ? order.map(i => i === null ? table.cols.map(() => "") : table.cells[i]) : table.cells.map(row => order.map(i => i === null ? "" : row[i]));
      const styles: Record<string, TableStyle> = {};
      for (const [key, style] of Object.entries(table.cellStyle!)) {
        const [r, c] = key.split(":").map(Number), to = order.indexOf(rowAxis ? r : c);
        if (to >= 0) styles[rowAxis ? `${to}:${c}` : `${r}:${to}`] = style;
      }
      table.cellStyle = styles;
      if (rowAxis) table.rows = next; else table.cols = next;
      break;
    }
  }
  const next = normalizeTableCard({ ...card, table, x, y });
  return JSON.stringify(next.table) === before && x === card.x && y === card.y ? null : next;
}
